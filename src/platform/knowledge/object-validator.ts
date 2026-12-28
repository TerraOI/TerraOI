import type { ObjectReadResult } from "./object-store";
import { entryText, scanZipEntries } from "./ooxml-zip";
import {
  candidateChains,
  decodeTextLayer,
  detectPdfFeatures,
  featureNotes,
  hasFlateOutermost,
  hasPdfEof,
  indexOfAscii,
  inflateLenient,
  inflateStrict,
  isFlateOnlyChain,
  looksLikePdf,
  MAX_CANDIDATE_CHAINS,
  MAX_OBJECTS_SCANNED,
  readStream,
  scanObjects,
  streamDataStarts,
  unsupportedFilterNote,
  zlibDataStart,
  type LayerReader,
  type MeteredFilter,
  type PdfStreamData,
  type TextLayer,
  type WorkCounter,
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
/**
 * Plan §7.2 step 2: a real PDF inflates; a bomb explodes. The budget is finite either way. It is a total
 * that is counted, not what is held in memory: that is `MAX_OFFICE_TEXT_BYTES` for an office file and
 * `maxPageStreamBytes` for the content streams of a PDF page (ADR-0026).
 */
export const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;
/** Longest `ftyp` box read while typing a file: 252 compatible brands; real files list a handful. */
export const MAX_FTYP_BYTES = 1024;
/**
 * Streams read in one file, compressed or not, so a pathological stream count cannot pin a Worker.
 * Counted apart from its objects (`MAX_OBJECTS_SCANNED`, the reader's own cap): most objects of a tagged
 * or link-heavy report hold no stream and cost next to nothing (#678).
 */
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
   * The scan hit its object or stream cap, so the rest of the file was never inspected. Its own code, rather
   * than `malformed_pdf`, because an operator has to be able to tell a crafted document from a
   * merely enormous one — and because "we checked 20,000 of them" must never be reported as "checked
   * all of them" (plan §7.2: a failure is visible).
   */
  | "scan_truncated"
  /** A Word or Excel file whose XML and relationship parts pass `MAX_OFFICE_TEXT_BYTES` (#614, ADR-0026). */
  | "text_too_large";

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

/** The HEVC still-image brands; IANA allows `image/heic` only for a file that lists one of them. */
const HEIC_BRANDS = ["heic", "heix", "heim", "heis"];

/**
 * Whether the leading `ftyp` box (ISO/IEC 14496-12 §4.3) names a HEIC still-image brand. MP4, MOV and
 * AVIF open with the same box, so `ftyp` alone says nothing. Layout: length(4) `ftyp`(4)
 * major_brand(4) minor_version(4) compatible_brands(4 each, to the end of the box). `mif1` is
 * structural and names no codec, so a `mif1` file counts only through its compatible brands. A length
 * that leaves the file, exceeds the bound or splits a brand is refused, never clamped.
 */
function declaresHeicStill(bytes: Uint8Array): boolean {
  if (bytes.length < 16 || indexOfAscii(bytes.subarray(0, 8), "ftyp", 4) !== 4) return false;
  const boxBytes = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
  if (boxBytes < 16 || boxBytes > MAX_FTYP_BYTES || boxBytes > bytes.length || boxBytes % 4 !== 0) return false;
  for (let at = 8; at < boxBytes; at += 4) {
    if (at === 12) continue; // minor_version is a number, not a brand
    if (HEIC_BRANDS.includes(String.fromCharCode(...bytes.subarray(at, at + 4)))) return true;
  }
  return false;
}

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
  if (declaresHeicStill(bytes)) return { mediaType: "image/heic", family: "image" };
  return { mediaType: null, family: "unknown" };
}

export async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>);
  let out = "";
  for (const byte of new Uint8Array(digest)) out += byte.toString(16).padStart(2, "0");
  return out;
}

const CONTENT_TYPES_PART = "[Content_Types].xml";

async function resolveOoxmlMediaType(
  bytes: Uint8Array,
  budgetBytes: number,
): Promise<
  | { ok: true; mediaType: string; notes: string[] }
  | { ok: false; reason: UploadFailureReason; notes: string[] }
> {
  // Every entry is inflated and metered against the budget (the bomb refusal), but only
  // [Content_Types].xml is kept: the sniff needs entry names and that one part, not the package.
  const unzipped = await scanZipEntries(bytes, budgetBytes, (name) => name === CONTENT_TYPES_PART);
  if (!unzipped.ok) {
    return {
      ok: false,
      reason: unzipped.reason === "bomb" ? "decompression_bomb" : "unsupported_type",
      notes: [unzipped.reason === "bomb" ? "decompression_bomb" : "malformed_zip"],
    };
  }
  const notes: string[] = [];
  if (unzipped.names.some((name) => /vbaProject|macros/i.test(name))) {
    notes.push("macro_package_present_as_data");
  }
  const typesXml = entryText(unzipped.entries, CONTENT_TYPES_PART) ?? "";
  let mediaType: string;
  if (/wordprocessingml\.document\.main\+xml/i.test(typesXml) || unzipped.names.includes("word/document.xml")) {
    mediaType = DOCX_MEDIA;
  } else if (/spreadsheetml\.sheet\.main\+xml/i.test(typesXml) || unzipped.names.some((name) => name.startsWith("xl/"))) {
    mediaType = XLSX_MEDIA;
  } else {
    return { ok: false, reason: "unsupported_type", notes: [...notes, "zip_not_ooxml"] };
  }
  // The extractors refuse the same package by the same count (`readZipEntries`).
  if (unzipped.textTooLarge) return { ok: false, reason: "text_too_large", notes: [...notes, "text_too_large"] };
  return { ok: true, mediaType, notes };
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
 * puts out for the next and what an inflate puts out, the inflates' blocks, code lengths and tables,
 * the candidate scan (`candidateChains`), each stream dictionary's reader parse and text
 * (`READER_PARSE_WORK`, `DICTIONARY_TEXT_WORK`), and a weight a call for what a call costs beyond those.
 * 2 x 20 MiB + 1.5 x 64 MiB + 1 MiB is about 143 million units. Measured on an M-series laptop (Node
 * 26), a unit costs 1.5 to 1.9 ns in code tables and headers (tiny blocks, 1-bit and 8-bit codes,
 * 15-bit tables), 2.4 to 3.5 ns where an inflate puts out (literals, matches, runs, text at any
 * level; zlib's at a strict start with its Adler-32), 0.7 to 3.0 ns in the candidate scan (3.0 on
 * 9-digit object headers split by NULs, 2.2 to 2.7 on names of one-digit and 32 `#xx` escapes; a
 * name is decoded into scratch, not a string, which cost 7 a unit on 32-character names), 2.3 to 2.8
 * in many tries and text-layer calls that read a few bytes or nothing, up to 2.2 in a dictionary's
 * reader parse and 2.8 in its text (one-byte tokens, `/F` keys), and under 1.5 elsewhere but in text
 * layers. There, a unit (a byte read; one put out, in `head`, or grown, as budget) costs up to 2.6 ns
 * in ASCII85 (digits 2.4 to 2.6, NULs and form feeds 1.2 to 2.6, `z` 0.6 to 0.9), up to 2.0 in
 * ASCIIHex (digits, junk either reader's way, whitespace), and up to 1.8 in RunLength (1-byte
 * literals 1.0 to 1.5, 2-byte runs 0.7 to 1.8, written byte by byte below `RUN_FILL`, 128-byte runs
 * 0.1), whether the layer is held, a last one or cut, for either reader, and 2.3 to 2.5 a call that
 * reads a few bytes. In a whole walk of 20 MB in a fresh process, with what ran before it to
 * collect, a unit costs more: 3.0 to 3.3 in ASCII85 (digits; up to 3.9 after a large earlier phase),
 * 2.4 to 2.5 in ASCIIHex junk, 2.1 to 2.2 in RunLength's 2-byte runs. What puts out is bounded by
 * the budget (about 95 million units at most, input and Adler-32 included), so the cap is about 430
 * to 475 ms at worst, not counting what no unit counts, a pass or two over the file each:
 * `scanObjects`, hashing, `streamDataStarts` (40 to 65 ms over 20 MB) and `obj` bytes that are no
 * token (about 55); an 18 MB document of 60 MB ordinary text, inflated by zlib and read for chains,
 * spends about 90 million.
 */
const WORK_PER_FILE_BYTE = 2;
const WORK_PER_BUDGET_BYTE = 1.5;
const WORK_SLACK = 1024 * 1024;
/** Work a text-layer decode costs beyond what it reads and puts out: the call, its buffer and its result. */
const LAYER_CALL_WORK = 100;
/** Work a try of a candidate chain costs beyond its decodes, and a data start beyond its tries. */
const TRY_WORK = 32;
const START_WORK = 16;
/** Work an inflate costs beyond its blocks: the call and its first buffer (16 KB). */
const INFLATE_CALL_WORK = 2048;
/**
 * The longest prefix of a text layer `StreamMeter.head` decodes to reach a FlateDecode's two header
 * bytes; past it, `scan_truncated`. A writer's layers reach them within a few bytes, and a round
 * holds its prefix: this keeps one at 16 MiB however much work is left.
 */
const MAX_TEXT_PREFIX = 16 * 1024 * 1024;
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
 *   `malformed_pdf`, as it always has, but as capture's own `inflateStrict` (zlib's semantics: its
 *   header, block and code checks, the header's window, the Adler-32, nothing after it but the line
 *   endings `FlateData` allows the reader too), metered as work like any inflate; `DecompressionStream` ran outside the work cap. A reader inflates the same
 *   bytes its own way, and on data zlib accepts the two differ only at a stored block whose header
 *   xpdf reads with a whole byte or more read ahead (after a dynamic block), one or two bytes late,
 *   which can hide another, bigger stream in its payload. `inflateStrict` says exactly where that is
 *   first possible (`parts`); `inflateLenient` resumes there, in step with zlib's output: it holds
 *   nothing while the two agree, and where they part its whole output is held and charged as well.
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
 * the stream cap bounds) are capped at `MAX_STREAMS_INSPECTED`, tries at `MAX_CANDIDATE_CHAINS` per
 * that, and work (the candidate scan, each stream dictionary's reader parse and text, bytes read,
 * what a text layer or an inflate puts out, the inflates' tables, and a weight a call) at
 * `WORK_PER_FILE_BYTE` times the file plus `WORK_PER_BUDGET_BYTE` times the budget, one counter from
 * the candidate scan on; past a cap, or past `candidateChains`' own, `scan_truncated`, never a pass.
 * Each text-layer decode, each inflate (a strict start's too) and each dictionary parse is bounded by
 * the work left before it runs, so none decodes more than the cap, and none holds more than that and
 * the budget (a chain's last text layer, only a part).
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
 * cap, `scan_truncated`. Work errs the same way: a valid stream of tiny blocks, a code table each
 * (zlib at memLevel 1, Huffman-only or flushed every few hundred bytes), costs capture's inflate
 * three times zlib's, and past about 20 MB of it the cap is spent, `scan_truncated`. And
 * `inflateStrict` refuses a match from past the window a header names (CINFO under 7) that zlib may
 * take, depending on where its output buffers fall; encoders write none.
 */
class StreamMeter {
  /** Data starts the strict metering inflated: their chains were tried from its outputs. */
  readonly inflated = new Set<number>();
  /** What zlib put out of the last strict start before it found the data corrupt: not charged. */
  private uncharged = 0;
  private attempts = 0;
  private tries = 0;

  // Declared here, not in the constructor: a script loads this file under plain Node, which only strips types.
  budget: number;
  private readonly file: Uint8Array;
  private readonly chains: readonly MeteredFilter[][];
  /** The work cap, shared with the candidate scan that ran first. */
  private readonly work: WorkCounter;

  constructor(budget: number, file: Uint8Array, chains: readonly MeteredFilter[][], work: WorkCounter) {
    this.budget = budget;
    this.file = file;
    this.chains = chains;
    this.work = work;
  }

  /** Charges `count` decoded bytes; a refusal once the budget is spent. */
  charge(count: number): MeterRefusal | null {
    this.budget -= count;
    return this.budget <= 0 ? "decompression_bomb" : null;
  }

  /**
   * Meters the strict start of `stream`, whose strict chain's outermost filter is FlateDecode: zlib's
   * inflate as `inflateStrict` does it, as work, decides `malformed_pdf` and `decompression_bomb` as
   * the reader's `inflateStream` does (the stored bytes and the line endings `FlateData` allows after
   * them, in one inflate), and its output is charged; where xpdf's reading parts from it (`parts`),
   * `inflateLenient` goes on from there in step with it, as work, and where it puts out otherwise its
   * output is held and charged too; then every candidate chain, a FlateDecode-first one from each output.
   */
  meterStrict(stream: PdfStreamData): MeterRefusal | "malformed_pdf" | null {
    const at = stream.data.byteOffset - this.file.byteOffset;
    this.inflated.add(at);
    this.uncharged = 0;
    if (this.spend(INFLATE_CALL_WORK)) return "scan_truncated";
    const strict = inflateStrict(stream.flate.data, Math.max(this.budget, 0), this.left(), stream.flate);
    if (this.spend(strict.work) || strict.end === "work") return "scan_truncated";
    if (strict.end === "corrupt") this.uncharged = strict.data.length;
    if (strict.end !== "ok") return strict.end === "over" ? "decompression_bomb" : "malformed_pdf";
    const refused = this.charge(strict.data.length);
    if (refused) return refused;
    const flates = [strict.data];
    if (strict.parts) {
      // Not an attempt: one per strict start at most, so the stream cap bounds these.
      const resume = { ...strict.parts, pos: at + strict.parts.pos };
      if (this.spend(INFLATE_CALL_WORK)) return "scan_truncated";
      const lenient = inflateLenient(this.file, at, Math.max(this.budget, 0), this.left(), strict.data, resume);
      if (this.spend(lenient.work) || lenient.end === "work") return "scan_truncated";
      if (lenient.end === "over") return "decompression_bomb";
      if (lenient.diverged) {
        const over = this.charge(lenient.data.length);
        if (over) return over;
      }
      // Ended early in step, it is the start of zlib's output, held already, and still a reading of
      // its own: a text layer's last part group decodes otherwise at a part's end. Equal, nothing new.
      if (lenient.data.length !== strict.data.length || lenient.diverged) flates.push(lenient.data);
    }
    return this.meterStart(at, flates);
  }

  /**
   * `meterStrict` where no reader starts a stream (`stream` bytes in a string, say): data that is no
   * zlib stream is no reason to refuse. What zlib put out of it is charged, then it is metered as any
   * other data start.
   */
  meterText(stream: PdfStreamData): MeterRefusal | null {
    const read = this.meterStrict(stream);
    if (read !== "malformed_pdf") return read;
    return this.charge(this.uncharged) ?? this.meterStart(stream.data.byteOffset - this.file.byteOffset);
  }

  /**
   * Meters the data start `at`: every candidate chain, a FlateDecode-first one from `flates` (a strict
   * start's inflates, charged) or else from the zlib stream there, inflated as a reader does.
   */
  meterStart(at: number, flates?: readonly Uint8Array[]): MeterRefusal | null {
    if (this.spend(START_WORK)) return "scan_truncated";
    let outputs = flates ?? [];
    const start = flates ? -1 : zlibDataStart(this.file, at);
    if (start >= 0) {
      const lenient = this.inflate(this.file, start);
      if (lenient.refused) return lenient.refused;
      outputs = [lenient.data];
    }
    for (const chain of this.chains) {
      if (++this.tries > MAX_CANDIDATE_CHAINS * MAX_STREAMS_INSPECTED || this.spend(TRY_WORK)) return "scan_truncated";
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
   * next, and a call's weight (`LAYER_CALL_WORK`), and each decode is bounded by the work left before
   * it runs; a prefix longer than that, or than `MAX_TEXT_PREFIX`, is refused before it is decoded, so
   * no round decodes more than the cap or holds more than 16 MiB a layer.
   */
  private head(chain: readonly MeteredFilter[], input: Uint8Array, at: number, reader: LayerReader): { zlib: boolean; diverged: boolean } | null {
    const flate = chain.indexOf("FlateDecode");
    if (flate < 0) return { zlib: true, diverged: false };
    for (let size = 64; ; size *= 4) {
      if (size > this.left() || size > MAX_TEXT_PREFIX) return null;
      let data = input;
      let from = at;
      let cut = false;
      let ended = false;
      let diverged = false;
      for (let k = 0; k < flate; k += 1) {
        const last = k === flate - 1;
        const limit = last ? 2 : size;
        if (this.spend(LAYER_CALL_WORK)) return null;
        const left = this.left();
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
        if (this.spend(LAYER_CALL_WORK)) return { refused: "scan_truncated", diverged };
        const read = Math.min(data.length - from, this.left() + 1);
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
    if (++this.attempts > MAX_STREAMS_INSPECTED || this.spend(INFLATE_CALL_WORK)) return { refused: "scan_truncated", data };
    const inflated = inflateLenient(data, start, Math.max(this.budget, 0), this.left());
    if (this.spend(inflated.work) || inflated.end === "work") return { refused: "scan_truncated", data };
    if (inflated.end === "over") return { refused: "decompression_bomb", data };
    return { refused: this.charge(inflated.data.length), data: inflated.data };
  }

  /** The work left under the cap. */
  private left(): number {
    return this.work.limit - this.work.spent;
  }

  /** Counts `count` units of work; true once that passes the cap. */
  private spend(count: number): boolean {
    this.work.spent += count;
    return this.work.spent > this.work.limit;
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
  const sha256 = input.hash ?? sha256Hex;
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
      return refusal("quarantined", ooxml.reason, { sizeBytes: bytes.length, mediaType: guess.mediaType, notes: ooxml.notes });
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
  // Three limits, deliberately: the byte budget bounds *decompressed volume*, the object and stream
  // caps bound *parsing time* on a Worker. 64 MB spread over 100,000 tiny streams is still unbounded
  // CPU, so objects and streams are capped separately — and hitting a cap is a refusal, never a
  // partial pass.
  const quarantine = (reason: UploadFailureReason) =>
    refusal("quarantined", reason, { sizeBytes: bytes.length, mediaType: guess.mediaType, notes });
  const scan = scanObjects(bytes, MAX_OBJECTS_SCANNED);
  if (scan.truncated) return quarantine("scan_truncated");
  // Where the scan took `stream` bytes for text (`(Upstream)`), objects end elsewhere than where those
  // bytes count as the keyword, which is how the strict metering reads them: that reading's objects too.
  const strictScan = scan.keywordsRead ? scanObjects(bytes, MAX_OBJECTS_SCANNED, true) : scan;
  if (strictScan.truncated) return quarantine("scan_truncated");
  const strictStarts = new Set(strictScan.spans.map((span) => span.bodyStart));
  const budget = input.limits?.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES;
  const work: WorkCounter = { spent: 0, limit: WORK_PER_FILE_BYTE * bytes.length + WORK_PER_BUDGET_BYTE * Math.max(budget, 0) + WORK_SLACK };
  // Read before the strict metering, which tries them from its own inflates; refused after it.
  const chains = candidateChains(bytes, work);
  const meter = new StreamMeter(budget, bytes, chains ?? [], work);
  let streams = 0;
  for (const span of scan.spans) {
    // Cut at the span, as the extractor does: readStream's `stream` and `endstream` searches stay
    // inside this object, or every stream-less object ahead of padding searched on to the end of file.
    const cut = bytes.subarray(0, span.bodyEnd);
    // An object with no `stream` bytes has no stream to either reading: neither is read.
    const first = indexOfAscii(cut, "stream", span.bodyStart);
    if (first < 0) continue;
    // Both readings parse the dictionary, as work (`READER_PARSE_WORK`): a 20 MB one is no free pass.
    const stream = readStream(cut, span, false, work);
    if (work.spent > work.limit) return quarantine("scan_truncated");
    // The strict metering reads the stream at the first `stream` bytes in the object and decides on
    // its strict chain, as it always has, whatever a reader's parse or `parseFilterChain` says. Where a
    // reader's stream starts elsewhere, that is metered too, and in an object the strict reading does
    // not have (`strictScan`) those first bytes are only text.
    const strict = stream && span.bodyStart + stream.dict.length === first ? stream : readStream(cut, span, true, work);
    if (work.spent > work.limit) return quarantine("scan_truncated");
    // An object with a stream to either reading counts once; its two readings are two inflates at most.
    if ((stream || strict) && ++streams > MAX_STREAMS_INSPECTED) return quarantine("scan_truncated");
    if (strict && hasFlateOutermost(strict.strictFilters)) {
      // The first name in a `/Filter` array is the outermost filter, i.e. the one applied *first*
      // when decoding (ISO 32000-1 §7.4, Table 6). So `/FlateDecode` and `[/FlateDecode
      // /ASCII85Decode]` both store zlib bytes, and this first hop is metered either way: the
      // expansion is real even where the rest of the chain is never decoded. An array-spelled
      // FlateDecode stream used to be skipped here, which is how a ZIP bomb walked past the budget.
      // zlib's inflate, as work, and what a reader inflates here too, and a chain after this
      // FlateDecode (`[/FlateDecode /ASCII85Decode]`) from both outputs.
      const refused = stream !== strict && !strictStarts.has(span.bodyStart) ? meter.meterText(strict) : meter.meterStrict(strict);
      if (refused) return quarantine(refused);
    }
    if (stream && stream !== strict && hasFlateOutermost(stream.strictFilters)) {
      const refused = meter.meterStrict(stream);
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
  if (scan.keywordsRead) {
    // A zlib stream may be the data of an object only in the strict reading: metered there too, as zlib
    // may inflate what a lenient reader does not.
    let strictStreams = 0;
    const ends = new Map(scan.spans.map((span) => [span.bodyStart, span.bodyEnd]));
    for (const span of strictScan.spans) {
      if (ends.get(span.bodyStart) === span.bodyEnd) continue;
      const stream = readStream(bytes.subarray(0, span.bodyEnd), span, true, work);
      if (work.spent > work.limit) return quarantine("scan_truncated");
      if (!stream) continue;
      if (++strictStreams > MAX_STREAMS_INSPECTED) return quarantine("scan_truncated");
      if (!hasFlateOutermost(stream.strictFilters)) continue;
      if (meter.inflated.has(stream.data.byteOffset - bytes.byteOffset)) continue;
      const refused = meter.meterText(stream);
      if (refused) return quarantine(refused);
    }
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
