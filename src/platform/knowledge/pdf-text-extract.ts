import { decodeShown, ENCODING_NAMES, encodingOf, type SimpleEncoding } from "./pdf-encoding";
import {
  detectPdfFeatures,
  featureNotes,
  hasNameToken,
  hasPdfEof,
  indexOfAscii,
  inflateStream,
  isFlateOnlyChain,
  looksLikePdf,
  MAX_OBJECTS_SCANNED,
  nameTokensIn,
  ownLevelText,
  ownReferences,
  parmsMayPredict,
  parseObjectStreamHeader,
  readReferenceArray,
  readStream,
  referenceNumbers,
  scanObjects,
  sliceLatin1,
  streamMayPredict,
  unsupportedFilterNote,
  withoutComments,
  type CompressedObjectEntry,
  type PdfFeature,
  type PdfObjectSpan,
  type PdfStreamData,
} from "./pdf-format";
import { raise } from "./superscript";

/**
 * Digital-PDF text-layer extraction (plan §7.2 step 3, F12/F32; docs/contracts/knowledge-and-jobs.md
 * "Extract").
 *
 * The contract of this module is the contract of the whole extraction step: text **with page
 * locators**, or a visible failure. An empty string is never returned as a success — a scan, a
 * CID-encoded font this parser does not cover, or a broken document comes back as
 * `no_text_layer` / `parse_failed` so the pipeline can route it to the local box (T-211) or fail it
 * loudly instead of indexing nothing and calling that "indexed".
 *
 * Nothing in the document is executed. The parser reads `/Contents` streams and text-showing
 * operators; it never looks at actions, JavaScript, Launch entries or embedded files except to
 * report that they were refused (AGENTS.md §4.8, plan §7.2 step 2: "never execute macros or document
 * instructions"). Metadata (`/Title`, `/Author`, …) is likewise never emitted as document text: a
 * string in a metadata dictionary is data about the file, not content, and treating it as content is
 * how a prompt injection gets a path into retrieval.
 *
 * A content stream is decoded only when its whole `/Filter` chain is exactly `FlateDecode`, spelled
 * as a name or as a single-element array (ISO 32000-1 §7.4, Table 6). Anything else — another
 * filter, a longer chain, a `/Filter` value that could not be read — is refused with an
 * `unsupported_filter_*` note, and the whole document with it (see `wholeDocumentToLocalBox`).
 * So is a FlateDecode stream with a `/Predictor` (`UNDONE_PREDICTOR`), whose inflated bytes are not the
 * content. There is no third option, because the alternative is appending bytes whose encoding was never
 * decoded to the text layer, and that text would be quoted to users.
 *
 * Shown bytes are decoded as WinAnsi or Mac Roman when that is the one encoding the document names
 * (`pdf-encoding.ts`). One that names another, or both, goes to the local box, and so does one that names
 * none and shows a byte outside printable ASCII (owner decision, #650). Text drawn through a Form XObject
 * is not followed: such a document goes there too (#651). So does one whose words come out in pieces (#917).
 */

export interface ExtractionLimits {
  /** Plan §7.5 meters the pilot goal at 100 pages; the parser refuses more rather than truncating. */
  maxPages: number;
  /**
   * Characters of all pages, the blank line between two counted. Past it the document fails rather than
   * lose its last pages (owner decision, #865). Half of what `complete_parse_job_v1` and
   * `write_chunks_v1` store (2,000,000 characters, 2,000 rows), so that its chunks fit too.
   */
  maxTextChars: number;
  /** Characters of one page: it is one artifact, whose `body_text` holds no more (`MAX_BODY_TEXT_CHARS`). */
  maxPageChars: number;
  /**
   * Total inflated bytes across all streams of one document, give or take the decoder chunk that
   * crosses a limit. An object stream whose inflate fails before the pages is charged what it was
   * allowed (it may have decoded that much first). A failed inflate after that (a page's, or an
   * object stream's retried after the pages) ends the document's inflating, so it is not charged.
   */
  maxDecompressedBytes: number;
  /**
   * Bytes of one page's content streams together, inflated or stored uncompressed, each counted as often
   * as the page lists it: they are joined and held whole. Past it the document goes to the local box, with
   * no pages (owner decisions on #614 and #959, ADR-0026).
   */
  maxPageStreamBytes: number;
}

export const DEFAULT_EXTRACTION_LIMITS: ExtractionLimits = {
  maxPages: 200,
  maxTextChars: 1_000_000,
  maxPageChars: 100_000,
  maxDecompressedBytes: 64 * 1024 * 1024,
  maxPageStreamBytes: 16 * 1024 * 1024,
};

const DICT_WINDOW = 4096;
/**
 * Object streams `readObjectStreams` inflates; past it the rest are unread, so their objects are
 * unknown and the font unverified. Writers pack ~100-200 objects per stream (§7.5.7), so even a
 * large document has tens; the cap bounds a flood of tiny ones, each a separate inflate, to a few
 * milliseconds.
 */
const MAX_OBJECT_STREAMS = 256;
/**
 * Longest object-stream header read (`N` pairs of integers before `/First`, §7.5.7): room for some
 * 80,000 objects in one stream, far past the ~100-200 writers pack. Past it the stream routes, so a
 * hostile `/First` cannot make the header scan as long as the decompression budget.
 */
const MAX_OBJECT_STREAM_HEADER = 1024 * 1024;
/**
 * Object streams are inflated before the pages, out of the one decompression budget: at most a
 * quarter of it (16 MiB at the default), and what they spend (what they inflated, and the share a
 * failed inflate was allowed) is taken off what the page content may inflate, so a document inflates
 * no more than `maxDecompressedBytes` in total, give or take what `ExtractionLimits` allows (the
 * decoder chunk that crosses a limit). Writers' object streams are small (the local
 * corpus: 10 KB at most per file); past the share a stream is unindexed, so a tree in it routes, and
 * `objectStreamNote` inflates it once more against what the pages left, as it did before the index. A
 * page that runs out of budget after object streams spent part of it routes
 * (`decompression_budget_exceeded`, `no_text_layer`) rather than failing: with the whole budget it
 * might have fit.
 */
const OBJECT_STREAM_BUDGET_SHARE = 4;

/**
 * Whether an object stream's header (the bytes before `/First`) names one of `objects`: the first
 * integer of each `number offset` pair. One pass over the bytes, no strings: a header of 64 MB of
 * digits read with a regex took seconds and gigabytes.
 */
function headerNamesAny(data: Uint8Array, first: number, objects: ReadonlySet<number>): boolean {
  const end = Math.min(first, data.byteLength);
  let integers = 0;
  let value = -1;
  for (let i = 0; i <= end; i += 1) {
    const byte = i < end ? (data[i] as number) : 0x20;
    if (byte >= 0x30 && byte <= 0x39) {
      value = (value < 0 ? 0 : value * 10) + (byte - 0x30);
    } else if (value >= 0) {
      if (integers % 2 === 0 && objects.has(value)) return true;
      integers += 1;
      value = -1;
    }
  }
  return false;
}
/**
 * Content-stream references allowed per *allowed* page: the document-wide budget is
 * `maxPages x 16` (3,200 at the default), counted after an indirect `/Contents` array is expanded,
 * whatever the document's own page count; past it the document is refused as
 * `content_reference_budget_exceeded`. Writers put a page in one stream or a handful (one per
 * incremental edit or layer), so this is far above real files and still lets one page carry
 * hundreds. What it bounds is a few bytes of `[5 0 R 5 0 R ...]` fanning out into thousands of
 * reads and inflates.
 */
const CONTENT_REFERENCES_PER_PAGE = 16;
/**
 * Stored bytes the content references of one document may read: twice the file plus this. Each
 * reference copies its stream into the page and reads it (or inflates it, and the decompression
 * budget meters only the output), so without a byte meter `[80 0 R 80 0 R ...]` over a 1 MB stream
 * read 1 MB per repeat: 200 ran the heap out. Distinct streams are disjoint spans of the file, so
 * only repeats can pass it: a small stream shared by every page (qpdf repeating a page) still fits.
 * Past it the document goes to the local box (`content_reference_budget_exceeded`, `no_text_layer`),
 * not `parse_failed`: N pages sharing one stream of S stored bytes pass it once N x S is over twice
 * the file plus 1 MiB, and such a file (a form page repeated 60 times) is valid.
 */
const CONTENT_REPEAT_BYTES = 1024 * 1024;
/** Page-tree depth (§7.7.3.2); a balanced tree this deep holds far more pages than `maxPages`. */
const MAX_TREE_DEPTH = 16;
/** No object has this number: a `/Contents` entry that is there but gave no reference resolves to nothing. */
const UNREAD_CONTENTS = -1;
/** The note for a content stream whose `/Predictor` (§7.4.4.4) is not undone, or cannot be checked. */
const UNDONE_PREDICTOR = "unsupported_filter_predictor";
const NAME_END = String.raw`(?![^\s()<>[\]{}/%])`;
const TYPE_CATALOG = new RegExp(String.raw`/Type\s*/Catalog${NAME_END}`);
const TYPE_PAGES = new RegExp(String.raw`/Type\s*/Pages${NAME_END}`);
const TYPE_PAGE = new RegExp(String.raw`/Type\s*/Page${NAME_END}`);
const EMPTY_CONTENTS = /\/Contents\s*\[\s*\]/;

/**
 * A page's `/Contents` references, read from the page's whole dictionary (`dictOf`'s window would
 * hide a `/Contents` written after a long `/Annots` array, as Word-style writers do). Absent, or an
 * empty array, the page is empty (ISO 32000-1 §7.7.3.3, Table 30) but still takes its page number, or
 * every later page's F12 locator would be off by one. Any other value (a string, an array with an
 * element that is no reference) is not empty but unread: `UNREAD_CONTENTS`, which routes. A dictionary
 * whose own level is unknown (`ownLevelText`) is searched whole, and one that says `/Contents` anywhere
 * and gives no reference routes too: it may be the page's. So does one that does not close within its
 * object and gives none (cut at the `endobj` in `/T (where endobj goes)`): it may come after the cut.
 */
function pageContents(body: ObjectBody): number[] {
  const dict = wholeDict(body);
  const own = ownLevelText(dict);
  if (own !== null) {
    const refs = ownReferences(own, "/Contents");
    return refs === undefined ? [] : (refs ?? [UNREAD_CONTENTS]);
  }
  const text = withoutComments(dict);
  const refs = referenceNumbers(text, "/Contents");
  if (refs.length > 0 || EMPTY_CONTENTS.test(text)) return refs;
  const closes = dictionaryEnd(body.bytes, body.span.bodyStart, body.span.bodyEnd) >= 0;
  return closes && !text.includes("/Contents") ? [] : [UNREAD_CONTENTS];
}

/**
 * One object's body: a top-level span of the file, or one object's slice of an inflated object
 * stream (ISO 32000-1 §7.5.7). `span` indexes into `bytes`, so the same readers serve both.
 */
interface ObjectBody {
  bytes: Uint8Array;
  span: PdfObjectSpan;
  /** Held in an object stream, so never a stream itself (§7.5.7), whatever its bytes say. */
  compressed: boolean;
}

/**
 * `/Contents` is a stream or an array of streams, and the array may itself be indirect (§7.7.3.3):
 * `expand` turns a reference to such an array into its elements, one level only (the spec allows
 * only streams inside). Both lookups are memoized per object, and `readStream` sees the file cut at
 * the object's end, so finding an object costs one bounded scan however many times it is referenced.
 * Reading it costs its stored bytes every time; those are metered (`CONTENT_REPEAT_BYTES`). An
 * object in an object stream is never a stream, but may be the indirect array.
 *
 * `predicted` holds the FlateDecode streams with a `/Predictor` this parser does not undo. Decided here,
 * while object streams are held: `/DecodeParms` may be a reference to an object in one. Each object
 * so named is read once, and told to `onRead` (a revision of it elsewhere makes the answer stale).
 */
function contentResolver(
  bytes: Uint8Array,
  bodyOf: (objectNumber: number) => ObjectBody | undefined,
  onRead: (objectNumber: number) => void,
) {
  const predicted = new Set<PdfStreamData>();
  /** A reference to parameters, read once each: `follow` says what a reference inside them gives. */
  const parmsReader = (follow: (ref: number) => boolean, inArray: boolean) => {
    const known = new Map<number, boolean>();
    return (ref: number): boolean => {
      let predicts = known.get(ref);
      if (predicts === undefined) {
        onRead(ref);
        const body = bodyOf(ref);
        predicts = !body || parmsMayPredict(body.bytes, body.span.bodyStart, body.span.bodyEnd, follow, inArray);
        known.set(ref, predicts);
      }
      return predicts;
    };
  };
  // One reference, and one more from an array it names; a longer chain is not followed, and routes.
  const parmsOf = parmsReader(parmsReader(() => true, true), false);
  const streams = new Map<number, PdfStreamData | null>();
  const expansions = new Map<number, readonly number[]>();
  const streamOf = (ref: number): PdfStreamData | null => {
    let stream = streams.get(ref);
    if (stream === undefined) {
      const body = bodyOf(ref);
      stream = body && !body.compressed ? readStream(bytes.subarray(0, body.span.bodyEnd), body.span) : null;
      if (body && stream && isFlateOnlyChain(stream.filters)) {
        const start = body.span.bodyStart;
        if (streamMayPredict(bytes, start, start + stream.dict.length, parmsOf)) predicted.add(stream);
      }
      streams.set(ref, stream);
    }
    return stream;
  };
  const expand = (ref: number): readonly number[] => {
    let refs = expansions.get(ref);
    if (refs === undefined) {
      const body = bodyOf(ref);
      refs = (body && !streamOf(ref) ? readReferenceArray(body.bytes, body.span) : null) ?? [ref];
      expansions.set(ref, refs);
    }
    return refs;
  };
  return { streamOf, expand, predicted };
}

export interface ExtractedPage {
  /** 1-based page number, taken from the page-tree order (F12 locators). */
  page: number;
  text: string;
}

export type ExtractionOutcome = "extracted" | "no_text_layer" | "parse_failed";

export interface PdfExtraction {
  outcome: ExtractionOutcome;
  pages: ExtractedPage[];
  /** Page texts joined; empty unless something was really extracted. */
  text: string;
  notes: string[];
}

/**
 * Whether an object's dictionary says `/Type /Catalog`. The byte search first, over the uncut window:
 * the regex needs the window as a string, and building one per object is what made a search over
 * every compressed slice slow (`sliceLatin1` is a character at a time).
 */
function isCatalog(body: ObjectBody): boolean {
  const { bytes, span } = body;
  const window = bytes.subarray(span.bodyStart, Math.min(span.bodyEnd, span.bodyStart + DICT_WINDOW));
  return indexOfAscii(window, "/Catalog") >= 0 && TYPE_CATALOG.test(dictOf(body));
}

/**
 * Whether an object's dictionary may say `/Type /Page`: the byte search `isCatalog` makes, for
 * `/Page`, over the uncut window; `dictOf` decides.
 */
function mayBePage({ bytes, span }: ObjectBody): boolean {
  return indexOfAscii(bytes.subarray(span.bodyStart, Math.min(span.bodyEnd, span.bodyStart + DICT_WINDOW)), "/Page") >= 0;
}

/** §7.2.2 white-space characters: NUL, tab, LF, FF, CR and space. */
const PDF_WHITESPACE = new Set([0x00, 0x09, 0x0a, 0x0c, 0x0d, 0x20]);

/**
 * The end of the dictionary `bytes[start, end)` opens with (after any whitespace): the index just past
 * the `>>` that closes its first `<<`. Nested dictionaries are counted, and literal strings (escapes
 * and nesting, §7.3.4.2), hex strings and comments are skipped, so a `>>` or a `stream` inside a
 * string ("(flow > stream bank)") is not the end. -1 when the bytes do not open with a dictionary or
 * it does not close before `end`. One pass, no strings built.
 */
function dictionaryEnd(bytes: Uint8Array, start: number, end: number): number {
  let i = start;
  while (i < end && PDF_WHITESPACE.has(bytes[i] as number)) i += 1;
  if (i + 1 >= end || bytes[i] !== 0x3c || bytes[i + 1] !== 0x3c) return -1;
  let depth = 0;
  while (i < end) {
    const byte = bytes[i] as number;
    if (byte === 0x3c && i + 1 < end && bytes[i + 1] === 0x3c) {
      depth += 1;
      i += 2;
    } else if (byte === 0x3e && i + 1 < end && bytes[i + 1] === 0x3e) {
      depth -= 1;
      i += 2;
      if (depth === 0) return i;
    } else if (byte === 0x3c) {
      // A hex string: to its `>`.
      i += 1;
      while (i < end && bytes[i] !== 0x3e) i += 1;
      i += 1;
    } else if (byte === 0x28) {
      let nesting = 1;
      i += 1;
      while (i < end && nesting > 0) {
        const inString = bytes[i] as number;
        if (inString === 0x5c) {
          i += 2;
          continue;
        }
        if (inString === 0x28) nesting += 1;
        else if (inString === 0x29) nesting -= 1;
        i += 1;
      }
    } else if (byte === 0x25) {
      while (i < end && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i += 1;
    } else {
      i += 1;
    }
  }
  return -1;
}

/**
 * An object's dictionary window: its first `DICT_WINDOW` bytes, cut at the end of its dictionary
 * when the `stream` keyword follows it (§7.3.8), so the bytes a content stream shows (a page reading
 * "<< /Type /Catalog >>") are never taken for its dictionary. The end is the real one
 * (`dictionaryEnd`): a `> stream` inside a string of the dictionary does not cut it. A dictionary
 * longer than the window is not cut (its stream, if any, is past the window). An object in an object
 * stream is never a stream (§7.5.7), so its window is not cut. Linear in the window.
 */
function dictBytes({ bytes, span, compressed }: ObjectBody): Uint8Array {
  const window = bytes.subarray(span.bodyStart, Math.min(span.bodyEnd, span.bodyStart + DICT_WINDOW));
  if (compressed) return window;
  const close = dictionaryEnd(window, 0, window.length);
  if (close < 0) return window;
  let at = close;
  while (at < window.length && PDF_WHITESPACE.has(window[at] as number)) at += 1;
  return indexOfAscii(window.subarray(at, at + "stream".length), "stream") === 0 ? window.subarray(0, close) : window;
}

/**
 * An object's whole dictionary, not `dictOf`'s window: writers put a long inline `/AcroForm`,
 * `/PageLabels` or `/OCProperties` before a catalog's `/Pages`, and long inheritable `/Resources`
 * before a `/Pages` node's `/Kids`. A compressed object is its own slice of the object stream
 * (entries are disjoint); a top-level one ends at its dictionary's `>>`, so a stream's bytes are
 * never read for it. Read for the one catalog picked and once for each page-tree node, so linear.
 */
function fullDict(body: ObjectBody): string {
  if (body.compressed) return wholeDict(body);
  const close = dictionaryEnd(body.bytes, body.span.bodyStart, body.span.bodyEnd);
  return close < 0 ? dictOf(body) : sliceLatin1(body.bytes, body.span.bodyStart, close);
}

/**
 * The trailer's `/Root` (§7.5.5) from the newest trailer in `tail`: the last `/Root N G R`, since an
 * incremental update appends its trailer (or cross-reference stream dictionary, §7.5.8) after the
 * old one, and both may fall in the window.
 */
function lastRootReference(tail: string): number | undefined {
  let last: number | undefined;
  for (const match of tail.matchAll(/\/Root\s+(\d+)\s+\d+\s+R/g)) last = Number(match[1]);
  return last;
}

function dictOf(body: ObjectBody): string {
  const window = dictBytes(body);
  return sliceLatin1(window, 0, window.length);
}

/** §7.2.2 white space, as `PDF_WHITESPACE`, for one character of a latin1 string (or none). */
const isWhiteSpace = (ch: string | undefined): boolean =>
  ch === " " || ch === "\t" || ch === "\r" || ch === "\n" || ch === "\f" || ch === "\x00";

/**
 * A `/Pages` node's kids in order (§7.7.3.2), read from its whole dictionary: `dictOf`'s window hid
 * a `/Kids` written after long inheritable `/Resources` (§7.7.3.4), and the node's pages were left
 * out with no note. Null when how many pages the node holds is unknown, which routes: no `/Kids` was
 * found (it is a required key; a dictionary that never balances is still read through the window), or
 * its value is not an array of references (unclosed, not an array, or holding anything else: that kid
 * would be left out).
 */
function pageTreeKids(body: ObjectBody): number[] | null {
  const own = ownLevelText(fullDict(body));
  if (own !== null) return ownReferences(own, "/Kids") ?? null;
  const dict = withoutComments(fullDict(body));
  const kids = referenceNumbers(dict, "/Kids");
  let at = dict.indexOf("/Kids");
  if (at < 0) return null;
  if (kids.length > 0) return kids;
  at += "/Kids".length;
  while (isWhiteSpace(dict[at])) at += 1;
  if (dict[at] !== "[") return null;
  at += 1;
  while (isWhiteSpace(dict[at])) at += 1;
  return dict[at] === "]" ? kids : null;
}

function wholeDict({ bytes, span }: ObjectBody): string {
  return sliceLatin1(bytes, span.bodyStart, span.bodyEnd);
}

const ESCAPES: Record<string, string> = {
  n: "\n",
  r: "\r",
  t: "\t",
  b: "\b",
  f: "\f",
  "(": "(",
  ")": ")",
  "\\": "\\",
};

/**
 * A PDF literal string `(...)`, with the spec's escape forms; nesting is counted, as the spec says. Returns
 * the index after it. Its bytes go to `emit` in runs up to each escape, never as one text: one string may be
 * the whole of a page's content.
 */
function readLiteral(content: string, at: number, emit?: (run: string) => void): number {
  let depth = 1;
  let i = at + 1;
  let from = i;
  while (i < content.length) {
    const ch = content.charCodeAt(i);
    if (ch === 0x5c) {
      emit?.(content.slice(from, i));
      from = content.length; // a backslash that ends the content is dropped
      const nextCh = content[i + 1];
      if (nextCh === undefined) break;
      if (nextCh === "\r" || nextCh === "\n") {
        // A line-continuation backslash: the newline pair is not content.
        i += 2;
        if (nextCh === "\r" && content[i] === "\n") i += 1;
        from = i;
        continue;
      }
      if (nextCh >= "0" && nextCh <= "7") {
        let octal = "";
        let j = i + 1;
        while (j < content.length && octal.length < 3) {
          const digit = content[j] as string;
          if (digit < "0" || digit > "7") break;
          octal += digit;
          j += 1;
        }
        // Three digits reach 0o777; §7.3.4.2 ignores the overflow, so the value is one byte.
        emit?.(String.fromCharCode(Number.parseInt(octal, 8) & 0xff));
        i = j;
        from = i;
        continue;
      }
      emit?.(ESCAPES[nextCh] ?? nextCh);
      i += 2;
      from = i;
      continue;
    }
    if (ch === 0x28) depth += 1;
    else if (ch === 0x29 && --depth === 0) {
      emit?.(content.slice(from, i));
      return i + 1;
    }
    i += 1;
  }
  emit?.(content.slice(from));
  return content.length;
}

/** A hex digit's value (§7.3.4.3), or -1. */
function hexValue(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  const lower = code | 0x20;
  return lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : -1;
}

/** A hex string `<...>`, read as `readLiteral` does: pairs of digits, any other character skipped, an odd last digit padded. */
function readHex(content: string, at: number, emit?: (run: string) => void): number {
  const close = content.indexOf(">", at + 1);
  const end = close < 0 ? content.length : close;
  const next = close < 0 ? content.length : close + 1;
  if (!emit) return next;
  const chunk = new Uint8Array(Math.min(SHOWN_CHUNK, (end - at) >> 1));
  let filled = 0;
  const put = (byte: number): void => {
    if (filled === chunk.length) {
      emit(sliceLatin1(chunk, 0, filled));
      filled = 0;
    }
    chunk[filled++] = byte;
  };
  let high = -1;
  for (let i = at + 1; i < end; i += 1) {
    const digit = hexValue(content.charCodeAt(i));
    if (digit < 0) continue;
    if (high < 0) high = digit;
    else {
      put(high * 16 + digit);
      high = -1;
    }
  }
  if (high >= 0) put(high * 16);
  emit(sliceLatin1(chunk, 0, filled));
  return next;
}

const isDelimiter = (ch: string): boolean => " \t\r\n\f()<>[]{}/%".includes(ch);

/**
 * Where an inline image's data ends (§8.9.7): the index just past the first `EI` after `from` that
 * follows white space and is followed by white space, a delimiter or the end of the content; -1 when
 * there is none. The data is raw bytes, so any other `EI` in it is two of them, not the operator.
 * One forward search: each `EI` is found once.
 */
function inlineImageEnd(content: string, from: number): number {
  for (let at = content.indexOf("EI", from + 1); at >= 0; at = content.indexOf("EI", at + 1)) {
    const after = content[at + 2];
    if (isWhiteSpace(content[at - 1]) && (after === undefined || isWhiteSpace(after) || isDelimiter(after))) return at + 2;
  }
  return -1;
}

/** Shown characters decoded at once. */
const SHOWN_CHUNK = 8192;

/**
 * A page's shown text as it is stored: no space or tab before a newline, no empty line, trimmed. Exactly
 * what `.replace(/[ \t]+\n/g, "\n").replace(/\n{2,}/g, "\n").trim()` gives, one character at a time.
 *
 * Only what fits `held` is kept: past it the page is over its limit and is only counted (a write past the
 * end of a typed array does nothing), so a run of any length costs no memory.
 */
export class PageText {
  /** Characters up to the last one that is not white space: the length of the text. */
  length = 0;
  readonly glyphs: GlyphCodeCount = { shown: 0, codes: 0 };
  private readonly held: Uint16Array;
  /** Where the next character goes, after white space that may yet be dropped. */
  private at = 0;
  /** Just after the last character that is no space or tab, and whether that one is a newline. */
  private lineEnd = 0;
  private atNewline = false;
  /** No-break spaces since the last character that is not white space: glyphs, unless the trim drops them. */
  private noBreakSpaces = 0;

  constructor(held: Uint16Array) {
    this.held = held;
  }

  push(run: string): void {
    for (let i = 0; i < run.length; i += 1) {
      const code = run.charCodeAt(i);
      const blank = code === 0x20 || code === 0x09;
      // What `trim()` strips, of the characters a decoded byte can be.
      const white = blank || (code >= 0x0a && code <= 0x0d) || code === 0xa0;
      if (white && this.length === 0) continue;
      if (code === 0x0a) {
        this.at = this.lineEnd;
        if (this.atNewline) continue;
      }
      this.held[this.at++] = code;
      if (blank) continue;
      this.lineEnd = this.at;
      this.atNewline = code === 0x0a;
      if (code === 0xa0) this.noBreakSpaces += 1;
      if (white) continue;
      this.length = this.at;
      this.glyphs.shown += 1 + this.noBreakSpaces;
      this.noBreakSpaces = 0;
      if (code < 0x20 || code === 0xfffd) this.glyphs.codes += 1;
    }
  }

  /** The text, or as much of it as was held. */
  toString(): string {
    const text = this.held.subarray(0, this.length);
    const parts: string[] = [];
    for (let at = 0; at < text.length; at += SHOWN_CHUNK) {
      parts.push(String.fromCharCode.apply(null, text.subarray(at, at + SHOWN_CHUNK) as unknown as number[]));
    }
    return parts.join("");
  }
}

interface ShownText {
  text: PageText;
  /** An inline image never ended, so the rest of the content after its `BI` was not read. */
  imageUnclosed: boolean;
  /** With no encoding to decode by: a shown string holds a byte outside 0x20-0x7E. */
  undecoded: boolean;
  /** A `Do` drew an XObject: an image, or a form that may show text of its own. */
  drawsXObject: boolean;
  lines: LineCount;
}

interface LineCount {
  /** Lines that are not blank. */
  shown: number;
  /**
   * Of those, word pieces: `isWordPiece`, with a break beside them that was assumed, not read, and next
   * to another such line. A unit or a mark alone between longer lines or numbers is no piece.
   */
  pieces: number;
}

/**
 * Whether a line is short enough to be a piece of a word: one or two characters, a Latin letter among
 * them and no digit. So a table of numbers or of codes such as `A1` holds none, nor does a script
 * written without spaces, where one character may be a word.
 */
export function isWordPiece(line: string): boolean {
  const text = line.trim();
  return text.length <= 2 && /\p{Script=Latin}/u.test(text) && !/\d/.test(text);
}

/** Fewer lines prove nothing; so short a page of pieces is under `MIN_CHARS_PER_PAGE` anyway. */
const MIN_PIECE_SAMPLE = 20;

/**
 * True when at least two lines in five are word pieces: some writers (a Mac's "Save as PDF") place every
 * run of a word under a `cm` of its own, so each became a line, no search finds the word and no quote of
 * it is verbatim (owner decision, #917). Such files hold 52% to 64%: digits, full stops and longer runs
 * are lines too. A readable table reaches it only where every cell has a `cm` of its own and columns of
 * one or two letters (yes and no) stand side by side; that costs one OCR run (measured in #936).
 */
function wordsInPieces({ shown, pieces }: LineCount): boolean {
  return shown >= MIN_PIECE_SAMPLE && pieces * 5 >= shown * 2;
}

/**
 * A `TJ` offset at or below this, in thousandths of the font size, is a gap between words (owner
 * decision, #649): kerning pairs stay within about 150, word gaps are some 220 to 333 and more.
 */
const WORD_GAP = -200;
/** Positions this close are one: writers round them to a few decimals. */
const SAME_POSITION = 0.001;
/** Graphics states (`q`) kept; past it, what `Q` restores is unknown and compares with nothing. */
const MAX_SAVED_STATES = 512;
/** Raised text (`Ts`) held until it ends, to see whether it is only digits and signs. A longer one is no superscript. */
const MAX_RAISED_CHARS = 64;

/**
 * Text-showing operators only: `Tj`, `TJ`, `'`, `"` yield strings. Numbers are read for where the
 * words are, never as content: without a font engine a glyph's width is unknown, but two gaps show
 * without one (#649). A `TJ` offset of `WORD_GAP` or lower is a space, and so is a move along the
 * baseline (`Td`, `TD`, `Tm`, or another text object), unless either side has one already. Text on
 * another baseline starts a new line, as `T*`, `'` and `"` always do, and so does text that goes back to
 * where the last one started: it is drawn over it, not moved along the line. Positions compare only
 * under one `cm` matrix and unrotated; any other move ends the line. Graphics operators are structure
 * and are dropped.
 *
 * An inline image (`BI` keys and values `ID` data `EI`, §8.9.7) is skipped whole. Its data is raw
 * pixel bytes: read as content, a `(` among them opened a string that took the rest of the page.
 * Its keys and values are tokenised as usual (an indexed colour space's lookup is a string) and
 * nothing among them is shown.
 *
 * Digits and signs shown with a positive text rise (`Ts`) are stored as Unicode superscripts (#1133). One
 * that is moved up with `Td` or `Tm` instead is not known to be one, and starts a line as other text does.
 *
 * No string, line or list of operands is held, since any of them may be as long as the content: the
 * operands of an operator that shows text are read a second time, straight into the page's text.
 */
function contentText(content: string, encoding: SimpleEncoding | null, held: Uint16Array): ShownText {
  const text = new PageText(held);
  /** The line's first characters, white space collapsed: four tell whether it is blank or a word piece. */
  let line = "";
  /** The line's last character; empty when it has none. */
  let last = "";
  /** The last six numbers outside an array: as many as any operator read here takes. */
  const numbers: number[] = [];
  /** The array's offsets since its last string, added up. */
  let offset = 0;
  let i = 0;
  // Between a `BI` and the `EI` that ends its image.
  let inImage = false;

  // The text line matrix (§9.4.2), and the leading.
  let [a, b, c, d, e, f] = [1, 0, 0, 1, 0, 0];
  let leading = 0;
  /** Which `cm` matrix is in force: a number for each, not its value. */
  let ctm = 0;
  let matrices = 0;
  let rise = 0;
  const saved: { ctm: number; leading: number; rise: number }[] = [];
  let unsaved = 0;
  /** Since the last string: the position was set, or a word gap was read. */
  let moved = false;
  let gap = false;
  /** Where the last string placed by a move starts; NaN compares with nothing. */
  let shownStart = Number.NaN;
  let shownBaseline = Number.NaN;
  let shownCtm = 0;
  let undecoded = false;
  let drawsXObject = false;
  const lines: LineCount = { shown: 0, pieces: 0 };
  /** The break before this line was assumed: the two positions could not be compared. */
  let startAssumed = false;
  /** Candidate pieces in a row, up to this line. */
  let run = 0;

  /** The raised text since text was last shown without a rise; `null` once it is too long to be a superscript. */
  let raised: string | null = "";
  const write = (piece: string, stored = piece): void => {
    text.push(stored);
    if (line.length < 4) line = (line + piece).replace(/\s+/g, " ").trimStart().slice(0, 4);
  };
  const endRaised = (): void => {
    if (raised !== null && raised !== "") write(raised, raise(raised));
    raised = "";
  };
  const endLine = (assumed = false): void => {
    endRaised();
    gap = false;
    if (last === "") return;
    // A blank line is dropped from the text, so it parts nothing.
    if (line !== "") {
      lines.shown += 1;
      run = (startAssumed || assumed) && isWordPiece(line) ? run + 1 : 0;
      // The second in a row makes the first one count as well.
      if (run > 1) lines.pieces += run === 2 ? 2 : 1;
    }
    startAssumed = assumed;
    text.push("\n");
    line = "";
    last = "";
  };
  const move = (tx: number, ty: number): void => {
    e += tx * a + ty * c;
    f += tx * b + ty * d;
    moved = true;
  };
  const show = (bytes: string): void => {
    for (let at = 0; at < bytes.length; at += SHOWN_CHUNK) {
      // 0x00 is a legal byte in a string (`\000`, `<00>`), but Postgres `text` and `jsonb` reject U+0000,
      // which failed the whole parse job. It becomes U+FFFD, as `decodeXmlText` does for `&#0;`.
      let piece = bytes.slice(at, at + SHOWN_CHUNK).replaceAll("\0", "\uFFFD");
      if (encoding) piece = decodeShown(piece, encoding);
      else if (!undecoded) undecoded = /[^\x20-\x7e]/.test(piece);
      if (moved || ctm !== shownCtm) {
        const baseline = a > 0 && b === 0 ? f : Number.NaN;
        const alongLine = Math.abs(baseline - shownBaseline) <= SAME_POSITION && Math.abs(e - shownStart) > SAME_POSITION;
        if (ctm === shownCtm && alongLine) gap = true;
        else endLine(ctm !== shownCtm || Number.isNaN(baseline - shownBaseline));
        shownStart = e;
        shownBaseline = baseline;
        shownCtm = ctm;
        moved = false;
      }
      if (gap || !(rise > 0)) endRaised();
      if (gap && /\S/.test(last) && !/^\s/.test(piece)) piece = ` ${piece}`;
      gap = false;
      last = piece.at(-1) as string;
      if (rise > 0 && raised !== null && raised.length + piece.length <= MAX_RAISED_CHARS) {
        raised += piece;
        continue;
      }
      if (rise > 0) {
        if (raised !== null) write(raised);
        raised = null;
      }
      write(piece);
    }
  };
  /** Reads on from `from` to the next operator, or the end, and returns its index. Its strings are shown, or skipped. */
  const readOperands = (from: number, shown?: (bytes: string) => void): number => {
    let at = from;
    let inArray = false;
    numbers.length = 0;
    offset = 0;
    while (at < content.length) {
      const ch = content[at] as string;
      if (isWhiteSpace(ch)) {
        at += 1;
      } else if (ch === "%") {
        while (at < content.length && content[at] !== "\n" && content[at] !== "\r") at += 1;
      } else if (ch === "(" || (ch === "<" && content[at + 1] !== "<")) {
        if (shown && offset <= WORD_GAP) gap = true;
        offset = 0;
        at = (ch === "(" ? readLiteral : readHex)(content, at, shown);
      } else if (ch === "<") {
        at += 2;
      } else if (ch === "[" || ch === "]" || ch === "{" || ch === "}") {
        inArray = ch === "[";
        at += 1;
      } else if (ch === "/") {
        at += 1;
        while (at < content.length && !isDelimiter(content[at] as string)) at += 1;
      } else if (/[-+.0-9]/.test(ch)) {
        const start = at;
        while (at < content.length && /[-+.0-9eE]/.test(content[at] as string)) at += 1;
        const value = Number.parseFloat(content.slice(start, at));
        if (inArray) offset += value || 0;
        else if (numbers.push(value) > 6) numbers.shift();
      } else if (/[A-Za-z'"*]/.test(ch)) {
        return at;
      } else {
        at += 1;
      }
    }
    return at;
  };

  while (i < content.length) {
    const operands = i;
    const start = readOperands(operands);
    i = start;
    while (i < content.length && /[A-Za-z0-9'"*]/.test(content[i] as string)) i += 1;
    const operator = content.slice(start, i);
    /** The operator's numbers, counted from the last; NaN when it has too few. */
    const operand = (fromLast: number): number => numbers.at(-fromLast) ?? Number.NaN;
    if (inImage) {
      if (operator === "ID") {
        const end = inlineImageEnd(content, i);
        if (end < 0) break;
        i = end;
        inImage = false;
      }
    } else if (operator === "BI") {
      inImage = true;
    } else if (operator === "Tj" || operator === "TJ") {
      readOperands(operands, show);
      if (offset <= WORD_GAP) gap = true;
    } else if (operator === "'" || operator === '"' || operator === "T*") {
      endLine();
      move(0, -leading);
      if (operator !== "T*") readOperands(operands, show);
    } else if (operator === "Td" || operator === "TD") {
      if (operator === "TD") leading = -operand(1);
      move(operand(2), operand(1));
    } else if (operator === "Tm") {
      [a, b, c, d, e, f] = [operand(6), operand(5), operand(4), operand(3), operand(2), operand(1)];
      moved = true;
    } else if (operator === "BT") {
      [a, b, c, d, e, f] = [1, 0, 0, 1, 0, 0];
      moved = true;
    } else if (operator === "ET") {
      moved = true;
    } else if (operator === "TL") {
      leading = operand(1);
    } else if (operator === "Ts") {
      rise = operand(1);
    } else if (operator === "cm") {
      ctm = matrices += 1;
    } else if (operator === "q") {
      if (saved.length < MAX_SAVED_STATES) saved.push({ ctm, leading, rise });
      else unsaved += 1;
    } else if (operator === "Q") {
      const state = unsaved > 0 ? undefined : saved.pop();
      if (unsaved > 0) unsaved -= 1;
      ctm = state ? state.ctm : (matrices += 1);
      if (state) leading = state.leading;
      rise = state?.rise ?? 0;
    } else if (operator === "Do") {
      drawsXObject = true;
    }
  }
  endLine();
  return { text, imageUnclosed: inImage, undecoded, drawsXObject, lines };
}

/** A sample smaller than this proves nothing: `(\001)` or a LaTeX minus `(\0001)` is one glyph. */
const MIN_GLYPH_SAMPLE = 8;

interface GlyphCodeCount {
  /** Non-whitespace characters. */
  shown: number;
  /** Of those, C0 controls and U+FFFD (a NUL, or a byte the document's encoding leaves undefined). */
  codes: number;
}

/**
 * True when text of at least `MIN_GLYPH_SAMPLE` non-whitespace characters is at least half control
 * characters (C0, or U+FFFD from a NUL). That is not text: it is glyph codes this parser does not
 * decode (no CMap, pdf-format.ts). Before NUL became U+FFFD such codes failed loudly in Postgres;
 * they must not now be stored as garbage. Real text with a stray NUL stays far below half.
 *
 * Composite (`/Type0`) fonts are caught structurally by `objectStreamNote`, whatever their glyph
 * ids look like, and other simple-font encodings by their names (`encodingOf`). What is left for this
 * heuristic is a font with an encoding of its own beside one that names WinAnsi or Mac Roman; a page of
 * such codes mixed with enough real text to stay under half still gets through.
 */
function looksLikeGlyphCodes({ shown, codes }: GlyphCodeCount): boolean {
  return shown >= MIN_GLYPH_SAMPLE && codes * 2 >= shown;
}

/**
 * The whole document goes to the local box (T-211), as `scan_truncated` and `page_budget_exceeded`
 * fail the whole document rather than publish some of its pages: storing the readable pages without
 * the glyph-code ones, or without a page behind a filter this parser cannot decode, would be a
 * partial document that looks complete. `no_text_layer`, not `parse_failed`: the file is sound, it
 * just needs a reader this one is not (docs/contracts/knowledge-and-jobs.md "Extract": PDFs that
 * fail the text-layer check go to the local-box pull worker).
 */
function wholeDocumentToLocalBox(featureNotesList: readonly string[], ...reasons: string[]): PdfExtraction {
  return { outcome: "no_text_layer", pages: [], text: "", notes: [...featureNotesList, ...reasons, "no_text_layer"] };
}

/** The names that say how a document's strings are encoded: a composite font, and the simple encodings. */
const FONT_NAMES = ["Type0", ...ENCODING_NAMES];

/**
 * One current object stream (§7.5.7), inflated once before the page walk. `inflated` is false when
 * it was not read: past `MAX_OBJECT_STREAMS`, not a lone FlateDecode, with `/DecodeParms`, or an
 * inflate that failed or ran past the share. Its objects are then unknown, and it may hold a font.
 */
interface ObjectStreamRead {
  inflated: boolean;
  /**
   * The inflated bytes, held only while its objects may be read: dropped when it is not indexed
   * (`indexObjectStreams`), and once the pages' content streams are resolved.
   */
  data: Uint8Array | null;
  /** An unindexed stream's bytes before `/First`: all of it `objectStreamNote` still reads, leniently. */
  header: Uint8Array | null;
  /**
   * Set when it was not read only because the share ran out before or during this stream's inflate:
   * `objectStreamNote` inflates it once after the pages, against what they left (the budget it had
   * before the index), so an object stream the document never needed does not change its outcome.
   */
  retry: PdfStreamData | null;
  /** Which `FONT_NAMES` are anywhere in the inflated bytes (the font checks, on the one inflate). */
  names: ReadonlySet<string>;
  /** `/First`, or null when there is none or it is past `MAX_OBJECT_STREAM_HEADER`. */
  first: number | null;
  /**
   * The header's objects, or null when it did not parse cleanly or the object cap left no room for
   * it: those objects are unknown, and the header is read leniently only to find stale revisions.
   */
  entries: CompressedObjectEntry[] | null;
}

/**
 * A stream that was not read, fresh each time. Defensive: the reads are mutated after this (the
 * release before the pages inflate), but today the only write that reaches an unread record is
 * `data = null` over null, and `indexObjectStreams` skips a record with no data. A fresh record keeps
 * a later write to one stream from ever reaching every other unread stream, in this document or the
 * next.
 */
const unreadStream = (retry: PdfStreamData | null = null): ObjectStreamRead => ({
  inflated: false,
  data: null,
  header: null,
  retry,
  names: new Set(),
  first: null,
  entries: null,
});

/** An object stream's `/First` (§7.5.7), or null when there is none or it is past `MAX_OBJECT_STREAM_HEADER`. */
function firstOf(stream: PdfStreamData): number | null {
  const match = /\/First\s+(\d+)/.exec(stream.dict);
  return match && Number(match[1]) <= MAX_OBJECT_STREAM_HEADER ? Number(match[1]) : null;
}

/**
 * Inflates each current top-level object stream once, in file order. A superseded revision (the
 * stream's own number defined again later, §7.5.6) is not read: its objects' xref entries now point
 * into the new stream. An object stream is one whose dictionary names `/ObjStm`: a content stream
 * that shows the text "<< /Type /ObjStm >>" is not one. Linear: one window scan per object to find
 * them (the spans are disjoint), one bounded inflate and one header pass per stream, inflation
 * metered against `budgetBytes`.
 *
 * A failed inflate uses the share up, and is charged it (`spent`): it may have decoded all of it
 * before failing (a zip bomb, or damage near the end), so without that 256 such streams cost 256 shares, and the pages could inflate the whole
 * budget after it. Every later stream is left for `objectStreamNote`, which stops at the first that
 * fails, as the font check always did.
 */
async function readObjectStreams(
  bytes: Uint8Array,
  spans: readonly PdfObjectSpan[],
  byNumber: ReadonlyMap<number, PdfObjectSpan>,
  budgetBytes: number,
): Promise<{ streams: ObjectStreamRead[]; spent: number }> {
  const streams: ObjectStreamRead[] = [];
  let budgetLeft = budgetBytes;
  let spent = 0;
  for (const span of spans) {
    if (!hasNameToken(bytes.subarray(span.bodyStart, Math.min(span.bodyEnd, span.bodyStart + DICT_WINDOW)), "ObjStm")) continue;
    if (byNumber.get(span.objectNumber) !== span) continue;
    if (!hasNameToken(dictBytes({ bytes, span, compressed: false }), "ObjStm")) continue;
    // Each inflate has a fixed setup cost, so a flood of tiny object streams would cost more time
    // than its bytes suggest; past the cap the rest are unread, which routes (the safe side).
    if (streams.length >= MAX_OBJECT_STREAMS) {
      streams.push(unreadStream());
      break;
    }
    // Cut at the span: readStream's `stream` search and its `endstream` fallback (no usable
    // `/Length`) stay inside this object, so the scans over all object streams stay linear.
    const stream = readStream(bytes.subarray(0, span.bodyEnd), span);
    // A predictor (§7.4.4.4) leaves the inflated bytes row-tagged and differenced, which this parser
    // does not undo: any `/DecodeParms` is unread. `stream.dict` is latin1, one char per byte.
    if (
      !stream ||
      !isFlateOnlyChain(stream.filters) ||
      hasNameToken(bytes.subarray(span.bodyStart, span.bodyStart + stream.dict.length), "DecodeParms")
    ) {
      streams.push(unreadStream());
      continue;
    }
    const inflated = budgetLeft > 0 ? await inflateStream(stream, budgetLeft) : null;
    if (!inflated?.ok) {
      // Corrupt, it is unread for good; out of budget, it is retried after the pages. Either way it
      // may have decoded what it was allowed. One whose CR before `endstream` is ambiguous is charged
      // twice, as when each reading was an inflate of its own: more than it spent, the safe side.
      streams.push(unreadStream(inflated?.reason === "corrupt" ? null : stream));
      if (inflated) spent += budgetLeft * (inflated.reason === "corrupt" && stream.dataWithCr ? 2 : 1);
      budgetLeft = 0;
      continue;
    }
    budgetLeft -= inflated.data.byteLength;
    spent += inflated.data.byteLength;
    const data = inflated.data;
    const first = firstOf(stream);
    const countMatch = /\/N\s+(\d+)/.exec(stream.dict);
    // No `/N` reads as NaN, which no header matches.
    const entries = first === null ? null : parseObjectStreamHeader(data, first, Number(countMatch?.[1]));
    streams.push({ inflated: true, data, header: null, retry: null, names: nameTokensIn(data, FONT_NAMES), first, entries });
  }
  return { streams, spent };
}

interface CompressedIndex {
  /** Each object number's body in a current object stream (the first, when there are several). */
  bodies: Map<number, ObjectBody>;
  /** Every indexed body, in a fixed order: object streams in file order, each in header order. */
  inOrder: ObjectBody[];
  /** Numbers defined in an object stream and also at the top level, in another one, or twice in one. */
  ambiguous: Set<number>;
}

/**
 * Indexes the objects of every cleanly parsed object stream, while the total with the top-level
 * objects stays within `MAX_OBJECTS_SCANNED`. Past it the remaining streams are not indexed (their
 * headers are read leniently, as an unparsed one is): routed when needed, never `parse_failed`,
 * because a valid file of many small objects can reach the cap that today's top-level scan stays under.
 * An unindexed stream keeps only its header (at most `MAX_OBJECT_STREAM_HEADER` bytes): nothing
 * else of it is read again.
 */
function indexObjectStreams(
  streams: readonly ObjectStreamRead[],
  byNumber: ReadonlyMap<number, PdfObjectSpan>,
  capacity: number,
): CompressedIndex {
  const bodies = new Map<number, ObjectBody>();
  const inOrder: ObjectBody[] = [];
  const ambiguous = new Set<number>();
  let room = capacity;
  for (const stream of streams) {
    if (!stream.data) continue;
    if (stream.entries && stream.entries.length > room) room = -1;
    if (!stream.entries || room < 0) {
      stream.entries = null;
      stream.header = stream.first === null ? null : stream.data.slice(0, stream.first);
      stream.data = null;
      continue;
    }
    room -= stream.entries.length;
    for (const { objectNumber, start, end } of stream.entries) {
      const body: ObjectBody = { bytes: stream.data, span: { objectNumber, bodyStart: start, bodyEnd: end }, compressed: true };
      if (byNumber.has(objectNumber) || bodies.has(objectNumber)) ambiguous.add(objectNumber);
      if (!bodies.has(objectNumber)) bodies.set(objectNumber, body);
      inOrder.push(body);
    }
  }
  return { bodies, inOrder, ambiguous };
}

/**
 * A composite font (ISO 32000-1 §9.7, `/Subtype /Type0`, e.g. `/Encoding /Identity-H`) shows
 * multi-byte codes that only its CMap and `/ToUnicode` turn into text, and this parser reads every
 * string byte by byte with neither. What it emits for such a font is glyph ids, and ids >= 0x2000
 * (most CJK fonts) read as printable Latin-1 that `looksLikeGlyphCodes` cannot tell from words.
 *
 * Deliberately conservative: a `/Type0` name anywhere in the file, or in a FlateDecode object stream
 * (§7.5.7, where PDF 1.5+ writers keep font dictionaries), routes the document. The precise rule —
 * the page's `/Resources /Font`, inline or indirect and possibly inherited from a `/Pages` ancestor
 * (§7.7.3.4), matched against the `Tf` names its content uses — has a miss path at every one of those
 * steps, and a miss stores garbage as text while a false hit only costs an OCR run on the box. An
 * object stream this parser could not read may hold the font, so it counts as one too
 * (`composite_font_unverified`), and so does one with `/DecodeParms` or past `MAX_OBJECT_STREAMS`.
 * One that did not fit its share before the pages (`retry`) is inflated here, against what is left
 * of the decompression budget (`room`, which it takes from: the budget less what the object streams spent before the
 * pages and less the pages): one that does not fit is unverified, as when object streams were
 * inflated last.
 * Its objects were unknown to the walk, so its header is read leniently, as an unparsed one is, and
 * its features are added to `features` and its font names to `names`, as those of the streams read
 * before the pages were. The
 * check stops at the first stream that decides it, so a stream after that one is never inflated and
 * its features never seen; the document routes either way.
 *
 * Revision safety (§7.5.6): without the xref this parser cannot tell which definition of an object
 * is current. An object it read (`read`: the catalog, every page-tree object and every `/Contents`
 * reference) that is defined in an object stream and also at the top level or in another object
 * stream means an incremental update, so the document routes (`page_object_missing`) rather than
 * publish a stale revision as complete. (One defined twice at the top level is read at its last
 * definition, as before object streams were read.) So does an object stream whose header cannot be
 * found (no `/First`, or one past `MAX_OBJECT_STREAM_HEADER`), and one whose header did not parse
 * but names a read object.
 */
async function objectStreamNote(
  type0InFile: boolean,
  streams: readonly ObjectStreamRead[],
  room: { left: number },
  read: ReadonlySet<number>,
  ambiguous: ReadonlySet<number>,
  features: Set<PdfFeature>,
  names: Set<string>,
): Promise<"composite_font_type0" | "composite_font_unverified" | "page_object_missing" | null> {
  if (type0InFile) return "composite_font_type0";
  for (const stream of streams) {
    let { inflated, first, entries, header } = stream;
    let hasType0 = stream.names.has("Type0");
    if (!inflated && stream.retry) {
      const retried = await inflateStream(stream.retry, room.left);
      if (!retried.ok) return "composite_font_unverified";
      room.left -= retried.data.byteLength;
      for (const feature of detectPdfFeatures(retried.data)) features.add(feature);
      inflated = true;
      const found = nameTokensIn(retried.data, FONT_NAMES);
      hasType0 = found.has("Type0");
      for (const name of found) names.add(name);
      first = firstOf(stream.retry);
      entries = null;
      header = retried.data;
    }
    if (!inflated) return "composite_font_unverified";
    if (hasType0) return "composite_font_type0";
    if (first === null) return "page_object_missing";
    const stale = entries
      ? entries.some(({ objectNumber }) => read.has(objectNumber) && ambiguous.has(objectNumber))
      : header !== null && headerNamesAny(header, first, read);
    if (stale) return "page_object_missing";
  }
  return null;
}

/**
 * Form XObjects read for text; past it the rest are unread, which counts as text. As for
 * `MAX_OBJECT_STREAMS`, each may cost an inflate's setup; drawings may use hundreds.
 */
const MAX_FORMS = 1024;

/** An entry whose value is a reference (§7.3.10): its key, as written. */
const INDIRECT_ENTRY = /(\/[^\0\t\n\f\r ()<>[\]{}/%]+)[\0\t\n\f\r ]+\d+[\0\t\n\f\r ]+\d+[\0\t\n\f\r ]+R/g;

/**
 * Whether a dictionary may be a form's: it names `/Form`, or gives `/Subtype` by reference, which is not
 * looked up. A false yes only means that the stream is read as a form.
 */
function mayBeForm(dict: Uint8Array): boolean {
  if (hasNameToken(dict, "Form")) return true;
  for (const [, key = ""] of withoutComments(sliceLatin1(dict, 0, dict.length)).matchAll(INDIRECT_ENTRY)) {
    if (hasNameToken(new TextEncoder().encode(key), "Subtype")) return true;
  }
  return false;
}

/**
 * Whether the file holds a Form XObject (§8.10) that shows text, or whose data this parser cannot read
 * (owner decision, #651). Not which form a page draws: `/Resources` are not resolved here, so an unused
 * form with text routes too, and a miss would publish a page without its text. A form is a stream, so
 * always a top-level object; an older revision is not read. Linear: one pass over each object's
 * dictionary, and each form's data read once, inflated out of `room`.
 */
async function hasFormWithText(
  bytes: Uint8Array,
  spans: readonly PdfObjectSpan[],
  byNumber: ReadonlyMap<number, PdfObjectSpan>,
  room: { left: number },
): Promise<boolean> {
  let forms = 0;
  for (const span of spans) {
    if (byNumber.get(span.objectNumber) !== span) continue;
    const close = dictionaryEnd(bytes, span.bodyStart, span.bodyEnd);
    if (!mayBeForm(bytes.subarray(span.bodyStart, close < 0 ? span.bodyEnd : close))) continue;
    const stream = readStream(bytes.subarray(0, span.bodyEnd), span);
    if (!stream) {
      // A `stream` keyword whose data cannot be found is a form that cannot be read; without one it is no
      // form. The scan may end the object at the keyword (`noStream`), so the search reads over it.
      if (indexOfAscii(bytes.subarray(close < 0 ? span.bodyStart : close, span.bodyEnd + "stream".length), "stream") >= 0) return true;
      continue;
    }
    forms += 1;
    if (forms > MAX_FORMS) return true;
    let data = stream.data;
    if (isFlateOnlyChain(stream.filters)) {
      // The object streams are gone by now, so a reference to parameters counts as a predictor.
      if (streamMayPredict(bytes, span.bodyStart, span.bodyStart + stream.dict.length, () => true)) return true;
      const inflated = await inflateStream(stream, room.left);
      if (!inflated.ok) return true;
      room.left -= inflated.data.byteLength;
      data = inflated.data;
    } else if (stream.filters.length > 0 || stream.noEndstream) return true;
    const shown = contentText(sliceLatin1(data, 0, data.length), null, new Uint16Array(0));
    if (shown.text.length > 0 || shown.imageUnclosed) return true;
  }
  return false;
}

/**
 * The catalog's object number and the root of its page tree. Without a `/Type /Catalog` (any
 * spelling) at the top level, the trailer's `/Root` names the catalog, not the tree, and it may be in
 * an object stream; without either, the compressed catalog. One defined twice is still read (not
 * `no_page_tree`), and `objectStreamNote` routes the document.
 *
 * Null when the document routes. Revision safety (§7.5.6), as for any object read: an incremental
 * update may write its catalog under a new number, and the old one stays in the file, current by
 * number and defined once. So two objects that say `/Type /Catalog` (by number, at the top level or
 * compressed), or a picked catalog whose number is not the one the newest trailer's `/Root` names,
 * route the document rather than publish whichever revision was picked. The newest trailer is the
 * last one: an update appends its own after the old. What that `/Root` names is the current catalog:
 * an object with no `/Type` it names is read even when a compressed object elsewhere says `/Type
 * /Catalog` (that one is not picked, so nothing routes). `/Pages` is read from the catalog's whole
 * dictionary (`fullDict`). It returns numbers only, so it keeps no object stream's bytes reachable
 * past the walk.
 */
function findCatalog(
  bytes: Uint8Array,
  spans: readonly PdfObjectSpan[],
  compressedBodies: readonly ObjectBody[],
  bodyOf: (objectNumber: number) => ObjectBody | undefined,
): { catalog: number | undefined; pageTreeRoot: number | undefined } | null {
  const rootRef = lastRootReference(sliceLatin1(bytes, Math.max(0, bytes.length - DICT_WINDOW), bytes.length));
  const catalogNumbers = new Set<number>();
  let topCatalog: ObjectBody | undefined;
  for (const span of spans) {
    const body: ObjectBody = { bytes, span, compressed: false };
    if (isCatalog(body)) {
      topCatalog = body;
      catalogNumbers.add(span.objectNumber);
    }
  }
  let compressedCatalog: ObjectBody | undefined;
  for (const body of compressedBodies) {
    if (isCatalog(body)) {
      compressedCatalog = body;
      catalogNumbers.add(body.span.objectNumber);
    }
  }
  const catalog = topCatalog ?? (rootRef === undefined ? undefined : bodyOf(rootRef)) ?? compressedCatalog;
  if (catalogNumbers.size > 1 || (catalog && rootRef !== undefined && catalog.span.objectNumber !== rootRef)) return null;
  return {
    catalog: catalog?.span.objectNumber,
    pageTreeRoot: catalog ? referenceNumbers(withoutComments(fullDict(catalog)), "/Pages")[0] : rootRef,
  };
}

function failed(notes: string[]): PdfExtraction {
  return { outcome: "parse_failed", pages: [], text: "", notes };
}

export async function extractPdfTextLayer(
  bytes: Uint8Array,
  limits?: Partial<ExtractionLimits>,
): Promise<PdfExtraction> {
  const budget: ExtractionLimits = { ...DEFAULT_EXTRACTION_LIMITS, ...limits };
  const features = detectPdfFeatures(bytes);
  let featureNotesList = featureNotes(features);

  if (!looksLikePdf(bytes)) return failed(["not_a_pdf", ...featureNotesList]);
  if (!hasPdfEof(bytes)) return failed(["missing_eof", ...featureNotesList]);

  const scan = scanObjects(bytes, MAX_OBJECTS_SCANNED);
  if (scan.truncated) {
    // Same rule as capture: a scan we could not finish is a failure, never a partial success whose
    // missing pages would quietly become missing evidence.
    return failed(["scan_truncated", ...featureNotesList]);
  }
  const spans = scan.spans;
  const byNumber = new Map<number, PdfObjectSpan>();
  // The last definition of an object number wins: an incremental update appends the new revision
  // of an object after the old one (ISO 32000-1 §7.5.6), and the old one's text is stale.
  for (const span of spans) byNumber.set(span.objectNumber, span);
  const fileBody = (span: PdfObjectSpan): ObjectBody => ({ bytes, span, compressed: false });

  // Object streams (§7.5.7) are read before the walk: PDF 1.5+ writers keep the catalog, the page
  // tree and the pages there. At most a share of the decompression budget, and what they inflate is
  // taken off what the pages may (`OBJECT_STREAM_BUDGET_SHARE`).
  const objectStreamBudget = Math.floor(budget.maxDecompressedBytes / OBJECT_STREAM_BUDGET_SHARE);
  const { streams: objectStreams, spent: objectStreamBytes } = await readObjectStreams(bytes, spans, byNumber, objectStreamBudget);
  // An action or an embedded file declared in an object stream read here is refused like a
  // top-level one; one retried after the pages is scanned there (`objectStreamNote`), when that
  // check runs (the document shows text) and reaches it (it stops at the first stream that decides).
  for (const stream of objectStreams) {
    if (stream.data) for (const feature of detectPdfFeatures(stream.data)) features.add(feature);
  }
  featureNotesList = featureNotes(features);
  // How the shown bytes are encoded, by the names in the file and in the object streams read so far.
  const fontNames = nameTokensIn(bytes, FONT_NAMES);
  const type0InFile = fontNames.has("Type0");
  for (const stream of objectStreams) for (const name of stream.names) fontNames.add(name);
  const encoding = encodingOf(fontNames);
  const compressed = indexObjectStreams(objectStreams, byNumber, MAX_OBJECTS_SCANNED - spans.length);
  /**
   * The body an object number reads: the top-level definition (the last one) when there is one,
   * else its one definition in an object stream. Defined in two object streams it is unknown, which
   * routes; defined at the top level and in an object stream, the top level is read as before, and
   * `objectStreamNote` routes the document if it was read at all.
   */
  const bodyOf = (objectNumber: number): ObjectBody | undefined => {
    const span = byNumber.get(objectNumber);
    if (span) return fileBody(span);
    return compressed.ambiguous.has(objectNumber) ? undefined : compressed.bodies.get(objectNumber);
  };
  /** Whether `body` is what its object number reads: neither superseded nor shadowed. */
  const isCurrent = (body: ObjectBody): boolean => bodyOf(body.span.objectNumber)?.span === body.span;

  // Page order comes from the page tree (`/Kids` order), which is the page-number order. Object
  // order or xref order would silently renumber pages and corrupt every locator downstream.
  const found = findCatalog(bytes, spans, compressed.inOrder, bodyOf);
  if (!found) return wholeDocumentToLocalBox(featureNotesList, "page_object_missing");
  const { catalog, pageTreeRoot } = found;
  if (pageTreeRoot === undefined) return failed(["no_page_tree", ...featureNotesList]);

  const pageContentRefs: number[][] = [];
  const visited = new Set<number>();
  let treeInvalid = false;
  let pageMissing = false;
  let rootInObjectStream = false;
  // Set when a page was read from an object stream. Before this parser read them, such a page was
  // unknown and the document routed, so a page or reference budget it now meets routes too rather
  // than turn a valid file into `parse_failed`. Pages at the top level under a compressed /Pages
  // node were found by the document-order fallback then, and still fail past the budget.
  let readCompressedPage = false;
  const walk = (objectNumber: number, depth: number): void => {
    if (treeInvalid || pageContentRefs.length > budget.maxPages) return;
    // §7.7.3.2: a tree. A node seen twice (a cycle, or a page listed twice) has no honest page
    // number, and without this check `/Kids [2 0 R 2 0 R 2 0 R]` made k^depth calls.
    if (visited.has(objectNumber) || depth > MAX_TREE_DEPTH) {
      treeInvalid = true;
      return;
    }
    visited.add(objectNumber);
    const body = bodyOf(objectNumber);
    const dict = body ? dictOf(body) : "";
    if (body && TYPE_PAGES.test(dict)) {
      const kids = pageTreeKids(body);
      // Kids that could not be read are pages that cannot be counted: routed, as an unreadable kid is.
      if (kids === null) pageMissing = true;
      for (const kid of kids ?? []) walk(kid, depth + 1);
    } else if (body && TYPE_PAGE.test(dict)) {
      if (body.compressed) readCompressedPage = true;
      pageContentRefs.push(pageContents(body));
    } else if (depth > 0) {
      // A kid this parser cannot read as a page (not in the file, in an object stream it could not
      // read or that another one also defines, §7.5.7, or of another type): it keeps its page
      // number, so later locators stay right, and routes.
      pageMissing = true;
      pageContentRefs.push([]);
    } else if (!body) {
      // The root itself was not found: if the file has object streams, it is most likely in one this
      // parser could not read, and a full reader opens the file. Routed below, unless the
      // document-order fallback finds the pages.
      rootInObjectStream = hasNameToken(bytes, "ObjStm");
    }
  };
  walk(pageTreeRoot, 0);
  if (treeInvalid) return failed(["page_tree_invalid", ...featureNotesList]);

  let pageTreeFallback = false;
  if (pageContentRefs.length === 0) {
    // A document whose tree is broken or inlined: fall back to document order, which is the only
    // ordering left that keeps some page numbering honest: top-level pages in file order, then the
    // object streams' pages in header order. Superseded revisions are not pages; a compressed page
    // another definition shadows is read as visited, so `objectStreamNote` routes the document.
    // Past `maxPages` the document fails below whatever else it holds, so the search stops there.
    for (const span of spans) {
      if (pageContentRefs.length > budget.maxPages) break;
      if (byNumber.get(span.objectNumber) !== span || !mayBePage(fileBody(span))) continue;
      const dict = dictOf(fileBody(span));
      if (TYPE_PAGE.test(dict) && !TYPE_PAGES.test(dict)) {
        visited.add(span.objectNumber);
        pageContentRefs.push(pageContents(fileBody(span)));
      }
    }
    for (const body of compressed.inOrder) {
      if (pageContentRefs.length > budget.maxPages) break;
      if (!mayBePage(body)) continue;
      const dict = dictOf(body);
      if (!TYPE_PAGE.test(dict) || TYPE_PAGES.test(dict)) continue;
      if (isCurrent(body)) pageContentRefs.push(pageContents(body));
      visited.add(body.span.objectNumber);
      readCompressedPage = true;
    }
    pageTreeFallback = pageContentRefs.length > 0;
    if (pageTreeFallback) featureNotesList.push("page_tree_fallback");
  }
  if (pageContentRefs.length === 0 && rootInObjectStream) return wholeDocumentToLocalBox(featureNotesList, "page_object_missing");
  if (pageContentRefs.length === 0) return failed(["no_page_tree", ...featureNotesList]);
  if (pageContentRefs.length > budget.maxPages) {
    // Plan §7.2 step 2: meter the limits before the expensive work, and fail visibly rather than
    // publishing a partial document that looks complete. Routed when pages came from object
    // streams, as such a document was before they were read.
    if (readCompressedPage) return wholeDocumentToLocalBox(featureNotesList, "page_budget_exceeded");
    return failed(["page_budget_exceeded", ...featureNotesList]);
  }

  // Resolved, and counted, before any content stream is inflated (the same rule as the page budget above).
  const { streamOf, expand, predicted } = contentResolver(bytes, bodyOf, (objectNumber) => visited.add(objectNumber));
  const referenceBudget = budget.maxPages * CONTENT_REFERENCES_PER_PAGE;
  const storedBudget = 2 * bytes.length + CONTENT_REPEAT_BYTES;
  let references = 0;
  let stored = 0;
  const pageStreams: (PdfStreamData | null)[][] = [];
  for (const refs of pageContentRefs) {
    const streams: (PdfStreamData | null)[] = [];
    for (const ref of refs) {
      // Read as this page's content, so a revision of it in an object stream makes the text stale
      // (`objectStreamNote`): an indirect `/Contents` array may be revised without its page.
      visited.add(ref);
      for (const leaf of expand(ref)) {
        const stream = streamOf(leaf);
        references += 1;
        stored += stream?.data.length ?? 0;
        if (references > referenceBudget) {
          if (readCompressedPage) return wholeDocumentToLocalBox(featureNotesList, "content_reference_budget_exceeded");
          return failed(["content_reference_budget_exceeded", ...featureNotesList]);
        }
        // Routed, not failed: pages sharing one large stream (a repeated form page) are a valid file
        // this parser will not re-read that often, and a full reader may.
        if (stored > storedBudget) return wholeDocumentToLocalBox(featureNotesList, "content_reference_budget_exceeded");
        streams.push(stream);
      }
    }
    pageStreams.push(streams);
  }
  // Every compressed object this document reads has been read: let the object streams go before
  // the pages inflate. What they inflated stays charged: the budget is a total, not what is held.
  for (const stream of objectStreams) stream.data = null;
  compressed.bodies.clear();
  compressed.inOrder.length = 0;

  const room = { left: budget.maxDecompressedBytes - objectStreamBytes };
  let textChars = 0;
  const pages: ExtractedPage[] = [];
  // Read into by each page in turn.
  const held = new Uint16Array(budget.maxPageChars);
  // Short pages are too small to judge alone, so the document is also judged as a whole.
  const documentGlyphs: GlyphCodeCount = { shown: 0, codes: 0 };
  const documentLines: LineCount = { shown: 0, pieces: 0 };
  const refusedFilters: string[] = [];
  let contentMissing = false;
  let undecoded = false;
  let drawsXObject = false;
  const pageStreamTooLarge = () => wholeDocumentToLocalBox(featureNotesList, ...routedSoFar(), "page_stream_too_large");
  /**
   * Every reason found so far to send the document to the local box: a route that ends the page loop
   * early keeps them, so a refused filter on page 1 is still named when page 2 is glyph codes.
   */
  const routedSoFar = (): string[] => [
    ...refusedFilters,
    ...(contentMissing ? ["content_stream_missing"] : []),
    ...(pageMissing ? ["page_object_missing"] : []),
  ];

  for (let index = 0; index < pageStreams.length; index += 1) {
    let content = "";
    let pageLeft = budget.maxPageStreamBytes;
    for (const stream of pageStreams[index] as (PdfStreamData | null)[]) {
      if (!stream) {
        // A reference to nothing readable: an object this parser did not find (in an object stream it
        // could not read, or defined in two of them), or one that is neither a stream nor an array of
        // them — an object in an object stream never is a stream (§7.5.7). The page has content this
        // parser cannot see, so the whole document goes to the local box like a refused filter: `no_text_layer`, not `parse_failed`, because a
        // full reader may well resolve it, and a wrong route costs one OCR run where a failure would
        // drop a readable document. The loop goes on so a later page's `parse_failed` still wins.
        contentMissing = true;
        continue;
      }
      let data = stream.data;
      const chain = stream.filters;
      if (predicted.has(stream)) {
        if (!refusedFilters.includes(UNDONE_PREDICTOR)) refusedFilters.push(UNDONE_PREDICTOR);
        continue;
      }
      if (chain.length === 0 && stream.noEndstream) {
        // Uncompressed, with no `endstream` where its `/Length` ends: what was read may be the page cut
        // short, or run on, and nothing else says so (a FlateDecode stream has its own end and
        // checksum, and fails to inflate).
        contentMissing = true;
        continue;
      }
      if (isFlateOnlyChain(chain)) {
        // At least one byte, checked below: a budget of none refuses a stream that inflates to nothing too.
        const pageBudget = Math.max(pageLeft, 1);
        const inflated = await inflateStream(stream, Math.min(room.left, pageBudget));
        if (!inflated.ok) {
          // Stopped by the page limit, not by what is left of the total.
          if (inflated.reason === "budget" && room.left > pageBudget) return pageStreamTooLarge();
          // Out of budget after the object streams took part of it: with the whole budget the page
          // might have fit, as it did before they were read, so the document routes rather than
          // fail a valid file. With none taken, it fails as it always did.
          if (inflated.reason === "budget" && objectStreamBytes > 0) {
            return wholeDocumentToLocalBox(featureNotesList, ...routedSoFar(), "decompression_budget_exceeded");
          }
          return failed([inflated.reason === "budget" ? "decompression_budget_exceeded" : "stream_decode_failed", ...featureNotesList]);
        }
        room.left -= inflated.data.byteLength;
        data = inflated.data;
      } else if (chain.length > 0) {
        // LZW/DCT/JPX and friends, a chain of several filters, or a `/Filter` value that could not
        // be read: a different decoder and a different budget, and silently skipping a page would be
        // an empty "successful" source — so say so, and *never* fall through to appending the stored
        // bytes. An array-spelled FlateDecode stream used to land here with `filter === null`, and
        // still-deflated bytes went out as "extracted" text with no note at all: unverified junk
        // heading for the knowledge base (AGENTS.md §4.5, §4.8). The other pages are not published
        // without this one either; the loop goes on only so a later page's `parse_failed` still wins.
        const note = unsupportedFilterNote(chain);
        if (!refusedFilters.includes(note)) refusedFilters.push(note);
        continue;
      }
      if (data.length > pageLeft) return pageStreamTooLarge();
      pageLeft -= data.length;
      // Inflated, or no `/Filter` entry at all: genuinely uncompressed content, read exactly as
      // stored. Streams split only between tokens (§7.8.2) and a stream need not end in whitespace,
      // so they are joined with a newline: glued, `(A) Tj` + `T* (B) Tj` read as one unknown `TjT*`
      // and lost `A`.
      content += `${sliceLatin1(data, 0, data.length)}\n`;
    }

    const shown = contentText(content, encoding === "unsupported" ? null : encoding, held);
    // The rest of the page is behind an image that never ends: content this parser cannot see, as a
    // stream it could not find is, so the document routes the same way.
    if (shown.imageUnclosed) contentMissing = true;
    if (shown.undecoded) undecoded = true;
    if (shown.drawsXObject) drawsXObject = true;
    const { text } = shown;
    if (looksLikeGlyphCodes(text.glyphs)) return wholeDocumentToLocalBox(featureNotesList, ...routedSoFar(), "undecoded_glyph_codes");
    documentGlyphs.shown += text.glyphs.shown;
    documentGlyphs.codes += text.glyphs.codes;
    documentLines.shown += shown.lines.shown;
    documentLines.pieces += shown.lines.pieces;
    textChars += text.length + (index === 0 ? 0 : 2);
    // As the page budget: a document cut short looks complete.
    if (textChars > budget.maxTextChars || text.length > budget.maxPageChars) return failed(["text_budget_exceeded", ...featureNotesList]);
    pages.push({ page: index + 1, text: text.toString() });
  }

  if (refusedFilters.length > 0 || contentMissing || pageMissing) return wholeDocumentToLocalBox(featureNotesList, ...routedSoFar());
  if (looksLikeGlyphCodes(documentGlyphs)) return wholeDocumentToLocalBox(featureNotesList, "undecoded_glyph_codes");
  // Only a document that would otherwise publish text: with none, it is `no_text_layer` anyway.
  // `visited` now holds every page-tree object read (the fallback's pages too) and every `/Contents`
  // reference; with the catalog, these are the objects whose other definition would make the text
  // stale.
  if (catalog !== undefined) visited.add(catalog);
  const streamNote =
    documentGlyphs.shown > 0
      ? await objectStreamNote(type0InFile, objectStreams, room, visited, compressed.ambiguous, features, fontNames)
      : null;
  // An object stream inflated there may have declared an action or an embedded file.
  featureNotesList = [...featureNotes(features), ...(pageTreeFallback ? ["page_tree_fallback"] : [])];
  if (streamNote === "page_object_missing") return wholeDocumentToLocalBox(featureNotesList, streamNote);
  if (streamNote) return wholeDocumentToLocalBox(featureNotesList, "undecoded_glyph_codes", streamNote);
  if (documentGlyphs.shown > 0) {
    // Asked again: an object stream inflated after the pages may have named another encoding. One it
    // names first is too late to decode by, so only ASCII, the same in both, is published then.
    if (encodingOf(fontNames) === "unsupported") return wholeDocumentToLocalBox(featureNotesList, "undecoded_glyph_codes", "font_encoding_unsupported");
    if (undecoded) return wholeDocumentToLocalBox(featureNotesList, "undecoded_glyph_codes", "font_encoding_unverified");
  }
  if (drawsXObject && (await hasFormWithText(bytes, spans, byNumber, room))) return wholeDocumentToLocalBox(featureNotesList, "form_xobject_text");
  if (wordsInPieces(documentLines)) return wholeDocumentToLocalBox(featureNotesList, "words_in_pieces");

  const notes = [...featureNotesList];
  const text = pages.map((page) => page.text).join("\n\n");
  // Every page blank, not just `text` empty: blank pages still join as "\n\n".
  if (pages.every((page) => page.text.length === 0)) {
    // F12: scans, CID-encoded fonts and image-only pages have no text layer. Route them (T-211),
    // do not store them as an empty published source.
    return { outcome: "no_text_layer", pages, text: "", notes: [...notes, "no_text_layer"] };
  }
  return { outcome: "extracted", pages, text, notes };
}
