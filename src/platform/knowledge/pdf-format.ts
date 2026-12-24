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

/**
 * Objects read in one file, by capture and by the reader alike (`scanObjects`), so what one accepts the
 * other reads: a tagged or link-heavy report keeps each structure element and annotation as an object.
 */
export const MAX_OBJECTS_SCANNED = 20_000;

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
  /**
   * Set when the object holds the bytes `stream` but no stream: they sit in a string, a name or a
   * comment (or the scan ended the object before its stream's data, see the fence in `scanObjects`).
   */
  noStream?: true;
}

/**
 * How a FlateDecode stream's stored bytes may end, for capture (`StreamMeter.meterStrict`) and the
 * reader (`inflateStream`) alike: the one place that says which writer faults both take (#690). Four,
 * and nothing else: spaces after `stream` (`streamLine`), and here
 *
 * - an empty stream (`empty`), which puts out nothing;
 * - one line ending (LF, CR or CR LF) too many after the zlib stream: counted by a direct `/Length`
 *   that `endstream` follows, or beside the one before `endstream` with no direct `/Length`;
 * - no line ending before `endstream`, with no direct `/Length`: the zlib stream's last byte may look
 *   like one, and `data` has dropped it.
 *
 * Only the decoder knows where the zlib stream ends, so `data` drops nothing and `inflateStrict`
 * checks what is left after the checksum: `least` to `most` line endings. That takes one inflate, not
 * one for each reading, so there is no second try to count.
 */
export interface FlateData {
  data: Uint8Array;
  empty: boolean;
  least: number;
  most: number;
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
   * dictionary has no `/Filter` entry and no `/Filter` or `/F` key a reader could take for one. A
   * present but unreadable value, or a chain some reader may read otherwise, yields
   * `[UNREADABLE_FILTER]` instead, so a malformed entry is never mistaken for "stored as written".
   */
  filters: string[];
  /** The strict scan's chain, before `parseFilterChain` checks it against a reader's: what capture's strict metering inflates. */
  strictFilters: string[];
  /**
   * Set only when `data` was read up to `endstream` (no usable `/Length`) and ended in CR LF: the
   * same bytes with that CR kept. Either the EOL was CR LF or it was a lone LF after a data byte of
   * 0x0D (§7.3.8.1 allows both), and only the decoder can tell (`flate`).
   */
  dataWithCr?: Uint8Array;
  /** What a FlateDecode decoder is given: the same bytes, with nothing dropped, and what may follow the zlib stream in them. */
  flate: FlateData;
  /**
   * Set when `data` was read by a direct `/Length` and no `endstream` follows its end: the length is
   * wrong, or the keyword is missing, so `data` may be cut short or run past the stream.
   */
  noEndstream?: true;
}

export function indexOfAscii(haystack: Uint8Array, needle: string, from = 0): number {
  const first = needle.charCodeAt(0);
  // Each candidate first byte found by the native `indexOf` (capture runs this over every byte of a
  // file), or by a loop where the last was close by (`nextNear`): a call a byte of a file of nothing
  // else, as `ooo`, cost five times a loop.
  for (let i = haystack.indexOf(first, Math.max(from, 0)), last = Number.NEGATIVE_INFINITY; i >= 0 && i <= haystack.length - needle.length; ) {
    let matched = true;
    for (let j = 1; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle.charCodeAt(j)) {
        matched = false;
        break;
      }
    }
    if (matched) return i;
    const next = nextNear(haystack, first, i, last);
    last = i;
    i = next;
  }
  return -1;
}

/**
 * The first `code` in `bytes` from `from`, or -1: the next few bytes one by one, then the native
 * `indexOf`, whose call costs as much as looking at about 16 bytes (so a file of nothing but `code`
 * costs a loop, 2 ns a byte, not a call a byte, 10).
 */
function nextByte(bytes: Uint8Array, code: number, from: number): number {
  const stop = Math.min(from + 16, bytes.length);
  for (let i = from; i < stop; i += 1) if (bytes[i] === code) return i;
  return stop < bytes.length ? bytes.indexOf(code, stop) : -1;
}

/** The next `code` in `bytes` after the one at `at`: by `nextByte` where the one before it, at `last`, was close by, else by the native `indexOf`. */
function nextNear(bytes: Uint8Array, code: number, at: number, last: number): number {
  return at - last < 16 ? nextByte(bytes, code, at + 1) : bytes.indexOf(code, at + 1);
}

/**
 * Decodes a byte slice as latin1, so one byte is one character (PDF strings are byte strings), in
 * 8 KB chunks: a `+=` per byte took 500 ms over a 19 MB dictionary. (`TextDecoder("latin1")` is windows-1252.)
 */
export function sliceLatin1(bytes: Uint8Array, start: number, end: number): string {
  const parts: string[] = [];
  const stop = Math.min(end, bytes.length);
  for (let i = start; i < stop; i += 8192) parts.push(String.fromCharCode.apply(null, bytes.subarray(i, Math.min(stop, i + 8192)) as unknown as number[]));
  return parts.join("");
}

/** Pieces joined at once, so a text of many small runs is held as flat strings, not a node each. */
const RUNS_PER_CHUNK = 1024;

/**
 * A text built from runs of another. A `+=` a character keeps a chain of nodes some 20 to 30 times
 * the text's size until it is read, which ran a 128 MB isolate out on one 8 MB string.
 */
export class TextRuns {
  private readonly chunks: string[] = [];
  private runs: string[] = [];

  push(run: string): void {
    if (run === "") return;
    this.runs.push(run);
    if (this.runs.length < RUNS_PER_CHUNK) return;
    this.chunks.push(this.runs.join(""));
    this.runs = [];
  }

  toString(): string {
    return this.chunks.join("") + this.runs.join("");
  }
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
 * `stream` is a keyword only where a reader takes it for one. An object with `stream` bytes before its
 * `endobj` is read as a reader reads it (`readObject`): `/Title (Upstream report)`
 * is no stream, and searching on for its `endstream` took every object up to the next one in the file
 * into it, so stale or missing pages came out with no note. When the token after the object's value is
 * `endobj`, it has no stream; when it is `stream`, that is the keyword, as `readStream` finds it, and the
 * dictionary up to there gives the `/Length`. When it is anything else and no `stream` bytes lie between
 * the value and `endobj`, there is no stream either (that object may end at a header). Otherwise, and
 * for a value that does not close, the first `stream` bytes count, as before. The first `endobj` bytes
 * are the limit of that reading, in a string too: a string a writer forgot to close looks the same, and
 * reading on could take the objects after it, unmetered by capture.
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
 * walked once (only for an `endstream` before any fence). `readObject` reads bytes the cursor then
 * passes, which it never reads again, but for a value that does not close or an object cut at a header:
 * what it, and the search for `stream` between the value and `endobj`, read past the new cursor is
 * taken off an allowance of one file's length, and with none left the first `stream` bytes count, as
 * before (from the start with `firstKeyword`, for capture's strict metering). A search that ran on to
 * the end of the file once per object made this quadratic before: for `stream` past a stream-less
 * object, and for an `endstream` that is never written.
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
  /** Set when `stream` bytes were taken for no keyword: with `firstKeyword` the spans may differ. */
  keywordsRead?: true;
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

/** What follows an object's value to a reader. */
interface ObjectReading {
  /** The token after the value: `stream` only after a dictionary; `other` too when the value does not close. */
  next: "endobj" | "stream" | "other";
  /** Where that token starts, past white space and comments. */
  at: number;
  /** Where the value ends, or -1 when it does not close before `end`. */
  close: number;
  /** How far this read. */
  reached: number;
}

/** Reads the value from `from`, and what follows it, as `readStream`'s reader does (`readerObjectEnd`). */
function readObject(bytes: Uint8Array, from: number, end: number): ObjectReading {
  const rooted = readerToken(bytes, from, end) === TOKEN_OPEN_DICT;
  const close = rooted ? readerDictionaryBodyEnd(bytes, tokenEnd, end, 1) : readerObjectEnd(bytes, from, end, 1);
  if (close < 0) return { next: "other", at: -1, close, reached: tokenEnd };
  const at = skipSpaceAndCommentBytes(bytes, close, end);
  // A comment cut at `end` ends there: the bytes after it are still in it.
  if (at + "endobj".length > end) return { next: "other", at, close, reached: at };
  if (startsWithAscii(bytes, at, "endobj")) return { next: "endobj", at, close, reached: at };
  return { next: rooted && isStreamKeyword(bytes, at) ? "stream" : "other", at, close, reached: at };
}

/** Whether the token at `at` is `stream`. */
const isStreamKeyword = (bytes: Uint8Array, at: number): boolean =>
  startsWithAscii(bytes, at, "stream") && NAME_END[bytes[at + "stream".length] ?? 0x20] === 1;

/**
 * Where the data of the stream whose keyword is at `streamAt` starts: past one line ending (CR, LF or
 * CR LF, §7.3.8.1), and past spaces between the keyword and it, which a writer should not leave there
 * and readers skip. Spaces with no line ending after them are data. The one answer for the scan and
 * for `readStream`, so the two never place the same data differently.
 */
function streamLine(bytes: Uint8Array, streamAt: number): number {
  const after = streamAt + "stream".length;
  let at = after;
  while (bytes[at] === 0x20) at += 1;
  if (bytes[at] !== 0x0d && bytes[at] !== 0x0a) return after;
  if (bytes[at] === 0x0d) at += 1;
  return bytes[at] === 0x0a ? at + 1 : at;
}

export function scanObjects(bytes: Uint8Array, maxObjects: number, firstKeyword = false): PdfObjectScan {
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
  // What `readObject` may still read past where the scan then resumes (see "Linear" above).
  let nearLeft = firstKeyword ? 0 : bytes.length;
  let keywordsRead = false;
  const scanned = (truncated: boolean): PdfObjectScan => (keywordsRead ? { spans: objects, truncated, keywordsRead } : { spans: objects, truncated });
  for (;;) {
    // Cleared once the scan is past it, on every path: also when the `obj` inside its `endobj` was
    // read as a keyword and skipped (a header that does not parse).
    if (fence >= 0 && cursor >= fence) fence = -1;
    const keyword = findObj(cursor);
    if (keyword < 0) return scanned(false);
    if (objects.length >= maxObjects) return scanned(true);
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
    let streamAt = findStream(bodyStart);
    let hasStream = streamAt >= 0 && (endobjAt < 0 || streamAt < endobjAt);
    let noStream = false;
    let nearReached = 0;
    if (hasStream && nearLeft > 0) {
      const limit = endobjAt < 0 ? bytes.length : endobjAt + "endobj".length;
      const first = streamAt;
      const reading = readObject(bytes, bodyStart, Math.min(limit, bodyStart + nearLeft));
      nearReached = reading.reached;
      if (reading.next === "stream") streamAt = reading.at;
      else if (reading.next === "endobj") noStream = true;
      else if (reading.close >= 0 && reading.close <= endobjAt && streamAt < reading.close) {
        // Only up to `endobj`, and charged: `findStream` would read on, once per object cut at a header.
        noStream = indexOfAscii(bytes.subarray(0, endobjAt), "stream", reading.close) < 0;
        nearReached = endobjAt;
      }
      hasStream = !noStream;
      keywordsRead ||= noStream || streamAt !== first;
    }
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
      const dataStart = streamLine(bytes, streamAt);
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
        noStream = true;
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
      return scanned(true);
    }
    nearLeft -= Math.max(0, nearReached - cursor);
    objects.push(noStream ? { objectNumber, bodyStart, bodyEnd, noStream } : { objectNumber, bodyStart, bodyEnd });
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

// By the byte tables (`NAME_END`, `PDF_SPACE`): a character past 0xFF is in neither, as in the strings.
const isDelimiterAt = (text: string, at: number): boolean => at >= text.length || NAME_END[text.charCodeAt(at)] === 1;

const isPdfWhitespace = (text: string, at: number): boolean => at < text.length && PDF_SPACE[text.charCodeAt(at)] === 1;

/** A PDF name after its `/`, length-capped: `/FlateDecode` → `FlateDecode`. */
function readFilterName(text: string, at: number): { name: string; next: number } | null {
  let end = at;
  while (end < text.length && NAME_END[text.charCodeAt(end)] !== 1) end += 1;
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
 *
 * Nor with a chain a real reader may not take. poppler and pdf.js read `#xx` escapes (§7.3.5), §8.9.7's
 * abbreviations, `/F` as the filter, the last of two `/Filter` keys, keys past an early `>>` and
 * references however their lexers spell them (`readerFilterValues`): any `/Filter` or `/F` value at
 * the dictionary's own level that spells another chain, a strict chain with no such value, more such
 * keys than a writer writes (`MAX_FILTER_KEYS`), or a dictionary a reader-style parse does not close
 * (a name the two lexers end apart, `splitsName`, included), makes it `[UNREADABLE_FILTER]`.
 */
export function parseFilterChain(dict: string): string[] {
  const bytes = new Uint8Array(dict.length);
  for (let i = 0; i < dict.length; i += 1) bytes[i] = dict.charCodeAt(i);
  return filterChains(dict, readerFilterValues(bytes, 0, bytes.length).values).filters;
}

/** `parseFilterChain` of `dict` given its reader-read `values`, and the strict chain it checks. */
function filterChains(dict: string, values: FilterReadings | null): { filters: string[]; strict: string[] } {
  const strict = ownFilterChain(dict);
  if (strict === null) return { filters: [UNREADABLE_FILTER], strict: [UNREADABLE_FILTER] };
  const expected = strict.map(decodeNameText).join("/");
  // A strict chain no reading finds (`/K [/Filter /Fl]`, `/Type /Filter /Fl`) is no agreement either.
  const read = values !== null && !values.tooMany && (strict.length === 0 || values.count > 0) && values.distinct.every((reading) => strict.length > 0 && reading === expected);
  return { filters: read ? strict : [UNREADABLE_FILTER], strict };
}

/** The strict scan behind `parseFilterChain`: null when the dictionary does not balance. */
function ownFilterChain(dict: string): string[] | null {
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
        // A hex string, to its `>` (a loop: `indexOf` a call costs as much as about 16 characters).
        i += 1;
        while (i < dict.length && dict.charCodeAt(i) !== 0x3e) i += 1;
        i = Math.min(i + 1, dict.length);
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
  return rooted && !closed ? null : [];
}

/** A name with its `#xx` escapes decoded (§7.3.5). */
const decodeNameText = (name: string): string =>
  name.replace(/#([0-9A-Fa-f]{2})/g, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)));

/** The name token from `at` (past its `/`), escapes decoded, at most `max` characters; `next` is where it stopped. */
function decodeName(bytes: Uint8Array, at: number, max: number): { name: string; next: number } {
  let name = "";
  let i = at;
  while (i < bytes.length && name.length < max && NAME_END[bytes[i] as number] !== 1) {
    const hi = bytes[i] === 0x23 ? hexDigit(bytes[i + 1]) : -1;
    const lo = hi >= 0 ? hexDigit(bytes[i + 2]) : -1;
    name += String.fromCharCode(lo >= 0 ? hi * 16 + lo : (bytes[i] as number));
    i += lo >= 0 ? 3 : 1;
  }
  return { name, next: i };
}

/** A byte a number token can start with to poppler or pdf.js: a digit, a sign or a point. */
const isNumberStart = (code: number | undefined): boolean => isDigit(code) || code === 0x2b || code === 0x2d || code === 0x2e;

/**
 * The number tokens from `at` as poppler or pdf.js may lex them (signs, points, exponents; `8-0` is
 * one token here, two or one to them), crossing space and comments with `skip`: how many, whether all
 * are plain digits, the first one's value, whether an `R` ends them (a reference, `8 0 R`, `8 - R`),
 * and the index past it or past the last token.
 */
function numberRun(bytes: Uint8Array, at: number, skip: (at: number) => number): { tokens: number; plain: boolean; number: number; reference: boolean; end: number } {
  let tokens = 0;
  let plain = true;
  let number = 0;
  let i = at;
  let next = at;
  do {
    for (i = next; isNumberStart(bytes[i]) || bytes[i] === 0x45 || bytes[i] === 0x65; i += 1) {
      plain &&= isDigit(bytes[i]);
      if (tokens === 0 && plain) number = Math.min(number * 10 + (bytes[i] as number) - 0x30, 2 ** 31);
    }
    tokens += 1;
    next = skip(i);
  } while (isNumberStart(bytes[next]));
  const reference = bytes[next] === 0x52 && (next + 1 >= bytes.length || NAME_END[bytes[next + 1] as number] === 1);
  return { tokens, plain, number, reference, end: reference ? next + 1 : i };
}

/**
 * The filter names a value at `at` spells to a reader, escapes decoded: a reference however a reader
 * lexes it (`numberRun`), a number not spelled as plain digits, and anything in an array that is no
 * name are `UNREADABLE_FILTER`; `MORE_FILTERS` ends an array past `MAX_FILTER_NAMES`. Null when it is
 * no filter (a file, or a number: `/F 4`).
 */
function looseFilterNames(bytes: Uint8Array, at: number): string[] | null {
  let i = skipSpaceAndCommentBytes(bytes, at, bytes.length);
  if (isNumberStart(bytes[i])) {
    const run = numberRun(bytes, i, (at) => skipSpaceAndCommentBytes(bytes, at, bytes.length));
    return run.reference || !run.plain ? [UNREADABLE_FILTER] : null;
  }
  if (bytes[i] === 0x2f) return [decodeName(bytes, i + 1, MAX_FILTER_NAME_CHARS).name];
  if (bytes[i] !== 0x5b) return null; // `[`
  i = skipSpaceAndCommentBytes(bytes, i + 1, bytes.length);
  const names: string[] = [];
  while (names.length < MAX_FILTER_NAMES && i < bytes.length && bytes[i] !== 0x5d) {
    if (bytes[i] !== 0x2f) {
      names.push(UNREADABLE_FILTER);
      break;
    }
    names.push(decodeName(bytes, i + 1, MAX_FILTER_NAME_CHARS).name);
    i += 1;
    while (i < bytes.length && NAME_END[bytes[i] as number] !== 1) i += 1; // the rest of a long name
    i = skipSpaceAndCommentBytes(bytes, i, bytes.length);
  }
  if (names.length === MAX_FILTER_NAMES && i < bytes.length && bytes[i] !== 0x5d) names.push(MORE_FILTERS);
  return names.length > 0 ? names : null;
}

const MORE_FILTERS = "more_filters";

/**
 * The `/Filter` and `/F` values `readerFilterValues` found, as much as `filterChains` needs: how many,
 * each distinct reading (`chainReading`), at most two (two that differ already disagree), and whether
 * the dictionary has more than `MAX_FILTER_KEYS` such keys (then none is read, and none agrees).
 */
interface FilterReadings {
  count: number;
  distinct: string[];
  tooMany: boolean;
}

/**
 * `/Filter` and `/F` keys one dictionary may have and still have its filter read: a writer writes one
 * of each. Past this, the chain is `UNREADABLE_FILTER` (refused, noted) and no value is read: a value
 * read allocates, and 20 MB of `/F[{]` keys cost 13 ns a byte where the parse alone costs about 2.
 */
const MAX_FILTER_KEYS = 8;

/** How `filterChains` compares a reader's value with the strict chain: its names joined, `MORE_FILTERS` left out. */
const chainReading = (names: readonly string[]): string => names.filter((name) => name !== MORE_FILTERS).join("/");

/** The letters of `Filter`, for `filterKeyLength`. */
const FILTER_KEY = Uint8Array.from("Filter", (ch) => ch.charCodeAt(0));

/**
 * Which of `/F` and `/Filter` the name from `at` (past its `/`) is, escapes decoded as `decodeName`
 * reads them: 1, 6, or 0 for neither. Allocates nothing: a key at a time in a long dictionary.
 */
function filterKeyLength(bytes: Uint8Array, at: number): number {
  let i = at;
  let n = 0;
  while (i < bytes.length && NAME_END[bytes[i] as number] !== 1) {
    const hi = bytes[i] === 0x23 ? hexDigit(bytes[i + 1]) : -1;
    const lo = hi >= 0 ? hexDigit(bytes[i + 2]) : -1;
    const code = lo >= 0 ? hi * 16 + lo : (bytes[i] as number);
    if (n >= FILTER_KEY.length || code !== FILTER_KEY[n]) return 0;
    n += 1;
    i += lo >= 0 ? 3 : 1;
  }
  return n === 1 || n === FILTER_KEY.length ? n : 0;
}

/**
 * Where the dictionary at `start` closes to poppler and pdf.js (`readerDictionaryEnd`) and each
 * `/Filter` and `/F` value at its own level as they read it (a `/Filter` that is no filter is
 * `[UNREADABLE_FILTER]`; an `/F` naming a file is left out), kept as `FilterReadings` so a dictionary
 * of a million `/F` keys holds two; values null when it does not close.
 */
function readerFilterValues(bytes: Uint8Array, start: number, end: number): { close: number; values: FilterReadings | null } {
  const values: FilterReadings = { count: 0, distinct: [], tooMany: false };
  let keys = 0;
  const add = (names: readonly string[]) => {
    values.count += 1;
    const reading = chainReading(names);
    if (values.distinct.length < 2 && !values.distinct.includes(reading)) values.distinct.push(reading);
  };
  const close = readerDictionaryEnd(bytes, start, end, (key, value) => {
    const length = filterKeyLength(bytes, key + 1);
    if (length === 0 || values.tooMany) return;
    values.tooMany = ++keys > MAX_FILTER_KEYS;
    if (values.tooMany) return;
    const names = looseFilterNames(bytes, value);
    if (names) add(names);
    else if (length === FILTER_KEY.length) add([UNREADABLE_FILTER]);
  });
  return { close, values: close < 0 ? null : values };
}

/** Bytes that end a name token (§7.2.2 whitespace and delimiters), as a table: hot in `hasNameToken`. */
const NAME_END = new Uint8Array(256);
for (const ch of PDF_DELIMITERS) NAME_END[ch.charCodeAt(0)] = 1;
/** §7.2.2 whitespace, as a table (an index past the end is undefined, which reads as not whitespace). */
const PDF_SPACE = new Uint8Array(256);
for (const ch of PDF_WHITESPACE) PDF_SPACE[ch.charCodeAt(0)] = 1;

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

/**
 * Which of `names` `hasNameToken` would find in `bytes`, in one pass over them. Only a `/` before the
 * first letter of a name, or before an escape, is looked at further.
 */
export function nameTokensIn(bytes: Uint8Array, names: readonly string[]): Set<string> {
  const found = new Set<string>();
  const starts = new Uint8Array(256);
  starts[NAME_ESCAPE] = 1;
  for (const name of names) starts[name.charCodeAt(0)] = 1;
  for (let i = 0; i < bytes.length && found.size < names.length; i += 1) {
    if (bytes[i] !== 0x2f || !starts[bytes[i + 1] ?? 0]) continue;
    for (const name of names) if (!found.has(name) && isName(bytes, i, name)) found.add(name);
  }
  return found;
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

/** §7.2.2 whitespace and §7.2.3 comments from `at` in `bytes` (before `end`); the index past them. */
function skipSpaceAndCommentBytes(bytes: Uint8Array, at: number, end: number): number {
  let i = at;
  for (;;) {
    while (i < end && PDF_SPACE[bytes[i] as number] === 1) i += 1;
    if (i >= end || bytes[i] !== 0x25) return i;
    while (i < end && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i += 1;
  }
}

/**
 * One token as poppler's and pdf.js's lexers cut it (`TOKEN_ERROR`: a lone `>` or `)`), enough to find
 * where a dictionary ends; `TOKEN_SPLIT`: a name the two cut apart differently (`splitsName`). The
 * lexer returns the kind and leaves where the token ends in `tokenEnd`, so a token allocates nothing:
 * an object a token cost 16 to 23 ns a byte over a dictionary of one-byte tokens.
 */
const TOKEN_OPEN_DICT = 0;
const TOKEN_CLOSE_DICT = 1;
const TOKEN_OPEN_ARRAY = 2;
const TOKEN_CLOSE_ARRAY = 3;
const TOKEN_NAME = 4;
const TOKEN_ERROR = 5;
const TOKEN_SPLIT = 6;
const TOKEN_EOF = 7;
const TOKEN_OTHER = 8;
/** Where the token `readerToken` read last starts and ends. */
let tokenStart = 0;
let tokenEnd = 0;

/**
 * Whether a name's `#` at `at` has one hex digit and then a byte that ends a name to pdf.js: poppler
 * takes that byte into the name and reads on, so the two end the name in different places (`/Cry#7]t`
 * is `/Crypt` to poppler, `/Cry#7` and then `]` to pdf.js); whitespace taken in only matters where a
 * name byte follows it. Any other byte taken in leaves both ending the name where it ends, neither
 * reading naming a filter or a key that matters here (poppler's byte is the digit times 16).
 */
const splitsName = (bytes: Uint8Array, at: number, end: number): boolean => {
  if (bytes[at] !== 0x23 || at + 2 >= end || hexDigit(bytes[at + 1]) < 0 || NAME_END[bytes[at + 2] as number] !== 1) return false;
  return PDF_SPACE[bytes[at + 2] as number] !== 1 || (at + 3 < end && NAME_END[bytes[at + 3] as number] !== 1);
};

function readerToken(bytes: Uint8Array, at: number, end: number): number {
  const first = bytes[at] as number;
  let i = at < end && PDF_SPACE[first] !== 1 && first !== 0x25 ? at : skipSpaceAndCommentBytes(bytes, at, end);
  tokenStart = i;
  tokenEnd = i;
  if (i >= end) return TOKEN_EOF;
  const byte = bytes[i] as number;
  if (byte === 0x28) {
    // A literal string (escapes and nesting, §7.3.4.2); one left open runs to the end.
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
    tokenEnd = Math.min(i, end);
    return TOKEN_OTHER;
  }
  if (byte === 0x3c) {
    if (bytes[i + 1] === 0x3c) {
      tokenEnd = i + 2;
      return TOKEN_OPEN_DICT;
    }
    while (i < end && bytes[i] !== 0x3e) i += 1; // a hex string, to its `>`
    tokenEnd = Math.min(i + 1, end);
    return TOKEN_OTHER;
  }
  if (byte === 0x3e) {
    const close = bytes[i + 1] === 0x3e;
    tokenEnd = i + (close ? 2 : 1);
    return close ? TOKEN_CLOSE_DICT : TOKEN_ERROR;
  }
  tokenEnd = i + 1;
  if (byte === 0x29) return TOKEN_ERROR;
  if (byte === 0x5b) return TOKEN_OPEN_ARRAY;
  if (byte === 0x5d) return TOKEN_CLOSE_ARRAY;
  if (byte === 0x7b || byte === 0x7d) return TOKEN_OTHER;
  const name = byte === 0x2f;
  for (i += 1; i < end && NAME_END[bytes[i] as number] !== 1; i += 1) {
    if (name && bytes[i] === 0x23 && splitsName(bytes, i, end)) {
      tokenEnd = i + 3;
      return TOKEN_SPLIT;
    }
  }
  tokenEnd = i;
  return name ? TOKEN_NAME : TOKEN_OTHER;
}

/** Deeper than this, `readerDictionaryEnd` gives up (poppler's own parser stops at 500). */
const READER_NESTING_LIMIT = 64;

/** The end of one object a reader's parser reads from `at` (`readerDictionaryEnd`), or -1. */
function readerObjectEnd(bytes: Uint8Array, at: number, end: number, nesting: number): number {
  if (nesting > READER_NESTING_LIMIT) return -1;
  const kind = readerToken(bytes, at, end);
  if (kind === TOKEN_EOF || kind === TOKEN_SPLIT) return -1;
  if (kind === TOKEN_OPEN_DICT) return readerDictionaryBodyEnd(bytes, tokenEnd, end, nesting + 1);
  if (kind !== TOKEN_OPEN_ARRAY) return tokenEnd; // `>>` and `]` too: a key with no value takes them
  let i = tokenEnd;
  for (;;) {
    const next = readerToken(bytes, i, end);
    if (next === TOKEN_EOF) return -1;
    if (next === TOKEN_CLOSE_ARRAY) return tokenEnd;
    i = readerElementEnd(bytes, i, end, nesting + 1, next);
    if (i < 0) return -1;
  }
}

/**
 * `readerObjectEnd` from `at` where `readerToken` just read the token there (`kind`, to `tokenEnd`):
 * a token that is a whole object is not read again, so a run of one-byte tokens is lexed once.
 */
function readerElementEnd(bytes: Uint8Array, at: number, end: number, nesting: number, kind: number): number {
  if (kind === TOKEN_OPEN_DICT || kind === TOKEN_OPEN_ARRAY) return readerObjectEnd(bytes, at, end, nesting);
  return nesting > READER_NESTING_LIMIT || kind === TOKEN_EOF || kind === TOKEN_SPLIT ? -1 : tokenEnd;
}

/** Called with each key of a dictionary's own level: where its `/` is, and where its value starts. */
type ReaderKeyVisitor = (key: number, value: number) => void;

function readerDictionaryBodyEnd(bytes: Uint8Array, at: number, end: number, nesting: number, visit?: ReaderKeyVisitor): number {
  let i = at;
  for (;;) {
    const kind = readerToken(bytes, i, end);
    if (kind === TOKEN_EOF || kind === TOKEN_SPLIT) return -1;
    if (kind === TOKEN_CLOSE_DICT) return tokenEnd;
    if (kind !== TOKEN_NAME) {
      i = tokenEnd; // not a key: skipped
      continue;
    }
    const valueAt = tokenEnd;
    visit?.(tokenStart, valueAt);
    const value = readerToken(bytes, valueAt, end);
    if (value === TOKEN_EOF || value === TOKEN_ERROR) return -1;
    i = readerElementEnd(bytes, valueAt, end, nesting, value);
    if (i < 0) return -1;
  }
}

/**
 * Where the dictionary opening at `start` ends to poppler's and pdf.js's `Parser.getObj`: a non-name
 * where a key belongs is skipped and a key with no value takes the next token, `>>` included, so
 * `<< /Foo >> /Filter /Fl >>` closes at its second `>>`. -1 when it does not open, close before
 * `end`, or nests too deep. Linear. `visit` sees its own level's keys.
 */
function readerDictionaryEnd(bytes: Uint8Array, start: number, end: number, visit?: ReaderKeyVisitor): number {
  return readerToken(bytes, start, end) === TOKEN_OPEN_DICT ? readerDictionaryBodyEnd(bytes, tokenEnd, end, 1, visit) : -1;
}

/**
 * Work (`WorkCounter`) `readStream` charges a byte its reader parse crosses, and a byte of the
 * dictionary it reads as text (`sliceLatin1`, `LENGTH_ENTRY`, `ownFilterChain`), each charged before
 * it runs. Measured on an M-series laptop (Node 26) over 20 MB of the slowest shapes: the parse costs
 * up to 6.7 ns a byte (one-byte tokens, `/` or `{`, and `/F` keys), the text up to 5.5 (2.1 to slice,
 * up to 2.9 for `ownFilterChain` in an array of `/`), so a unit costs 2.2 and 2.8 at most, as one
 * does elsewhere (`WORK_PER_FILE_BYTE`). Uncharged, a token allocated and a string scan called
 * `includes` a character, 16 to 23 ns a byte: 20 MB after a `(stream)` string was 450 ms of free work.
 */
export const READER_PARSE_WORK = 3;
export const DICTIONARY_TEXT_WORK = 2;

/**
 * The dictionary + payload of one indirect object, or null when it carries no stream. Its `stream`
 * keyword is the token after the dictionary's `>>` as a reader finds it (`readerDictionaryEnd`), not
 * `stream` bytes in a string, name or comment before it; failing that, or with `firstKeyword` (what
 * capture's strict metering reads), the first `stream` bytes, as before. An object with no `stream`
 * bytes is not parsed, and one the scan found to have no stream (`noStream`) has none but to
 * `firstKeyword`. With `work`, the parse and the dictionary's text are charged to it
 * (`READER_PARSE_WORK`, `DICTIONARY_TEXT_WORK`) before they run, the parse cut where the work left
 * ends; past the cap, null with `work.spent` over `work.limit`.
 */
export function readStream(bytes: Uint8Array, span: PdfObjectSpan, firstKeyword = false, work?: WorkCounter): PdfStreamData | null {
  if (span.noStream && !firstKeyword) return null;
  const first = indexOfAscii(bytes, "stream", span.bodyStart);
  if (first < 0 || first > span.bodyEnd) return null;
  let reader: { close: number; values: FilterReadings | null } | null = null;
  if (!firstKeyword) {
    const reach = work ? Math.min(bytes.length, span.bodyStart + Math.max(0, Math.floor((work.limit - work.spent) / READER_PARSE_WORK))) : bytes.length;
    reader = readerFilterValues(reach < bytes.length ? bytes.subarray(0, reach) : bytes, span.bodyStart, reach);
    if (work) {
      // A parse that stopped at (or a token short of) the cut may have read on past it.
      work.spent += READER_PARSE_WORK * (Math.min(tokenEnd, reach) - span.bodyStart);
      if (reach < bytes.length && reader.close < 0 && tokenEnd + 2 >= reach) work.spent = work.limit + 1;
      if (work.spent > work.limit) return null;
    }
  }
  const after = !reader || reader.close < 0 ? -1 : skipSpaceAndCommentBytes(bytes, reader.close, bytes.length);
  const keyword = after >= 0 && isStreamKeyword(bytes, after);
  const streamAt = keyword ? after : first;
  if (streamAt > span.bodyEnd) return null;
  if (work) {
    // The dictionary's text, and the parse of it a first-keyword reading runs below.
    work.spent += (DICTIONARY_TEXT_WORK + (reader ? 0 : READER_PARSE_WORK)) * (streamAt - span.bodyStart);
    if (work.spent > work.limit) return null;
  }
  const dict = sliceLatin1(bytes, span.bodyStart, streamAt);
  const dataStart = streamLine(bytes, streamAt);
  if (work) {
    // The spaces skipped after `stream`: what is past the keyword and a CR LF.
    work.spent += Math.max(0, dataStart - streamAt - "stream\r\n".length);
    if (work.spent > work.limit) return null;
  }
  const lengthMatch = LENGTH_ENTRY.exec(dict);
  const declared = lengthMatch ? Number(lengthMatch[1]) : Number.NaN;
  const measured = Number.isFinite(declared) && dataStart + declared <= span.bodyEnd + 64;
  let dataEnd = measured ? Math.min(dataStart + declared, span.bodyEnd) : indexOfAscii(bytes, "endstream", dataStart);
  if (dataEnd < 0 || dataEnd < dataStart) return null;
  const stored = bytes.subarray(dataStart, dataEnd);
  // Read up to `endstream`, the EOL before it is not data (§7.3.8.1), and a zlib stream with even
  // one byte after its end fails to inflate: a FlateDecode stream with an indirect `/Length`. A CR
  // before the LF may be the EOL's or the data's last byte, so both readings are kept.
  let dataWithCr: Uint8Array | undefined;
  if (!measured && dataEnd > dataStart && bytes[dataEnd - 1] === 0x0a) {
    dataEnd -= 1;
    if (dataEnd > dataStart && bytes[dataEnd - 1] === 0x0d) dataWithCr = bytes.subarray(dataStart, dataEnd);
  }
  if (!measured && dataEnd > dataStart && bytes[dataEnd - 1] === 0x0d) dataEnd -= 1;
  // The parse already read is the cut dictionary's too: it closes by `streamAt` or not at all. A
  // value read past `streamAt` is in no dictionary that closes, so the bytes are cut there too.
  const values = reader ? (reader.close <= streamAt ? reader.values : null) : readerFilterValues(bytes.subarray(0, streamAt), span.bodyStart, streamAt).values;
  const { filters, strict } = filterChains(dict, values);
  const single = filters.length === 1 && filters[0] !== UNREADABLE_FILTER ? (filters[0] as string) : null;
  const data = bytes.subarray(dataStart, dataEnd);
  let noEndstream = false;
  if (measured) {
    // Any white space, not only the 64 bytes `scanObjects` allows: the data is whole all the same.
    let next = dataEnd;
    while (next < bytes.length && PDF_SPACE[bytes[next] as number] === 1) next += 1;
    noEndstream = !startsWithAscii(bytes, next, "endstream");
  }
  // A direct `/Length` that does not fit is a wrong one, not one of the four faults: its stream ends as
  // it always had to, with the line ending taken off above and no other, and is never an empty one.
  const misfit = lengthMatch !== null && !measured;
  const flate: FlateData = {
    data: stored,
    empty: data.length === 0 && !noEndstream && !misfit,
    least: misfit && data.length < stored.length ? 1 : 0,
    most: noEndstream ? 0 : measured || misfit ? 1 : 2,
  };
  const stream: PdfStreamData = { dict, data, flate, filter: single, filters, strictFilters: strict };
  if (dataWithCr) stream.dataWithCr = dataWithCr;
  if (noEndstream) stream.noEndstream = true;
  return stream;
}

/**
 * A FlateDecode stream's stored bytes inflated under `budgetBytes`, in one inflate. Where only a zlib
 * stream that ends with the bytes can be sound, that is `inflateBounded`. Where line endings may follow
 * it, or it may be empty (`FlateData`), it is the very decoder and reading capture's metering decides on.
 */
export async function inflateStream({ flate }: PdfStreamData, budgetBytes: number): Promise<InflateResult> {
  const last = flate.data[flate.data.length - 1];
  if (!flate.empty && last !== 0x0a && last !== 0x0d) return inflateBounded(flate.data, budgetBytes);
  const inflated = inflateStrict(flate.data, budgetBytes, Number.POSITIVE_INFINITY, flate);
  if (inflated.end === "ok") return { ok: true, data: inflated.data };
  return { ok: false, reason: inflated.end === "over" ? "budget" : "corrupt" };
}

export type InflateResult = { ok: true; data: Uint8Array } | { ok: false; reason: "budget" | "corrupt" };

/** Output an inflate must produce before a size hint's buffer is allocated (see `inflateBounded`). */
const HINT_EARNED_BYTES = 1024 * 1024;

/**
 * zlib inflate with a hard output cap (plan §7.2 step 2: decompression limits). A stream that
 * expands past the budget is stopped *while it is being read* and reported as `budget` — that is
 * the ZIP-bomb case, and the payload is never buffered whole. `corrupt` means the bytes are not a
 * zlib stream at all, which is a damaged document rather than an attack.
 *
 * Memory (128 MB isolates): the output is never held twice. One output chunk is returned as is.
 * With `expectedSize` (a ZIP entry's declared size, which is also its cap) one buffer of that size,
 * never more than the budget, is allocated once the output reaches `HINT_EARNED_BYTES` (or the
 * hint, if smaller), and each chunk is copied in as it arrives, so the peak is the output plus at
 * most `HINT_EARNED_BYTES`; output short of the hint is returned as an exact copy, so the hint's
 * buffer is not kept behind a view. The hint changes no outcome: the budget alone decides `budget`,
 * and output past the hint still inflates within it (the buffer grows).
 */
export async function inflateBounded(
  data: Uint8Array,
  budgetBytes: number,
  /** `deflate` is the zlib-wrapped stream PDFs use; ZIP entries (method 8) are `deflate-raw`. */
  format: "deflate" | "deflate-raw" = "deflate",
  expectedSize?: number,
): Promise<InflateResult> {
  if (budgetBytes <= 0) return { ok: false, reason: "budget" };
  const hint = expectedSize !== undefined && expectedSize > 0 ? Math.min(Math.floor(expectedSize), budgetBytes) : 0;
  // The hint is a header's claim, not output: its buffer is allocated only once the output has
  // reached `earned`, so every hint-sized allocation is backed by at least that much charged budget
  // (an entry that declares 4 GiB and inflates to one byte costs one byte, however often repeated).
  // Until then chunks are copied out (a producer may reuse its buffer), costing at most `earned`.
  const earned = Math.min(hint, HINT_EARNED_BYTES);
  let staged: Uint8Array[] | null = null;
  let out: Uint8Array | null = null;
  let first: Uint8Array | null = null;
  let chunks: Uint8Array[] | null = null;
  const result = await meterInflate(data, budgetBytes, format, (chunk, offset) => {
    if (hint > 0) {
      if (!out && offset + chunk.byteLength < earned) {
        (staged ??= []).push(chunk.slice());
        return;
      }
      if (!out) {
        out = new Uint8Array(Math.max(hint, Math.min(budgetBytes, offset + chunk.byteLength)));
        let at = 0;
        for (const piece of staged ?? []) {
          out.set(piece, at);
          at += piece.byteLength;
        }
        staged = null;
      }
      if (offset + chunk.byteLength > out.byteLength) {
        // Past the hint and still within the budget: grow, never past the budget.
        const grown = new Uint8Array(Math.min(budgetBytes, Math.max(out.byteLength * 2, offset + chunk.byteLength)));
        grown.set(out.subarray(0, offset));
        out = grown;
      }
      out.set(chunk, offset);
    } else if (!first) {
      first = chunk;
    } else {
      (chunks ??= [first]).push(chunk);
    }
  });
  if (!result.ok) return result;
  const size = result.size;
  const buffered = out as Uint8Array | null;
  if (buffered) return { ok: true, data: size === buffered.byteLength ? buffered : buffered.slice(0, size) };
  const pieces = staged as Uint8Array[] | null;
  if (pieces && pieces.length === 1) return { ok: true, data: pieces[0]! };
  const list = pieces ?? (chunks as Uint8Array[] | null);
  if (!list) return { ok: true, data: (first as Uint8Array | null) ?? new Uint8Array(0) };
  const joined = new Uint8Array(size);
  let offset = 0;
  for (const chunk of list) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, data: joined };
}

/**
 * `inflateBounded`'s reading without keeping the output: every chunk is counted against the same
 * budget, with the same outcomes, and handed to `onChunk` (if given) at its offset, then dropped.
 * Capture's OOXML sniff meters the entries it does not read this way.
 */
export async function meterInflate(
  data: Uint8Array,
  budgetBytes: number,
  format: "deflate" | "deflate-raw" = "deflate",
  onChunk?: (chunk: Uint8Array, offset: number) => void,
): Promise<{ ok: true; size: number } | { ok: false; reason: "budget" | "corrupt" }> {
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
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const offset = total;
      total += value.byteLength;
      if (total > budgetBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "budget" };
      }
      onChunk?.(value, offset);
    }
    return { ok: true, size: total };
  } catch {
    return { ok: false, reason: "corrupt" };
  }
}

// Capture's metering (object-validator.ts `StreamMeter`): data starts, candidate chains, reader decoding.

/**
 * Where the deflate data starts behind a zlib header at `at` (RFC 1950 §2.2), or -1: method 8 and a
 * valid checksum, any window size (poppler checks none). A preset dictionary, which readers refuse, is
 * taken too (past its DICTID): more metering is the safe side.
 */
export function zlibDataStart(bytes: Uint8Array, at: number): number {
  if (at + 2 > bytes.length) return -1;
  const cmf = bytes[at] as number;
  const flg = bytes[at + 1] as number;
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) | flg) % 31 !== 0) return -1;
  return flg & 0x20 ? at + 6 : at + 2;
}

/**
 * `inflateLenient`'s output; `end` is `over` past `limit`, `work` past `workLimit`; `work` is what it
 * cost. Given `same`, `diverged` says the output left it, and `data` is then a buffer of its own;
 * otherwise `data` is the start of `same` (all of it where the two are equal).
 */
interface LenientInflate {
  data: Uint8Array;
  end: "ended" | "over" | "work";
  work: number;
  diverged: boolean;
}

/** Xpdf's `lengthDecode` and `distDecode`: literal/length codes 286 and 287 are matches of 258 bytes too. */
const LENGTH_BASE = Uint16Array.of(3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258, 258, 258);
const LENGTH_EXTRA = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0, 0, 0);
const DIST_BASE = Uint16Array.of(1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577);
const DIST_EXTRA = Uint8Array.of(0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13);
const CODE_LENGTH_ORDER = Uint8Array.of(16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15);
/** Work charged per block on top of the bytes it reads and puts out. */
const BLOCK_WORK = 16;
/**
 * Work charged per code-length symbol a dynamic block's header decodes (a repeat code is one, and
 * its run is the tables' to pay), on top of the tables (`flateTable`). With them, a dynamic block
 * costs 1.5 to 1.9 ns a unit whatever its header holds (measured on an M-series laptop: 287 1-bit
 * code lengths and their tables for an empty block, 992 units, 1.5 ns each; a full table of 8-bit
 * codes, 1.9); they cost 5 ns a unit before they counted, and 0.6 when each counted three.
 */
const CODE_LENGTH_WORK = 1;

/** A Huffman code as xpdf's `compHuffmanCode` builds it: `codes[next maxLen bits]` is `length << 16 | symbol`. */
interface FlateTable {
  codes: Uint32Array;
  maxLen: number;
}

/** The low 15 bits of an index, reversed. */
const REVERSED = Uint16Array.from({ length: 1 << 15 }, (_, value) => {
  let reversed = 0;
  for (let bit = 0; bit < 15; bit += 1) reversed |= ((value >> bit) & 1) << (14 - bit);
  return reversed;
});
/**
 * `flateTable`'s scratch, one set for every call (the same reasoning as `DYNAMIC_TABLES`): how many
 * codes each length has, where its codes start in `BY_LENGTH`, and the symbols in xpdf's order.
 */
const LENGTH_COUNTS = new Uint32Array(16);
/**
 * `flateTable`'s weights: a call, and a unit for each `2^TABLE_CLEAR_SHIFT` entries cleared and each
 * `2^TABLE_ENTRY_SHIFT` written. Clearing is a fill, about 0.03 ns an entry, and writing an entry
 * about 0.25; a unit an entry of each overcharged a 15-bit table some 20 times, so ordinary large
 * Flate documents of many blocks passed the work cap.
 */
const TABLE_WORK = 8;
const TABLE_CLEAR_SHIFT = 5;
const TABLE_ENTRY_SHIFT = 3;
const LENGTH_STARTS = new Uint32Array(16);
const BY_LENGTH = new Uint16Array(288 + 32);

/**
 * Builds `table` from `lengths[offset, offset + n)` as xpdf does: an over-subscribed code wraps, a
 * later code overwriting an earlier one (zlib refuses it). Returns its cost, or -1 when over `workLeft`.
 *
 * The same table as xpdf's loop over every length and every symbol, in the same order (by length,
 * then symbol, so a later code overwrites an earlier one as there), but from the symbols sorted by
 * length, in two passes over them: its cost is `TABLE_WORK`, two units a symbol read and two a code
 * placed, and a unit for every 32 entries cleared and every 8 written (measured 1.5 to 2 ns a unit,
 * from 19-entry code-length tables to 32K-entry ones).
 */
function flateTable(lengths: Uint8Array, offset: number, n: number, table: FlateTable, workLeft: number): number {
  for (let length = 0; length < 16; length += 1) LENGTH_COUNTS[length] = 0;
  let maxLen = 0;
  for (let symbol = 0; symbol < n; symbol += 1) {
    const length = lengths[offset + symbol] as number;
    LENGTH_COUNTS[length] = (LENGTH_COUNTS[length] as number) + 1;
    if (length > maxLen) maxLen = length;
  }
  const size = 1 << maxLen;
  let placed = 0;
  for (let length = 1; length <= maxLen; length += 1) placed += LENGTH_COUNTS[length] as number;
  let entries = 0;
  for (let length = 1; length <= maxLen; length += 1) entries += (LENGTH_COUNTS[length] as number) * (size >> length);
  const work = TABLE_WORK + 2 * n + 2 * placed + (size >> TABLE_CLEAR_SHIFT) + (entries >> TABLE_ENTRY_SHIFT);
  if (work > workLeft) return -1;
  table.maxLen = maxLen;
  const codes = table.codes;
  if (size > 64) codes.fill(0, 0, size);
  else for (let index = 0; index < size; index += 1) codes[index] = 0;
  for (let length = 1, at = 0; length <= maxLen; length += 1) {
    LENGTH_STARTS[length] = at;
    at += LENGTH_COUNTS[length] as number;
  }
  for (let symbol = 0; symbol < n; symbol += 1) {
    const length = lengths[offset + symbol] as number;
    if (length === 0) continue;
    const at = LENGTH_STARTS[length] as number;
    BY_LENGTH[at] = symbol;
    LENGTH_STARTS[length] = at + 1;
  }
  // xpdf's `code` runs on past a length's codes where the code is over-subscribed, and only its low
  // `length` bits are used: the same here.
  for (let length = 1, code = 0, at = 0; length <= maxLen; length += 1, code *= 2) {
    const step = 1 << length;
    const shift = 15 - length;
    for (const end = at + (LENGTH_COUNTS[length] as number); at < end; at += 1, code += 1) {
      const entry = (length << 16) | (BY_LENGTH[at] as number);
      for (let index = (REVERSED[code & 0x7fff] as number) >> shift; index < size; index += step) codes[index] = entry;
    }
  }
  return work;
}

const fixedTable = (lengths: Uint8Array): FlateTable => {
  const table = { codes: new Uint32Array(1 << 9), maxLen: 0 };
  flateTable(lengths, 0, lengths.length, table, Number.POSITIVE_INFINITY);
  return table;
};
const FIXED_LITERALS = fixedTable(new Uint8Array(288).fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280));
const FIXED_DISTANCES = fixedTable(new Uint8Array(30).fill(5));
/**
 * A dynamic block's tables, one pair for every call: `inflateLenient` runs to its end without yielding,
 * and `flateTable` clears the part a table reads, so a call allocates none (capture may make thousands).
 */
const DYNAMIC_TABLES: [FlateTable, FlateTable] = [
  { codes: new Uint32Array(1 << 15), maxLen: 0 },
  { codes: new Uint32Array(1 << 15), maxLen: 0 },
];
/** A dynamic block's code-length code and the lengths it reads, shared the same way. */
const CODE_LENGTH_TABLE: FlateTable = { codes: new Uint32Array(1 << 7), maxLen: 0 };
const DYNAMIC_LENGTHS = new Uint8Array(288 + 32);

/**
 * Raw DEFLATE from `start` as xpdf's `FlateStream` (poppler's and pdf.js's) decodes what zlib refuses:
 * codes 286 and 287 are 258-byte matches, a leading length code 16 repeats 0, bad codes are used
 * (`flateTable`), a stored block's LEN is read past the bytes read ahead (dropped) and its NLEN
 * unchecked, a match before the output's start copies zeroes, no Adler-32. Work is what it reads, what
 * it puts out, a weight a block (`BLOCK_WORK`), its code lengths (`CODE_LENGTH_WORK`) and its tables
 * (`flateTable`), checked at each code and code length, before each table and before each match or
 * stored block is put out, so it stops at `workLimit` however the blocks are built (past it by a
 * block's weight and the header bits before its first table at most). A unit costs at most about
 * 3.5 ns (`WORK_PER_FILE_BYTE` in object-validator.ts has the measures).
 *
 * Given `same` (zlib's output from the same data), it holds nothing while its output is `same`'s: a
 * byte is compared rather than written and a match reads `same`. Where they part it copies what came
 * before into a buffer of its own and goes on there, under `limit` for the whole; before that, `limit`
 * does not apply (the bytes are `same`'s, held and charged already). Given `resume` too (where
 * `inflateStrict`'s reading of the same data parts from xpdf's, `parts`), it starts at that block's
 * header with `same`'s first `resume.n` bytes put out, and its work is what it does from there.
 */
export function inflateLenient(
  input: Uint8Array,
  start: number,
  limit: number,
  workLimit = Number.POSITIVE_INFINITY,
  same?: Uint8Array,
  resume?: InflateResume,
): LenientInflate {
  const most = Math.max(limit, 0);
  const inputLength = input.length;
  let pos = resume ? resume.pos : start;
  let buf = resume ? resume.buf : 0;
  let size = resume ? resume.size : 0;
  let inStep = same !== undefined;
  const sameLength = same ? same.length : 0;
  let out = same ?? new Uint8Array(Math.min(most, 1 << 14) + 258);
  /** Where `out` is full, or `limit` is: a write at `n` needs `room` past it. */
  let outEnd = inStep ? 0 : Math.min(out.length, most);
  let n = resume && same ? Math.min(resume.n, sameLength) : 0;
  let work = 0;
  // What a resumed run read and put out before it was another's, and charged there: not its work.
  const origin = pos + n;
  const finish = (end: LenientInflate["end"]): LenientInflate => ({
    data: out.subarray(0, n),
    end,
    work: work + pos + n - origin,
    diverged: same !== undefined && !inStep,
  });
  /** The next `count` bits, or -1 where the input ends (xpdf `getCodeWord`). */
  const bits = (count: number): number => {
    while (size < count) {
      if (pos >= inputLength) return -1;
      buf |= (input[pos++] as number) << size;
      size += 8;
    }
    const value = buf & ((1 << count) - 1);
    buf >>>= count;
    size -= count;
    return value;
  };
  /** Room for `count` more output bytes in a buffer of its own, false past `limit`. */
  const room = (count: number): boolean => {
    if (n + count > most) return false;
    if (n + count > out.length) {
      const grown = new Uint8Array(Math.min(most, Math.max(out.length * 2, n + count)) + 258);
      grown.set(out.subarray(0, n));
      out = grown;
    }
    outEnd = Math.min(out.length, most);
    return true;
  };
  /** Parts from `same` at `n`, with room for `count` more; false past `limit`. */
  const leave = (count: number): boolean => {
    inStep = false;
    if (n + count > most) return false;
    const own = new Uint8Array(Math.min(most, Math.max(2 * n, n + count, 1 << 14)) + 258);
    own.set(out.subarray(0, n));
    out = own;
    outEnd = Math.min(out.length, most);
    return true;
  };
  const lengths = DYNAMIC_LENGTHS;
  const codeLengths = CODE_LENGTH_TABLE;
  for (;;) {
    if (work + pos + n - origin > workLimit) return finish("work");
    work += BLOCK_WORK;
    const header = bits(3);
    if (header < 0 || header >> 1 === 3) return finish("ended");
    let literals = FIXED_LITERALS;
    let distances = FIXED_DISTANCES;
    if (header >> 1 === 0) {
      if (pos + 4 > inputLength) return finish("ended");
      const length = (input[pos] as number) | ((input[pos + 1] as number) << 8);
      pos += 4;
      buf = 0;
      size = 0;
      const count = Math.min(length, inputLength - pos);
      if (work + pos + n - origin + count > workLimit) return finish("work");
      let k = 0;
      if (inStep) {
        const stop = Math.min(count, sameLength - n);
        while (k < stop && out[n + k] === input[pos + k]) k += 1;
        n += k;
        if (k < count && !leave(count - k)) return finish("over");
      } else if (!room(count)) return finish("over");
      out.set(input.subarray(pos + k, pos + count), n);
      n += count - k;
      pos += count;
      if (count < length) return finish("ended");
    } else {
      if (header >> 1 === 2) {
        const nlen = bits(5) + 257;
        const ndist = bits(5) + 1;
        const ncode = bits(4) + 4;
        if (nlen < 257 || ndist < 1 || ndist > 30 || ncode < 4) return finish("ended");
        for (let k = 0; k < 19; k += 1) lengths[k] = 0;
        for (let k = 0; k < ncode; k += 1) {
          const length = bits(3);
          if (length < 0) return finish("ended");
          lengths[CODE_LENGTH_ORDER[k] as number] = length;
        }
        let cost = flateTable(lengths, 0, 19, codeLengths, workLimit - work - pos - n + origin);
        if (cost < 0) return finish("work");
        work += cost;
        // The code lengths, `symbol` inlined: a header of 1-bit codes is mostly this loop. Each symbol
        // is charged before it is read, so a header stops at the work limit like a block's codes.
        const lengthCodes = codeLengths.codes;
        const lengthMaxLen = codeLengths.maxLen;
        const lengthMask = (1 << lengthMaxLen) - 1;
        const total = nlen + ndist;
        const lengthCap = workLimit + origin - n;
        for (let index = 0, previous = 0; index < total; ) {
          work += CODE_LENGTH_WORK;
          if (work + pos > lengthCap) return finish("work");
          while (size < lengthMaxLen && pos < inputLength) {
            buf |= (input[pos++] as number) << size;
            size += 8;
          }
          const entry = lengthCodes[buf & lengthMask] as number;
          const codeLength = entry >>> 16;
          if (size === 0 || size < codeLength || codeLength === 0) return finish("ended");
          buf >>>= codeLength;
          size -= codeLength;
          const code = entry & 0xffff;
          if (code < 16) {
            lengths[index++] = previous = code;
            continue;
          }
          const extra = bits(code === 16 ? 2 : code === 17 ? 3 : 7);
          const repeat = extra + (code === 18 ? 11 : 3);
          if (extra < 0 || index + repeat > total) return finish("ended");
          if (code !== 16) previous = 0;
          // A loop, not `fill`: a call costs more than a run this short (138 at most).
          for (const end = index + repeat; index < end; index += 1) lengths[index] = previous;
        }
        [literals, distances] = DYNAMIC_TABLES;
        cost = flateTable(lengths, 0, nlen, literals, workLimit - work - pos - n + origin);
        if (cost >= 0) work += cost;
        cost = cost < 0 ? -1 : flateTable(lengths, nlen, ndist, distances, workLimit - work - pos - n + origin);
        if (cost < 0) return finish("work");
        work += cost;
      }
      // `symbol` inlined: this loop is where the time goes. Past `cap`, `pos + n` is past the work limit.
      const codes = literals.codes;
      const maxLen = literals.maxLen;
      const mask = (1 << maxLen) - 1;
      const distanceCodes = distances.codes;
      const distanceMaxLen = distances.maxLen;
      const distanceMask = (1 << distanceMaxLen) - 1;
      const cap = workLimit - work + origin;
      for (;;) {
        if (pos + n > cap) return finish("work");
        while (size < maxLen && pos < inputLength) {
          buf |= (input[pos++] as number) << size;
          size += 8;
        }
        const entry = codes[buf & mask] as number;
        const codeLength = entry >>> 16;
        if (size === 0 || size < codeLength || codeLength === 0) return finish("ended");
        buf >>>= codeLength;
        size -= codeLength;
        const code = entry & 0xffff;
        if (code < 256) {
          if (inStep) {
            if (n < sameLength && out[n] === code) {
              n += 1;
              continue;
            }
            if (!leave(1)) return finish("over");
          } else if (n >= outEnd && !room(1)) return finish("over");
          out[n++] = code;
          continue;
        }
        if (code === 256) break;
        const lengthBits = LENGTH_EXTRA[code - 257] as number;
        const lengthExtra = lengthBits === 0 ? 0 : bits(lengthBits);
        if (lengthExtra < 0) return finish("ended");
        while (size < distanceMaxLen && pos < inputLength) {
          buf |= (input[pos++] as number) << size;
          size += 8;
        }
        const distanceEntry = distanceCodes[buf & distanceMask] as number;
        const distanceLength = distanceEntry >>> 16;
        if (size === 0 || size < distanceLength || distanceLength === 0) return finish("ended");
        buf >>>= distanceLength;
        size -= distanceLength;
        const distanceCode = distanceEntry & 0xffff;
        const distanceBits = DIST_EXTRA[distanceCode] as number;
        const distanceExtra = distanceBits === 0 ? 0 : bits(distanceBits);
        if (distanceExtra < 0) return finish("ended");
        const length = (LENGTH_BASE[code - 257] as number) + lengthExtra;
        const distance = (DIST_BASE[distanceCode] as number) + distanceExtra;
        const stop = n + length;
        if (pos + stop > cap) return finish("work");
        if (inStep) {
          const end = Math.min(stop, sameLength);
          let k = n;
          if (distance <= n) while (k < end && out[k] === out[k - distance]) k += 1;
          else while (k < end && out[k] === (k >= distance ? (out[k - distance] as number) : 0)) k += 1;
          n = k;
          if (k === stop) continue;
          if (!leave(stop - k)) return finish("over");
        } else if (stop > outEnd && !room(length)) return finish("over");
        if (distance <= n) for (let k = n; k < stop; k += 1) out[k] = out[k - distance] as number;
        else for (let k = n; k < stop; k += 1) out[k] = k >= distance ? (out[k - distance] as number) : 0;
        n = stop;
      }
    }
    if (header & 1) return finish("ended");
  }
}

/**
 * Where `inflateStrict`'s reading parts from xpdf's: a block's header (`pos`, and the bit buffer `buf`
 * of `size` bits read ahead to it, as xpdf's is) and the bytes put out before it (`n`).
 */
export interface InflateResume {
  pos: number;
  buf: number;
  size: number;
  n: number;
}

/**
 * `inflateStrict`'s output: `end` is `ok`, `corrupt` (what zlib refuses), `over` past `limit`, `work`
 * past `workLimit`; `work` is what it cost, and `parts` where xpdf's reading parts from it, or null.
 */
export interface StrictInflate {
  data: Uint8Array;
  end: "ok" | "corrupt" | "over" | "work";
  work: number;
  parts: InflateResume | null;
}

/** Whether `input` from `at` on is `least` to `most` line endings (LF, CR or CR LF, which is one) and nothing else. */
function endsInLineEndings(input: Uint8Array, at: number, least: number, most: number): boolean {
  let count = 0;
  while (at < input.length) {
    if (count === most || (input[at] !== 0x0a && input[at] !== 0x0d)) return false;
    at += input[at] === 0x0d && input[at + 1] === 0x0a ? 2 : 1;
    count += 1;
  }
  return count >= least;
}

/** What is left of the code space after the last table `flateTable` built: 0 complete, below 0 over-subscribed. */
const codeSpaceLeft = (): number => {
  let left = 1;
  for (let length = 1; length < 16; length += 1) {
    left = 2 * left - (LENGTH_COUNTS[length] as number);
    if (left < 0) return -1;
  }
  return left;
};

/**
 * Adler-32 (RFC 1950 §8.2) of `data[0, length)`. Four lanes of every fourth byte, each a sum and a sum
 * of sums, are independent (so they run side by side: twice as fast as a byte a step), and fold into
 * the two sums every `ADLER_RUN` bytes: after n bytes d_i, a grows by their sum and b by n times a and
 * the sum of (n - i) d_i, which is 4 times the lanes' sums of sums less (j d) for each lane j.
 */
const ADLER_WORK_SHIFT = 3;
const ADLER_RUN = 4096;
function adler32(data: Uint8Array, length: number): number {
  let a = 1;
  let b = 0;
  let at = 0;
  while (length - at >= 4) {
    const run = Math.min(ADLER_RUN, (length - at) & ~3);
    let s0 = 0;
    let s1 = 0;
    let s2 = 0;
    let s3 = 0;
    let t0 = 0;
    let t1 = 0;
    let t2 = 0;
    let t3 = 0;
    for (const end = at + run; at < end; at += 4) {
      s0 += data[at] as number;
      t0 += s0;
      s1 += data[at + 1] as number;
      t1 += s1;
      s2 += data[at + 2] as number;
      t2 += s2;
      s3 += data[at + 3] as number;
      t3 += s3;
    }
    // Each lane's sums stay under 2^31 (1,024 bytes of 255): the fold is in doubles, exact.
    b = (b + run * a + 4 * (t0 + t1 + t2 + t3) - (s1 + 2 * s2 + 3 * s3)) % 65_521;
    a = (a + s0 + s1 + s2 + s3) % 65_521;
  }
  for (; at < length; at += 1) {
    a += data[at] as number;
    b += a;
  }
  return (b % 65_521) * 65_536 + (a % 65_521);
}

/**
 * A zlib stream (RFC 1950) whose header is `input[0]`, inflated as zlib's `inflate` does, which is what
 * decides a strict FlateDecode start (`inflateBounded`'s `DecompressionStream`, which this replaces
 * there so that its work is counted): the same output, and refused (`corrupt`) where zlib refuses it.
 * zlib refuses a header that is not method 8 with a valid checksum, a window over 32 KiB or a preset
 * dictionary; block type 3; a stored block whose NLEN is not ~LEN; more than 286 or 30 lengths; a
 * code-length code that is not complete; a repeat of no previous length, or past the lengths; no end
 * code; an over-subscribed code, or an incomplete one but a lone 1-bit code (or no distance codes);
 * a code that is not in it (codes 286, 287, 30 and 31 in fixed blocks); a distance before the output's
 * start; data that ends early; a wrong Adler-32; and any byte after it, but for what `ending` allows a
 * PDF stream (`FlateData`; nothing without it). It also refuses a distance past
 * the window the header names, which zlib takes or not as its output buffers fall (encoders write
 * none). Work is counted as `inflateLenient`'s is, and checked at the same places, so it stops at
 * `workLimit` the same way; and the Adler-32, a unit every `2^ADLER_WORK_SHIFT` bytes it sums.
 *
 * Its bit buffer reads ahead as xpdf's does (to the table's longest code, to the bits a field needs),
 * which is how it finds `parts`: at a stored block's header xpdf drops its whole buffer and reads LEN
 * from the byte after it, zlib from the byte after the header's bits, and where that buffer holds a
 * whole byte past them the two read different bytes from there. That is the one place the two read
 * data zlib accepts differently (everything else xpdf reads otherwise, above, zlib refuses), so where
 * `parts` is null `inflateLenient` from the same header puts out `data` exactly; otherwise it does up
 * to `parts` and may not after it.
 */
export function inflateStrict(input: Uint8Array, limit: number, workLimit = Number.POSITIVE_INFINITY, ending?: Omit<FlateData, "data">): StrictInflate {
  const most = Math.max(limit, 0);
  const inputLength = input.length;
  let pos = 2;
  let buf = 0;
  let size = 0;
  let out = new Uint8Array(Math.min(most, 1 << 14) + 258);
  /** Where `out` is full, or `limit` is: a write at `n` needs `room` past it. */
  let outEnd = Math.min(out.length, most);
  let n = 0;
  let work = 0;
  let parts: InflateResume | null = null;
  const finish = (end: StrictInflate["end"]): StrictInflate => ({ data: out.subarray(0, n), end, work: work + pos + n, parts });
  // `inflateBounded` refuses a budget already spent, whatever the data.
  if (limit <= 0) return finish("over");
  if (ending?.empty) return finish("ok");
  const cmf = input[0] as number;
  const flg = input[1] as number;
  if (inputLength < 2 || (cmf & 0x0f) !== 8 || cmf >> 4 > 7 || ((cmf << 8) | flg) % 31 !== 0 || flg & 0x20) return finish("corrupt");
  // zlib's window is the header's; a match from past it fails there (or not, as its output buffers
  // fall: refused here, the safe way).
  const window = 1 << ((cmf >> 4) + 8);
  /** The next `count` bits, or -1 where the input ends. */
  const bits = (count: number): number => {
    while (size < count) {
      if (pos >= inputLength) return -1;
      buf |= (input[pos++] as number) << size;
      size += 8;
    }
    const value = buf & ((1 << count) - 1);
    buf >>>= count;
    size -= count;
    return value;
  };
  /** Room for `count` more output bytes, false past `limit`. */
  const room = (count: number): boolean => {
    if (n + count > most) return false;
    if (n + count > out.length) {
      const grown = new Uint8Array(Math.min(most, Math.max(out.length * 2, n + count)) + 258);
      grown.set(out.subarray(0, n));
      out = grown;
    }
    outEnd = Math.min(out.length, most);
    return true;
  };
  const lengths = DYNAMIC_LENGTHS;
  const codeLengths = CODE_LENGTH_TABLE;
  for (;;) {
    if (work + pos + n > workLimit) return finish("work");
    work += BLOCK_WORK;
    const blockPos = pos;
    const blockBuf = buf;
    const blockSize = size;
    const header = bits(3);
    if (header < 0 || header >> 1 === 3) return finish("corrupt");
    let literals = FIXED_LITERALS;
    let distances = FIXED_DISTANCES;
    if (header >> 1 === 0) {
      // zlib reads LEN from the byte after the header's bits; xpdf, past every byte its buffer holds.
      if (size >= 8) parts ??= { pos: blockPos, buf: blockBuf, size: blockSize, n };
      pos -= size >> 3;
      buf = 0;
      size = 0;
      if (pos + 4 > inputLength) return finish("corrupt");
      const length = (input[pos] as number) | ((input[pos + 1] as number) << 8);
      if ((length ^ ((input[pos + 2] as number) | ((input[pos + 3] as number) << 8))) !== 0xffff) return finish("corrupt");
      pos += 4;
      // What there is of it is put out before the data's end is refused, as zlib does.
      const count = Math.min(length, inputLength - pos);
      if (work + pos + n + count > workLimit) return finish("work");
      if (n + count > outEnd && !room(count)) return finish("over");
      if (count > 0) out.set(input.subarray(pos, pos + count), n);
      n += count;
      pos += count;
      if (count < length) return finish("corrupt");
    } else {
      if (header >> 1 === 2) {
        const nlen = bits(5) + 257;
        const ndist = bits(5) + 1;
        const ncode = bits(4) + 4;
        if (nlen < 257 || nlen > 286 || ndist < 1 || ndist > 30 || ncode < 4) return finish("corrupt");
        for (let k = 0; k < 19; k += 1) lengths[k] = 0;
        for (let k = 0; k < ncode; k += 1) {
          const length = bits(3);
          if (length < 0) return finish("corrupt");
          lengths[CODE_LENGTH_ORDER[k] as number] = length;
        }
        let cost = flateTable(lengths, 0, 19, codeLengths, workLimit - work - pos - n);
        if (cost < 0) return finish("work");
        work += cost;
        if (codeSpaceLeft() !== 0) return finish("corrupt"); // over-subscribed, incomplete or empty
        const lengthCodes = codeLengths.codes;
        const lengthMaxLen = codeLengths.maxLen;
        const lengthMask = (1 << lengthMaxLen) - 1;
        const total = nlen + ndist;
        const lengthCap = workLimit - n;
        for (let index = 0; index < total; ) {
          work += CODE_LENGTH_WORK;
          if (work + pos > lengthCap) return finish("work");
          while (size < lengthMaxLen && pos < inputLength) {
            buf |= (input[pos++] as number) << size;
            size += 8;
          }
          const entry = lengthCodes[buf & lengthMask] as number;
          const codeLength = entry >>> 16;
          if (size < codeLength) return finish("corrupt");
          buf >>>= codeLength;
          size -= codeLength;
          const code = entry & 0xffff;
          if (code < 16) {
            lengths[index++] = code;
            continue;
          }
          if (code === 16 && index === 0) return finish("corrupt");
          const extra = bits(code === 16 ? 2 : code === 17 ? 3 : 7);
          const repeat = extra + (code === 18 ? 11 : 3);
          if (extra < 0 || index + repeat > total) return finish("corrupt");
          const value = code === 16 ? (lengths[index - 1] as number) : 0;
          for (const end = index + repeat; index < end; index += 1) lengths[index] = value;
        }
        if (lengths[256] === 0) return finish("corrupt");
        [literals, distances] = DYNAMIC_TABLES;
        cost = flateTable(lengths, 0, nlen, literals, workLimit - work - pos - n);
        if (cost < 0) return finish("work");
        work += cost;
        let left = codeSpaceLeft();
        if (left < 0 || (left > 0 && literals.maxLen !== 1)) return finish("corrupt");
        cost = flateTable(lengths, nlen, ndist, distances, workLimit - work - pos - n);
        if (cost < 0) return finish("work");
        work += cost;
        left = codeSpaceLeft();
        if (left < 0 || (left > 0 && distances.maxLen > 1)) return finish("corrupt");
      }
      // As `inflateLenient`'s loop, but a code not in the table, 286 and 287, a distance past the
      // output's start and data that ends early are refused. Past `cap`, `pos + n` is past the work limit.
      // The reader's state is copied to locals here, which no closure holds (so they stay in
      // registers), and back before `room` or the end: zlib's speed on real files is the bar here.
      const codes = literals.codes;
      const maxLen = literals.maxLen;
      const mask = (1 << maxLen) - 1;
      const distanceCodes = distances.codes;
      const distanceMaxLen = distances.maxLen;
      const distanceMask = (1 << distanceMaxLen) - 1;
      const cap = workLimit - work;
      let at = pos;
      let bits32 = buf;
      let held = size;
      let made = n;
      let output = out;
      let full = outEnd;
      let failed: StrictInflate["end"] | null = null;
      for (;;) {
        if (at + made > cap) {
          failed = "work";
          break;
        }
        while (held < maxLen && at < inputLength) {
          bits32 |= (input[at++] as number) << held;
          held += 8;
        }
        const entry = codes[bits32 & mask] as number;
        const codeLength = entry >>> 16;
        if (held < codeLength || codeLength === 0) {
          failed = "corrupt";
          break;
        }
        bits32 >>>= codeLength;
        held -= codeLength;
        const code = entry & 0xffff;
        if (code < 256) {
          if (made >= full) {
            n = made;
            if (!room(1)) {
              failed = "over";
              break;
            }
            output = out;
            full = outEnd;
          }
          output[made++] = code;
          continue;
        }
        if (code === 256) break;
        if (code > 285) {
          failed = "corrupt";
          break;
        }
        const lengthBits = LENGTH_EXTRA[code - 257] as number;
        while (held < lengthBits && at < inputLength) {
          bits32 |= (input[at++] as number) << held;
          held += 8;
        }
        if (held < lengthBits) {
          failed = "corrupt";
          break;
        }
        const lengthExtra = bits32 & ((1 << lengthBits) - 1);
        bits32 >>>= lengthBits;
        held -= lengthBits;
        while (held < distanceMaxLen && at < inputLength) {
          bits32 |= (input[at++] as number) << held;
          held += 8;
        }
        const distanceEntry = distanceCodes[bits32 & distanceMask] as number;
        const distanceLength = distanceEntry >>> 16;
        if (held < distanceLength || distanceLength === 0) {
          failed = "corrupt";
          break;
        }
        bits32 >>>= distanceLength;
        held -= distanceLength;
        const distanceCode = distanceEntry & 0xffff; // 30 and 31 have no code: fixed blocks' table holds 30
        const distanceBits = DIST_EXTRA[distanceCode] as number;
        while (held < distanceBits && at < inputLength) {
          bits32 |= (input[at++] as number) << held;
          held += 8;
        }
        if (held < distanceBits) {
          failed = "corrupt";
          break;
        }
        const distance = (DIST_BASE[distanceCode] as number) + (bits32 & ((1 << distanceBits) - 1));
        bits32 >>>= distanceBits;
        held -= distanceBits;
        if (distance > made || distance > window) {
          failed = "corrupt";
          break;
        }
        const stop = made + (LENGTH_BASE[code - 257] as number) + lengthExtra;
        if (at + stop > cap) {
          failed = "work";
          break;
        }
        if (stop > full) {
          n = made;
          if (!room(stop - made)) {
            failed = "over";
            break;
          }
          output = out;
          full = outEnd;
        }
        for (let k = made; k < stop; k += 1) output[k] = output[k - distance] as number;
        made = stop;
      }
      pos = at;
      buf = bits32;
      size = held;
      n = made;
      if (failed) return finish(failed);
    }
    if (header & 1) break;
  }
  // The Adler-32, from the byte after the last block's bits, and nothing after it but `ending`: a unit
  // for every `ADLER_WORK_SHIFT` bytes it sums.
  pos -= size >> 3;
  size = 0;
  if (pos + 4 > inputLength || !endsInLineEndings(input, pos + 4, ending?.least ?? 0, ending?.most ?? 0)) return finish("corrupt");
  work += n >> ADLER_WORK_SHIFT;
  if (work + pos + n > workLimit) return finish("work");
  const expected = (input[pos] as number) * 0x1000000 + (((input[pos + 1] as number) << 16) | ((input[pos + 2] as number) << 8) | (input[pos + 3] as number));
  pos += 4;
  return finish(adler32(out, n) === expected ? "ok" : "corrupt");
}

/** ASCIIHex's reading of each byte: a digit's value, else `HEX_END` (`>`), `HEX_SPACE` or -1. */
const HEX_END = -3;
const HEX_SPACE = -2;
const HEX_VALUES = Int8Array.from({ length: 256 }, (_, code) =>
  code === 0x3e ? HEX_END : code === 0x20 || (code >= 0x09 && code <= 0x0d) ? HEX_SPACE : hexDigit(code),
);

/** RunLength's runs this long or longer are put out with one `fill`, shorter ones byte by byte. */
const RUN_FILL = 32;

/** The text layers (§7.4.2, §7.4.3, §7.4.5), and which reader's decoding of them to follow. */
export type TextLayer = "ASCIIHexDecode" | "ASCII85Decode" | "RunLengthDecode";
export type LayerReader = "poppler" | "pdfjs";

/**
 * Decodes one text layer from `at` as `reader` does, to its end-of-data marker or the input's end,
 * stopping past `limit` bytes out or `maxRead` bytes in; `consumed` is the input read and `size` the
 * bytes put out. What it holds is at most `limit` plus 132 bytes, so a caller bounds the allocation
 * and the work before the call; not `keep`, it holds 1 KB at most and `data` is only its last part
 * (for a caller that needs the size alone). Not `final` (`input` is only the start of a layer's
 * output), a part digit pair or group at its end is left for the bytes after it, so what comes out
 * is the start of what the whole would. `diverged` says the readers differ here: an ASCIIHex
 * non-digit is a 0 to poppler and skipped by pdf.js; ASCII85 NUL and form feed are whitespace to
 * poppler, digits to pdf.js (any other byte but `~` is a digit; groups wrap at 2^32).
 */
export function decodeTextLayer(
  input: Uint8Array,
  at: number,
  layer: TextLayer,
  reader: LayerReader,
  limit: number,
  final = true,
  maxRead = Number.POSITIVE_INFINITY,
  keep = true,
): { data: Uint8Array; size: number; consumed: number; diverged: boolean } {
  const end = Math.min(input.length, at + Math.max(maxRead, 0));
  // A layer puts out at most 128 bytes past `limit` (a run) before it stops: the most it holds.
  const most = Math.max(limit, 0) + 132;
  // Small at first: a walk whose layer ends at once (`x>>`) costs a byte of work, so holds next to nothing.
  let out = new Uint8Array(Math.min(most, 1 << 10, 4 * Math.max(end - at, 0) + 132));
  let n = 0; // bytes put out
  let w = 0; // where the next goes in `out`: `n`, unless not `keep`
  let diverged = false;
  let i = at;
  const grow = (count: number): void => {
    if (w + count <= out.length) return;
    if (!keep) {
      w = 0; // `out` holds 132 bytes or more, and a step puts out 128 at most
      return;
    }
    const grown = new Uint8Array(Math.min(Math.max(out.length * 4, w + count), most));
    grown.set(out.subarray(0, w));
    out = grown;
  };
  if (layer === "ASCIIHexDecode") {
    let high = -1;
    for (; i < end && n <= limit; i += 1) {
      let digit = HEX_VALUES[input[i] as number] as number;
      if (digit < 0) {
        if (digit === HEX_END) {
          i += 1; // `>`
          break;
        }
        if (digit === HEX_SPACE) continue; // whitespace to both
        diverged = true;
        if (reader === "pdfjs") continue;
        digit = 0;
      }
      if (high < 0) {
        high = digit;
        continue;
      }
      if (w === out.length) grow(1);
      out[w++] = (high << 4) | digit;
      n += 1;
      high = -1;
    }
    if (high >= 0 && n <= limit && final) {
      grow(1);
      out[w++] = high << 4;
      n += 1;
    }
  } else if (layer === "ASCII85Decode") {
    let group = 0;
    let count = 0;
    for (; i < end && n <= limit; i += 1) {
      const code = input[i] as number;
      if (code === 0x7e) {
        i += i + 1 < end && input[i + 1] === 0x3e ? 2 : 1; // `~>`
        break;
      }
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) continue;
      if (code === 0x00 || code === 0x0c) {
        diverged = true;
        if (reader === "poppler") continue;
      }
      if (w + 4 > out.length) grow(4);
      if (code === 0x7a && count === 0) {
        out[w] = 0;
        out[w + 1] = 0;
        out[w + 2] = 0;
        out[w + 3] = 0;
        w += 4;
        n += 4;
        continue;
      }
      group = (group * 85 + (code - 0x21)) >>> 0;
      count += 1;
      if (count < 5) continue;
      out[w] = group >>> 24;
      out[w + 1] = (group >>> 16) & 0xff;
      out[w + 2] = (group >>> 8) & 0xff;
      out[w + 3] = group & 0xff;
      w += 4;
      n += 4;
      group = 0;
      count = 0;
    }
    if (count > 1 && n <= limit && final) {
      for (let k = count; k < 5; k += 1) group = (group * 85 + 84) >>> 0;
      grow(4);
      for (let k = 0; k < count - 1; k += 1) out[w++] = (group >>> (24 - 8 * k)) & 0xff;
      n += count - 1;
    }
  } else {
    while (i < end && n <= limit) {
      const length = input[i++] as number;
      if (length === 128) break;
      const count = length < 128 ? Math.min(length + 1, end - i) : 257 - length;
      if (length > 128 && i >= end) break;
      if (w + count > out.length) grow(count);
      // Byte by byte, but for a long run: a `set` of a subarray allocates, and a `fill` is a call,
      // each slow over many short runs (2-byte runs `FF 00` cost 6 to 7 ns a byte read, filled).
      if (length < 128) for (let k = 0; k < count; k += 1) out[w + k] = input[i++] as number;
      else if (count < RUN_FILL) for (let k = 0, value = input[i++] as number; k < count; k += 1) out[w + k] = value;
      else out.fill(input[i++] as number, w, w + count);
      w += count;
      n += count;
    }
  }
  return { data: out.subarray(0, w), size: n, consumed: i - at, diverged };
}

export type MeteredFilter = TextLayer | typeof FLATE_FILTER;
/** `MeteredFilter`s by every name a reader takes for them (§8.9.7's abbreviations in any stream). */
const METERED_FILTERS = new Map<string, MeteredFilter>([
  ["AHx", "ASCIIHexDecode"],
  ["ASCIIHexDecode", "ASCIIHexDecode"],
  ["A85", "ASCII85Decode"],
  ["ASCII85Decode", "ASCII85Decode"],
  ["RL", "RunLengthDecode"],
  ["RunLengthDecode", "RunLengthDecode"],
  ["Fl", FLATE_FILTER],
  [FLATE_FILTER, FLATE_FILTER],
]);

/** Bounds on `candidateChains`: past any, capture refuses the file (`scan_truncated`), never passes it half-read. */
export const MAX_CANDIDATE_CHAINS = 16;
const MAX_NAME_OBJECTS = 4096;
const MAX_CHAIN_READINGS = 4096;

/**
 * Capture's work cap (object-validator.ts `StreamMeter`), shared by the candidate scan and the
 * metering after it: `spent` past `limit` refuses the file (`scan_truncated`).
 */
export interface WorkCounter {
  spent: number;
  readonly limit: number;
}
/**
 * The candidate scan's work beyond the bytes it looks at (each charged a unit, as the skipper looks at
 * them, as an element is read and as an `obj` token's name is read): a `[`, an array read from it, an
 * element read, an `obj` token read for a name. Measured on an M-series laptop over 20 MiB of each
 * shape (`[`, `[/`, `[0`, `[/A/`, `[//`, `[0 0 R `, `[%` and a line, `obj /Foo`, `[/Fl/`, escapes):
 * 0.7 to 2.7 ns a unit, 2.0 on `[%` comments, 3.0 on 9-digit object headers split by NULs. 20 MiB of
 * `[/` was 600 ms of walks charged nothing; at most the cap (about 143 million units) of them is
 * about 300 to 330 ms, and then the file is refused.
 */
const BRACKET_WORK = 6;
const ARRAY_WORK = 12;
const ELEMENT_WORK = 12;
const OBJECT_WORK = 32;

/**
 * `skipSpaceAndCommentBytes` for a scan of a whole file: a `%` inside the run it last crossed ends
 * where that run did (its comment ends at the same line end), so comments full of brackets are
 * crossed once, not once per bracket. `work` is the bytes it looked at.
 */
function fileSkipper(bytes: Uint8Array): { skip: (at: number) => number; work: () => number } {
  let from = -1;
  let to = -1;
  let work = 0;
  const skip = (at: number): number => {
    let i = at;
    for (;;) {
      while (i < bytes.length && PDF_SPACE[bytes[i] as number] === 1) i += 1;
      if (i >= bytes.length || bytes[i] !== 0x25) break;
      if (i >= from && i < to) {
        work += i - at;
        return to;
      }
      while (i < bytes.length && bytes[i] !== 0x0a && bytes[i] !== 0x0d) i += 1;
    }
    work += i - at;
    if (i > to) [from, to] = [at, i];
    return i;
  };
  return { skip, work: () => work };
}

/**
 * The numbers a reader may take the `N G obj` header ending before `obj` at `at` for: N, and each
 * shorter tail of its digits, since an xref offset may point inside it (`28 0 obj` read from its `8`
 * is object 8); [-1] when it does not read back as `N G`.
 */
function headerNumbers(bytes: Uint8Array, at: number): number[] {
  let p = at - 1;
  for (let part = 0; part < 2; part += 1) {
    const space = p;
    while (p >= 0 && PDF_SPACE[bytes[p] as number] === 1) p -= 1;
    const end = p;
    while (p >= 0 && isDigit(bytes[p])) p -= 1;
    if (p === end || end - p > 9 || (part === 1 && space === end)) return [-1];
    if (part === 1 && (p < 0 || NAME_END[bytes[p] as number] === 1)) {
      const numbers: number[] = [];
      for (let k = end, value = 0, place = 1; k > p; k -= 1, place *= 10) numbers.push((value += ((bytes[k] as number) - 0x30) * place));
      return numbers;
    }
  }
  return [-1];
}

/** Metered filters as digits 1 to 4 of a base-5 chain code (0: a name pdf.js passes bytes through), first filter most significant. */
const FILTER_CODES: readonly MeteredFilter[] = ["ASCIIHexDecode", "ASCII85Decode", "RunLengthDecode", FLATE_FILTER];
const FLATE_CODE = 4;
const filterCode = (name: string): number => FILTER_CODES.indexOf(METERED_FILTERS.get(name) as MeteredFilter) + 1;
const METERED_NAMES = [...METERED_FILTERS.keys()].map((name) => ({ bytes: Uint8Array.from(name, (ch) => ch.charCodeAt(0)), code: filterCode(name) }));
/** `filterCode` of the name from `at` to `end`, which has no escape. */
const plainFilterCode = (bytes: Uint8Array, at: number, end: number): number => {
  for (const name of METERED_NAMES) {
    if (name.bytes.length !== end - at) continue;
    let k = 0;
    while (k < end - at && bytes[at + k] === name.bytes[k]) k += 1;
    if (k === end - at) return name.code;
  }
  return 0;
};
/** `meteredNameCode`'s scratch: a name's first `MAX_FILTER_NAME_CHARS` characters, escapes decoded. */
const NAME_SCRATCH = new Uint8Array(MAX_FILTER_NAME_CHARS);
/** Where `meteredNameCode` stopped reading. */
let nameCodeEnd = 0;
/**
 * `filterCode` of the name from `at` (past its `/`) as `decodeName` reads it, at most
 * `MAX_FILTER_NAME_CHARS` characters; where it stopped in `nameCodeEnd`. Decoded into scratch, not a
 * string: a string a name cost 7 ns a unit of work over 32-character names.
 */
function meteredNameCode(bytes: Uint8Array, at: number): number {
  let i = at;
  let n = 0;
  while (i < bytes.length && n < MAX_FILTER_NAME_CHARS && NAME_END[bytes[i] as number] !== 1) {
    const hi = bytes[i] === 0x23 ? hexDigit(bytes[i + 1]) : -1;
    const lo = hi >= 0 ? hexDigit(bytes[i + 2]) : -1;
    NAME_SCRATCH[n] = lo >= 0 ? hi * 16 + lo : (bytes[i] as number);
    n += 1;
    i += lo >= 0 ? 3 : 1;
  }
  nameCodeEnd = i;
  for (const name of METERED_NAMES) {
    if (name.bytes.length !== n) continue;
    let k = 0;
    while (k < n && NAME_SCRATCH[k] === name.bytes[k]) k += 1;
    if (k === n) return name.code;
  }
  return 0;
}
/** A set of codes, a bit each, as the list of them. */
const READINGS: readonly (readonly number[])[] = Array.from({ length: 32 }, (_, set) => [0, 1, 2, 3, 4].filter((code) => set & (1 << code)));

/**
 * What a reference to object N may fetch, as a set of `filterCode`s (a bit each), from the `N G obj
 * /Name` objects anywhere (under each number `headerNumbers` gives; one that does not read back may be
 * any N; with no name, no filter is applied), and `any`: every name's, for a reference whose N a reader
 * may lex otherwise. Null past `MAX_NAME_OBJECTS` metered names.
 */
function nameObjects(bytes: Uint8Array, work: WorkCounter): { fetch: (number: number) => number; any: number } | null {
  const { skip, work: skipped } = fileSkipper(bytes);
  let charged = 0;
  const metered = new Map<number, number>();
  const passing = new Set<number>(); // names pdf.js passes bytes through, past `MAX_NAME_OBJECTS` any N
  let count = 0;
  let any = 1;
  for (let k = indexOfAscii(bytes, "obj"); k >= 0; k = indexOfAscii(bytes, "obj", k + 3)) {
    // `obj` as a token, or after its generation's digits (`0obj` lexes as `0 obj`).
    if ((k > 0 && NAME_END[bytes[k - 1] as number] !== 1 && !isDigit(bytes[k - 1])) || (k + 3 < bytes.length && NAME_END[bytes[k + 3] as number] !== 1)) continue;
    const at = skip(k + 3);
    work.spent += OBJECT_WORK + skipped() - charged;
    charged = skipped();
    if (work.spent > work.limit) return null;
    if (bytes[at] !== 0x2f) continue;
    const code = meteredNameCode(bytes, at + 1);
    work.spent += nameCodeEnd - at; // the name's bytes read, up to 32 characters
    if (work.spent > work.limit) return null;
    const numbers = headerNumbers(bytes, k);
    if (code === 0) for (const number of numbers) passing.add(passing.size < MAX_NAME_OBJECTS ? number : -1);
    else if ((count += 1) > MAX_NAME_OBJECTS) return null;
    else for (const number of numbers) metered.set(number, (metered.get(number) ?? 0) | (1 << code));
    any |= 1 << code;
  }
  const wild = metered.get(-1) ?? 0;
  const passAll = passing.has(-1);
  return {
    any,
    fetch: (number) => {
      const set = (metered.get(number) ?? 0) | wild;
      return set === 0 || passAll || passing.has(number) ? set | 1 : set;
    },
  };
}

/**
 * Every chain capture meters beyond a lone FlateDecode (`StreamMeter`), from the file's bytes alone,
 * so no reading of which dictionary goes with which data decides it. A chain of more than one filter
 * is an array, and a reader reads that array from the bytes (a `/Filter` or `/F` value, or the object
 * a reference there names), so every array anywhere is read, in a string or comment too: its names
 * (§8.9.7's abbreviations, escapes decoded; a second time poppler's way where a name splits,
 * `splitsName`) and its references, each as any `N G obj /Name` object numbered N is (no name: no
 * filter), the readers' one level of fetching an element; a reference spelled otherwise than plain
 * digits (`8 - R`, `+8 0 R`, `8e0 0 R`), as any of them. Kept: the readings with a FlateDecode and
 * more, metered filters only (`/Crypt`, image codecs and unknown names pass bytes through to pdf.js),
 * a last ASCIIHex layer dropped (it never grows), deduped. Null, which refuses the file, past
 * `MAX_CANDIDATE_CHAINS`, an array with a FlateDecode and more than `MAX_FILTER_NAMES` elements,
 * `MAX_CHAIN_READINGS` readings of references, or when the elements it reads pass the file's length
 * (plus slack): only arrays opened in comments, and names that split, make it read an element twice.
 * Linear.
 */
export function candidateChains(bytes: Uint8Array, work: WorkCounter = { spent: 0, limit: Number.POSITIVE_INFINITY }): MeteredFilter[][] | null {
  const objects = nameObjects(bytes, work);
  if (!objects) return null;
  const { skip, work: skipped } = fileSkipper(bytes);
  let charged = 0;
  /** Charges `count` and what the skipper looked at since; true past the work cap. */
  const spend = (count: number): boolean => {
    work.spent += count + skipped() - charged;
    charged = skipped();
    return work.spent > work.limit;
  };
  // Elements read past the file's length: some were read twice. The skipper's work is linear on its own.
  const over = (): boolean => walked > bytes.length + 65_536 || skipped() > 4 * bytes.length + 65_536 || work.spent > work.limit;
  const chains = new Map<number, MeteredFilter[] | null>(); // null: a reading that is no chain to meter
  let kept = 0;
  let readings = 0;
  let walked = 0;
  const array: number[] = []; // each element's readings, a `filterCode` bit each, up to one past `MAX_FILTER_NAMES`
  let sets = 0; // every element's readings together
  /** Reads the array from `first` into `array` and `sets`, a split name poppler's way or the other: whether a name split. */
  const walk = (first: number, poppler: boolean): boolean => {
    array.length = 0;
    sets = 0;
    let split = false;
    if (spend(ARRAY_WORK)) return false;
    for (let i = first; ; i = skip(i)) {
      const from = i;
      let set: number;
      if (bytes[i] === 0x2f) {
        let escaped = false;
        let cut = false;
        for (i += 1; i < bytes.length && NAME_END[bytes[i] as number] !== 1; i += 1) {
          if (bytes[i] !== 0x23) continue;
          escaped = true;
          if (!splitsName(bytes, i, bytes.length)) continue;
          cut = true;
          if (poppler) i += 2;
        }
        // A split name is no metered filter either way: pdf.js's keeps the `#`, and the byte poppler
        // makes (a hex digit times 16) is in none. A name with no escape is compared as it is.
        set = 1 << (escaped ? meteredNameCode(bytes, from + 1) : plainFilterCode(bytes, from + 1, i));
        split ||= cut;
      } else if (isNumberStart(bytes[i])) {
        // `N G R` of plain digits is object N; a reference spelled otherwise may be any object.
        const run = numberRun(bytes, i, skip);
        i = run.end;
        if (!run.reference) {
          walked += i - from;
          spend(ELEMENT_WORK + i - from);
          return split; // a number: no reader applies a chain that holds one
        }
        set = run.plain && run.tokens === 2 ? objects.fetch(run.number) : objects.any;
      } else return split;
      walked += i - from;
      if (spend(ELEMENT_WORK + i - from) || over()) return false;
      if (array.length <= MAX_FILTER_NAMES) array.push(set);
      sets |= set;
    }
  };
  for (let open = bytes.indexOf(0x5b), last = Number.NEGATIVE_INFINITY, next = 0; open >= 0; next = nextNear(bytes, 0x5b, open, last), last = open, open = next) {
    const first = skip(open + 1);
    if (spend(BRACKET_WORK)) return null;
    if (bytes[first] !== 0x2f && !isNumberStart(bytes[first])) continue; // no name or reference
    for (let poppler = false; ; poppler = true) {
      const split = walk(first, poppler);
      if (over()) return null;
      if (sets & (1 << FLATE_CODE)) {
        if (array.length > MAX_FILTER_NAMES) return null;
        let codes = [0];
        for (const set of array) {
          const filters = READINGS[set] as readonly number[];
          if ((readings += codes.length * (filters.length - 1)) > MAX_CHAIN_READINGS) return null;
          if (filters.length === 1) codes = filters[0] ? codes.map((code) => code * 5 + (filters[0] as number)) : codes;
          else codes = codes.flatMap((code) => filters.map((filter) => (filter ? code * 5 + filter : code)));
        }
        for (let code of codes) {
          // A last ASCIIHex layer puts out less than it reads, and nothing after it inflates.
          while (code % 5 === 1) code = Math.floor(code / 5);
          if (chains.has(code)) continue;
          const chain: MeteredFilter[] = [];
          for (let rest = code; rest > 0; rest = Math.floor(rest / 5)) chain.unshift(FILTER_CODES[(rest % 5) - 1] as MeteredFilter);
          const metered = chain.length > 1 && chain.includes(FLATE_FILTER);
          chains.set(code, metered ? chain : null);
          if (metered && (kept += 1) > MAX_CANDIDATE_CHAINS) return null;
        }
      }
      if (poppler || !split) break;
    }
  }
  return [...chains.values()].filter((chain) => chain !== null);
}

/**
 * Every place a reader could start a stream's data, in order: the next line (LF, CR or CR LF) after
 * each `stream` keyword token, wherever it sits (a string, another stream's data, past an `endobj`).
 * Linear. Typed: 20 MiB of `stream` lines are 3 million starts, which as an array of numbers took the
 * validator's peak from about 120 MB to 230 to 260 MB; as these, 12 MB and the copy a doubling makes.
 */
export function streamDataStarts(bytes: Uint8Array): Int32Array {
  let starts = new Int32Array(64);
  let count = 0;
  for (let i = indexOfAscii(bytes, "stream"); i >= 0; i = indexOfAscii(bytes, "stream", i + 1)) {
    if (count > 0 && (starts[count - 1] as number) > i) continue; // on the line the last one was on
    const start = streamDataStart(bytes, i);
    if (start < 0) continue;
    if (count === starts.length) {
      const grown = new Int32Array(count * 2);
      grown.set(starts);
      starts = grown;
    }
    starts[count++] = start;
  }
  return starts.subarray(0, count);
}

/** Where a reader starts the data of a `stream` keyword token at `at`, or -1 when no such token is there. */
function streamDataStart(bytes: Uint8Array, at: number): number {
  let line = at + "stream".length;
  if (!startsWithAscii(bytes, at, "stream") || (at > 0 && NAME_END[bytes[at - 1] as number] !== 1) || (line < bytes.length && NAME_END[bytes[line] as number] !== 1)) return -1;
  while (line < bytes.length && bytes[line] !== 0x0a && bytes[line] !== 0x0d) line += 1;
  return bytes[line] === 0x0d && bytes[line + 1] === 0x0a ? line + 2 : Math.min(line + 1, bytes.length);
}

const FEATURE_TOKENS: Record<PdfFeature, readonly string[]> = {
  encrypted: ["/Encrypt"],
  active_content: ["/JavaScript", "/OpenAction", "/AA ", "/Launch", "/XFA"],
  embedded_files: ["/EmbeddedFile", "/Filespec"],
};

/**
 * The feature tokens by their first two bytes (`(b0 << 8) | b1`), as an index into a list: every
 * token starts with `/`, so the scan is a tight loop to the next `/` and one table read there,
 * however many tokens there are. Eight passes of `indexOfAscii`, each stopping at every `/`, took
 * 200 ms over the 14 MiB of `/` an object stream can inflate to; a table read at every byte, 190 ms
 * over a corpus a loop to each `/` scans in 60.
 */
const TOKEN_START = 0x2f;
const FEATURE_PREFIXES = new Uint8Array(65_536);
const FEATURE_CANDIDATES: [PdfFeature, string][][] = [[]];
for (const [feature, tokens] of Object.entries(FEATURE_TOKENS) as [PdfFeature, readonly string[]][]) {
  for (const token of tokens) {
    if (token.charCodeAt(0) !== TOKEN_START || token.length < 2) throw new Error(`feature token ${token} must start with / and a byte more`);
    const prefix = (token.charCodeAt(0) << 8) | token.charCodeAt(1);
    if (FEATURE_PREFIXES[prefix] === 0) {
      FEATURE_PREFIXES[prefix] = FEATURE_CANDIDATES.length;
      FEATURE_CANDIDATES.push([]);
    }
    FEATURE_CANDIDATES[FEATURE_PREFIXES[prefix] as number]?.push([feature, token]);
  }
}

const NAME_ESCAPE = 0x23;

/** The byte a `#xx` escape at `at` stands for (ISO 32000-1 §7.3.5), or -1 when there is none there. */
function escapedByte(bytes: Uint8Array, at: number): number {
  if (bytes[at] !== NAME_ESCAPE) return -1;
  const hi = hexDigit(bytes[at + 1]);
  const lo = hi >= 0 ? hexDigit(bytes[at + 2]) : -1;
  return lo >= 0 ? hi * 16 + lo : -1;
}

/**
 * Whether `token` starts at `at`, each byte of its name spelled plainly or as a `#xx` escape
 * (`/Encr#79pt` is `/Encrypt`). A whitespace byte in a token (the space that ends `/AA `) must be
 * plain: `#20` is a space inside the name, so `/AA#20` is another name. Work is at most three bytes
 * per token byte.
 */
function startsWithName(bytes: Uint8Array, at: number, token: string): boolean {
  let j = at;
  for (let k = 0; k < token.length; k += 1) {
    const code = token.charCodeAt(k);
    if (bytes[j] === code) {
      j += 1;
    } else if (k > 0 && PDF_SPACE[code] !== 1 && escapedByte(bytes, j) === code) {
      j += 3;
    } else {
      return false;
    }
  }
  return true;
}

/**
 * Which dangerous PDF facilities this file mentions. Detection is a byte scan, because a PDF is
 * untrusted input: the answer decides what is *reported*, never what is *run* (AGENTS.md §4.8).
 * A feature is found when any of its tokens occurs anywhere in `bytes`, as a substring, its name
 * bytes spelled plainly or with `#xx` escapes (#653), as `hasNameToken` reads names.
 */
export function detectPdfFeatures(bytes: Uint8Array): Set<PdfFeature> {
  const found = new Set<PdfFeature>();
  const featureCount = Object.keys(FEATURE_TOKENS).length;
  const last = bytes.length - 1;
  for (let i = 0; found.size < featureCount; i += 1) {
    while (i < last && bytes[i] !== TOKEN_START) i += 1;
    if (i >= last) break;
    // The table is keyed on the name's first byte, which an escape right after the slash spells.
    const escaped = escapedByte(bytes, i + 1);
    const second = escaped >= 0 ? escaped : (bytes[i + 1] as number);
    const candidates = FEATURE_PREFIXES[(TOKEN_START << 8) | second] as number;
    if (candidates === 0) continue;
    for (const [feature, token] of FEATURE_CANDIDATES[candidates] as [PdfFeature, string][]) {
      if (!found.has(feature) && startsWithName(bytes, i, token)) found.add(feature);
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
 * (an indirect `/Contents` array, ISO 32000-1 §7.7.3.3); null when the body is anything else. A
 * comment is white space (§7.2.3), so a `]` or a reference in one is not the array's. Reads only
 * inside the span, and only past a leading `[`, so a large object of another kind costs nothing.
 */
export function readReferenceArray(bytes: Uint8Array, span: PdfObjectSpan): number[] | null {
  const open = skipSpaceAndCommentBytes(bytes, span.bodyStart, span.bodyEnd);
  if (open >= span.bodyEnd || bytes[open] !== 0x5b) return null;
  const runs = new TextRuns();
  let from = open + 1;
  let at = from;
  for (; bytes[at] !== 0x5d; at += 1) {
    if (at >= span.bodyEnd) return null;
    if (bytes[at] !== 0x25) continue;
    runs.push(`${sliceLatin1(bytes, from, at)} `);
    while (at < span.bodyEnd && bytes[at] !== 0x0a && bytes[at] !== 0x0d) at += 1;
    from = at;
  }
  if (at >= span.bodyEnd) return null;
  runs.push(sliceLatin1(bytes, from, at));
  const inside = runs.toString();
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

/** `text` with each comment (§7.2.3) outside a string replaced by a space. */
export function withoutComments(text: string): string {
  if (!text.includes("%")) return text;
  const runs = new TextRuns();
  let from = 0;
  for (let i = 0; i < text.length; ) {
    const code = text.charCodeAt(i);
    if (code === 0x28) i = skipLiteralString(text, i);
    else if (code === 0x25) {
      runs.push(`${text.slice(from, i)} `);
      i = skipPdfComment(text, i);
      from = i;
    } else i += 1;
  }
  runs.push(text.slice(from));
  return runs.toString();
}

/**
 * What a dictionary says at its own level: `dict` with each comment and NUL as a space, and nothing
 * inside its strings and nested dictionaries (their delimiters stay), so a key searched for in it is
 * the dictionary's own, not an annotation's `/Contents` or a word in a string. Null when `dict` does not
 * open with a dictionary, does not balance, or goes on after its `>>` (a key with no value may have taken
 * that `>>`, `readerDictionaryEnd`): its own level is then unknown. One pass.
 */
export function ownLevelText(dict: string): string | null {
  const skip = (at: number): number => {
    let i = at;
    for (;;) {
      while (isPdfWhitespace(dict, i)) i += 1;
      if (dict[i] !== "%") return i;
      i = skipPdfComment(dict, i);
    }
  };
  let i = skip(0);
  if (!dict.startsWith("<<", i)) return null;
  i += 2;
  const runs = new TextRuns();
  let from = i;
  let depth = 1;
  /** Keeps the text since `from` when it is this level's, then `mark` for what follows, which ends at `next`. */
  const keep = (mark: string, next: number): void => {
    if (depth === 1) {
      runs.push(dict.slice(from, i));
      runs.push(mark);
    }
    i = next;
    from = next;
  };
  while (i < dict.length) {
    const code = dict.charCodeAt(i);
    const paired = dict.charCodeAt(i + 1) === code;
    if (code === 0x25) keep(" ", skipPdfComment(dict, i));
    else if (code === 0x28) keep("()", skipLiteralString(dict, i));
    else if (code === 0x3c && paired) {
      keep("<<>>", i + 2);
      depth += 1;
    } else if (code === 0x3c) {
      const close = dict.indexOf(">", i);
      if (close < 0) return null;
      keep("<>", close + 1);
    } else if (code === 0x3e && paired) {
      if (depth === 1) {
        keep("", i + 2);
        return skip(i) >= dict.length ? runs.toString().replace(/\x00/g, " ") : null;
      }
      depth -= 1;
      i += 2;
      from = i;
    } else i += 1;
  }
  return null;
}

/** The reference at the sticky position, and no longer name after its `R`. */
const REFERENCE_VALUE = /\s*(\d+)\s+\d+\s+R(?![^\s()<>[\]{}/%])/y;
const NULL_VALUE = /\s*null(?![^\s()<>[\]{}/%])/y;
const ARRAY_VALUE = /\s*\[([^\]]*)\]/y;

/**
 * The references of `entry` (`/Contents`, `/Kids`) in a dictionary's `ownLevelText`: one, or an array of
 * them, a `null` naming nothing. Undefined when the entry is absent; null when it is there and its value,
 * or an element of its array, is anything else, so a caller never takes it for an empty one.
 */
export function ownReferences(own: string, entry: string): number[] | null | undefined {
  let at = own.indexOf(entry);
  while (at >= 0 && !isDelimiterAt(own, at + entry.length)) at = own.indexOf(entry, at + 1);
  if (at < 0) return undefined;
  const value = (pattern: RegExp): RegExpExecArray | null => {
    pattern.lastIndex = at + entry.length;
    return pattern.exec(own);
  };
  const single = value(REFERENCE_VALUE);
  if (single) return [Number(single[1])];
  if (value(NULL_VALUE)) return [];
  const inside = value(ARRAY_VALUE)?.[1];
  if (inside === undefined || inside.replace(reference(), " ").replace(/\bnull\b/g, "").trim() !== "") return null;
  return Array.from(inside.matchAll(reference()), (match) => Number(match[1]));
}

/** Whether the name token at `at` (its `/`) is `name`, escapes decoded (§7.3.5). */
function isName(bytes: Uint8Array, at: number, name: string): boolean {
  let i = at + 1;
  for (let k = 0; k < name.length; k += 1) {
    const hi = bytes[i] === 0x23 ? hexDigit(bytes[i + 1]) : -1;
    const lo = hi >= 0 ? hexDigit(bytes[i + 2]) : -1;
    if ((lo >= 0 ? hi * 16 + lo : bytes[i]) !== name.charCodeAt(k)) return false;
    i += lo >= 0 ? 3 : 1;
  }
  return i >= bytes.length || NAME_END[bytes[i] as number] === 1;
}

/** Follows a reference to filter parameters: whether they may name a predictor (`parmsMayPredict`). */
export type ParmsResolver = (objectNumber: number) => boolean;

/**
 * Whether the filter parameters at `at` name a `/Predictor` other than 1 (§7.4.4.4), or cannot be
 * checked: a dictionary, `null`, an array of either, or a reference to one, which `resolve` follows.
 */
export function parmsMayPredict(bytes: Uint8Array, at: number, end: number, resolve: ParmsResolver, inArray = false): boolean {
  const skip = (from: number): number => skipSpaceAndCommentBytes(bytes, from, end);
  let i = skip(at);
  if (bytes[i] === 0x5b && !inArray) {
    for (i = skip(i + 1); i < end && bytes[i] !== 0x5d; i = skip(i)) {
      if (parmsMayPredict(bytes, i, end, resolve, true)) return true;
      // Past the element, which was read: a reference, or one object.
      i = isDigit(bytes[i]) ? numberRun(bytes, i, skip).end : readerObjectEnd(bytes, i, end, 1);
    }
    return i >= end;
  }
  if (isNumberStart(bytes[i])) {
    const run = numberRun(bytes, i, skip);
    return !run.reference || !run.plain || run.tokens !== 2 || resolve(run.number);
  }
  if (startsWithAscii(bytes, i, "null")) return i + 4 < end && NAME_END[bytes[i + 4] as number] !== 1;
  let predicts = false;
  const close = readerDictionaryEnd(bytes, i, end, (key, value) => {
    if (predicts || !isName(bytes, key, "Predictor")) return;
    const number = skip(value);
    const run = isNumberStart(bytes[number]) ? numberRun(bytes, number, skip) : null;
    predicts = !run || !run.plain || run.reference || run.tokens !== 1 || run.number !== 1;
  });
  return close < 0 || predicts;
}

/**
 * Whether the stream dictionary at `start` has a `/DecodeParms` (or `/DP`, which readers take too) that
 * `parmsMayPredict`: the inflated bytes are then row-tagged and differenced, which nothing here undoes.
 */
export function streamMayPredict(bytes: Uint8Array, start: number, end: number, resolve: ParmsResolver): boolean {
  let predicts = false;
  const close = readerDictionaryEnd(bytes, start, end, (key, value) => {
    if (predicts || (!isName(bytes, key, "DecodeParms") && !isName(bytes, key, "DP"))) return;
    predicts = parmsMayPredict(bytes, value, end, resolve);
  });
  return close < 0 || predicts;
}
