import type { ObjectReadResult } from "./object-store";
import { entryText, readZipEntries } from "./ooxml-zip";
import {
  decodeTextLayers,
  detectPdfFeatures,
  featureNotes,
  hasFlateOutermost,
  hasPdfEof,
  indexOfAscii,
  inflateBounded,
  inflateStream,
  isFlateOnlyChain,
  looksLikePdf,
  plausibleFilterReadings,
  readStream,
  scanObjects,
  unsupportedFilterNote,
  type PdfStreamData,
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
 * Inflates one plausible reading of a stream (`plausibleFilterReadings`: optional ASCIIHex/ASCII85
 * layers, then FlateDecode) under `budget`. Returns the bytes to charge, or "budget" when it does not
 * fit. A reading that turns out not to be what the bytes hold (a zlib stream that does not inflate)
 * was a guess, not damage: it is charged what it decoded before failing, and nothing else. One inflate per reading, without `inflateStream`'s retry with the CR
 * before `endstream`: a zlib stream short of its last byte still decodes all of its output before it
 * fails, so a bomb is caught (or charged) on the first try.
 */
async function meterReading(stream: PdfStreamData, reading: readonly string[], budget: number): Promise<number | "budget"> {
  const decoded = decodeTextLayers(stream.data, reading.slice(0, -1), budget);
  if (decoded === "budget") return "budget";
  const inflated = await inflateBounded(decoded, budget);
  if (inflated.ok) return inflated.data.byteLength;
  return inflated.reason === "budget" ? "budget" : inflated.produced;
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
  // or as an array, and any chain whose outermost filter is FlateDecode (plan §7.2 step 2). This is
  // also what makes the extraction stage cheap to bound later: everything the extractor could ever
  // expand is already known to fit, and everything it cannot expand is named in `notes`.
  //
  // Two limits, deliberately: the byte budget bounds *decompressed volume*, this object cap bounds
  // *parsing time* on a Worker. 64 MB spread over 100,000 tiny streams is still unbounded CPU, so
  // scanning is capped separately — and hitting the cap is a refusal, never a partial pass.
  let budget = input.limits?.maxDecompressedBytes ?? MAX_DECOMPRESSED_BYTES;
  const scan = scanObjects(bytes, MAX_STREAMS_INSPECTED);
  if (scan.truncated) {
    return refusal("quarantined", "scan_truncated", { sizeBytes: bytes.length, mediaType: guess.mediaType, notes });
  }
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
      const inflated = await inflateStream(stream, budget);
      if (!inflated.ok) {
        const reason: UploadFailureReason = inflated.reason === "budget" ? "decompression_bomb" : "malformed_pdf";
        return refusal("quarantined", reason, { sizeBytes: bytes.length, mediaType: guess.mediaType, notes });
      }
      budget -= inflated.data.byteLength;
      if (budget <= 0) {
        return refusal("quarantined", "decompression_bomb", { sizeBytes: bytes.length, mediaType: guess.mediaType, notes });
      }
      if (!isFlateOnlyChain(chain)) notes.push(unsupportedFilterNote(chain));
      continue;
    }
    // Not FlateDecode to this parser, but a real reader may read the dictionary another way: `/F`
    // for `/Filter`, `/Fl` for `/FlateDecode`, `#xx` escapes, a key past an early `>>` — or decode
    // ASCIIHex/ASCII85 text over a zlib stream. Each such reading is inflated under the same budget,
    // so a bomb is quarantined however its filter is spelled. The verdict does not otherwise rest on
    // it: a reading that does not decode is not `malformed_pdf`, and one that does is still noted
    // below, because the extractor refuses the same stream. A dictionary with more distinct readings
    // than are metered cannot be bounded, so it is refused as one.
    const readings = stream.readings ?? plausibleFilterReadings(stream.dict);
    if (readings.overflow) {
      return refusal("quarantined", "decompression_bomb", { sizeBytes: bytes.length, mediaType: guess.mediaType, notes });
    }
    for (const reading of readings.inflatable) {
      const charged = await meterReading(stream, reading, budget);
      if (charged !== "budget") budget -= charged;
      if (charged === "budget" || budget <= 0) {
        return refusal("quarantined", "decompression_bomb", { sizeBytes: bytes.length, mediaType: guess.mediaType, notes });
      }
    }
    // A chain whose outermost filter is not FlateDecode (and a `/Filter` value that could not be
    // read) is never inflated by the extractor, and past the readings metered above its
    // decompressed volume cannot be measured at capture. It does not escape silently: the note
    // names what was left unmeasured, and it is the same note the extractor emits when it refuses
    // the same stream, so nothing in this pipeline ever expands those bytes. Refusing the upload
    // instead would quarantine ordinary PDFs — some real writers emit `/Filter [/ASCII85Decode
    // /FlateDecode]` — on a document-support-policy call this packet does not own, and the object's
    // own size is already bounded by `maxBytes`. If the supervisor decides such documents are
    // unacceptable, this branch is the seam: a note becomes a refusal and one reason code is added.
    notes.push(unsupportedFilterNote(chain));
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
