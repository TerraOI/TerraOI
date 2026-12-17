import type { ObjectReadResult } from "./object-store";
import { entryText, readZipEntries } from "./ooxml-zip";
import {
  candidateChains,
  decodeTextLayer,
  detectPdfFeatures,
  featureNotes,
  hasFlateOutermost,
  hasPdfEof,
  indexOfAscii,
  inflateLenient,
  inflateStream,
  isFlateOnlyChain,
  looksLikePdf,
  MAX_CANDIDATE_CHAINS,
  mayHoldStoredBlock,
  readStream,
  scanObjects,
  streamDataStarts,
  unsupportedFilterNote,
  zlibDataStart,
  type LayerReader,
  type MeteredFilter,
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
 * `StreamMeter`'s work cap, per file byte and budget byte, plus slack: input read, what a text layer
 * puts out for the next and what an inflate puts out, `inflateLenient`'s blocks, code lengths and
 * tables, and zlib's inflate where `inflateLenient` reads the same bytes again. The inflates' outputs
 * together fit the budget, so they take one of its units, and a file of large outputs that
 * `inflateLenient` reads again (where a stored block may be) and a chain reads too keeps the room it
 * had. Measured (Node 26, an M-series laptop), a unit costs at most about 3 ns: 2.2 to 3 for
 * `inflateLenient`'s literals and 3-byte matches (the most: 1-bit literal codes, up to 3.4 in a cold
 * run) and ASCIIHex's head rounds; 0.9 to 1.4 for dynamic headers of any shape (1-bit code-length
 * codes, 8-bit tables, repeat codes), 0.2 to 1.4 for empty and stored blocks, long matches and long
 * codes. So the cap on 20 MiB at the default budget (about 143 million) is at most about 430 ms of
 * it, with the stored-block searches beside it.
 */
const WORK_PER_FILE_BYTE = 2;
const WORK_PER_BUDGET_BYTE = 1.5;
const WORK_SLACK = 1024 * 1024;
/**
 * What zlib's inflate at a strict start is charged, per byte it read, before `inflateLenient` runs on
 * the same bytes (only where it does), so that the two together stay under the cap: zlib's time on
 * ordinary deflate data, about 6 ns a byte read with what it puts out, at the unit's 3 ns. Measured
 * (`DecompressionStream`): 0.6 ns a byte for stored blocks, 3 to 6 on ordinary data, 15 on dynamic
 * headers of 1-bit code-length codes (300 ms on 20 MB, which this charge and their own weight in
 * `inflateLenient` keep with it under 500 ms), and up to 57 on short dynamic headers with tables of
 * 8-bit codes: 1.25 s on 20 MB in zlib's inflate alone, as it always has been (no charge here can
 * take back time already spent; `inflateLenient` adds about 100 ms to it). Higher, the large strict
 * streams of real files (20 MB in, 60 MB out, which `inflateLenient` reads in step) would pass the
 * cap. So a weight a byte does not cover a stream that leads with what `inflateLenient` is slowest on
 * (1-bit literals, to the budget) and ends in what zlib is slowest on: measured about 230 ms past
 * zlib's own time. Only metering zlib's inflate itself would.
 */
const ZLIB_WORK_PER_STORED_BYTE = 2;
/**
 * The longest prefix of a text layer `StreamMeter.head` decodes to reach a FlateDecode's two header
 * bytes; past it, `scan_truncated`. A writer's layers reach them within a few bytes, and a round
 * holds its prefix: this keeps one at 16 MiB however much work is left.
 */
const MAX_TEXT_PREFIX = 16 * 1024 * 1024;
/** `mayHoldStoredBlock`'s searches across a file, in bytes per budget byte: one search of a whole budget's output, about 30 ms. */
const STORED_SCAN_PER_BUDGET_BYTE = 4;
const READERS: readonly LayerReader[] = ["poppler", "pdfjs"];

type MeterRefusal = "decompression_bomb" | "scan_truncated";

/**
 * What a lenient reader (poppler, pdf.js) may inflate beyond the strict metering (plan §7.2 step 2),
 * under the same budget, decided by the bytes alone: nothing here pairs a dictionary with a `stream`
 * keyword, because readers resync across objects differently from any scanner.
 *
 * - **Every zlib start**: at the line after every `stream` keyword token, wherever it sits
 *   (`streamDataStarts`), data opening with a zlib header (`zlibDataStart`) is inflated as xpdf's
 *   decoder does (`inflateLenient`).
 * - **Every strict FlateDecode start too** (`meterStrict`): zlib's inflate there decides
 *   `malformed_pdf`, as it always has, but a reader inflates the same bytes its own way, and on data
 *   zlib accepts the two differ only at a stored block xpdf reads one or two bytes late (after a
 *   dynamic block), which can hide another, bigger stream in its payload. So where zlib's reading
 *   may hold a stored block (`mayHoldStoredBlock`, a necessary condition, cheap on real files),
 *   `inflateLenient` runs too, in step with zlib's output: it holds nothing while the two agree, and
 *   where they part its whole output is held and charged as well.
 * - **Every candidate chain at every data start**: each chain of a FlateDecode and more that an array
 *   anywhere in the file spells (`candidateChains`: `[/AHx /Fl]`, `[/Fl /Fl]`, `[8 0 R /Fl]` with
 *   `8 0 obj /A85`) is tried at each data start. Its text layers are decoded only as far as the first
 *   FlateDecode's two header bytes (`decodeTextLayer`, growing the prefix as needed), each reader's way
 *   where they differ; only a zlib header there decodes the whole chain. A chain after a FlateDecode
 *   continues from that start's inflate (a strict start's: from zlib's output and, where it differs,
 *   from xpdf's too).
 *
 * Every inflate's output is charged, a failed one's too, and a text layer's growth over what it read
 * (ASCII85's `z`, RunLength's runs: the bytes it read were charged already, as the file or an
 * inflate's output); past the budget, `decompression_bomb`. Inflates (but a strict start's, which
 * `scanObjects` bounds) are capped at `MAX_STREAMS_INSPECTED`, tries at `MAX_CANDIDATE_CHAINS` per
 * that, and work (bytes read, what a text layer or an inflate puts out, `inflateLenient`'s tables) at
 * `WORK_PER_FILE_BYTE` times the file plus `WORK_PER_BUDGET_BYTE` times the budget; past a cap, or
 * past `candidateChains`' own, `scan_truncated`, never a pass. Each text-layer decode and each
 * `inflateLenient` is bounded by the work left before it runs, so none decodes more than the cap, and
 * none holds more than that and the budget (a chain's last text layer, only a part). Where
 * `inflateLenient` runs at a strict start, zlib's inflate of the same bytes is work too, charged
 * before it (`ZLIB_WORK_PER_STORED_BYTE`). Outside the work cap, bounded by the budget alone: zlib's
 * inflate at the other strict starts (its outputs together fit the budget, as they always have) and
 * `mayHoldStoredBlock`'s searches of them (at most `STORED_SCAN_PER_BUDGET_BYTE` times the budget
 * across a file; past that it says a stored block may be there, and the inflates it then lets run
 * are work).
 *
 * The residual, by design: a chain whose array or names a reader reads only from an object stream
 * (§7.5.7) or decrypts, so they are not in the file's bytes; text layers over a zlib stream that no
 * name says are there; layers with no FlateDecode; LZW (noted), image codecs and inline images. The
 * extractor decodes none of these (it routes them, `parseFilterChain`); only a third-party reader on
 * the isolated box could (plan §7). Capture does not claim to catch every bomb a reader could expand.
 *
 * It errs the safe way, so it has known false positives: data at a data start, as stored, after a
 * text layer or after an inflate a candidate chain applies, that opens with a zlib header readers
 * accept and inflates past the budget is refused as a bomb, though no reading of its own dictionary
 * inflates it: any `stream` keyword may be the one a hostile xref pairs with a filter, and any chain
 * in the file may be the one a reader applies. Measured: solid uncompressed RGB images in about 2,000
 * of the 16.7 million colours (#18950A among them: 0x18 0x95 is a valid header) inflate more than 3.2
 * times, up to 86, so from about 750 KB of pixels the default budget is spent; a few 16-bit grey
 * levels (56/234: 40 times); unwrapped ASCIIHex text of some #80xxxx colours (`80` is a valid header;
 * #80BEF2: 78 times); and the same pixels Flate-compressed with a `[/Fl /Fl]` array anywhere in the
 * file. A strict stream that zlib and xpdf inflate differently is charged both outputs. And each chain
 * that decodes on after a FlateDecode (but for a last ASCIIHex layer) reads every inflate's output
 * again, as work: two of them (`[/Fl /A85]` and `[/Fl /RL]`) over about 50 MB inflated pass the work
 * cap, `scan_truncated`.
 */
class StreamMeter {
  /** Data starts the strict metering inflated: their chains were tried from its outputs. */
  readonly inflated = new Set<number>();
  private attempts = 0;
  private tries = 0;
  private work = 0;
  private readonly workLimit: number;
  /** What `mayHoldStoredBlock` may still search, in bytes, across the file. */
  private readonly storedScan: { left: number };

  constructor(
    public budget: number,
    private readonly file: Uint8Array,
    private readonly chains: readonly MeteredFilter[][],
  ) {
    this.workLimit = WORK_PER_FILE_BYTE * file.length + WORK_PER_BUDGET_BYTE * Math.max(budget, 0) + WORK_SLACK;
    this.storedScan = { left: STORED_SCAN_PER_BUDGET_BYTE * Math.max(budget, 0) };
  }

  /** Charges `count` decoded bytes; a refusal once the budget is spent. */
  charge(count: number): MeterRefusal | null {
    this.budget -= count;
    return this.budget <= 0 ? "decompression_bomb" : null;
  }

  /**
   * Meters a strict start `at`, whose stored bytes `stored` zlib inflated to `inflated` (that inflate
   * decides `malformed_pdf`, as it always has): it is charged; where zlib's reading may hold a stored
   * block (`mayHoldStoredBlock`), zlib's inflate is charged as work and `inflateLenient` from the same
   * header runs in step with it, as work, and where it parts from `inflated` its output is held and
   * charged too; then every candidate chain, a FlateDecode-first one from each output.
   */
  meterStrict(at: number, stored: Uint8Array, inflated: Uint8Array): MeterRefusal | null {
    this.inflated.add(at);
    const refused = this.charge(inflated.length);
    if (refused) return refused;
    const flates = [inflated];
    const start = zlibDataStart(this.file, at);
    if (start >= 0 && mayHoldStoredBlock(stored, inflated, this.storedScan)) {
      // zlib's inflate of the same bytes ran outside the work cap; charged now, so that it and this
      // one together stay under it (`ZLIB_WORK_PER_STORED_BYTE`).
      if (this.spend(ZLIB_WORK_PER_STORED_BYTE * stored.length)) return "scan_truncated";
      // Not an attempt: one per strict start at most, so `scanObjects`' cap bounds these.
      const lenient = inflateLenient(this.file, start, Math.max(this.budget, 0), this.workLimit - this.work, inflated);
      if (this.spend(lenient.work) || lenient.end === "work") return "scan_truncated";
      if (lenient.end === "over") return "decompression_bomb";
      if (lenient.diverged) {
        const over = this.charge(lenient.data.length);
        if (over) return over;
      }
      // Ended early in step, it is the start of zlib's output, held already, and still a reading of
      // its own: a text layer's last part group decodes otherwise at a part's end. Equal, nothing new.
      if (lenient.data.length !== inflated.length || lenient.diverged) flates.push(lenient.data);
    }
    return this.meterStart(at, flates);
  }

  /**
   * Meters the data start `at`: every candidate chain, a FlateDecode-first one from `flates` (a strict
   * start's inflates, charged) or else from the zlib stream there, inflated as a reader does.
   */
  meterStart(at: number, flates?: readonly Uint8Array[]): MeterRefusal | null {
    let outputs = flates ?? [];
    const start = flates ? -1 : zlibDataStart(this.file, at);
    if (start >= 0) {
      const lenient = this.inflate(this.file, start);
      if (lenient.refused) return lenient.refused;
      outputs = [lenient.data];
    }
    for (const chain of this.chains) {
      if (++this.tries > MAX_CANDIDATE_CHAINS * MAX_STREAMS_INSPECTED) return "scan_truncated";
      if (chain[0] !== "FlateDecode") {
        const refused = this.meterChain(chain, this.file, at);
        if (refused) return refused;
        continue;
      }
      for (const output of outputs) {
        const refused = this.meterChain(chain.slice(1), output, 0);
        if (refused) return refused;
      }
    }
    return null;
  }

  /** Decodes `chain` from `at` in `input` whole where it reaches a zlib header (`head`), each reader's way where they differ. */
  private meterChain(chain: readonly MeteredFilter[], input: Uint8Array, at: number): MeterRefusal | null {
    for (const reader of READERS) {
      const head = this.head(chain, input, at, reader);
      if (!head) return "scan_truncated";
      let { diverged } = head;
      if (head.zlib) {
        // Not an attempt unless it inflates (`inflate` counts that): a try walks at most twice, and
        // what a walk reads is work, so a FlateDecode-first chain over every strict stream of a
        // valid file is not refused for their number.
        const walked = this.walk(chain, input, at, reader);
        if (walked.refused) return walked.refused;
        diverged ||= walked.diverged;
      }
      if (!diverged) return null;
    }
    return null;
  }

  /**
   * Whether `chain`'s text layers before its first FlateDecode decode to a zlib header from `at`,
   * decoding only a prefix of each (four times longer each time a layer's cut is too short, unless a
   * layer after the cut ended at its end-of-data marker, which more input does not move), true with
   * no FlateDecode; null past the work cap. Work is what a layer reads and what it puts out for the
   * next, and each decode is bounded by the work left before it runs; a prefix longer than that, or
   * than `MAX_TEXT_PREFIX`, is refused before it is decoded, so no round decodes more than the cap or
   * holds more than 16 MiB a layer.
   */
  private head(chain: readonly MeteredFilter[], input: Uint8Array, at: number, reader: LayerReader): { zlib: boolean; diverged: boolean } | null {
    const flate = chain.indexOf("FlateDecode");
    if (flate < 0) return { zlib: true, diverged: false };
    for (let size = 64; ; size *= 4) {
      if (size > this.workLimit - this.work || size > MAX_TEXT_PREFIX) return null;
      let data = input;
      let from = at;
      let cut = false;
      let ended = false;
      let diverged = false;
      for (let k = 0; k < flate; k += 1) {
        const last = k === flate - 1;
        const limit = last ? 2 : size;
        const left = this.workLimit - this.work;
        const decoded = decodeTextLayer(data, from, chain[k] as TextLayer, reader, Math.min(limit, left), !cut, left + 1);
        if (this.spend(decoded.consumed + (last ? 0 : decoded.data.length))) return null;
        diverged ||= decoded.diverged;
        if (!last) cut ||= decoded.data.length > limit;
        if (k > 0) ended ||= decoded.consumed < data.length - from && decoded.data.length <= limit;
        data = decoded.data;
        from = 0;
      }
      if (data.length - from >= 2 || !cut || ended) return { zlib: zlibDataStart(data, from) >= 0, diverged };
    }
  }

  /** `chain` from `at` in `input` as `reader` decodes it, whole, and whether a text layer reads differently to the other. */
  private walk(chain: readonly MeteredFilter[], input: Uint8Array, at: number, reader: LayerReader): { refused: MeterRefusal | null; diverged: boolean } {
    let data = input;
    let from = at;
    let diverged = false;
    for (const [k, filter] of chain.entries()) {
      if (filter === "FlateDecode") {
        const start = zlibDataStart(data, from);
        if (start < 0) break; // no reader inflates it
        const inflated = this.inflate(data, start);
        if (inflated.refused) return { refused: inflated.refused, diverged };
        data = inflated.data;
      } else {
        // Charged what it grows by over what it read (ASCII85's `z`, RunLength's runs): the bytes it
        // read are charged already, as the file or an inflate's output. Past `limit` it grew past the
        // budget; it reads no more than the work left, so it holds at most that and the budget, and
        // as the chain's last filter, only a part (its size is all that is charged).
        const read = Math.min(data.length - from, this.workLimit - this.work + 1);
        const decoded = decodeTextLayer(data, from, filter, reader, Math.max(this.budget, 0) + read, true, read, k < chain.length - 1);
        const refused = this.spend(decoded.consumed) ? "scan_truncated" : this.charge(Math.max(0, decoded.size - decoded.consumed));
        if (refused) return { refused, diverged };
        diverged ||= decoded.diverged;
        data = decoded.data;
      }
      from = 0;
    }
    return { refused: null, diverged };
  }

  /** Inflates the deflate data at `start` as a reader does, under the budget and the work left, and charges what it put out: an attempt. */
  private inflate(data: Uint8Array, start: number): { refused: MeterRefusal | null; data: Uint8Array } {
    if (++this.attempts > MAX_STREAMS_INSPECTED) return { refused: "scan_truncated", data };
    const inflated = inflateLenient(data, start, Math.max(this.budget, 0), this.workLimit - this.work);
    if (this.spend(inflated.work) || inflated.end === "work") return { refused: "scan_truncated", data };
    if (inflated.end === "over") return { refused: "decompression_bomb", data };
    return { refused: this.charge(inflated.data.length), data: inflated.data };
  }

  /** Counts `count` units of work; true once that passes `workLimit`. */
  private spend(count: number): boolean {
    this.work += count;
    return this.work > this.workLimit;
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
  // or as an array, and any chain whose outermost filter is FlateDecode (plan §7.2 step 2) — and what
  // a lenient reader may inflate beyond them (`StreamMeter`). This is also what makes the extraction
  // stage cheap to bound later: everything the extractor could ever expand is already known to fit,
  // and everything it cannot expand is named in `notes`.
  //
  // Two limits, deliberately: the byte budget bounds *decompressed volume*, this object cap bounds
  // *parsing time* on a Worker. 64 MB spread over 100,000 tiny streams is still unbounded CPU, so
  // scanning is capped separately — and hitting the cap is a refusal, never a partial pass.
  const quarantine = (reason: UploadFailureReason) =>
    refusal("quarantined", reason, { sizeBytes: bytes.length, mediaType: guess.mediaType, notes });
  const scan = scanObjects(bytes, MAX_STREAMS_INSPECTED);
  if (scan.truncated) return quarantine("scan_truncated");
  // Read before the strict metering, which tries them from its own inflates; refused after it.
  const chains = candidateChains(bytes);
  const meter = new StreamMeter(input.limits?.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES, bytes, chains ?? []);
  for (const span of scan.spans) {
    // Cut at the span, as the extractor does: readStream's `stream` and `endstream` searches stay
    // inside this object, or every stream-less object ahead of padding searched on to the end of file.
    const cut = bytes.subarray(0, span.bodyEnd);
    const stream = readStream(cut, span);
    // The strict metering reads the stream at the first `stream` bytes in the object and decides on
    // its strict chain, as it always has, whatever a reader's parse or `parseFilterChain` says.
    const first = indexOfAscii(cut, "stream", span.bodyStart);
    const strict = stream && span.bodyStart + stream.dict.length === first ? stream : readStream(cut, span, true);
    if (strict && hasFlateOutermost(strict.strictFilters)) {
      // The first name in a `/Filter` array is the outermost filter, i.e. the one applied *first*
      // when decoding (ISO 32000-1 §7.4, Table 6). So `/FlateDecode` and `[/FlateDecode
      // /ASCII85Decode]` both store zlib bytes, and this first hop is metered either way: the
      // expansion is real even where the rest of the chain is never decoded. An array-spelled
      // FlateDecode stream used to be skipped here, which is how a ZIP bomb walked past the budget.
      const inflated = await inflateStream(strict, meter.budget);
      if (!inflated.ok) return quarantine(inflated.reason === "budget" ? "decompression_bomb" : "malformed_pdf");
      // What a reader inflates here too, and a chain after this FlateDecode (`[/FlateDecode
      // /ASCII85Decode]`) from both outputs. The CR-kept reading holds the other: it is one byte longer.
      const refused = meter.meterStrict(strict.data.byteOffset - bytes.byteOffset, strict.dataWithCr ?? strict.data, inflated.data);
      if (refused) return quarantine(refused);
    }
    // A chain whose outermost filter is not FlateDecode (and a `/Filter` value that could not be
    // read, or that a reader may read otherwise) cannot be inflated here, so its decompressed volume
    // is measured only as far as `StreamMeter` reaches. It does not escape silently: the note names
    // what was left unmeasured, and it is the same note the extractor emits when it refuses the same
    // stream, so nothing in this pipeline ever expands those bytes. Refusing the upload instead would
    // quarantine ordinary PDFs — some real writers emit `/Filter [/ASCII85Decode /FlateDecode]` — on a
    // document-support-policy call this packet does not own, and the object's own size is already
    // bounded by `maxBytes`. If the supervisor decides such documents are unacceptable, this branch is
    // the seam: a note becomes a refusal and one reason code is added.
    if (stream && stream.filters.length > 0 && !isFlateOnlyChain(stream.filters)) notes.push(unsupportedFilterNote(stream.filters));
  }
  if (!chains) return quarantine("scan_truncated");
  // Then every other data start: its zlib stream and the candidate chains (`StreamMeter`).
  for (const at of streamDataStarts(bytes)) {
    const refused = meter.inflated.has(at) ? null : meter.meterStart(at);
    if (refused) return quarantine(refused);
  }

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
