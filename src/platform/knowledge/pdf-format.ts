// Byte-level PDF reading (plan §7.2 step 3, F12/F32).
//
// A deliberately small in-house subset of ISO 32000: enough structure to find the page tree, read a
// page's content streams and decode FlateDecode, using Workers-safe primitives only (typed arrays
// plus CompressionStream — no fs, no child_process, no native modules, no dependency).
//
// What it is *not* is the point. This is an observer of bytes, not a renderer and not an
// interpreter: no xref/table repair, no CMap or Identity-H glyph decoding, no forms, no actions, no
// JavaScript, no embedded-file handling. A PDF is untrusted input (AGENTS.md §4.8), so nothing found
// inside one is ever treated as a command or executed; the feature probes below exist precisely to
// report that such content was refused.

/** A PDF file starts with `%PDF-` (a small binary or comment prefix before it is legal). */
export const PDF_SIGNATURE = "%PDF-";
const SIGNATURE_WINDOW = 1024;

export type PdfFeature = "encrypted" | "active_content" | "embedded_files";

export interface PdfObjectSpan {
  objectNumber: number;
  /** Byte offset just after `N G obj`. */
  bodyStart: number;
  /**
   * Byte offset just before the matching `endobj`. Where a writer left `endobj` out (see
   * `scanObjects`): just after a stream's `endstream` that a direct `/Length` placed, or, for an
   * object with no stream, at the next object's header; an object found after such a stream ends by
   * the next `endobj` at the latest, and before its `stream` when its data would run past that
   * `endobj`. For a stream whose `endstream` is not where the scan looks: the first `endobj` at or
   * after its declared end (after `stream` when no direct `/Length` fits), the end of the file when
   * there is none. With no direct `/Length` that fits and an `endstream` with no `endobj` after it: the
   * first `endobj` after that `endstream`, the end of the file when there is none.
   */
  bodyEnd: number;
}

export interface PdfStreamData {
  /** The object dictionary, as latin1 text (structure only — its content is untrusted data). */
  dict: string;
  data: Uint8Array;
  /**
   * The single filter name, in either spelling (a name, or an array holding one name); null when the
   * dictionary declares no filter, an empty array, a chain of several, or a value that could not be
   * read. Prefer `filters`: it carries the whole chain.
   */
  filter: string | null;
  /**
   * The whole `/Filter` chain in decoding order (see `parseFilterChain`); `[]` only when the
   * dictionary has no `/Filter` entry, which means the payload is genuinely uncompressed. A present
   * but unreadable value yields `[UNREADABLE_FILTER]` instead, so a malformed entry is never
   * mistaken for "stored as written".
   */
  filters: string[];
  /**
   * Set only when `data` was read up to `endstream` (no usable `/Length`) and ended in CR LF: the
   * same bytes with that CR kept. Either the EOL was CR LF or it was a lone LF after a data byte of
   * 0x0D (§7.3.8.1 allows both), and only the decoder can tell; `inflateStream` tries both.
   */
  dataWithCr?: Uint8Array;
}

export function indexOfAscii(haystack: Uint8Array, needle: string, from = 0): number {
  const first = needle.charCodeAt(0);
  for (let i = from; i <= haystack.length - needle.length; i += 1) {
    if (haystack[i] !== first) continue;
    let matched = true;
    for (let j = 1; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle.charCodeAt(j)) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
  }
  return -1;
}

/** Decodes a byte slice as latin1, so one byte is one character (PDF strings are byte strings). */
export function sliceLatin1(bytes: Uint8Array, start: number, end: number): string {
  let out = "";
  const stop = Math.min(end, bytes.length);
  for (let i = start; i < stop; i += 1) out += String.fromCharCode(bytes[i] as number);
  return out;
}

const isDigit = (code: number | undefined): boolean => code !== undefined && code >= 0x30 && code <= 0x39;
const isWhitespace = (code: number | undefined): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;

/**
 * Lists indirect objects in file order, up to `maxObjects`, in one forward pass.
 *
 * Where a stream object ends. A direct `/Length` that fits the file places `endstream`: it must
 * follow the declared end after at most 64 whitespace bytes (its EOL, §7.3.8.1), and the data may then
 * hold the words `endobj` or `endstream`. With no `/Length` that fits (absent, indirect, or past the
 * end of the file) the data runs to the first `endstream`. The object then ends at the `endobj` that
 * follows `endstream` after whitespace. Real readers tolerate a missing `endobj` (they go by the xref),
 * and some writers omit it: one writer's stream objects end `endstream` and the next object's header,
 * each with a direct `/Length`. Searching on for the next `endobj` took that object into this one, so
 * a page or the catalog went missing. So when no `endobj` follows an `endstream` that a direct
 * `/Length` placed, the object ends just after `endstream`. An `endstream` found by searching (no
 * `/Length` that fits) may be the word inside the data, so there the object still runs on to the
 * first `endobj` after it (the end of the file without one): data is never scanned for objects.
 *
 * Ending early leaves the bytes up to the next `endobj` (the end of the file without one), which the
 * object would otherwise have kept, to be scanned as objects. That `endobj` is a fence: an object found
 * before it ends there at the latest, and the scan resumes after it, where it would have: every
 * object found there lies inside the span the stream object would otherwise have had, and every
 * object after that span is found where it was. A stream object found there whose data would run past the fence (a
 * `/Length`, or the `endstream` its data runs to, past it) ends before its `stream`: `readStream` then
 * finds no stream in it, so data cut short is never read (a page whose content stream it is routes as
 * missing content), and no search for its end runs past the fence. The fence is gone once the scan is
 * past it, on every path.
 *
 * When `endstream` is not where the scan looks (a `/Length` that fits with no `endstream` after its
 * declared end, too long or too short; or no `endstream` anywhere after the data), the object ends at
 * the first `endobj` at or after the declared end (after `stream` when no `/Length` fits), the rest of
 * the file without one, and `readStream` reads the data by its `/Length` when that ends no more than
 * 64 bytes past the object (`readStream`'s own tolerance), and finds no stream otherwise. A `/Length`
 * too long so still takes the objects up to that `endobj` into its data (a known limit, as before: a FlateDecode stream then fails to inflate, so capture finds it malformed and the
 * document fails to parse, while an uncompressed one is read with the following objects' bytes as its
 * data). Running the data to the first `endstream` instead could end a stream before bytes a reader
 * takes as its data by `/Length`, or run it on over a later object.
 *
 * An object with no `stream` before the next `endobj` ends at that `endobj`, or at a
 * `<number> <generation> obj` header before it (`nextHeaderIn`, which skips strings and comments, so
 * a header written inside one is data, and counts only a header where every dictionary and array has
 * closed): an object whose writer left `endobj` out no longer swallows the object after it, unless a
 * `stream` comes first (below). No `stream` lies in that stretch, so this cut never moves a stream
 * from one object to another.
 *
 * An object with a `stream` before its `endobj` is never cut at a header, not even one after a closed
 * dictionary (`4 0 obj << /A 1 >> 5 0 obj << /Length 3 >> stream`): everything from its header to
 * `stream` is its dictionary, as before the cut existed. Which `<< >>` owns a stream is a reader's
 * call (after a key with no value, `/Foo >>`, a lenient reader takes `>>` as the value and reads on),
 * and a cut that guessed wrong would hand a filtered stream to a filter-less object that capture does
 * not meter. Kept whole, every name in front of `stream` stays in the dictionary capture's filter
 * check reads. The price: an object written after a stream-less one that has no `endobj`, and ahead
 * of a stream, is still taken into it, so it goes unread (no file in the local corpus has the shape).
 * Stream data is never searched for headers: a header-shaped run of bytes there is data.
 *
 * Linear: the cursor only moves forward, every search for a keyword starts at or after the previous
 * one or inside the stretch it covered (`forwardSearch` keeps its last answer), none starts past a
 * fence while it is set (so resuming after the fence never sends a search back), the header
 * check reads the bytes of each object with no stream once, the check for `endstream` at a declared
 * end reads at most 64 whitespace bytes and the keyword, and the whitespace after an `endstream` is
 * walked once (only for an `endstream` before any fence). A search that ran on to the end of the
 * file once per object made this quadratic before: for `stream` past a stream-less object, and for an
 * `endstream` that is never written.
 *
 * `truncated` is part of the contract, not an optimization detail: it says "there may be more
 * objects after the last one I returned". Every caller has to fail closed on it — a document with
 * 100,000 streams whose payload lives in stream #99,001 is exactly how a partial check turns into a
 * false "verified" (the seam this function's cap would otherwise create). An object with no stream,
 * no `endobj` and no header after it truncates the scan too, unless a fence at the end of the file
 * bounds it (it then runs to the end of the file, as the stream object before it would have).
 */
export interface PdfObjectScan {
  spans: PdfObjectSpan[];
  truncated: boolean;
}

/**
 * A direct `/Length`. `/Length 30 0 R` (an indirect length, §7.3.10) is not 30: read as 30 it cut a
 * content stream to its first 30 bytes, so callers search for `endstream` instead.
 */
const LENGTH_ENTRY = /\/Length\s+(\d+)(?!\d|\s+\d+\s+R)/;

/**
 * Whitespace allowed between a stream's declared end and `endstream`: the EOL §7.3.8.1 asks for (CR,
 * LF or CR LF; every direct `/Length` in the local corpus lands on one of those or on `endstream`
 * itself) and room for a writer that pads more. A `/Length` that fits but is not followed by
 * `endstream` within this many whitespace bytes never ends the object at an `endstream`: the object
 * runs to the `endobj` after its declared end. Bounded so the check never walks a long run of
 * whitespace (one check per object, at most this many bytes and the keyword each).
 */
const MAX_GAP_BEFORE_ENDSTREAM = 64;

/**
 * `indexOfAscii` for one needle, remembering its last answer: a search from inside the stretch the
 * last one covered (from its start up to its match) has the same answer, so searches whose starts only
 * move forward read each byte once in all. A miss is remembered too: no `endstream` from here means
 * none from anywhere after it.
 */
function forwardSearch(bytes: Uint8Array, needle: string): (from: number) => number {
  let lastFrom = -1;
  let lastAt = -1;
  return (from) => {
    if (lastFrom >= 0 && from >= lastFrom && (lastAt < 0 || from <= lastAt)) return lastAt;
    lastFrom = from;
    lastAt = indexOfAscii(bytes, needle, from);
    return lastAt;
  };
}

/** Where `endstream` starts, when it follows `at` after at most `MAX_GAP_BEFORE_ENDSTREAM` whitespace bytes; else -1. */
function endstreamAfter(bytes: Uint8Array, at: number): number {
  let p = at;
  while (p < at + MAX_GAP_BEFORE_ENDSTREAM && isWhitespace(bytes[p])) p += 1;
  return startsWithAscii(bytes, p, "endstream") ? p : -1;
}

/**
 * Where the `<number> <generation> obj` header whose keyword is at `keyword` starts, or -1 when the
 * bytes before it are not one. Strict: the number must start the token (a delimiter or `floor` before
 * it), so `/A#201 0 obj` is no header. Never reads before `floor`.
 */
function headerStart(bytes: Uint8Array, keyword: number, floor: number): number {
  let p = keyword - 1;
  while (p >= floor && isWhitespace(bytes[p])) p -= 1;
  const genEnd = p + 1;
  while (p >= floor && isDigit(bytes[p])) p -= 1;
  if (p + 1 === genEnd || p < floor || !isWhitespace(bytes[p])) return -1;
  while (p >= floor && isWhitespace(bytes[p])) p -= 1;
  const numEnd = p + 1;
  while (p >= floor && isDigit(bytes[p])) p -= 1;
  if (p + 1 === numEnd) return -1;
  return p < floor || NAME_END[bytes[p] as number] === 1 ? p + 1 : -1;
}

/**
 * The start of the first `<number> <generation> obj` header in `[from, to)`, or -1. Read as tokens:
 * a literal string (nesting and escapes counted, §7.3.4.2), a hex string and a comment (§7.2.3) are
 * skipped, so a header written inside one is data. One pass over the range; a string left open runs
 * to `to`, which finds nothing (the object then ends where it did before this check).
 *
 * Only a header at the top level counts: where every dictionary and array the object opened has
 * closed. A writer that leaves `endobj` out has finished the object's value before the next header,
 * so this costs it nothing; a header inside an open dictionary or array is not where such a writer
 * starts the next object, and the object runs on to its `endobj` (or truncates the scan without one),
 * as before this check. Dictionary and array
 * depth are counted apart and never go below 0, so a stray `]` cannot close a `<<` (or `>>` a `[`).
 * `scanObjects` calls this only for an object with no `stream` before its `endobj`.
 */
function nextHeaderIn(bytes: Uint8Array, from: number, to: number): number {
  let dictDepth = 0;
  let arrayDepth = 0;
  let i = from;
  while (i < to) {
    const code = bytes[i] as number;
    if (code === 0x28) {
      // `(`: a literal string.
      let depth = 0;
      while (i < to) {
        const inner = bytes[i] as number;
        if (inner === 0x5c) i += 1;
        else if (inner === 0x28) depth += 1;
        else if (inner === 0x29 && --depth === 0) break;
        i += 1;
      }
      i += 1;
    } else if (code === 0x25) {
      // `%`: a comment, to the end of the line.
      while (i < to && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i += 1;
    } else if (code === 0x3c && bytes[i + 1] !== 0x3c) {
      // `<` alone: a hex string, to its `>`.
      while (i < to && bytes[i] !== 0x3e) i += 1;
      i += 1;
    } else if (code === 0x3c) {
      dictDepth += 1; // `<<`
      i += 2;
    } else if (code === 0x3e && bytes[i + 1] === 0x3e) {
      if (dictDepth > 0) dictDepth -= 1; // `>>`
      i += 2;
    } else if (code === 0x5b || code === 0x5d) {
      // `[` / `]`
      if (code === 0x5b) arrayDepth += 1;
      else if (arrayDepth > 0) arrayDepth -= 1;
      i += 1;
    } else {
      if (dictDepth === 0 && arrayDepth === 0 && code === 0x6f && bytes[i + 1] === 0x62 && bytes[i + 2] === 0x6a && (i + 3 >= bytes.length || NAME_END[bytes[i + 3] as number] === 1)) {
        const start = headerStart(bytes, i, from);
        if (start >= 0) return start;
      }
      i += 1;
    }
  }
  return -1;
}

export function scanObjects(bytes: Uint8Array, maxObjects: number): PdfObjectScan {
  const objects: PdfObjectSpan[] = [];
  const findObj = forwardSearch(bytes, "obj");
  const findEndobj = forwardSearch(bytes, "endobj");
  const findStream = forwardSearch(bytes, "stream");
  const findEndstream = forwardSearch(bytes, "endstream");
  let cursor = 0;
  // Where a stream object that ended early just after its `endstream` would otherwise have ended: the
  // first `endobj` after it (the end of the file without one), -1 when there is none. While it is set,
  // every object the scan finds starts at or before it (its `endobj` is the next one the scan can
  // reach) and ends at or before it, and the scan resumes after it, where it would have.
  let fence = -1;
  for (;;) {
    // Cleared once the scan is past it, on every path: also when the `obj` inside its `endobj` was
    // read as a keyword and skipped (a header that does not parse).
    if (fence >= 0 && cursor >= fence) fence = -1;
    const keyword = findObj(cursor);
    if (keyword < 0) return { spans: objects, truncated: false };
    if (objects.length >= maxObjects) return { spans: objects, truncated: true };
    // Read `<number> <generation> obj` backwards from the keyword.
    let p = keyword - 1;
    while (p >= 0 && isWhitespace(bytes[p])) p -= 1;
    const genEnd = p + 1;
    while (p >= 0 && isDigit(bytes[p])) p -= 1;
    const genStart = p + 1;
    if (genStart === genEnd) {
      cursor = keyword + 3;
      continue;
    }
    while (p >= 0 && isWhitespace(bytes[p])) p -= 1;
    const numEnd = p + 1;
    while (p >= 0 && isDigit(bytes[p])) p -= 1;
    const numStart = p + 1;
    if (numStart === numEnd) {
      cursor = keyword + 3;
      continue;
    }
    const objectNumber = Number(sliceLatin1(bytes, numStart, numEnd));
    const bodyStart = keyword + 3;
    const endobjAt = findEndobj(bodyStart);
    // A `stream` past this object's `endobj` is not this object's.
    const streamAt = findStream(bodyStart);
    const hasStream = streamAt >= 0 && (endobjAt < 0 || streamAt < endobjAt);
    // Only an object with no stream is cut at a header (see above): a stream's dictionary runs from
    // this header to `stream`, whatever it holds.
    const headerAt = hasStream ? -1 : nextHeaderIn(bytes, bodyStart, endobjAt >= 0 ? endobjAt : bytes.length);
    let bodyEnd: number;
    if (headerAt >= 0) {
      // No `endobj` before the next object's header: this object ends there.
      bodyEnd = headerAt;
      cursor = headerAt;
    } else if (hasStream) {
      const dict = sliceLatin1(bytes, bodyStart, streamAt);
      const lengthMatch = LENGTH_ENTRY.exec(dict);
      let dataStart = streamAt + "stream".length;
      if (bytes[dataStart] === 0x0d) dataStart += 1;
      if (bytes[dataStart] === 0x0a) dataStart += 1;
      const declared = lengthMatch ? Number(lengthMatch[1]) : Number.NaN;
      const fits = Number.isFinite(declared) && dataStart + declared <= bytes.length;
      // A direct `/Length` that fits places `endstream`, which must follow its declared end; with no
      // `/Length` that fits, the data runs to the first `endstream`. Neither is searched for past a
      // fence: data that runs past it is cut by it.
      const crossesFence = fence >= 0 && fits && dataStart + declared > fence;
      const endstreamAt = crossesFence ? -1 : fits ? endstreamAfter(bytes, dataStart + declared) : findEndstream(dataStart);
      if (crossesFence || (fence >= 0 && endstreamAt > fence)) {
        // Data the fence cuts is not handed out: the object ends before `stream`, so `readStream`
        // finds no stream in it (the scan without the fence took these bytes into the stream object
        // before it, and no reader read them as this object's data).
        bodyEnd = streamAt;
        cursor = fence + "endobj".length;
      } else if (endstreamAt < 0) {
        // No `endstream` where it should be: up to the first `endobj` at or after the declared end
        // (after `stream` when no `/Length` fits), the rest of the file without one.
        const endobjAfterData = fits ? findEndobj(dataStart + declared) : endobjAt;
        bodyEnd = endobjAfterData >= 0 ? endobjAfterData : bytes.length;
        cursor = bodyEnd + "endobj".length;
      } else {
        const afterEndstream = endstreamAt + "endstream".length;
        let next = afterEndstream;
        while (isWhitespace(bytes[next])) next += 1;
        if (startsWithAscii(bytes, next, "endobj")) {
          bodyEnd = next;
          cursor = next + "endobj".length;
        } else if (fits) {
          // No `endobj` after an `endstream` that a `/Length` placed: end just after `endstream`, and
          // fence the bytes up to the `endobj` the object would otherwise have ended at (inside a
          // fence, that is the same fence: this `endstream` lies before it).
          bodyEnd = afterEndstream;
          cursor = afterEndstream;
          const endobjAfter = findEndobj(afterEndstream);
          fence = endobjAfter >= 0 ? endobjAfter : bytes.length;
        } else {
          // No `/Length` that fits: the first `endstream` may be data, so the object runs on to the
          // first `endobj` after it (the end of the file without one), and the bytes in between are
          // never searched for objects.
          const endobjAfter = findEndobj(afterEndstream);
          bodyEnd = endobjAfter >= 0 ? endobjAfter : bytes.length;
          cursor = bodyEnd + "endobj".length;
        }
      }
    } else if (endobjAt >= 0) {
      bodyEnd = endobjAt;
      cursor = endobjAt + "endobj".length;
    } else if (fence >= 0) {
      // No `endobj` after this object, so the fence is the end of the file: run to it, as the stream
      // object that set it would have.
      bodyEnd = bytes.length;
      cursor = bytes.length;
    } else {
      return { spans: objects, truncated: true };
    }
    objects.push({ objectNumber, bodyStart, bodyEnd });
  }
}

/** The dictionary key every filtered stream carries, and the one filter this codebase decodes. */
const FLATE_FILTER = "FlateDecode";
/**
 * Placeholder for "the `/Filter` key is there but its value could not be read". Deliberately
 * name-shaped so every caller's chain logic treats it as an unrecognised filter — fail closed —
 * instead of seeing an empty chain and decoding the payload as if it were uncompressed.
 */
export const UNREADABLE_FILTER = "unparsed";
/** Bounds a hostile dictionary: no real PDF chains more than a handful of filters. */
const MAX_FILTER_NAMES = 8;
const MAX_FILTER_NAME_CHARS = 32;
/** PDF 32000-1 §7.2.2 whitespace (NUL included: damaged writers emit it) and delimiters. */
const PDF_WHITESPACE = " \t\r\n\f\x00";
const PDF_DELIMITERS = `${PDF_WHITESPACE}()<>[]{}/%`;

const isDelimiterAt = (text: string, at: number): boolean =>
  at >= text.length || PDF_DELIMITERS.includes(text[at] as string);

const isPdfWhitespace = (text: string, at: number): boolean =>
  at < text.length && PDF_WHITESPACE.includes(text[at] as string);

/** A PDF name after its `/`, length-capped: `/FlateDecode` → `FlateDecode`. */
function readFilterName(text: string, at: number): { name: string; next: number } | null {
  let end = at;
  while (end < text.length && !PDF_DELIMITERS.includes(text[end] as string)) end += 1;
  if (end === at) return null;
  return { name: text.slice(at, Math.min(end, at + MAX_FILTER_NAME_CHARS)), next: end };
}

/** A literal string `(...)`, nesting counted the way the spec counts it; returns the index past it. */
function skipLiteralString(text: string, at: number): number {
  let depth = 1;
  let i = at + 1;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === "\\") i += 2;
    else if (ch === "(") {
      depth += 1;
      i += 1;
    } else if (ch === ")") {
      depth -= 1;
      i += 1;
      if (depth === 0) return i;
    } else i += 1;
  }
  return text.length;
}

/** PDF 32000-1 §7.2.2: `%` starts a comment that runs to the end of the line. Index at the break. */
function skipPdfComment(text: string, at: number): number {
  let i = at + 1;
  while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i += 1;
  return i;
}

/**
 * The value part of a `/Filter` entry: one name, or a bracketed list of names with any amount of
 * whitespace inside. An empty bracket list is reported as unreadable rather than as "no filters",
 * because no writer emits it and reading it as uncompressed is the fail-open this whole path exists
 * to close.
 */
function readFilterValue(text: string, at: number): string[] {
  let i = at;
  while (isPdfWhitespace(text, i)) i += 1;
  if (text[i] === "%") {
    i = skipPdfComment(text, i);
    while (isPdfWhitespace(text, i)) i += 1;
  }
  if (text[i] === "[") {
    const names: string[] = [];
    i += 1;
    for (;;) {
      while (isPdfWhitespace(text, i)) i += 1;
      if (i >= text.length || text[i] === "]") break;
      if (text[i] === "%") {
        // A comment inside the array is not part of the chain: `/Filter [/FlateDecode % /LZWDecode]`
        // names one filter, and reading the commented-out name would invent a chain the writer did
        // not write — which changes both the refusal note and what capture meters.
        i = skipPdfComment(text, i);
        continue;
      }
      if (text[i] !== "/") {
        i += 1; // an array of names holds names; anything else inside it is junk, skip and keep going
        continue;
      }
      const read = readFilterName(text, i + 1);
      if (!read) {
        i += 1;
        continue;
      }
      if (names.length < MAX_FILTER_NAMES) names.push(read.name);
      i = read.next;
    }
    return names.length > 0 ? names : [UNREADABLE_FILTER];
  }
  if (text[i] === "/") {
    const read = readFilterName(text, i + 1);
    return read ? [read.name] : [UNREADABLE_FILTER];
  }
  return [UNREADABLE_FILTER];
}

/**
 * The `/Filter` chain of a stream dictionary, in the order the dictionary writes it.
 *
 * ISO 32000-1 §7.4 (Table 6) spells the entry two ways and they mean the same thing: one name
 * (`/Filter /FlateDecode`) or an array (`/Filter [/ASCII85Decode /FlateDecode]`). The array order is
 * the **decoding** order — the first name is the outermost filter, applied first to the stored bytes
 * — so `[/FlateDecode /ASCII85Decode]` holds zlib bytes and `[/ASCII85Decode /FlateDecode]` holds
 * ASCII85 text of a zlib stream. Every caller therefore decides on the whole chain. A name-only
 * pattern got this wrong: an array-spelled FlateDecode stream looked *unfiltered*, which let the
 * extractor append still-deflated bytes as "extracted" text with no note and let the capture budget
 * skip the stream (plan §7.2 step 2). Both were fail-open.
 *
 * Strings are skipped while scanning: a `/Filter` inside a literal or hex string is data, not
 * structure (AGENTS.md §4.8). A `%` comment is skipped for the same reason (§7.2.2) — its text is
 * not tokens — and `<<`/`>>` are counted, because a parameter dictionary may carry a `/Filter` of
 * its own: `DecodeParms << /Filter /Crypt >>` (§7.4.4) says how the *parameters* are stored, not how
 * this stream is. Taking the first `/Filter` in text order let that nested name replace the stream's
 * real chain, so `[/FlateDecode /ASCII85Decode]` read as `[/FlateDecode]`: the extractor inflated one
 * hop, published the bytes of a chain it never finished decoding as `extracted` text with no note,
 * and capture stopped metering a zlib stream. Only a key at this dictionary's own level counts.
 *
 * And a dictionary that never closes is *unreadable*, not *unfiltered*: `[]` tells every caller
 * "there is no `/Filter`, the payload is stored as written", which is how an unclosed `<<` would hand
 * the extractor a payload to publish as the document's text layer. Only a balanced scan may answer
 * that way.
 */
export function parseFilterChain(dict: string): string[] {
  // Consume the dictionary's own `<<` when it is there, so "level 1" means the dictionary these
  // keys belong to. A fragment without it is scanned as if already inside it.
  let i = 0;
  while (isPdfWhitespace(dict, i)) i += 1;
  const rooted = dict.startsWith("<<", i);
  if (rooted) i += 2;
  let depth = 1;
  let closed = false;
  while (i < dict.length) {
    const ch = dict[i] as string;
    if (ch === "(") {
      i = skipLiteralString(dict, i);
      continue;
    }
    if (ch === "%") {
      i = skipPdfComment(dict, i);
      continue;
    }
    if (ch === "<") {
      // `<<` opens a nested dictionary (DecodeParms): scanned, but its keys are not this stream's.
      if (dict[i + 1] === "<") {
        depth += 1;
        i += 2;
      } else {
        const close = dict.indexOf(">", i + 1);
        i = close < 0 ? dict.length : close + 1;
      }
      continue;
    }
    if (ch === ">" && dict[i + 1] === ">") {
      depth -= 1;
      i += 2;
      if (depth < 1) {
        closed = true; // this dictionary is closed; what follows is not its keys
        break;
      }
      continue;
    }
    if (ch === "/" && depth === 1 && dict.startsWith("Filter", i + 1) && isDelimiterAt(dict, i + 7)) {
      return readFilterValue(dict, i + 7);
    }
    i += 1;
  }
  return rooted && !closed ? [UNREADABLE_FILTER] : [];
}

/** Bytes that end a name token (§7.2.2 whitespace and delimiters), as a table: hot in `hasNameToken`. */
const NAME_END = new Uint8Array(256);
for (const ch of PDF_DELIMITERS) NAME_END[ch.charCodeAt(0)] = 1;

const hexDigit = (code: number | undefined): number => {
  if (code === undefined) return -1;
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  const lower = code | 0x20;
  return lower >= 0x61 && lower <= 0x66 ? lower - 0x57 : -1;
};

/**
 * Whether the name token `/<name>` appears anywhere in `bytes`, spelled plainly or with `#xx`
 * escapes (ISO 32000-1 §7.3.5: `/Type#30` is `/Type0`), with or without whitespace before it
 * (`/Subtype/Type0`). Work per `/` is bounded by `name.length`, so the scan is linear on any input.
 * It cannot tell a string or a stream payload from structure: use it only where a false "yes" is
 * the safe answer.
 */
export function hasNameToken(bytes: Uint8Array, name: string): boolean {
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== 0x2f) continue;
    let j = i + 1;
    let matched = 0;
    while (matched < name.length && j < bytes.length && NAME_END[bytes[j] as number] !== 1) {
      let code = bytes[j] as number;
      let width = 1;
      const hi = code === 0x23 ? hexDigit(bytes[j + 1]) : -1;
      const lo = hi >= 0 ? hexDigit(bytes[j + 2]) : -1;
      if (lo >= 0) {
        code = hi * 16 + lo;
        width = 3;
      }
      if (code !== name.charCodeAt(matched)) break;
      matched += 1;
      j += width;
    }
    if (matched === name.length && (j >= bytes.length || NAME_END[bytes[j] as number] === 1)) return true;
  }
  return false;
}

/** The only chain this codebase can fully decode today: exactly one filter, FlateDecode. */
export function isFlateOnlyChain(filters: readonly string[]): boolean {
  return filters.length === 1 && filters[0] === FLATE_FILTER;
}

/**
 * Whether the outermost filter — the first one applied when decoding — is FlateDecode, i.e. whether
 * the *stored* bytes are a zlib stream that can be inflated at all, however far the chain continues.
 */
export function hasFlateOutermost(filters: readonly string[]): boolean {
  return filters.length > 0 && filters[0] === FLATE_FILTER;
}

/** The reviewer-visible note that says which filter chain was refused (or, at capture, unmeasured). */
export function unsupportedFilterNote(filters: readonly string[]): string {
  const names = filters.slice(0, 3).map((name) => name.toLowerCase());
  return filters.length > 1
    ? `unsupported_filter_chain_${names.join("_")}`
    : `unsupported_filter_${names[0] ?? "unknown"}`;
}

/** The dictionary + payload of one indirect object, or null when it carries no stream. */
export function readStream(bytes: Uint8Array, span: PdfObjectSpan): PdfStreamData | null {
  const streamAt = indexOfAscii(bytes, "stream", span.bodyStart);
  if (streamAt < 0 || streamAt > span.bodyEnd) return null;
  const dict = sliceLatin1(bytes, span.bodyStart, streamAt);
  let dataStart = streamAt + "stream".length;
  if (bytes[dataStart] === 0x0d) dataStart += 1;
  if (bytes[dataStart] === 0x0a) dataStart += 1;
  const lengthMatch = LENGTH_ENTRY.exec(dict);
  const declared = lengthMatch ? Number(lengthMatch[1]) : Number.NaN;
  const measured = Number.isFinite(declared) && dataStart + declared <= span.bodyEnd + 64;
  let dataEnd = measured ? Math.min(dataStart + declared, span.bodyEnd) : indexOfAscii(bytes, "endstream", dataStart);
  if (dataEnd < 0 || dataEnd < dataStart) return null;
  // Read up to `endstream`, the EOL before it is not data (§7.3.8.1), and a zlib stream with even
  // one byte after its end fails to inflate: a FlateDecode stream with an indirect `/Length`. A CR
  // before the LF may be the EOL's or the data's last byte, so both readings are kept.
  let dataWithCr: Uint8Array | undefined;
  if (!measured && dataEnd > dataStart && bytes[dataEnd - 1] === 0x0a) {
    dataEnd -= 1;
    if (dataEnd > dataStart && bytes[dataEnd - 1] === 0x0d) dataWithCr = bytes.subarray(dataStart, dataEnd);
  }
  if (!measured && dataEnd > dataStart && bytes[dataEnd - 1] === 0x0d) dataEnd -= 1;
  const filters = parseFilterChain(dict);
  const single = filters.length === 1 && filters[0] !== UNREADABLE_FILTER ? (filters[0] as string) : null;
  const data = bytes.subarray(dataStart, dataEnd);
  return dataWithCr ? { dict, data, filter: single, filters, dataWithCr } : { dict, data, filter: single, filters };
}

/**
 * `inflateBounded` on a stream's stored bytes, and once more with the CR `readStream` dropped when
 * that reading was ambiguous (`dataWithCr`) and the first one is not a zlib stream. At most two
 * inflates of the same stored bytes, each under the same budget.
 */
export async function inflateStream(stream: PdfStreamData, budgetBytes: number): Promise<InflateResult> {
  const first = await inflateBounded(stream.data, budgetBytes);
  if (first.ok || first.reason === "budget" || !stream.dataWithCr) return first;
  return inflateBounded(stream.dataWithCr, budgetBytes);
}

export type InflateResult = { ok: true; data: Uint8Array } | { ok: false; reason: "budget" | "corrupt" };

/**
 * zlib inflate with a hard output cap (plan §7.2 step 2: decompression limits). A stream that
 * expands past the budget is stopped *while it is being read* and reported as `budget` — that is
 * the ZIP-bomb case, and the payload is never buffered whole. `corrupt` means the bytes are not a
 * zlib stream at all, which is a damaged document rather than an attack.
 */
export async function inflateBounded(
  data: Uint8Array,
  budgetBytes: number,
  /** `deflate` is the zlib-wrapped stream PDFs use; ZIP entries (method 8) are `deflate-raw`. */
  format: "deflate" | "deflate-raw" = "deflate",
): Promise<InflateResult> {
  if (budgetBytes <= 0) return { ok: false, reason: "budget" };
  try {
    const stream = new DecompressionStream(format);
    const writer = stream.writable.getWriter();
    // The write is not awaited on purpose: a producer that never gets consumed must not make the
    // reader wait forever, and a rejected write is handled by the error path below.
    // The cast is the `ArrayBuffer` vs `ArrayBufferLike` view typing of the WebStreams spec, not a
    // widening: `data` is a plain byte array here.
    void writer.write(data as Uint8Array<ArrayBuffer>).catch(() => undefined);
    void writer.close().catch(() => undefined);
    const reader = stream.readable.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > budgetBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "budget" };
      }
      chunks.push(value);
    }
    let size = 0;
    for (const chunk of chunks) size += chunk.byteLength;
    const out = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return { ok: true, data: out };
  } catch {
    return { ok: false, reason: "corrupt" };
  }
}

const FEATURE_TOKENS: Record<PdfFeature, readonly string[]> = {
  encrypted: ["/Encrypt"],
  active_content: ["/JavaScript", "/OpenAction", "/AA ", "/Launch", "/XFA"],
  embedded_files: ["/EmbeddedFile", "/Filespec"],
};

/**
 * The feature tokens by their first two bytes (`(b0 << 8) | b1`), as an index into a list: one table
 * read per byte decides whether a token can start there, so the scan is one pass however many
 * tokens there are. Eight passes of `indexOfAscii`, each stopping at every `/`, took 200 ms over the
 * 14 MiB of `/` an object stream can inflate to.
 */
const FEATURE_PREFIXES = new Uint8Array(65_536);
const FEATURE_CANDIDATES: [PdfFeature, string][][] = [[]];
for (const [feature, tokens] of Object.entries(FEATURE_TOKENS) as [PdfFeature, readonly string[]][]) {
  for (const token of tokens) {
    const prefix = (token.charCodeAt(0) << 8) | token.charCodeAt(1);
    if (FEATURE_PREFIXES[prefix] === 0) {
      FEATURE_PREFIXES[prefix] = FEATURE_CANDIDATES.length;
      FEATURE_CANDIDATES.push([]);
    }
    FEATURE_CANDIDATES[FEATURE_PREFIXES[prefix] as number]?.push([feature, token]);
  }
}

/**
 * Which dangerous PDF facilities this file mentions. Detection is a byte scan, because a PDF is
 * untrusted input: the answer decides what is *reported*, never what is *run* (AGENTS.md §4.8).
 * A feature is found when any of its tokens occurs anywhere in `bytes`, as a substring.
 */
export function detectPdfFeatures(bytes: Uint8Array): Set<PdfFeature> {
  const found = new Set<PdfFeature>();
  const featureCount = Object.keys(FEATURE_TOKENS).length;
  for (let i = 0; i + 1 < bytes.length && found.size < featureCount; i += 1) {
    const candidates = FEATURE_PREFIXES[((bytes[i] as number) << 8) | (bytes[i + 1] as number)] as number;
    if (candidates === 0) continue;
    for (const [feature, token] of FEATURE_CANDIDATES[candidates] as [PdfFeature, string][]) {
      if (!found.has(feature) && startsWithAscii(bytes, i, token)) found.add(feature);
    }
  }
  return found;
}

function startsWithAscii(bytes: Uint8Array, at: number, token: string): boolean {
  if (at + token.length > bytes.length) return false;
  for (let j = 0; j < token.length; j += 1) if (bytes[at + j] !== token.charCodeAt(j)) return false;
  return true;
}

/** Metadata a reviewer must see: the file offered these facilities and the parser refused them. */
export function featureNotes(features: Set<PdfFeature>): string[] {
  const notes: string[] = [];
  if (features.has("active_content")) notes.push("active_content_refused");
  if (features.has("embedded_files")) notes.push("embedded_files_refused");
  return notes;
}

export function looksLikePdf(bytes: Uint8Array): boolean {
  const at = indexOfAscii(bytes, PDF_SIGNATURE);
  return at >= 0 && at < SIGNATURE_WINDOW;
}

export function hasPdfEof(bytes: Uint8Array): boolean {
  const from = Math.max(0, bytes.length - SIGNATURE_WINDOW);
  return indexOfAscii(bytes, "%%EOF", from) >= 0;
}

/**
 * `N G R`, matched only from the first digit of a run. Without the lookbehind every digit of a long
 * run started a match that read the rest of the run (quadratic: 40 KB of digits took a second), and
 * a page's `/Contents` and an indirect array are read whole, not through a 4 KB window.
 */
const reference = (): RegExp => /(?<!\d)(\d+)\s+\d+\s+R/g;

/**
 * The references of an object whose whole body is an array of them, `N 0 obj [6 0 R 7 0 R] endobj`
 * (an indirect `/Contents` array, ISO 32000-1 §7.7.3.3); null when the body is anything else. Reads
 * only inside the span, and only past a leading `[`, so a large object of another kind costs nothing.
 */
export function readReferenceArray(bytes: Uint8Array, span: PdfObjectSpan): number[] | null {
  let at = span.bodyStart;
  while (at < span.bodyEnd && isWhitespace(bytes[at])) at += 1;
  if (at >= span.bodyEnd || bytes[at] !== 0x5b) return null;
  const close = indexOfAscii(bytes.subarray(0, span.bodyEnd), "]", at);
  if (close < 0) return null;
  const inside = sliceLatin1(bytes, at + 1, close);
  if (inside.replace(reference(), "").trim() !== "") return null; // not only references
  return Array.from(inside.matchAll(reference()), (match) => Number(match[1]));
}

/** One object of an object stream: its number, and its body's bounds in the inflated data. */
export interface CompressedObjectEntry {
  objectNumber: number;
  start: number;
  end: number;
}

/** Past this an integer in an object-stream header is no object number or offset any writer emits. */
const MAX_HEADER_INTEGER = 0x7fffffff;

/**
 * The header of an object stream (ISO 32000-1 §7.5.7): `n` pairs of integers in the bytes before
 * `first`, an object number and that object's offset from `first`. An object's body runs from
 * `first + offset` to the next object's start, the last one to the end of the data.
 *
 * Null unless the header parses cleanly: nothing but integers and whitespace before `first`, exactly
 * `n` pairs, offsets strictly increasing and inside the data. A null header is unreadable, not
 * empty: the caller does not know which objects the stream holds. One pass over the header bytes,
 * no strings: a hostile `/N` or `/First` costs at most the header's length, never an allocation of
 * that size.
 */
export function parseObjectStreamHeader(data: Uint8Array, first: number, n: number): CompressedObjectEntry[] | null {
  if (!Number.isSafeInteger(first) || first < 0 || first > data.length) return null;
  if (!Number.isSafeInteger(n) || n < 0) return null;
  const entries: CompressedObjectEntry[] = [];
  let value = -1;
  let pendingNumber = -1;
  for (let i = 0; i <= first; i += 1) {
    const byte = i < first ? (data[i] as number) : 0x20;
    if (isDigit(byte)) {
      value = (value < 0 ? 0 : value * 10) + (byte - 0x30);
      if (value > MAX_HEADER_INTEGER) return null;
      continue;
    }
    // §7.2.2 whitespace, NUL included; anything else (a comment, a delimiter, a sign) is not a header.
    if (!isWhitespace(byte) && byte !== 0x00) return null;
    if (value < 0) continue;
    if (pendingNumber < 0) {
      pendingNumber = value;
    } else {
      const start = first + value;
      const previous = entries.at(-1);
      if (start > data.length || (previous && start <= previous.start)) return null;
      if (previous) previous.end = start;
      entries.push({ objectNumber: pendingNumber, start, end: data.length });
      pendingNumber = -1;
    }
    value = -1;
  }
  return pendingNumber < 0 && entries.length === n ? entries : null;
}

/** `/Kids [ 3 0 R 5 0 R ... ]` — the page-tree order, which is the page-number order (F12). */
export function referenceNumbers(text: string, entry: string): number[] {
  const start = text.indexOf(entry);
  if (start < 0) return [];
  const inline = new RegExp(`${entry}\\s+(\\d+)\\s+\\d+\\s+R`).exec(text.slice(start));
  if (inline) return [Number(inline[1])];
  const bracketStart = text.indexOf("[", start + entry.length);
  if (bracketStart < 0) return [];
  const bracketEnd = text.indexOf("]", bracketStart);
  if (bracketEnd < 0) return [];
  const inside = text.slice(bracketStart + 1, bracketEnd);
  const refs: number[] = [];
  for (const match of inside.matchAll(reference())) refs.push(Number(match[1]));
  return refs;
}
