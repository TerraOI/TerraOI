import type { ObjectReadResult } from "./object-store";
import { entryText, readZipEntries } from "./ooxml-zip";
import {
  dataToEndstream,
  decodeFilterLayer,
  detectPdfFeatures,
  featureNotes,
  hasFlateOutermost,
  hasPdfEof,
  indexOfAscii,
  inflatablePrefix,
  inflateBounded,
  inflateStream,
  isFlateOnlyChain,
  looksLikePdf,
  plausibleFilterReadings,
  readStream,
  scanObjects,
  sliceLatin1,
  unsupportedFilterNote,
  type LayerReader,
  type ObjectResolver,
  type PdfObjectSpan,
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

/** How decoding a reading's layers ended (`meterLayers`), and what it decoded on the way. */
interface Metering {
  /** Every byte a layer put out, FlateDecode's included: what a reader would hold. */
  charged: number;
  /**
   * `done`: every layer decoded (or a zlib stream ended and bytes followed it, which a reader
   * ignores); `not_zlib`: a FlateDecode layer did not start with a zlib header a reader accepts, so
   * the reading was a wrong guess; `truncated`: a zlib stream's data ran out before its end;
   * `bad_data`: a zlib stream with a valid header met data the decoder could not decode.
   */
  end: "done" | "not_zlib" | "truncated" | "bad_data";
  /** A text layer had bytes poppler and pdf.js decode differently (`decodeFilterLayer`). */
  diverged: boolean;
}

/** Decodes `layers` over `data` in order under `budget`, charging every layer's output. */
async function meterLayers(data: Uint8Array, layers: readonly string[], budget: number, reader: LayerReader): Promise<Metering | "budget"> {
  let charged = 0;
  let current = data;
  let diverged = false;
  for (const layer of layers) {
    if (layer !== "FlateDecode") {
      const decoded = decodeFilterLayer(current, layer, budget - charged, reader);
      if (decoded === "budget") return "budget";
      charged += decoded.data.byteLength;
      diverged ||= decoded.diverged;
      current = decoded.data;
      continue;
    }
    const inflated = await inflateBounded(current, budget - charged);
    if (inflated.ok) {
      charged += inflated.data.byteLength;
      current = inflated.data;
      continue;
    }
    if (inflated.reason === "budget") return "budget";
    const end = { header: "not_zlib", truncated: "truncated", trailing: "done", data: "bad_data" } as const;
    return { charged: charged + inflated.produced, end: end[inflated.damage], diverged };
  }
  return { charged, end: "done", diverged };
}

/**
 * Meters one reading of a stream (`plausibleFilterReadings`, or the rest of a strict chain after its
 * first hop) under `budget`: its layers over `data`, as poppler decodes them and, where the text
 * layers had bytes the readers disagree on, as pdf.js does too. Returns the most either charged, or
 * a refusal. The verdict follows what a reader would do with the same bytes:
 *
 * - a FlateDecode layer without a zlib header a reader accepts (`inflateBounded`) is not inflated by
 *   any reader either: the reading was a guess, and it is charged nothing more;
 * - a zlib stream that runs out of data was decoded up to there by a reader too, and that much is
 *   charged. Its data may have been cut short by a wrong `/Length`, which poppler can repair from the
 *   object's `endstream`, so it is metered once more over that extent (`extent`) when it is longer.
 *   So is a reading without a zlib header: a `/Length` of 0 or 1 holds none, and poppler, finding no
 *   `endstream` there, reads on past it;
 * - a zlib stream with a valid header that then meets bad data is `malformed`, as it is under the
 *   strict chain: zlib is stricter than poppler (a match reaching before the output's start, which
 *   poppler copies from a zeroed window; a stored block whose length check fails), so a guess that
 *   stops there cannot be taken as proof that a reader inflates nothing more. Only poppler's reading
 *   of the text layers refuses this way; pdf.js's, metered only where the two differ, is charged.
 */
async function meterReading(
  data: Uint8Array,
  reading: readonly string[],
  budget: number,
  extent: () => Uint8Array | null,
): Promise<number | "budget" | "malformed"> {
  let most = 0;
  for (const reader of ["poppler", "pdfjs"] as const) {
    const metered = await meterLayers(data, reading, budget, reader);
    if (metered === "budget") return "budget";
    // Bad data refuses on poppler's reading only: pdf.js's other reading of the same junk is what a
    // valid document's bytes may well fail, and the reading poppler takes of them decoded.
    if (metered.end === "bad_data" && reader === "poppler") return "malformed";
    most = Math.max(most, metered.charged);
    const longer = metered.end === "truncated" || metered.end === "not_zlib" ? extent() : null;
    if (longer) {
      const retried = await meterLayers(longer, reading, budget, reader);
      if (retried === "budget") return "budget";
      most = Math.max(most, retried.charged); // past `/Length` it is a guess: bad data there is no refusal
    }
    if (!metered.diverged) break;
  }
  return most;
}

/** Bytes of an object's body `resolveObjects` gives: enough for a name, an array of names or an integer. */
const RESOLVED_BODY_BYTES = 512;

/** `ObjectResolver` over the scanned objects, each object read once (memoized). */
function resolveObjects(bytes: Uint8Array, spans: readonly PdfObjectSpan[]): ObjectResolver {
  const byNumber = new Map<number, PdfObjectSpan[]>();
  for (const span of spans) {
    const list = byNumber.get(span.objectNumber);
    if (list) list.push(span);
    else byNumber.set(span.objectNumber, [span]);
  }
  const bodies = new Map<number, readonly string[]>();
  return (objectNumber) => {
    let found = bodies.get(objectNumber);
    if (found === undefined) {
      found = (byNumber.get(objectNumber) ?? []).map((span) =>
        sliceLatin1(bytes, span.bodyStart, Math.min(span.bodyEnd, span.bodyStart + RESOLVED_BODY_BYTES)),
      );
      bodies.set(objectNumber, found);
    }
    return found;
  };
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
  const resolve = resolveObjects(bytes, scan.spans);
  const quarantine = (reason: UploadFailureReason) =>
    refusal("quarantined", reason, { sizeBytes: bytes.length, mediaType: guess.mediaType, notes });
  /**
   * Meters each inflatable reading of a stream's dictionary (`plausibleFilterReadings`) but `skip`,
   * the one already metered, under the shared budget; a refusal, or null when all fit.
   */
  const meterReadings = async (
    stream: PdfStreamData,
    spanBytes: Uint8Array,
    span: PdfObjectSpan,
    skip: string | null,
  ): Promise<VerifyObjectResult | null> => {
    const readings = plausibleFilterReadings(stream.dict, resolve);
    if (readings.overflow) return quarantine("decompression_bomb");
    for (const reading of readings.inflatable) {
      if (reading.join("/") === skip) continue;
      const metered = await meterReading(stream.data, reading, budget, () => dataToEndstream(spanBytes, span, stream));
      if (metered === "budget") return quarantine("decompression_bomb");
      if (metered === "malformed") return quarantine("malformed_pdf");
      budget -= metered;
      if (budget <= 0) return quarantine("decompression_bomb");
    }
    return null;
  };
  for (const span of scan.spans) {
    // Cut at the span, as the extractor does: readStream's `stream` and `endstream` searches stay
    // inside this object, or every stream-less object ahead of padding searched on to the end of file.
    const spanBytes = bytes.subarray(0, span.bodyEnd);
    const stream = readStream(spanBytes, span, resolve);
    if (!stream) continue;
    const chain = stream.filters;
    if (chain.length === 0) continue; // no `/Filter` entry, nor any key a reader takes for one
    if (hasFlateOutermost(chain)) {
      // The first name in a `/Filter` array is the outermost filter, i.e. the one applied *first*
      // when decoding (ISO 32000-1 §7.4, Table 6). So `/FlateDecode` and `[/FlateDecode
      // /ASCII85Decode]` both store zlib bytes, and this first hop is metered either way: the
      // expansion is real even where the rest of the chain is never decoded. An array-spelled
      // FlateDecode stream used to be skipped here, which is how a ZIP bomb walked past the budget.
      const inflated = await inflateStream(stream, budget);
      if (!inflated.ok) return quarantine(inflated.reason === "budget" ? "decompression_bomb" : "malformed_pdf");
      budget -= inflated.data.byteLength;
      if (budget <= 0) return quarantine("decompression_bomb");
      // A reader goes on through the layers after it, another FlateDecode included
      // (`[/FlateDecode /FlateDecode]` is a bomb in its second hop), so those are metered too.
      const rest = inflatablePrefix(chain)?.slice(1) ?? [];
      if (rest.length > 0) {
        const metered = await meterReading(inflated.data, rest, budget, () => null);
        if (metered === "budget") return quarantine("decompression_bomb");
        if (metered === "malformed") return quarantine("malformed_pdf");
        budget -= metered;
        if (budget <= 0) return quarantine("decompression_bomb");
      }
      // The strict chain is the first `/Filter` of the dictionary's own level; poppler and pdf.js keep
      // the last one, and read keys past an early `>>`, so `<< /Filter /FlateDecode /Filter
      // [/FlateDecode /FlateDecode] >>` is a bomb to them in its second hop. Every other reading is
      // metered too.
      const refused = await meterReadings(stream, spanBytes, span, (inflatablePrefix(chain) ?? []).join("/"));
      if (refused) return refused;
      if (!isFlateOnlyChain(chain)) notes.push(unsupportedFilterNote(chain));
      continue;
    }
    // Not FlateDecode outermost to this parser, but a real reader may read the dictionary another
    // way (`plausibleFilterReadings`: `/F`, abbreviations, `#xx` escapes, keys past an early `>>`,
    // references) or decode its way to a zlib stream (ASCIIHex, ASCII85, RunLength or Crypt layers
    // over FlateDecode). Each such reading is metered under the same budget (`meterReading`), and
    // the stream is still noted below, because the extractor refuses it. A dictionary with more
    // distinct readings than are metered cannot be bounded, so it is refused as one.
    const refused = await meterReadings(stream, spanBytes, span, null);
    if (refused) return refused;
    // A chain whose outermost filter is not FlateDecode (and a `/Filter` value that could not be
    // read) is never inflated by the extractor, and past the readings metered above its
    // decompressed volume cannot be measured at capture (LZWDecode, for one). It does not escape
    // silently: the note names what was left unmeasured, and it is the same note the extractor
    // emits when it refuses the same stream, so nothing in this pipeline ever expands those bytes.
    // Refusing the upload instead would quarantine ordinary PDFs — some real writers emit `/Filter
    // [/ASCII85Decode /FlateDecode]` — on a document-support-policy call this packet does not own,
    // and the object's own size is already bounded by `maxBytes`. If the supervisor decides such
    // documents are unacceptable, this branch is the seam: a note becomes a refusal and one reason
    // code is added.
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
