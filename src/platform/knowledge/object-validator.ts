import type { ObjectReadResult } from "./object-store";
import { entryText, readZipEntries } from "./ooxml-zip";
import {
  decodeTextLayer,
  detectPdfFeatures,
  featureNotes,
  hasFlateOutermost,
  hasPdfEof,
  indexOfAscii,
  inflateLenient,
  inflateStream,
  isFlateOnlyChain,
  hintCount,
  HINT_BITS,
  layerHints,
  looksLikePdf,
  readStream,
  scanObjects,
  streamDataStarts,
  TEXT_LAYERS,
  textLayerShape,
  textLayerSniffsZlib,
  unsupportedFilterNote,
  zlibDataStart,
  type LayerReader,
  type TextLayer,
} from "./pdf-format";

/**
 * Capture verification (plan §7.2 steps 1–2, F09/F10; §9.2.1 `POST /api/knowledge/uploads/:id/complete`).
 *
 * Everything the client asserted about the object — its name, its extension, its declared size, the
 * hash it computed — is a *claim*. This module decides the facts: what the bytes actually are, how
 * many of them there are, and what digest they really have. The order below is the cheap-first order
 * of the pilot-inquiry handler: a missing or oversized object never costs a hash, and a file whose
 * signature is wrong never costs a decompression.
 *
 * A failure is never silent and never partial: the caller either gets a verified object it may
 * capture, or a safe reason code that says why nothing was captured (plan §7.2: "a failed parse is
 * visible, not an empty successful source").
 */

/** Plan §7.5: the pilot goal is an ordinary document up to 20 MB / 100 pages. */
export const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
/** Plan §7.2 step 2: a real PDF inflates; a bomb explodes. The budget is finite either way. */
export const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
/** Structural scan cap, so a pathological object count cannot pin a Worker. */
export const MAX_STREAMS_INSPECTED = 4096;

export type UploadFailureReason =
  | "object_missing"
  | "empty_object"
  | "size_exceeded"
  | "hash_mismatch"
  | "signature_mismatch"
  | "unsupported_type"
  | "malformed_pdf"
  | "encrypted_pdf"
  | "decompression_bomb"
  /**
   * The object scan hit its cap, so the rest of the file was never inspected. Its own code, rather
   * than `malformed_pdf`, because an operator has to be able to tell a crafted document from a
   * merely enormous one — and because "we checked 4,096 of them" must never be reported as "checked
   * all of them" (plan §7.2: a failure is visible).
   */
  | "scan_truncated";

/**
 * What the caller does with the refusal: `quarantined` is "the bytes are hostile or unusable",
 * `failed` is "this capture cannot be trusted", and `retryable` is "nothing happened yet, the object
 * has not landed" — which must not close the session.
 */
export type CaptureOutcome = "verified" | "quarantined" | "failed" | "retryable";

export interface SignatureGuess {
  mediaType: string | null;
  family: "pdf" | "portable_executable" | "zip" | "image" | "unknown";
}

export const DOCX_MEDIA = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const XLSX_MEDIA = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";

/** Types an object by its bytes. A file name is never an input here (plan §7.2 step 2). */
export function sniffSignature(bytes: Uint8Array): SignatureGuess {
  if (bytes.length === 0) return { mediaType: null, family: "unknown" };
  if (looksLikePdf(bytes)) return { mediaType: "application/pdf", family: "pdf" };
  if (bytes[0] === 0x4d && bytes[1] === 0x5a) return { mediaType: null, family: "portable_executable" };
  if (
    (bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)) ||
    (bytes[0] === 0x50 && bytes[1] === 0x4b && bytes[2] === 0x00 && bytes[3] === 0x00)
  ) {
    // ZIP container: DOCX/XLSX are resolved in verify by reading `[Content_Types].xml` (T-212).
    return { mediaType: "application/zip", family: "zip" };
  }
  if (bytes[0] === 0x89 && indexOfAscii(bytes, "PNG", 1) === 1) return { mediaType: "image/png", family: "image" };
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return { mediaType: "image/jpeg", family: "image" };
  if (
    (bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
    (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a)
  ) {
    return { mediaType: "image/tiff", family: "image" };
  }
  if (indexOfAscii(bytes, "ftyp", 4) === 4) return { mediaType: "image/heic", family: "image" };
  return { mediaType: null, family: "unknown" };
}

async function defaultSha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  let out = "";
  for (const byte of new Uint8Array(digest)) out += byte.toString(16).padStart(2, "0");
  return out;
}

async function resolveOoxmlMediaType(
  bytes: Uint8Array,
  budgetBytes: number,
): Promise<
  | { ok: true; mediaType: string; notes: string[] }
  | { ok: false; reason: "bomb" | "unsupported"; notes: string[] }
> {
  const unzipped = await readZipEntries(bytes, budgetBytes);
  if (!unzipped.ok) {
    return {
      ok: false,
      reason: unzipped.reason === "bomb" ? "bomb" : "unsupported",
      notes: [unzipped.reason === "bomb" ? "decompression_bomb" : "malformed_zip"],
    };
  }
  const notes: string[] = [];
  if (unzipped.entries.some((e) => /vbaProject|macros/i.test(e.name))) {
    notes.push("macro_package_present_as_data");
  }
  const typesXml = entryText(unzipped.entries, "[Content_Types].xml") ?? "";
  if (/wordprocessingml\.document\.main\+xml/i.test(typesXml) || unzipped.entries.some((e) => e.name === "word/document.xml")) {
    return { ok: true, mediaType: DOCX_MEDIA, notes };
  }
  if (/spreadsheetml\.sheet\.main\+xml/i.test(typesXml) || unzipped.entries.some((e) => e.name.startsWith("xl/"))) {
    return { ok: true, mediaType: XLSX_MEDIA, notes };
  }
  return { ok: false, reason: "unsupported", notes: [...notes, "zip_not_ooxml"] };
}

export interface VerifyObjectInput {
  /** What the object store reported for the session's own key. There is no path argument. */
  read: ObjectReadResult;
  /** The session's byte bound — the same number the write path re-checks in SQL. */
  maxBytes: number;
  /** The uploader's claim; verified, never trusted. */
  expectedSha256: string;
  limits?: { maxDecompressedBytes?: number };
  hash?: (bytes: Uint8Array) => Promise<string>;
}

export interface VerifyObjectResult {
  ok: boolean;
  outcome: CaptureOutcome;
  reason: UploadFailureReason | null;
  sizeBytes: number | null;
  mediaType: string | null;
  /** The digest the server computed; this is what gets stored, not the client's claim. */
  contentSha256: string | null;
  notes: string[];
}

function refusal(
  outcome: CaptureOutcome,
  reason: UploadFailureReason,
  extra: Partial<Pick<VerifyObjectResult, "sizeBytes" | "mediaType" | "notes">> = {},
): VerifyObjectResult {
  return {
    ok: false,
    outcome,
    reason,
    sizeBytes: extra.sizeBytes ?? null,
    mediaType: extra.mediaType ?? null,
    contentSha256: null,
    notes: extra.notes ?? [],
  };
}

/**
 * Decodings the backstop follows behind one data start: a text layer, a zlib stream, another...
 * Past that many, data that still looks like one more is refused, never left unmetered.
 */
const MAX_LAYERS = 16;
/** What a text layer found only by its first decoded bytes may decode to before more is asked of it. */
const SNIFFED_LAYER_BYTES = 64 * 1024;
/**
 * Work the backstop may do (`StreamMeter`), in bytes read plus `inflateLenient`'s weights: a multiple
 * of the file's size (its own bytes are read by inflates, shape scans and layer decodes) and of the
 * budget (decoded bytes are read again, one layer deeper), plus slack. Across 2,225 real PDFs the
 * backstop used at most 17% of it.
 */
const WORK_PER_FILE_BYTE = 2;
const WORK_PER_BUDGET_BYTE = 1;
const WORK_SLACK = 1024 * 1024;
/**
 * Work charged per data start for what looking at one costs (a header check, three layer sniffs),
 * so a file that is nothing but `stream` keywords stops at the work cap rather than after all of
 * them: about 800,000 in a 20 MB file. Across 2,225 real PDFs no file had more than 379.
 */
const START_WORK = 128;
const READERS: readonly LayerReader[] = ["poppler", "pdfjs"];

type MeterRefusal = "decompression_bomb" | "scan_truncated";

/**
 * Why a text layer is decoded: a name hints at it, its bytes have its shape, they decode to a zlib
 * header, or (ASCII85 in decoded bytes) they are its alphabet to their end with no `~>`.
 */
type LayerCause = "hinted" | "shaped" | "sniffed" | "unmarked";
/** `LayerCause` by its code in `at`, three bits per `TEXT_LAYERS` index; 2 and up are what the bytes look like. */
const LAYER_CAUSES: readonly (LayerCause | null)[] = [null, "hinted", "shaped", "sniffed", "unmarked"];
const CAUSE_BITS = 3;
const RUN_LENGTH = TEXT_LAYERS.indexOf("RunLengthDecode");
/** The RunLength count of a hint (`hintCount`). */
const RUN_LENGTH_HINTS = 0xf << (HINT_BITS * RUN_LENGTH);
/** ASCII85 digits that make decoded bytes, read to their end, an unmarked ASCII85 layer. */
const UNMARKED_RUN = 32;
/** How much of an unmarked ASCII85 layer is decoded to see whether it leads anywhere. */
const UNMARKED_PREFIX = 4096;
const ASCII85 = TEXT_LAYERS.indexOf("ASCII85Decode");
/** `StreamMeter.shape`'s answers. */
const SHAPED = 1;
const UNMARKED = 2;

/** The last shape scan of the file's own bytes for one layer: from `from`, the run ended at `end`. */
interface ShapeRun {
  from: number;
  end: number;
  shaped: boolean;
}

/**
 * Capture's metering backstop (plan §7.2 step 2): zlib data a real reader (poppler, pdf.js) may
 * inflate, found from the bytes rather than from the dictionaries. Every filter spelling and
 * dictionary layout a reader parses differently from `parseFilterChain` (abbreviations, escapes,
 * `/F`, a later or a referenced `/Filter`, keys past an early `>>`, a wrong `/Length`, an object
 * `scanObjects` splits elsewhere) still leaves the stream's data where the readers start it: after a
 * `stream` keyword (`streamDataStarts`). There, whatever the dictionary says, this meters
 *
 * - a zlib stream (`zlibDataStart`), inflated as poppler inflates it (`inflateLenient`) to its end,
 *   however far into the file: `endstream` bytes inside its data do not stop it, because a reader
 *   whose `/Length` (an indirect one too) reaches past them does not stop there either;
 * - an ASCIIHex, ASCII85 or RunLength layer, decoded the way each reader decodes it (`decodeTextLayer`)
 *   up to the next `endstream`, when a name in the 4 KB before the keyword hints at it (and a
 *   dictionary could end just before the keyword, `streamDataStarts`), when its bytes have its shape
 *   (`textLayerShape`: ASCIIHex with no `>` too), or when its first decoded bytes are a zlib header;
 *   and decoded again to the end of the file when it was cut short there and a zlib stream in it
 *   runs on past;
 * - and then the same again in what those decoded to (`[/FlateDecode /FlateDecode]`, `[/AHx /AHx
 *   /Fl]`), where ASCII85 with no `~>` that runs to the end of the decoded bytes is decoded too
 *   when it expands or what it decodes to leads somewhere (`leads`), up to `MAX_LAYERS` decodings
 *   deep; past that, data that still has a zlib header, a text layer's shape or a zlib header under
 *   one, or a RunLength name left for it, is refused (`scan_truncated`). An ASCIIHex or ASCII85
 *   name hints only at the stored bytes; deeper, those layers are found by their shape or their
 *   head, so a legitimate stream's decoded content is not decoded again and charged. RunLength has
 *   no shape, so its names hint at whatever depth a reader applies it (`[/Fl /RL]` names it for
 *   what the zlib stream inflates to), each one used once along one line of decodings.
 *
 * Every byte any of them puts out, a failed decode's included, is charged to the one capture budget
 * the strict per-object metering also draws on; past it the upload is a decompression bomb. A data
 * start the strict metering already inflated is not metered again. A sniff that finds no zlib
 * stream, or a zlib stream that goes bad, is no refusal and leaves no note: that is what an image
 * whose bytes happen to start like a zlib header looks like.
 *
 * Bounded on any input: the keyword pass is linear; each data start costs `START_WORK`; a shape scan
 * of the file's own bytes is not repeated for a data start inside a run it already scanned;
 * inflates and layer decodes are each capped at `MAX_STREAMS_INSPECTED`, their output by the budget;
 * and everything they read, at any depth, with `inflateLenient`'s weights for blocks, code tables and
 * long codes, is capped at `WORK_PER_FILE_BYTE` times the file's size plus `WORK_PER_BUDGET_BYTE`
 * times the budget, checked inside an inflate as it goes. Past a cap the upload is refused as
 * `scan_truncated`, never passed unread.
 *
 * What it does not meter:
 *
 * - a RunLength layer that neither a name nor its head gives away (RunLength has no shape): one
 *   stored over anything but a zlib stream, with no name for it in the 4 KB before the keyword of a
 *   dictionary that ends there, such as `[/RL /RL /Fl]` with its names pushed out of that window;
 * - filters with no zlib stream in them: LZWDecode (named in the notes, `unsupportedFilterNote`),
 *   and the image codecs;
 * - inline images in a content stream (`BI ... ID ... EI`), which have no `stream` keyword: an
 *   inline image's zlib data, in an unfiltered content stream or in an inflated one, is not inflated.
 *
 * It errs the other way too: it meters what a reader would not inflate, and more metering is the
 * safe side, but it costs budget and work. The streams of a PDF attached unfiltered as an embedded
 * file, whose data is itself a PDF, are metered, so a document whose attachments are large may be
 * refused. And each data start is metered on its own: where many `stream` words sit in one
 * uncompressed text and the lines after them happen to read as zlib or layer data (a line opening
 * `(4`, `(S` or `(r` is a zlib header), their decodes overlap and each is charged, so thousands of
 * such words in one content stream (about 10,000 in a 200 KB one) refuse it.
 */
class StreamMeter {
  private inflates = 0;
  private decodes = 0;
  private work = 0;
  private readonly workLimit: number;
  /** Per text layer, the last shape scan of the file's own bytes (`at`, depth 0). */
  private readonly runs: (ShapeRun | null)[] = TEXT_LAYERS.map(() => null);

  constructor(
    public budget: number,
    private readonly file: Uint8Array,
  ) {
    this.workLimit = WORK_PER_FILE_BYTE * file.length + WORK_PER_BUDGET_BYTE * Math.max(budget, 0) + WORK_SLACK;
  }

  /** Charges `count` decoded bytes; a refusal once the budget is spent. */
  charge(count: number): MeterRefusal | null {
    this.budget -= count;
    return this.budget <= 0 ? "decompression_bomb" : null;
  }

  /** Meters every reader's data start in the file but those in `metered`. */
  meterFile(metered: ReadonlySet<number>): MeterRefusal | null {
    let refused: MeterRefusal | null = null;
    let cut = -1;
    streamDataStarts(this.file, (at, hints) => {
      if (metered.has(at)) return true;
      if (this.spend(START_WORK)) {
        refused = "scan_truncated";
        return false;
      }
      if (cut < at) {
        cut = indexOfAscii(this.file, "endstream", at);
        if (cut < 0) cut = this.file.length;
      }
      refused = this.at(this.file, at, cut, hints, 0);
      return refused === null;
    });
    return refused;
  }

  /**
   * Meters what a reader may decode from `data` at `at`, `depth` decodings deep (0: the file's own
   * bytes), where the stream's data ends at `cut`: a zlib stream there, and each text layer `hints`
   * names, whose shape the bytes have, whose first decoded bytes are a zlib header, or (ASCII85 in
   * decoded bytes) that runs to their end with no `~>` and leads somewhere (`unmarkedLeads`).
   */
  at(data: Uint8Array, at: number, cut: number, hints: number, depth: number): MeterRefusal | null {
    if (at >= data.length) return null;
    const start = zlibDataStart(data, at);
    // Each layer's cause, its `LAYER_CAUSES` code, `CAUSE_BITS` bits per `TEXT_LAYERS` index (0: none).
    let causes = 0;
    let looks = false;
    for (let k = 0; k < TEXT_LAYERS.length; k += 1) {
      const layer = TEXT_LAYERS[k] as TextLayer;
      let cause = hintCount(hints, k) > 0 ? 1 : 0;
      if (!cause) {
        const shape = this.shape(data, at, cut, k, depth);
        if (shape < 0) return "scan_truncated";
        if (shape === SHAPED) cause = 2;
        else if (textLayerSniffsZlib(data, at, layer)) cause = 3;
        else if (shape === UNMARKED) cause = 4;
        if (cause === 2 || cause === 3) looks = true;
        else if (cause === 4 && depth >= MAX_LAYERS) {
          const leads = this.unmarkedLeads(data, at, hints);
          if (leads === null) return "scan_truncated";
          looks ||= leads;
        }
      }
      causes |= cause << (CAUSE_BITS * k);
    }
    // One decoding more than the cap allows: refused if the bytes still look like one more, or a
    // RunLength name is left for them (the only names carried this deep, `inflate`).
    if (depth >= MAX_LAYERS) return start >= 0 || looks || hints !== 0 ? "scan_truncated" : null;
    // What this decodes to keeps only the RunLength names: ASCIIHex and ASCII85 are found deeper by
    // their shape, RunLength by nothing else.
    const refused = start >= 0 ? this.inflate(data, start, hints & RUN_LENGTH_HINTS, depth) : null;
    if (refused) return refused;
    for (let k = 0; k < TEXT_LAYERS.length; k += 1) {
      const cause = LAYER_CAUSES[(causes >> (CAUSE_BITS * k)) & 7];
      if (!cause) continue;
      // A name used here is used up for what this decodes to.
      const rest = (hintCount(hints, k) > 0 ? hints - (1 << (HINT_BITS * k)) : hints) & RUN_LENGTH_HINTS;
      const layered = this.layer(data, at, cut, TEXT_LAYERS[k] as TextLayer, cause, rest, depth);
      if (layered) return layered;
    }
    return null;
  }

  /**
   * Whether `data` at `at` has text layer `k`'s shape (`textLayerShape`): `SHAPED`, `UNMARKED` (in
   * decoded bytes, ASCII85's alphabet to their end with no `~>`), 0 for neither, -1 once the work
   * is spent. In the file's own bytes, a data start inside the run the last scan read takes that
   * scan's answer: a run ends where it ends wherever it is entered, and `cut` (the next `endstream`)
   * is the same for both, so a run holding many `stream` keywords is read once, not once per keyword.
   */
  private shape(data: Uint8Array, at: number, cut: number, k: number, depth: number): number {
    const run = depth === 0 ? this.runs[k] : null;
    if (run && at >= run.from && at < run.end) return run.shaped ? SHAPED : 0;
    const shape = textLayerShape(data, at, cut, TEXT_LAYERS[k] as TextLayer);
    if (this.spend(shape.scanned)) return -1;
    if (depth === 0 && shape.scanned > 0) this.runs[k] = { from: at, end: at + shape.scanned, shaped: shape.shaped };
    if (shape.shaped) return SHAPED;
    // A decoded buffer ends where the layer that made it ended, so an ASCII85 layer read to there
    // with no `~>` is where a reader stops it too (`textLayerShape` asks for `~>` in the file). One
    // that expands (`z`) is decoded as a shaped one is; the rest only if they lead somewhere.
    const unmarked = depth > 0 && k === ASCII85 && shape.digits >= UNMARKED_RUN && at + shape.scanned === data.length;
    return unmarked ? (shape.expands ? SHAPED : UNMARKED) : 0;
  }

  /**
   * Whether an unmarked ASCII85 layer at `at` leads anywhere (`leads`), by what the first
   * `UNMARKED_PREFIX` bytes of it decode to, each reader's way; null once the work is spent.
   */
  private unmarkedLeads(data: Uint8Array, at: number, hints: number): boolean | null {
    for (const reader of READERS) {
      const prefix = decodeTextLayer(data.subarray(0, Math.min(data.length, at + UNMARKED_PREFIX)), at, "ASCII85Decode", reader, UNMARKED_PREFIX);
      if (this.spend(prefix.consumed)) return null;
      const leads = this.leads(prefix.data, hints);
      if (leads !== false || !prefix.diverged) return leads;
    }
    return false;
  }

  /**
   * Whether decoded bytes lead a reader anywhere a bomb could be: a zlib header, a text layer's shape
   * or one unmarked, a zlib header under a layer, or a RunLength name still unused. What an unmarked
   * ASCII85 layer decodes to is kept only when it does (or when it expanded, `z` making four bytes of
   * one): ordinary content in ASCII85's alphabet decodes to noise, which leads nowhere.
   */
  private leads(bytes: Uint8Array, hints: number): boolean | null {
    if (bytes.length < 2) return false;
    if (hintCount(hints, RUN_LENGTH) > 0 || zlibDataStart(bytes, 0) >= 0) return true;
    for (let k = 0; k < TEXT_LAYERS.length; k += 1) {
      if (textLayerSniffsZlib(bytes, 0, TEXT_LAYERS[k] as TextLayer)) return true;
      const shape = this.shape(bytes, 0, bytes.length, k, 1);
      if (shape < 0) return null;
      if (shape > 0) return true;
    }
    return false;
  }

  /** Counts `count` units of work; true once that passes `workLimit`. */
  private spend(count: number): boolean {
    this.work += count;
    return this.work > this.workLimit;
  }

  private inflate(data: Uint8Array, start: number, hints: number, depth: number): MeterRefusal | null {
    if (++this.inflates > MAX_STREAMS_INSPECTED) return "scan_truncated";
    const inflated = inflateLenient(data, start, this.budget, this.workLimit - this.work);
    if (this.spend(inflated.work) || inflated.end === "work") return "scan_truncated";
    if (inflated.end === "over") return "decompression_bomb";
    return this.charge(inflated.data.length) ?? this.at(inflated.data, 0, inflated.data.length, hints, depth + 1);
  }

  /**
   * One text layer at `at`, decoded as poppler does and, where the bytes had a spot the readers
   * disagree on, as pdf.js does too. A layer found only by its first bytes (`sniffed`) is decoded
   * `SNIFFED_LAYER_BYTES` at a time, so an image whose bytes happen to read as one never costs its
   * whole size (RunLength turns two bytes into 128). A decode cut short, by that
   * cap or at `cut` before its end-of-data marker, is decoded again whole and to the end of the file
   * when a zlib stream in it runs on past the cut: `endstream` bytes in a layer's text do not stop a
   * reader whose `/Length` reaches past them.
   */
  private layer(data: Uint8Array, at: number, cut: number, layer: TextLayer, cause: LayerCause, hints: number, depth: number): MeterRefusal | null {
    if (cause === "unmarked") {
      const leads = this.unmarkedLeads(data, at, hints);
      if (leads === null) return "scan_truncated";
      if (!leads) return null;
    }
    for (const reader of READERS) {
      if (++this.decodes > MAX_STREAMS_INSPECTED) return "scan_truncated";
      const limit = cause === "sniffed" ? Math.min(this.budget, SNIFFED_LAYER_BYTES) : this.budget;
      let decoded = decodeTextLayer(data.subarray(0, cut), at, layer, reader, limit);
      if (this.spend(decoded.consumed)) return "scan_truncated";
      const cutShort = (decoded.over && limit < this.budget) || (!decoded.ended && cut < data.length);
      const start = cutShort ? zlibDataStart(decoded.data, 0) : -1;
      if (start >= 0) {
        if (++this.inflates > MAX_STREAMS_INSPECTED) return "scan_truncated";
        const trial = inflateLenient(decoded.data, start, this.budget, this.workLimit - this.work);
        if (this.spend(trial.work) || trial.end === "work") return "scan_truncated";
        if (trial.end === "over") return "decompression_bomb";
        if (trial.end === "truncated") {
          decoded = decodeTextLayer(data, at, layer, reader, this.budget);
          if (this.spend(decoded.consumed)) return "scan_truncated";
        }
      }
      const refused = this.charge(decoded.data.length) ?? this.at(decoded.data, 0, decoded.data.length, hints, depth + 1);
      if (refused || !decoded.diverged) return refused;
    }
    return null;
  }
}

export async function verifyCapturedObject(input: VerifyObjectInput): Promise<VerifyObjectResult> {
  if (input.read.status === "missing") return refusal("retryable", "object_missing");
  if (input.read.status === "oversize") {
    return refusal("failed", "size_exceeded", { sizeBytes: input.read.sizeBytes });
  }

  const bytes = input.read.bytes;
  if (bytes.length === 0) return refusal("failed", "empty_object");
  if (bytes.length > input.maxBytes) return refusal("failed", "size_exceeded", { sizeBytes: bytes.length });

  const guess = sniffSignature(bytes);
  if (guess.family === "portable_executable") {
    return refusal("quarantined", "signature_mismatch", { sizeBytes: bytes.length });
  }

  // The digest is computed over exactly the bytes that were read, and the stored value is this one.
  const sha256 = input.hash ?? defaultSha256;
  const contentSha256 = await sha256(bytes);
  if (contentSha256 !== input.expectedSha256.toLowerCase()) {
    return refusal("failed", "hash_mismatch", {
      sizeBytes: bytes.length,
      mediaType: guess.mediaType,
    });
  }

  // T-212: images and OOXML are capturable. Routing (not capture) sends images to the box (#135).
  if (guess.family === "image") {
    return {
      ok: true,
      outcome: "verified",
      reason: null,
      sizeBytes: bytes.length,
      mediaType: guess.mediaType,
      contentSha256,
      notes: [],
    };
  }

  if (guess.family === "zip") {
    const ooxml = await resolveOoxmlMediaType(bytes, input.limits?.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES);
    if (!ooxml.ok) {
      const reason: UploadFailureReason = ooxml.reason === "bomb" ? "decompression_bomb" : "unsupported_type";
      return refusal("quarantined", reason, { sizeBytes: bytes.length, mediaType: guess.mediaType, notes: ooxml.notes });
    }
    return {
      ok: true,
      outcome: "verified",
      reason: null,
      sizeBytes: bytes.length,
      mediaType: ooxml.mediaType,
      contentSha256,
      notes: ooxml.notes,
    };
  }

  if (guess.family !== "pdf") {
    return refusal("quarantined", "unsupported_type", { sizeBytes: bytes.length, mediaType: guess.mediaType });
  }

  if (!hasPdfEof(bytes)) {
    return refusal("quarantined", "malformed_pdf", { sizeBytes: bytes.length, mediaType: guess.mediaType });
  }

  const features = detectPdfFeatures(bytes);
  const notes = featureNotes(features);
  if (features.has("encrypted")) {
    // A password-protected or crypt-filtered PDF cannot be read without a secret, and decrypting it
    // here would put a credential inside the capture path. Quarantine it instead (plan §7.2 step 2).
    return refusal("quarantined", "encrypted_pdf", { sizeBytes: bytes.length, mediaType: guess.mediaType, notes });
  }

  // Decompression budget across every stream this code can inflate — FlateDecode spelled as a name
  // or as an array, and any chain whose outermost filter is FlateDecode (plan §7.2 step 2) — and
  // across the zlib data the backstop finds behind any `stream` keyword, directly or under text
  // layers (`StreamMeter`, which also lists what it does not meter). This is also what makes the
  // extraction stage cheap to bound later: everything the extractor could ever expand is already
  // known to fit, and everything it cannot expand is named in `notes`.
  //
  // Two limits, deliberately: the byte budget bounds *decompressed volume*, the object and decode
  // caps bound *parsing time* on a Worker. 64 MB spread over 100,000 tiny streams is still unbounded
  // CPU, so scanning is capped separately — and hitting the cap is a refusal, never a partial pass.
  const meter = new StreamMeter(input.limits?.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES, bytes);
  const quarantine = (reason: UploadFailureReason) =>
    refusal("quarantined", reason, { sizeBytes: bytes.length, mediaType: guess.mediaType, notes });
  const scan = scanObjects(bytes, MAX_STREAMS_INSPECTED);
  if (scan.truncated) return quarantine("scan_truncated");
  /** Where the data of each stream inflated below starts, so the backstop does not meter it again. */
  const metered = new Set<number>();
  for (const span of scan.spans) {
    // Cut at the span, as the extractor does: readStream's `stream` and `endstream` searches stay
    // inside this object, or every stream-less object ahead of padding searched on to the end of file.
    const stream = readStream(bytes.subarray(0, span.bodyEnd), span);
    if (!stream) continue;
    const chain = stream.filters;
    if (chain.length === 0) continue; // no `/Filter` entry: stored as written, nothing to inflate
    if (hasFlateOutermost(chain)) {
      // The first name in a `/Filter` array is the outermost filter, i.e. the one applied *first*
      // when decoding (ISO 32000-1 §7.4, Table 6). So `/FlateDecode` and `[/FlateDecode
      // /ASCII85Decode]` both store zlib bytes, and this first hop is metered either way: the
      // expansion is real even where the rest of the chain is never decoded. An array-spelled
      // FlateDecode stream used to be skipped here, which is how a ZIP bomb walked past the budget.
      const inflated = await inflateStream(stream, meter.budget);
      if (!inflated.ok) return quarantine(inflated.reason === "budget" ? "decompression_bomb" : "malformed_pdf");
      metered.add(stream.data.byteOffset - bytes.byteOffset);
      // What it inflated to is metered as any data is (`[/FlateDecode /FlateDecode]` is a bomb in its
      // second hop), the rest of the chain's text layers hinted.
      const refused =
        meter.charge(inflated.data.byteLength) ?? meter.at(inflated.data, 0, inflated.data.byteLength, layerHints(chain.slice(1)), 1);
      if (refused) return quarantine(refused);
      if (!isFlateOnlyChain(chain)) notes.push(unsupportedFilterNote(chain));
      continue;
    }
    // A chain whose outermost filter is not FlateDecode (and a `/Filter` value that could not be
    // read) is never inflated by the extractor, and its decompressed volume cannot be measured here
    // past what the backstop below finds in its bytes (LZWDecode, for one). It does not escape
    // silently: the note names what was left unmeasured, and it is the same note the extractor emits
    // when it refuses the same stream, so nothing in this pipeline ever expands those bytes.
    // Refusing the upload instead would quarantine ordinary PDFs — some real writers emit `/Filter
    // [/ASCII85Decode /FlateDecode]` — on a document-support-policy call this packet does not own,
    // and the object's own size is already bounded by `maxBytes`. If the supervisor decides such
    // documents are unacceptable, this branch is the seam: a note becomes a refusal and one reason
    // code is added.
    notes.push(unsupportedFilterNote(chain));
  }
  // Then every stream a reader could find, however its filter is spelled (`StreamMeter`).
  const refused = meter.meterFile(metered);
  if (refused) return quarantine(refused);

  return {
    ok: true,
    outcome: "verified",
    reason: null,
    sizeBytes: bytes.length,
    mediaType: guess.mediaType,
    contentSha256,
    notes,
  };
}
