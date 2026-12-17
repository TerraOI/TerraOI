import type { ObjectReadResult } from "./object-store";
import { entryText, readZipEntries } from "./ooxml-zip";
import {
  decodeTextLayer,
  detectPdfFeatures,
  featureNotes,
  filterReadings,
  hasFlateOutermost,
  hasPdfEof,
  indexOfAscii,
  inflateLenient,
  inflateStream,
  isFlateOnlyChain,
  looksLikePdf,
  meteredChain,
  nextLineStart,
  readStream,
  scanObjects,
  streamDataStarts,
  unsupportedFilterNote,
  zlibDataStart,
  type LayerReader,
  type MeteredFilter,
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
 * The work `StreamMeter` may do, in input bytes read plus `inflateLenient`'s weights: a multiple of
 * the file's size (its bytes are read by inflates and layer decodes) and of the budget (decoded bytes
 * are read again by the next filter of a chain), plus slack.
 */
const WORK_PER_FILE_BYTE = 2;
const WORK_PER_BUDGET_BYTE = 1;
const WORK_SLACK = 1024 * 1024;
const READERS: readonly LayerReader[] = ["poppler", "pdfjs"];

type MeterRefusal = "decompression_bomb" | "scan_truncated";
/** One pass of `StreamMeter.meterChain` (`walk`). */
interface ChainPass {
  refused: MeterRefusal | null;
  diverged: boolean;
  cutShort: boolean;
}

/**
 * Capture's metering beyond the strict per-object inflate (plan §7.2 step 2): what a lenient real
 * reader (poppler, pdf.js) may inflate where `parseFilterChain`'s strict chain does not say
 * FlateDecode. Two things, under the one capture budget the strict metering draws on too:
 *
 * - **Every zlib start** (`meterZlibStarts`). After every `stream` keyword a reader could take as a
 *   stream's start (`streamDataStarts`: in a string, in another stream's data, past an `endobj`, in an
 *   object `scanObjects` never found), data that begins with a zlib header a reader accepts
 *   (`zlibDataStart`: any window size; a preset dictionary too, which readers refuse: more metering
 *   is the safe side) is inflated as poppler inflates it (`inflateLenient`, which goes on where zlib
 *   stops: a match before the output's start, a stored block's bad NLEN) to its end, however far into
 *   the file, whatever the dictionary says or however it is spelled. A data start the strict metering
 *   already inflated is not inflated again.
 * - **Named chains** (`meterChain`). Where a stream's filter, read strictly or as a reader reads it
 *   (`filterReadings`: `/F`, `#xx` escapes, abbreviations, keys past an early `>>`, a later duplicate
 *   `/Filter`), names ASCIIHex, ASCII85 or RunLength layers or more FlateDecode hops along with a
 *   FlateDecode (`[/AHx /Fl]`, `[/Fl /Fl]`, `[/Fl /RL]`), the named filters are applied in order
 *   (`meteredChain`), each text layer each reader's way where they differ (`decodeTextLayer`), each
 *   zlib stream inflated as above. Only what a name says is decoded: data is never decoded for what
 *   it looks like (a solid `#333333` image inflates to ASCIIHex-looking text, and stays an image),
 *   and what a chain decodes to is not decoded past its names.
 *
 * Every byte any of them puts out, a failed inflate's included, is charged; past the budget the
 * upload is a `decompression_bomb`. Bounded on any input: the keyword pass is linear; inflates and
 * layer decodes together are capped at `MAX_STREAMS_INSPECTED`, their output by the budget, and what
 * they read (with `inflateLenient`'s weights for blocks, code tables and long codes) at
 * `WORK_PER_FILE_BYTE` times the file's size plus `WORK_PER_BUDGET_BYTE` times the budget, checked
 * inside an inflate as it goes. Past a cap the upload is refused as `scan_truncated`, never passed.
 *
 * What it does not meter, by design: a filter over a zlib stream that no name capture reads says is
 * there. A `/Filter 7 0 R` whose object is `[/AHx /Fl]`, a chain with a reference before its
 * FlateDecode (`[/AHx 8 0 R]`), ASCIIHex data under no name at all, or a named chain in a dictionary
 * `scanObjects` does not reach (inside another stream's data, or past an `endobj` inside one of its
 * own strings): the stored bytes do not start with a zlib header, so neither half sees a zlib
 * stream. Nor text layers with no FlateDecode in their chain (`[/RL /RL]`), LZWDecode (named in the
 * notes, `unsupportedFilterNote`), the image codecs, or inline images in a content stream (`BI ... ID
 * ... EI`), which have no `stream` keyword. The extractor never decodes any of these (it routes such
 * a stream, `parseFilterChain`, or decodes FlateDecode alone), so nothing in this pipeline expands
 * them without a bound; only a third-party reader on the local box could, and the box's parsers are
 * isolated (plan §7). So capture does not catch every bomb a lenient reader could expand: it
 * catches every one behind a zlib header at a data start and every one a name it reads leads to.
 *
 * It errs the other way too, which is the safe side but costs budget: the streams of a PDF attached
 * unfiltered as an embedded file are metered, and each data start is metered on its own, so where many
 * `stream` words sit in one uncompressed text and the lines after them read as zlib data (a line
 * opening `(4`, `(S` or `(r` is a zlib header), their inflates overlap and each is charged: about
 * 10,000 such words in one 200 KB content stream refuse it.
 */
class StreamMeter {
  private attempts = 0;
  private work = 0;
  private readonly workLimit: number;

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

  /** Inflates the zlib stream at every data start in the file but those in `metered`. */
  meterZlibStarts(metered: ReadonlySet<number>): MeterRefusal | null {
    let refused: MeterRefusal | null = null;
    streamDataStarts(this.file, (at) => {
      const start = metered.has(at) ? -1 : zlibDataStart(this.file, at);
      if (start >= 0) refused = this.inflate(this.file, start).refused;
      return refused === null;
    });
    return refused;
  }

  /**
   * Applies `chain` (`meteredChain`) to `input` from `at`, each reader's way where a text layer reads
   * differently to them. The first filter, when it is a text layer, reads up to `cut` (where the
   * stream's data ends by its `/Length` or its `endstream`); when that left it short of its end
   * marker and a zlib stream it led to ran out of input (or to a header), the chain is applied again
   * to the end of the file, as a reader whose `/Length` (an indirect one, say) reaches past
   * `endstream` bytes in the data would. Both passes are charged.
   */
  meterChain(chain: readonly MeteredFilter[], input: Uint8Array, at: number, cut: number): MeterRefusal | null {
    for (const reader of READERS) {
      let walked = this.walk(chain, input, at, cut, reader);
      if (walked.cutShort) walked = this.walk(chain, input, at, input.length, reader);
      if (walked.refused || !walked.diverged) return walked.refused;
    }
    return null;
  }

  /**
   * One pass of `meterChain` the way `reader` decodes: the refusal, whether a text layer had a spot
   * the readers decode differently, and whether the first layer was cut short (`meterChain`).
   */
  private walk(chain: readonly MeteredFilter[], input: Uint8Array, at: number, cut: number, reader: LayerReader): ChainPass {
    let data = input;
    let from = at;
    let diverged = false;
    let short = false;
    for (let k = 0; k < chain.length; k += 1) {
      const filter = chain[k] as MeteredFilter;
      if (filter === "FlateDecode") {
        const start = zlibDataStart(data, from);
        // No reader inflates it, unless what the first layer left short held no header yet.
        if (start < 0) return { refused: null, diverged, cutShort: short && data.length - from < 2 };
        const inflated = this.inflate(data, start);
        if (inflated.refused || (short && inflated.truncated)) return { refused: inflated.refused, diverged, cutShort: !inflated.refused };
        data = inflated.data;
      } else {
        if (++this.attempts > MAX_STREAMS_INSPECTED) return { refused: "scan_truncated", diverged, cutShort: false };
        const decoded = decodeTextLayer(k === 0 ? input.subarray(0, cut) : data, from, filter, reader, this.budget);
        const refused = this.spend(decoded.consumed) ? "scan_truncated" : this.charge(decoded.data.length);
        if (refused) return { refused, diverged, cutShort: false };
        diverged ||= decoded.diverged;
        if (k === 0) short = !decoded.ended && cut < input.length;
        data = decoded.data;
      }
      from = 0;
    }
    return { refused: null, diverged, cutShort: false };
  }

  /** Inflates the deflate data at `start` as poppler does, under the budget, and charges what it put out. */
  private inflate(data: Uint8Array, start: number): { refused: MeterRefusal | null; data: Uint8Array; truncated: boolean } {
    const refuse = (refused: MeterRefusal) => ({ refused, data, truncated: false });
    if (++this.attempts > MAX_STREAMS_INSPECTED) return refuse("scan_truncated");
    const inflated = inflateLenient(data, start, this.budget, this.workLimit - this.work);
    if (this.spend(inflated.work) || inflated.end === "work") return refuse("scan_truncated");
    if (inflated.end === "over") return refuse("decompression_bomb");
    return { refused: this.charge(inflated.data.length), data: inflated.data, truncated: inflated.end === "truncated" };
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
  /** Where the data of each stream inflated below starts, so `meterZlibStarts` does not inflate it again. */
  const metered = new Set<number>();
  for (const span of scan.spans) {
    // Cut at the span, as the extractor does: readStream's `stream` and `endstream` searches stay
    // inside this object, or every stream-less object ahead of padding searched on to the end of file.
    const stream = readStream(bytes.subarray(0, span.bodyEnd), span);
    if (!stream) continue;
    const readings = filterReadings(stream.dict);
    const strict = readings.strict ?? [];
    const dataStart = stream.data.byteOffset - bytes.byteOffset;
    // Where a reader starts the data: the line after the `stream` keyword, which ends the dictionary.
    const readerStart = nextLineStart(bytes, span.bodyStart + stream.dict.length + "stream".length);
    let firstHop: Uint8Array | null = null;
    if (hasFlateOutermost(strict)) {
      // The first name in a `/Filter` array is the outermost filter, i.e. the one applied *first*
      // when decoding (ISO 32000-1 §7.4, Table 6). So `/FlateDecode` and `[/FlateDecode
      // /ASCII85Decode]` both store zlib bytes, and this first hop is metered either way: the
      // expansion is real even where the rest of the chain is never decoded. An array-spelled
      // FlateDecode stream used to be skipped here, which is how a ZIP bomb walked past the budget.
      const inflated = await inflateStream(stream, meter.budget);
      if (!inflated.ok) return quarantine(inflated.reason === "budget" ? "decompression_bomb" : "malformed_pdf");
      metered.add(dataStart);
      const refused = meter.charge(inflated.data.byteLength);
      if (refused) return quarantine(refused);
      firstHop = inflated.data;
    }
    // Then each chain the strict scan or a reader reads that names more than one filter on the way to
    // a FlateDecode (`[/AHx /Fl]`, `[/FlateDecode /FlateDecode]`), from what was inflated above when
    // the strict chain's first hop was, else from the stored bytes (`StreamMeter.meterChain`).
    const walked = new Set<string>();
    for (const names of [strict, ...readings.loose]) {
      const chain = meteredChain(names);
      if (!chain) return quarantine("scan_truncated");
      const key = chain.join("/");
      if (chain.length < 2 || walked.has(key)) continue; // one FlateDecode: inflated above or by `meterZlibStarts`
      walked.add(key);
      const refused =
        firstHop && names === strict
          ? meter.meterChain(chain.slice(1), firstHop, 0, firstHop.length)
          : meter.meterChain(chain, bytes, readerStart, Math.max(readerStart, dataStart + stream.data.length));
      if (refused) return quarantine(refused);
    }
    // A chain this code cannot fully decode (and a `/Filter` value that could not be read, or that a
    // reader may read otherwise) is never decoded by the extractor, and its decompressed volume is
    // measured here only as far as `StreamMeter` reaches (not LZWDecode, for one). It does not escape
    // silently: the note names what was left unmeasured, and it is the same note the extractor emits
    // when it refuses the same stream, so nothing in this pipeline ever expands those bytes.
    // Refusing the upload instead would quarantine ordinary PDFs — some real writers emit `/Filter
    // [/ASCII85Decode /FlateDecode]` — on a document-support-policy call this packet does not own,
    // and the object's own size is already bounded by `maxBytes`. If the supervisor decides such
    // documents are unacceptable, this is the seam: a note becomes a refusal and one reason code is
    // added.
    if (stream.filters.length > 0 && !isFlateOnlyChain(stream.filters)) notes.push(unsupportedFilterNote(stream.filters));
  }
  // Then every zlib stream a reader could find, however its filter is spelled (`StreamMeter`).
  const refused = meter.meterZlibStarts(metered);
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
