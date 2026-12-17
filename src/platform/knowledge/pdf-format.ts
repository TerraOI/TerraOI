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
  /** Byte offset just before the matching `endobj`. */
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
   * dictionary has no `/Filter` entry and no `/Filter` or `/F` key a reader could take for one. A
   * present but unreadable value, or a chain some reader may read otherwise, yields
   * `[UNREADABLE_FILTER]` instead, so a malformed entry is never mistaken for "stored as written".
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

const LATIN1_CHUNK = 8192;

/**
 * Decodes a byte slice as latin1, so one byte is one character (PDF strings are byte strings). In
 * chunks: one `+=` per byte took half a second over a 19 MB dictionary, this takes 50 ms.
 * (`TextDecoder("latin1")` is windows-1252, which differs at 0x80-0x9F.)
 */
export function sliceLatin1(bytes: Uint8Array, start: number, end: number): string {
  const parts: string[] = [];
  const stop = Math.min(end, bytes.length);
  for (let i = start; i < stop; i += LATIN1_CHUNK) {
    // `apply` takes the typed array as it is; a spread iterates it first, five times slower here.
    parts.push(String.fromCharCode.apply(null, bytes.subarray(i, Math.min(stop, i + LATIN1_CHUNK)) as unknown as number[]));
  }
  return parts.join("");
}

const isDigit = (code: number | undefined): boolean => code !== undefined && code >= 0x30 && code <= 0x39;
const isWhitespace = (code: number | undefined): boolean =>
  code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;

/**
 * Lists indirect objects in file order, up to `maxObjects`. A stream body is skipped by its
 * `/Length`, because stream payload bytes may contain the words `endobj` or `endstream`; a stream
 * whose `/Length` lies is recovered by scanning for `endstream` (the usual case in damaged writers).
 *
 * `truncated` is part of the contract, not an optimization detail: it says "there may be more
 * objects after the last one I returned". Every caller has to fail closed on it — a document with
 * 100,000 streams whose payload lives in stream #99,001 is exactly how a partial check turns into a
 * false "verified" (the seam this function's cap would otherwise create).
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

export function scanObjects(bytes: Uint8Array, maxObjects: number): PdfObjectScan {
  const objects: PdfObjectSpan[] = [];
  let cursor = 0;
  for (;;) {
    const keyword = indexOfAscii(bytes, "obj", cursor);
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
    let bodyEnd = indexOfAscii(bytes, "endobj", bodyStart);
    // Searched only up to this object's `endobj`: a `stream` past it is not this object's, and an
    // unbounded search ran to the end of the file once per stream-less object (quadratic in a file
    // that ends in many of them).
    const streamAt = indexOfAscii(bodyEnd >= 0 ? bytes.subarray(0, bodyEnd) : bytes, "stream", bodyStart);
    if (streamAt >= 0 && (bodyEnd < 0 || streamAt < bodyEnd)) {
      const dict = sliceLatin1(bytes, bodyStart, streamAt);
      const lengthMatch = LENGTH_ENTRY.exec(dict);
      let dataStart = streamAt + "stream".length;
      if (bytes[dataStart] === 0x0d) dataStart += 1;
      if (bytes[dataStart] === 0x0a) dataStart += 1;
      const declared = lengthMatch ? Number(lengthMatch[1]) : Number.NaN;
      const dataEnd =
        Number.isFinite(declared) && dataStart + declared <= bytes.length
          ? dataStart + declared
          : Math.max(dataStart, indexOfAscii(bytes, "endstream", dataStart));
      const afterStream = indexOfAscii(bytes, "endobj", dataEnd);
      bodyEnd = afterStream >= 0 ? afterStream : bytes.length;
    }
    if (bodyEnd < 0) return { spans: objects, truncated: true };
    objects.push({ objectNumber, bodyStart, bodyEnd });
    cursor = bodyEnd + "endobj".length;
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
 *
 * Nor may it answer with a chain a real reader may not take (`filterReadings`): a reader that finds
 * a filter where this scan finds none, a later `/Filter` that replaces this one, a reference as the
 * value, or a dictionary a reader's parse does not close (a fragment without its `<<` included) makes
 * the chain `[UNREADABLE_FILTER]`. The extractor decodes only the strict chain, so a stream whose
 * stored bytes some reader decodes further is never published as text, and a strict `[FlateDecode]`
 * a reader reads as `[FlateDecode FlateDecode]` is not inflated one hop and published.
 */
export function parseFilterChain(dict: string): string[] {
  const { strict, loose, parsed } = filterReadings(dict);
  if (strict === null || !parsed) return [UNREADABLE_FILTER];
  const expected = spelled(strict);
  // Past `MAX_FILTER_NAMES` the strict chain is cut too (`readFilterValue`): the names read must agree.
  const disagrees = (names: readonly string[]) => strict.length === 0 || names.filter((name) => name !== MORE_FILTERS).join("/") !== expected;
  return loose.some(disagrees) ? [UNREADABLE_FILTER] : strict;
}

/** The strict scan behind `parseFilterChain`: null when the dictionary does not balance. */
function ownFilterChain(dict: string): string[] | null {
  // Consume the dictionary's own `<<` when it is there, so "level 1" means the dictionary these
  // keys belong to. A fragment without it is scanned as if already inside it. A comment may come
  // before it, as anywhere whitespace may (§7.2.3): `N 0 obj % note` then `<<` is still rooted.
  let i = skipWhitespaceAndComments(dict, 0);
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
  return rooted && !closed ? null : [];
}

/**
 * A name token's decoded characters (§7.3.5: `#xx` is one byte), from just past its `/`, stopping
 * after `max` of them; `next` is the index where reading stopped.
 */
function decodeNameAt(text: string, at: number, max: number): { name: string; next: number } {
  let i = at;
  while (i < text.length && i - at < max && NAME_END[text.charCodeAt(i)] !== 1 && text.charCodeAt(i) !== 0x23) i += 1;
  if (i === text.length || i - at === max || NAME_END[text.charCodeAt(i)] === 1) return { name: text.slice(at, i), next: i };
  let name = text.slice(at, i); // an escape: decoded from here on
  while (i < text.length && NAME_END[text.charCodeAt(i)] !== 1 && name.length < max) {
    const hi = text.charCodeAt(i) === 0x23 ? hexDigit(text.charCodeAt(i + 1)) : -1;
    const lo = hi >= 0 ? hexDigit(text.charCodeAt(i + 2)) : -1;
    name += lo >= 0 ? String.fromCharCode(hi * 16 + lo) : text[i];
    i += lo >= 0 ? 3 : 1;
  }
  return { name, next: i };
}

/**
 * The name token starting at `at` (just past its `/`), when it decodes to `Filter` or `F`: where it
 * ends, and which. Null for any other name. Compares escaped bytes in place: it runs at every `/`, so
 * it allocates nothing.
 */
function filterKeyAt(text: string, at: number): { end: number; isF: boolean } | null {
  const key = "Filter";
  let matched = 0;
  let i = at;
  while (i < text.length && NAME_END[text.charCodeAt(i)] !== 1) {
    const hi = text.charCodeAt(i) === 0x23 ? hexDigit(text.charCodeAt(i + 1)) : -1;
    const lo = hi >= 0 ? hexDigit(text.charCodeAt(i + 2)) : -1;
    if (matched === key.length || (lo >= 0 ? hi * 16 + lo : text.charCodeAt(i)) !== key.charCodeAt(matched)) return null;
    matched += 1;
    i += lo >= 0 ? 3 : 1;
  }
  return matched === 1 || matched === key.length ? { end: i, isF: matched === 1 } : null;
}

function skipWhitespaceAndComments(text: string, at: number): number {
  let i = at;
  for (;;) {
    while (PDF_SPACE[text.charCodeAt(i)] === 1) i += 1;
    if (text.charCodeAt(i) !== 0x25) return i;
    i = skipPdfComment(text, i);
  }
}

/** `N G R` (§7.3.10) starting at `at`: the index past the `R`, or -1. */
function referenceEnd(text: string, at: number): number {
  let i = at;
  while (isDigit(text.charCodeAt(i))) i += 1;
  if (i === at || PDF_SPACE[text.charCodeAt(i)] !== 1) return -1;
  while (PDF_SPACE[text.charCodeAt(i)] === 1) i += 1;
  const generation = i;
  while (isDigit(text.charCodeAt(i))) i += 1;
  if (i === generation || PDF_SPACE[text.charCodeAt(i)] !== 1) return -1;
  while (PDF_SPACE[text.charCodeAt(i)] === 1) i += 1;
  if (text.charCodeAt(i) !== 0x52 || !(i + 1 >= text.length || NAME_END[text.charCodeAt(i + 1)] === 1)) return -1;
  return i + 1;
}

/**
 * The filter names a loose value spells (decoded, abbreviations kept as written): one name, or the
 * names an array starts with. A reference, as the value or as an array element, is a filter this
 * parser cannot see, so it reads as `UNREADABLE_FILTER`. An array is read to `MAX_FILTER_NAMES`
 * names, and `MORE_FILTERS` marks one that goes on past them. Null when the value is no filter at
 * all (a string, a dictionary, a number, an empty array).
 */
function looseFilterNames(text: string, at: number): string[] | null {
  let i = skipWhitespaceAndComments(text, at);
  if (referenceEnd(text, i) >= 0) return [UNREADABLE_FILTER];
  if (text.charCodeAt(i) === 0x2f) return [decodeNameAt(text, i + 1, MAX_FILTER_NAME_CHARS).name]; // `/` alone too
  if (text.charCodeAt(i) !== 0x5b) return null; // `[`
  i = skipWhitespaceAndComments(text, i + 1);
  const names: string[] = [];
  while (names.length < MAX_FILTER_NAMES) {
    if (text.charCodeAt(i) === 0x2f) {
      const read = decodeNameAt(text, i + 1, MAX_FILTER_NAME_CHARS);
      names.push(read.name);
      i = read.next;
      while (i < text.length && NAME_END[text.charCodeAt(i)] !== 1) i += 1; // the rest of a capped name
    } else {
      const end = referenceEnd(text, i);
      if (end < 0) break;
      names.push(UNREADABLE_FILTER);
      i = end;
    }
    i = skipWhitespaceAndComments(text, i);
  }
  if (names.length === MAX_FILTER_NAMES && (text.charCodeAt(i) === 0x2f || referenceEnd(text, i) >= 0)) names.push(MORE_FILTERS);
  return names.length > 0 ? names : null;
}

/** Ends a loose reading whose array names more filters than `MAX_FILTER_NAMES` (`looseFilterNames`). */
export const MORE_FILTERS = "more_filters";

/** A stream dictionary's `/Filter` as the strict scan reads it and as real readers may (`filterReadings`). */
export interface FilterReadings {
  /** The strict chain, as written (`ownFilterChain`); null when the dictionary does not balance. */
  strict: string[] | null;
  /**
   * The value of each key a reader may take for the filter (`looseFilterNames`: names decoded,
   * abbreviations kept, a reference read as `UNREADABLE_FILTER`): each `/Filter` key, and each `/F`
   * key when the strict scan found no `/Filter`. With a strict chain, a value that is no filter at all
   * reads as `[UNREADABLE_FILTER]`; without one, it is left out.
   */
  loose: string[][];
  /**
   * Whether a reader's parse of the dictionary closed it (`readerDictionaryEnd`), so `loose` holds the
   * keys of its own level only. When it did not (a nesting limit, a lone `)` or `>`, no `>>`), `loose`
   * holds every such key anywhere instead, nested, in value position or past an early `>>`: an
   * over-read, which is the safe side for metering; `parseFilterChain` routes such a dictionary.
   */
  parsed: boolean;
}

/**
 * The readings of `dict`'s filter. `ownFilterChain` reads the chain the way the spec writes it;
 * poppler and pdf.js are more forgiving:
 *
 * - they keep the *last* `/Filter` of a dictionary, and take `/F` when there is no `/Filter`;
 * - a key or value may be spelled with `#xx` escapes (§7.3.5), and §8.9.7's abbreviations (`/Fl`)
 *   are accepted in any stream;
 * - a key with no value takes the next token as its value, `>>` included, so `<< /Foo >> /Filter
 *   /FlateDecode >>` keeps reading past the first `>>`;
 * - a value may be a reference, which they follow.
 *
 * So the dictionary is read as they parse it (`readerDictionaryEnd`), keys of its own level only.
 * Linear: each key reads at most `MAX_FILTER_NAMES` names of its value.
 */
export function filterReadings(dict: string): FilterReadings {
  const strict = ownFilterChain(dict);
  // With a strict chain there is a `/Filter`, so a reader never looks at `/F`.
  const withF = strict === null || strict.length === 0;
  const loose: string[][] = [];
  const read = (at: number): void => {
    const names = looseFilterNames(dict, at);
    if (names) loose.push(names);
    else if (!withF) loose.push([UNREADABLE_FILTER]);
  };
  const bytes = new Uint8Array(dict.length);
  for (let i = 0; i < dict.length; i += 1) bytes[i] = dict.charCodeAt(i);
  const close = readerDictionaryEnd(bytes, 0, bytes.length, (key, value) => {
    const found = filterKeyAt(dict, key + 1);
    if (found && found.end === value && (!found.isF || withF)) read(value);
  });
  if (close >= 0) return { strict, loose, parsed: true };
  loose.length = 0;
  let i = 0;
  while (i < dict.length) {
    const code = dict.charCodeAt(i);
    if (code === 0x28) {
      i = skipLiteralString(dict, i); // `(`
      continue;
    }
    if (code === 0x25) {
      i = skipPdfComment(dict, i); // `%`
      continue;
    }
    if (code === 0x3c) {
      // `<<` opens a dictionary, which counts for nothing here; `<` a hex string, read to its `>`.
      const end = dict.charCodeAt(i + 1) === 0x3c ? i + 1 : dict.indexOf(">", i + 1);
      i = end < 0 ? dict.length : end + 1;
      continue;
    }
    i += 1;
    if (code !== 0x2f) continue;
    const key = filterKeyAt(dict, i);
    if (key && (!key.isF || withF)) read(key.end);
  }
  return { strict, loose, parsed: false };
}

/** A chain's names with their escapes decoded, joined: what `parseFilterChain` compares. */
const spelled = (names: readonly string[]): string => names.map((name) => decodeNameAt(name, 0, MAX_FILTER_NAME_CHARS).name).join("/");

/** Bytes that end a name token (§7.2.2 whitespace and delimiters), as a table: hot in `hasNameToken`. */
const NAME_END = new Uint8Array(256);
for (const ch of PDF_DELIMITERS) NAME_END[ch.charCodeAt(0)] = 1;
/** §7.2.2 whitespace, as a table (`charCodeAt` past the end is NaN, which reads as not whitespace). */
const PDF_SPACE = new Uint8Array(256);
for (const ch of PDF_WHITESPACE) PDF_SPACE[ch.charCodeAt(0)] = 1;

/** Each byte's hex digit value, -1 for none: a table, as it is hot in the backstop's sniffs. */
const HEX_DIGITS = new Int8Array(256).fill(-1);
for (let d = 0; d < 16; d += 1) HEX_DIGITS["0123456789abcdef".charCodeAt(d)] = HEX_DIGITS["0123456789ABCDEF".charCodeAt(d)] = d;
const hexDigit = (code: number | undefined): number => (code === undefined ? -1 : (HEX_DIGITS[code] as number));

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
 * The end of the dictionary `bytes[start, end)` opens with (after any whitespace and comments): the
 * index just past the `>>` that closes its first `<<`. Nested dictionaries are counted, and literal
 * strings (escapes and nesting, §7.3.4.2), hex strings and comments are skipped, so a `>>` or a
 * `stream` inside a string ("(flow > stream bank)") is not the end. -1 when the bytes do not open with
 * a dictionary or it does not close before `end`. One pass, no strings built.
 */
export function dictionaryEnd(bytes: Uint8Array, start: number, end: number): number {
  let i = skipSpaceAndCommentBytes(bytes, start, end);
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
 * A stream dictionary's direct `/Length` (§7.3.8.2) as a reader takes it: the last `/Length` key of
 * the dictionary's own level (a later key replaces an earlier one, as in poppler's `Dict`). A
 * `/Length` inside a string, a comment or a nested dictionary (`/DecodeParms << /Length 20 >>`) is not
 * it, and an indirect one (`/Length 6 0 R`) is no number here. NaN when there is none. One pass.
 */
function lengthEntry(dict: string): number {
  let i = skipWhitespaceAndComments(dict, 0);
  if (dict.startsWith("<<", i)) i += 2;
  let depth = 1;
  let found = Number.NaN;
  while (i < dict.length) {
    const code = dict.charCodeAt(i);
    if (code === 0x28) {
      i = skipLiteralString(dict, i);
      continue;
    }
    if (code === 0x25) {
      i = skipPdfComment(dict, i);
      continue;
    }
    if (code === 0x3c) {
      if (dict.charCodeAt(i + 1) === 0x3c) {
        depth += 1;
        i += 2;
      } else {
        const close = dict.indexOf(">", i + 1);
        i = close < 0 ? dict.length : close + 1;
      }
      continue;
    }
    if (code === 0x3e && dict.charCodeAt(i + 1) === 0x3e) {
      depth -= 1;
      i += 2;
      if (depth < 1) break;
      continue;
    }
    i += 1;
    if (code !== 0x2f || depth !== 1) continue;
    const key = decodeNameAt(dict, i, 8);
    i = key.next;
    if (key.name !== "Length" || (i < dict.length && NAME_END[dict.charCodeAt(i)] !== 1)) continue;
    const at = skipWhitespaceAndComments(dict, i);
    const reference = referenceEnd(dict, at);
    if (reference >= 0) {
      found = Number.NaN;
      i = reference;
      continue;
    }
    let end = at;
    while (isDigit(dict.charCodeAt(end))) end += 1;
    if (end > at && end - at <= 15 && (end >= dict.length || NAME_END[dict.charCodeAt(end)] === 1)) found = Number(dict.slice(at, end));
    i = end;
  }
  return found;
}

/** One token as poppler's and pdf.js's lexers cut it, enough to find where a dictionary ends. */
interface ReaderToken {
  /** `<<`, `>>`, `[`, `]`, a name, an `error` (a lone `>` or `)`), `eof`, or any `other` token. */
  kind: "<<" | ">>" | "[" | "]" | "name" | "error" | "eof" | "other";
  end: number;
}

function readerToken(bytes: Uint8Array, at: number, end: number): ReaderToken {
  let i = skipSpaceAndCommentBytes(bytes, at, end);
  if (i >= end) return { kind: "eof", end: i };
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
    return { kind: "other", end: Math.min(i, end) };
  }
  if (byte === 0x3c) {
    if (bytes[i + 1] === 0x3c) return { kind: "<<", end: i + 2 };
    while (i < end && bytes[i] !== 0x3e) i += 1; // a hex string, to its `>`
    return { kind: "other", end: Math.min(i + 1, end) };
  }
  if (byte === 0x3e) return bytes[i + 1] === 0x3e ? { kind: ">>", end: i + 2 } : { kind: "error", end: i + 1 };
  if (byte === 0x29) return { kind: "error", end: i + 1 };
  if (byte === 0x5b || byte === 0x5d) return { kind: byte === 0x5b ? "[" : "]", end: i + 1 };
  if (byte === 0x7b || byte === 0x7d) return { kind: "other", end: i + 1 };
  const name = byte === 0x2f;
  i += 1;
  while (i < end && NAME_END[bytes[i] as number] !== 1) i += 1;
  return { kind: name ? "name" : "other", end: i };
}

/** Deeper than this, `readerDictionaryEnd` gives up (poppler's own parser stops at 500). */
const READER_NESTING_LIMIT = 64;

/** The end of one object a reader's parser reads from `at` (`readerDictionaryEnd`), or -1. */
function readerObjectEnd(bytes: Uint8Array, at: number, end: number, nesting: number): number {
  if (nesting > READER_NESTING_LIMIT) return -1;
  const token = readerToken(bytes, at, end);
  if (token.kind === "eof") return -1;
  if (token.kind === "<<") return readerDictionaryBodyEnd(bytes, token.end, end, nesting + 1);
  if (token.kind !== "[") return token.end; // `>>` and `]` too: a key with no value takes them
  let i = token.end;
  for (;;) {
    const next = readerToken(bytes, i, end);
    if (next.kind === "eof") return -1;
    if (next.kind === "]") return next.end;
    i = readerObjectEnd(bytes, i, end, nesting + 1);
    if (i < 0) return -1;
  }
}

/** Called with each key of a dictionary's own level: where its `/` is, and where its value starts. */
type ReaderKeyVisitor = (key: number, value: number) => void;

function readerDictionaryBodyEnd(bytes: Uint8Array, at: number, end: number, nesting: number, visit?: ReaderKeyVisitor): number {
  let i = at;
  for (;;) {
    const token = readerToken(bytes, i, end);
    if (token.kind === "eof") return -1;
    if (token.kind === ">>") return token.end;
    if (token.kind !== "name") {
      i = token.end; // not a key: skipped
      continue;
    }
    visit?.(skipSpaceAndCommentBytes(bytes, i, end), token.end);
    const value = readerToken(bytes, token.end, end);
    if (value.kind === "eof" || value.kind === "error") return -1;
    i = readerObjectEnd(bytes, token.end, end, nesting);
    if (i < 0) return -1;
  }
}

/**
 * Where the dictionary `bytes[start, end)` opens with ends to poppler and pdf.js, whose parsers read
 * it as keys and values (poppler `Parser::getObj`, pdf.js `Parser.getObj`): a token that is not a
 * name where a key belongs is skipped, a key with no value takes the next token as its value, `>>`
 * included, and only a `>>` where a key belongs closes it. So `<< /Foo >> stream /Filter /FlateDecode
 * >>` closes at its second `>>`. -1 when it does not open with `<<`, does not close before `end`, or
 * nests too deep. Linear: each token is cut at most twice. `visit` sees its own level's keys.
 */
function readerDictionaryEnd(bytes: Uint8Array, start: number, end: number, visit?: ReaderKeyVisitor): number {
  const open = readerToken(bytes, start, end);
  return open.kind === "<<" ? readerDictionaryBodyEnd(bytes, open.end, end, 1, visit) : -1;
}

/**
 * The dictionary + payload of one indirect object, or null when it carries no stream.
 *
 * The `stream` keyword is the token after the dictionary's closing `>>` as a reader's parser finds it
 * (`readerDictionaryEnd`): the first `stream` bytes in the object may sit inside a string (`/T
 * (stream)`), a name (`/Upstream`), a hex string or a comment, or be a token the reader skips past an
 * early `>>` (`<< /Foo >> stream /Filter /FlateDecode >> stream`), and cutting the dictionary there hid
 * its `/Filter` from `parseFilterChain`, so the extractor took the stream for unfiltered. When no
 * `stream` follows that `>>`, the first `stream` after the balanced dictionary (`dictionaryEnd`) is
 * taken, and only a dictionary that closes neither way falls back to the first `stream` bytes.
 *
 * The payload runs for `/Length` bytes (`lengthEntry`), else to `endstream`, else to the object's end.
 */
export function readStream(bytes: Uint8Array, span: PdfObjectSpan): PdfStreamData | null {
  let streamAt = -1;
  const readerClose = readerDictionaryEnd(bytes, span.bodyStart, bytes.length);
  if (readerClose >= 0) {
    const at = skipSpaceAndCommentBytes(bytes, readerClose, bytes.length);
    if (startsWithAscii(bytes, at, "stream")) streamAt = at;
  }
  if (streamAt < 0) {
    const close = dictionaryEnd(bytes, span.bodyStart, bytes.length);
    if (close < 0) {
      streamAt = indexOfAscii(bytes, "stream", span.bodyStart);
    } else {
      const at = skipSpaceAndCommentBytes(bytes, close, bytes.length);
      streamAt = startsWithAscii(bytes, at, "stream") ? at : indexOfAscii(bytes, "stream", close);
    }
  }
  if (streamAt < 0 || streamAt > span.bodyEnd) return null;
  const dict = sliceLatin1(bytes, span.bodyStart, streamAt);
  let dataStart = streamAt + "stream".length;
  if (bytes[dataStart] === 0x0d) dataStart += 1;
  if (bytes[dataStart] === 0x0a) dataStart += 1;
  const declared = lengthEntry(dict);
  const measured = Number.isFinite(declared) && dataStart + declared <= span.bodyEnd + 64;
  let dataEnd = measured ? Math.min(dataStart + declared, span.bodyEnd) : indexOfAscii(bytes, "endstream", dataStart);
  if (dataEnd < 0) {
    // No `endstream` (an indirect `/Length`, which poppler reads through its cross-reference table):
    // the data runs to the object's `endobj`, less the whitespace before it.
    dataEnd = Math.min(bytes.length, span.bodyEnd);
    while (dataEnd > dataStart && PDF_SPACE[bytes[dataEnd - 1] as number] === 1) dataEnd -= 1;
  }
  if (dataEnd < dataStart) return null;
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


// Content-based stream reading for capture's metering backstop (object-validator.ts). Nothing below
// reads a dictionary: it finds where a reader could start a stream's data, and decodes the bytes
// there the way poppler and pdf.js do, whatever the dictionary says or however it is spelled.

/**
 * Where the deflate data starts behind a zlib header at `at` (RFC 1950 §2.2), or -1 when there is
 * none a reader accepts: compression method 8 and a valid header checksum. The window size (CINFO) is
 * not checked, as poppler does not check it. A preset dictionary (FDICT) is refused by poppler and
 * pdf.js alike; it is taken here anyway, with the data after its 4-byte DICTID, so a reader that
 * tolerates one cannot inflate what capture never metered: more metering is the safe side.
 */
export function zlibDataStart(bytes: Uint8Array, at: number): number {
  if (at + 2 > bytes.length) return -1;
  const cmf = bytes[at] as number;
  const flg = bytes[at + 1] as number;
  if ((cmf & 0x0f) !== 8 || ((cmf << 8) | flg) % 31 !== 0) return -1;
  return flg & 0x20 ? at + 6 : at + 2;
}

export interface LenientInflate {
  /** What was decoded: all of it, or up to `limit` when `end` is `over`. */
  data: Uint8Array;
  /**
   * `done`: the final block ended (what follows is ignored, as readers ignore it); `truncated`: the
   * input ran out first; `bad`: data no reader decodes further; `over`: the output passed `limit`;
   * `work`: the work passed `workLimit`, so decoding stopped there.
   */
  end: "done" | "truncated" | "bad" | "over" | "work";
  /**
   * What decoding cost, in input bytes read plus a weight for each thing that costs more than a byte:
   * a block (`BLOCK_WORK`), a dynamic block's code tables (`TABLE_WORK`), a code decoded bit by bit
   * (`SLOW_CODE_WORK`). It passes `workLimit` by at most one block's weights and code lengths.
   */
  work: number;
}

const LENGTH_BASE = Uint16Array.of(3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258);
const LENGTH_EXTRA = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0);
const DIST_BASE = Uint16Array.of(1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577);
const DIST_EXTRA = Uint8Array.of(0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12, 12, 13, 13);
const CODE_LENGTH_ORDER = Uint8Array.of(16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15);
/**
 * Work charged per block, per dynamic block's three code tables (each a `1 << FAST_BITS` lookup
 * table to fill), and per code too long for the lookup table, decoded bit by bit: what makes many
 * tiny blocks or long codes cost more time than their input bytes do: with these weights a unit of
 * work took at most about 2 ns on this decoder, whatever the blocks (tiny dynamic, empty fixed or
 * stored, long codes).
 */
const BLOCK_WORK = 32;
const TABLE_WORK = 3 << 10;
const SLOW_CODE_WORK = 32;
/** Codes up to this long decode by one table lookup; longer ones bit by bit. */
const FAST_BITS = 10;

/**
 * A canonical Huffman code (RFC 1951 §3.2.2), as zlib's `puff` decodes it, plus a lookup table for
 * its short codes: `fast[next FAST_BITS bits]` is `symbol << 4 | length`, 0 for a longer code. An
 * incomplete or over-subscribed code is not refused: a missing code decodes to -1 when it is met.
 */
interface Huffman {
  counts: Uint16Array;
  symbols: Uint16Array;
  fast: Uint32Array;
}

const newHuffman = (): Huffman => ({ counts: new Uint16Array(16), symbols: new Uint16Array(288 + 32), fast: new Uint32Array(1 << FAST_BITS) });

/** Builds the code for `lengths[offset, offset + n)` into `h`, whose buffers a decoder reuses block after block. */
function huffman(lengths: Uint8Array, offset: number, n: number, h: Huffman = newHuffman()): Huffman {
  const { counts, symbols, fast } = h;
  counts.fill(0);
  for (let s = 0; s < n; s += 1) {
    const len = lengths[offset + s] as number;
    counts[len] = (counts[len] as number) + 1;
  }
  counts[0] = 0;
  const next = new Uint16Array(16);
  for (let len = 1; len < 15; len += 1) next[len + 1] = (next[len] as number) + (counts[len] as number);
  for (let s = 0; s < n; s += 1) {
    const len = lengths[offset + s] as number;
    if (!len) continue;
    symbols[next[len] as number] = s;
    next[len] = (next[len] as number) + 1;
  }
  // Canonical codes, MSB first: the first code of each length, then bit-reversed into the table.
  fast.fill(0);
  let code = 0;
  let index = 0;
  for (let len = 1; len <= FAST_BITS; len += 1) {
    for (let k = 0; k < (counts[len] as number); k += 1, code += 1, index += 1) {
      if (code >= 1 << len) continue; // over-subscribed: no code left at this length
      let reversed = 0;
      for (let b = 0; b < len; b += 1) reversed |= ((code >> b) & 1) << (len - 1 - b);
      for (let at = reversed; at < 1 << FAST_BITS; at += 1 << len) fast[at] = ((symbols[index] as number) << 4) | len;
    }
    code <<= 1;
  }
  return h;
}

const FIXED_LENGTHS = new Uint8Array(288 + 30);
FIXED_LENGTHS.fill(8, 0, 144).fill(9, 144, 256).fill(7, 256, 280).fill(8, 280, 288).fill(5, 288);
const FIXED_LITERALS = huffman(FIXED_LENGTHS, 0, 288);
const FIXED_DISTANCES = huffman(FIXED_LENGTHS, 288, 30);

/** Ends `inflateLenient`'s decoding where the input runs out. */
const INPUT_END = Symbol("input end");

/**
 * Raw DEFLATE (RFC 1951) from `start`, decoded the way poppler's FlateStream does: with less checking
 * than zlib, which is what makes a reader inflate what zlib refuses. A distance reaching before the
 * output's start copies from a zeroed window (pdf.js does the same); a stored block's NLEN is not
 * checked (poppler only logs it); an incomplete code is used as far as it goes. The window size of
 * the zlib header is irrelevant here (every distance is allowed), and the Adler-32 trailer is not
 * read. Output past `limit` stops it (`over`); so does the end of the final block, the end of the
 * input, or a code no reader decodes (each kept as `end`), and so does work past `workLimit` (`work`),
 * checked as it goes rather than after: what decoding costs is bounded by `workLimit`, however the
 * blocks are built, and what it puts out by `limit`. Synchronous; a decoder allocates its tables once.
 */
export function inflateLenient(input: Uint8Array, start: number, limit: number, workLimit = Number.POSITIVE_INFINITY): LenientInflate {
  let pos = start;
  let bitBuf = 0;
  let bitCount = 0;
  let out = new Uint8Array(Math.min(Math.max(limit, 0), 1 << 16) + 258);
  let n = 0;
  let work = 0;
  /** The input position past which `work + pos - start` passes `workLimit`. */
  let workEnd = start + workLimit;
  const spend = (units: number): void => {
    work += units;
    workEnd -= units;
  };
  const need = (count: number): void => {
    while (bitCount < count) {
      if (pos >= input.length) throw INPUT_END;
      bitBuf |= (input[pos++] as number) << bitCount;
      bitCount += 8;
    }
  };
  const bits = (count: number): number => {
    need(count);
    const value = bitBuf & ((1 << count) - 1);
    bitBuf >>>= count;
    bitCount -= count;
    return value;
  };
  const decode = (h: Huffman): number => {
    while (bitCount <= 24 && pos < input.length) {
      bitBuf |= (input[pos++] as number) << bitCount;
      bitCount += 8;
    }
    // A short code by one lookup; a long one, or the last few bits of the input, bit by bit.
    const entry = bitCount >= FAST_BITS ? (h.fast[bitBuf & ((1 << FAST_BITS) - 1)] as number) : 0;
    if (entry) {
      bitBuf >>>= entry & 15;
      bitCount -= entry & 15;
      return entry >> 4;
    }
    spend(SLOW_CODE_WORK);
    let code = 0;
    let first = 0;
    let index = 0;
    for (let len = 1; len < 16; len += 1) {
      code |= bits(1);
      const count = h.counts[len] as number;
      if (code - count < first) return h.symbols[index + (code - first)] as number;
      index += count;
      first = (first + count) << 1;
      code <<= 1;
    }
    return -1;
  };
  /** Room for `count` more output bytes, false past `limit`. */
  const room = (count: number): boolean => {
    if (n + count > limit) return false;
    if (n + count > out.length) {
      const grown = new Uint8Array(Math.min(limit, Math.max(out.length * 2, n + count)) + 258);
      grown.set(out.subarray(0, n));
      out = grown;
    }
    return true;
  };
  const lengths = new Uint8Array(288 + 32);
  let tables: [Huffman, Huffman, Huffman] | null = null;
  const finish = (end: LenientInflate["end"]): LenientInflate => ({ data: out.subarray(0, n), end, work: work + pos - start });
  try {
    for (;;) {
      spend(BLOCK_WORK);
      const final = bits(1);
      const type = bits(2);
      if (type === 3) return finish("bad");
      if (type === 0) {
        pos -= bitCount >> 3; // a stored block starts at the next byte: whole bytes read ahead go back
        bitBuf = 0;
        bitCount = 0;
        if (pos + 4 > input.length) throw INPUT_END;
        const length = (input[pos] as number) | ((input[pos + 1] as number) << 8);
        pos += 4; // LEN, and NLEN, which poppler does not hold against it
        const count = Math.min(length, input.length - pos);
        if (pos + count > workEnd) return finish("work");
        if (!room(count)) return finish("over");
        out.set(input.subarray(pos, pos + count), n);
        n += count;
        pos += count;
        if (count < length) throw INPUT_END;
      } else {
        let literals = FIXED_LITERALS;
        let distances = FIXED_DISTANCES;
        if (type === 2) {
          spend(TABLE_WORK);
          tables ??= [newHuffman(), newHuffman(), newHuffman()];
          const nlen = bits(5) + 257;
          const ndist = bits(5) + 1;
          const ncode = bits(4) + 4;
          lengths.fill(0);
          for (let k = 0; k < ncode; k += 1) lengths[CODE_LENGTH_ORDER[k] as number] = bits(3);
          const codeLengths = huffman(lengths, 0, 19, tables[0]);
          lengths.fill(0);
          for (let index = 0; index < nlen + ndist; ) {
            const symbol = decode(codeLengths);
            if (symbol < 0) return finish("bad");
            if (symbol < 16) {
              lengths[index++] = symbol;
              continue;
            }
            if (symbol === 16 && index === 0) return finish("bad");
            const repeat = symbol === 16 ? 3 + bits(2) : symbol === 17 ? 3 + bits(3) : 11 + bits(7);
            if (index + repeat > nlen + ndist) return finish("bad");
            lengths.fill(symbol === 16 ? (lengths[index - 1] as number) : 0, index, index + repeat);
            index += repeat;
          }
          literals = huffman(lengths, 0, nlen, tables[1]);
          distances = huffman(lengths, nlen, ndist, tables[2]);
        }
        for (;;) {
          const symbol = decode(literals);
          if (pos > workEnd) return finish("work");
          if (symbol < 0) return finish("bad");
          if (symbol < 256) {
            if (!room(1)) return finish("over");
            out[n++] = symbol;
            continue;
          }
          if (symbol === 256) break;
          if (symbol > 285) return finish("bad");
          const length = (LENGTH_BASE[symbol - 257] as number) + bits(LENGTH_EXTRA[symbol - 257] as number);
          const code = decode(distances);
          if (code < 0 || code > 29) return finish("bad");
          const distance = (DIST_BASE[code] as number) + bits(DIST_EXTRA[code] as number);
          if (!room(length)) return finish("over");
          if (distance === 1 && n > 0) {
            out.fill(out[n - 1] as number, n, n + length);
          } else {
            // Before the output's start the window is zeroed, as poppler's and pdf.js's are.
            for (let k = 0, from = n - distance; k < length; k += 1, from += 1) out[n + k] = from >= 0 ? (out[from] as number) : 0;
          }
          n += length;
        }
      }
      if (final) return finish("done");
    }
  } catch (error) {
    if (error !== INPUT_END) throw error;
    return finish("truncated");
  }
}

/** The text layers a reader may decode on the way to a zlib stream (§7.4.2, §7.4.3, §7.4.5). */
export const TEXT_LAYERS = ["ASCIIHexDecode", "ASCII85Decode", "RunLengthDecode"] as const;
export type TextLayer = (typeof TEXT_LAYERS)[number];
/** Which reader's decoding a layer follows where poppler and pdf.js differ (`decodeTextLayer`). */
export type LayerReader = "poppler" | "pdfjs";

export interface TextLayerDecode {
  data: Uint8Array;
  /** Input bytes read, its end-of-data marker included. */
  consumed: number;
  /** The bytes had a spot poppler and pdf.js decode differently. */
  diverged: boolean;
  /** The output passed `limit`, so decoding stopped there. */
  over: boolean;
  /** Decoding stopped at the layer's end-of-data marker (`>`, `~`, or a RunLength 128). */
  ended: boolean;
}

/**
 * Decodes one text layer of `input` from `at`, as a reader does, up to its end-of-data marker or the
 * end of the input; past `limit` output bytes it stops (`over`). ASCII85's `z` turns one byte into
 * four and a RunLength run one pair into 128, so the output is capped, never trusted. One pass.
 *
 * Where the readers decode the same bytes differently, `reader` picks one and `diverged` says the
 * bytes had such a spot, so the caller can decode the other way too: ASCIIHex, a byte that is
 * neither a hex digit nor whitespace is a 0 digit to poppler and skipped by pdf.js; ASCII85, NUL and
 * form feed are whitespace to poppler and digits to pdf.js. Otherwise both readers agree: ASCII85
 * takes any other byte but `~` as a digit and a group wraps at 2^32, a group-leading `z` is four zero
 * bytes, a short last group is padded with `u`; a lone last hex digit is padded with 0.
 */
export function decodeTextLayer(input: Uint8Array, at: number, layer: TextLayer, reader: LayerReader, limit: number): TextLayerDecode {
  let out = new Uint8Array(Math.min(limit, LAYER_CHUNK) + 132);
  let n = 0;
  let diverged = false;
  let ended = false;
  let i = at;
  /** Room for `count` more bytes in `out` (the loops stop once `n` passes `limit`). */
  const room = (count: number): void => {
    if (n + count <= out.length) return;
    const grown = new Uint8Array(Math.max(out.length * 2, n + count));
    grown.set(out.subarray(0, n));
    out = grown;
  };
  if (layer === "ASCIIHexDecode") {
    let high = -1;
    for (; i < input.length && n <= limit; i += 1) {
      const code = input[i] as number;
      if (code === 0x3e) {
        i += 1; // `>`
        ended = true;
        break;
      }
      let digit = hexDigit(code);
      if (digit < 0) {
        if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) continue; // whitespace to both
        diverged = true;
        if (reader === "pdfjs") continue;
        digit = 0;
      }
      if (high < 0) {
        high = digit;
        continue;
      }
      room(1);
      out[n++] = (high << 4) | digit;
      high = -1;
    }
    if (high >= 0 && n <= limit) {
      room(1);
      out[n++] = high << 4;
    }
  } else if (layer === "ASCII85Decode") {
    let group = 0;
    let count = 0;
    for (; i < input.length && n <= limit; i += 1) {
      const code = input[i] as number;
      if (code === 0x7e) {
        i += input[i + 1] === 0x3e ? 2 : 1; // `~>`
        ended = true;
        break;
      }
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) continue;
      if (code === 0x00 || code === 0x0c) {
        diverged = true;
        if (reader === "poppler") continue;
      }
      room(4);
      if (code === 0x7a && count === 0) {
        out.fill(0, n, n + 4);
        n += 4;
        continue;
      }
      group = (group * 85 + (code - 0x21)) >>> 0;
      count += 1;
      if (count < 5) continue;
      out[n] = group >>> 24;
      out[n + 1] = (group >>> 16) & 0xff;
      out[n + 2] = (group >>> 8) & 0xff;
      out[n + 3] = group & 0xff;
      n += 4;
      group = 0;
      count = 0;
    }
    if (count > 1 && n <= limit) {
      for (let k = count; k < 5; k += 1) group = (group * 85 + 84) >>> 0;
      room(4);
      for (let k = 0; k < count - 1; k += 1) out[n++] = (group >>> (24 - 8 * k)) & 0xff;
    }
  } else {
    while (i < input.length && n <= limit) {
      const length = input[i++] as number;
      if (length === 128) {
        ended = true;
        break;
      }
      const count = length < 128 ? Math.min(length + 1, input.length - i) : 257 - length;
      if (length > 128 && i >= input.length) break;
      room(count);
      if (length < 128) {
        out.set(input.subarray(i, i + count), n);
        i += count;
      } else {
        out.fill(input[i++] as number, n, n + count);
      }
      n += count;
    }
  }
  return { data: out.subarray(0, n), consumed: i - at, diverged, over: n > limit, ended };
}

/** Output a layer decode starts with room for; it doubles from there. */
const LAYER_CHUNK = 64 * 1024;

/**
 * The first two bytes `reader` decodes from `layer` at `at` (`decodeTextLayer`), as `hi << 8 | lo`,
 * or -1 when it decodes fewer: enough to see a zlib header (`zlibDataStart`) without decoding the
 * layer. Allocates nothing: it runs at every data start.
 */
export function textLayerHead(input: Uint8Array, at: number, layer: TextLayer, reader: LayerReader): number {
  if (layer === "RunLengthDecode") {
    const length = input[at];
    if (length === undefined || length === 128 || length === 0) return -1; // `length` 0: a run of one byte
    if (length < 128) return at + 2 < input.length ? ((input[at + 1] as number) << 8) | (input[at + 2] as number) : -1;
    const byte = input[at + 1];
    return byte === undefined ? -1 : (byte << 8) | byte;
  }
  const hex = layer === "ASCIIHexDecode";
  const want = hex ? 4 : 5;
  let value = 0;
  let count = 0;
  for (let i = at; i < input.length && count < want; i += 1) {
    const code = input[i] as number;
    if (hex) {
      if (code === 0x3e) break; // `>`
      let digit = hexDigit(code);
      if (digit < 0) {
        if (code === 0x20 || (code >= 0x09 && code <= 0x0d) || reader === "pdfjs") continue;
        digit = 0;
      }
      value = value * 16 + digit;
    } else {
      if (code === 0x7e || (code === 0x7a && count === 0)) return -1; // `~`, or `z`: four zero bytes
      if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) continue;
      if (reader === "poppler" && (code === 0x00 || code === 0x0c)) continue;
      value = (value * 85 + (code - 0x21)) >>> 0;
    }
    count += 1;
  }
  if (count < want) return -1;
  return hex ? value : value >>> 16;
}

/** Whether `head` (`textLayerHead`) is a zlib header a reader accepts (`zlibDataStart`). */
export const isZlibHead = (head: number): boolean => head >= 0 && ((head >> 8) & 0x0f) === 8 && head % 31 === 0;

/**
 * Whether poppler's or pdf.js's first two decoded bytes of `layer` at `at` are a zlib header: the
 * same answer as `textLayerHead` for both readers, in one pass, as it runs at every data start.
 */
export function textLayerSniffsZlib(input: Uint8Array, at: number, layer: TextLayer): boolean {
  if (layer === "RunLengthDecode") return isZlibHead(textLayerHead(input, at, layer, "poppler")); // the readers agree
  // Each reader's value and digit count; a count of -1 is a reader that decodes no head.
  let popplerValue = 0;
  let popplerCount = 0;
  let pdfjsValue = 0;
  let pdfjsCount = 0;
  if (layer === "ASCIIHexDecode") {
    for (let i = at; i < input.length && (popplerCount < 4 || pdfjsCount < 4); i += 1) {
      const code = input[i] as number;
      if (code === 0x3e) break; // `>`
      const digit = HEX_DIGITS[code] as number;
      if (digit < 0) {
        if (code === 0x20 || (code >= 0x09 && code <= 0x0d)) continue;
        // Junk: a 0 digit to poppler, skipped by pdf.js.
        if (popplerCount < 4) {
          popplerValue *= 16;
          popplerCount += 1;
        }
        continue;
      }
      if (popplerCount < 4) {
        popplerValue = popplerValue * 16 + digit;
        popplerCount += 1;
      }
      if (pdfjsCount < 4) {
        pdfjsValue = pdfjsValue * 16 + digit;
        pdfjsCount += 1;
      }
    }
    return (popplerCount === 4 && isZlibHead(popplerValue)) || (pdfjsCount === 4 && isZlibHead(pdfjsValue));
  }
  for (let i = at; i < input.length && ((popplerCount >= 0 && popplerCount < 5) || (pdfjsCount >= 0 && pdfjsCount < 5)); i += 1) {
    const code = input[i] as number;
    if (code === 0x7e) break; // `~`
    if (code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d) continue;
    const digit = code - 0x21;
    // NUL and form feed: whitespace to poppler, digits to pdf.js. A group-leading `z`: four zero bytes.
    if (code !== 0x00 && code !== 0x0c && popplerCount >= 0 && popplerCount < 5) {
      if (code === 0x7a && popplerCount === 0) popplerCount = -1;
      else {
        popplerValue = (popplerValue * 85 + digit) >>> 0;
        popplerCount += 1;
      }
    }
    if (pdfjsCount >= 0 && pdfjsCount < 5) {
      if (code === 0x7a && pdfjsCount === 0) pdfjsCount = -1;
      else {
        pdfjsValue = (pdfjsValue * 85 + digit) >>> 0;
        pdfjsCount += 1;
      }
    }
  }
  return (popplerCount === 5 && isZlibHead(popplerValue >>> 16)) || (pdfjsCount === 5 && isZlibHead(pdfjsValue >>> 16));
}

const NO_SHAPE: TextLayerShape = Object.freeze({ shaped: false, scanned: 0, digits: 0, expands: false });

/**
 * Whether `input[at, end)` is shaped like `layer`'s encoding, whatever names it: ASCIIHex is hex
 * digits and whitespace up to a `>`, or at least `HEX_RUN` hex digits whatever follows them (a
 * reader decodes ASCIIHex with no `>` to the end of the stream's data, which only a dictionary's
 * `/Length` says); ASCII85 is its alphabet (`!` to `u`, and `z`) and whitespace up to a `~>` (an
 * ordinary content stream can be that alphabet, so its end marker is asked for). RunLength has no
 * shape (any bytes decode), so never. `scanned` is how far it read: to the first byte outside the
 * alphabet, at most `end`.
 */
export function textLayerShape(input: Uint8Array, at: number, end: number, layer: TextLayer): TextLayerShape {
  if (layer === "RunLengthDecode") return NO_SHAPE;
  const hex = layer === "ASCIIHexDecode";
  let i = at;
  let digits = 0;
  let zs = 0;
  for (; i < end; i += 1) {
    const code = input[i] as number;
    if (PDF_SPACE[code] === 1) continue;
    if (hex ? HEX_DIGITS[code] !== -1 : (code >= 0x21 && code <= 0x75) || code === 0x7a) {
      digits += 1;
      if (code === 0x7a) zs += 1;
      continue;
    }
    break;
  }
  const marked = hex ? input[i] === 0x3e : input[i] === 0x7e && input[i + 1] === 0x3e;
  const shaped = (i < end && marked) || (hex && digits >= HEX_RUN);
  // ASCII85: four bytes from a `z`, four from five other digits; more out than in past 1 `z` in 16.
  return i === at && !shaped ? NO_SHAPE : { shaped, scanned: i - at, digits, expands: !hex && 16 * zs > digits };
}

export interface TextLayerShape {
  shaped: boolean;
  /** How far the scan read: to the first byte outside the alphabet, at most `end`. */
  scanned: number;
  /** The digits among them (the rest is whitespace). */
  digits: number;
  /** ASCII85 whose run (`z` counted) decodes to more bytes than it holds. */
  expands: boolean;
}
/** Hex digits in a row that are ASCIIHex text to the backstop, `>` or not (`textLayerShape`). */
const HEX_RUN = 32;

/**
 * A text layer hint (`streamDataStarts`, `layerHints`) counts the times each layer is named:
 * `HINT_BITS` bits per `TEXT_LAYERS` index, at most `HINT_MAX` (`hintCount`).
 */
export const HINT_BITS = 4;
const HINT_MAX = 15;
/** How many times a hint names `TEXT_LAYERS[k]`. */
export const hintCount = (hints: number, k: number): number => (hints >> (HINT_BITS * k)) & HINT_MAX;

/** `TEXT_LAYERS` indexes by the names a reader takes for them. */
const LAYER_NAMES = new Map<string, number>([
  ["AHx", 0],
  ["ASCIIHexDecode", 0],
  ["A85", 1],
  ["ASCII85Decode", 1],
  ["RL", 2],
  ["RunLengthDecode", 2],
]);
const LONGEST_LAYER_NAME = 15;

/** The text layers `names` holds (a `/Filter` chain, escapes decoded), as a hint like `streamDataStarts`'s. */
export function layerHints(names: readonly string[]): number {
  let hints = 0;
  for (const name of names) {
    const layer = LAYER_NAMES.get(decodeNameAt(name, 0, LONGEST_LAYER_NAME + 1).name);
    if (layer !== undefined && hintCount(hints, layer) < HINT_MAX) hints += 1 << (HINT_BITS * layer);
  }
  return hints;
}
/** How far before a `stream` keyword a text layer's name hints at its data. */
const HINT_WINDOW = 4096;

/** The `TEXT_LAYERS` index of the name token whose `/` is at `at` (any `#xx` spelling), or -1. */
function layerNameAt(bytes: Uint8Array, at: number): number {
  const first = bytes[at + 1];
  if (first !== 0x41 && first !== 0x52 && first !== 0x23) return -1; // `A`, `R`, or an escape
  let name = "";
  for (let j = at + 1; j < bytes.length && NAME_END[bytes[j] as number] !== 1 && name.length <= LONGEST_LAYER_NAME; ) {
    const hi = bytes[j] === 0x23 ? hexDigit(bytes[j + 1]) : -1;
    const lo = hi >= 0 ? hexDigit(bytes[j + 2]) : -1;
    name += String.fromCharCode(lo >= 0 ? hi * 16 + lo : (bytes[j] as number));
    j += lo >= 0 ? 3 : 1;
  }
  return LAYER_NAMES.get(name) ?? -1;
}

/**
 * Every place a reader could start a stream's data, in one forward pass over the whole file: after
 * each `stream` keyword token (a delimiter, whitespace or the start of the file before it, and one of
 * those or the end of the file after it), wherever it sits: inside a string, inside another stream's
 * data, past an `endobj`, in an object `scanObjects` never found. The data starts at the next line, as
 * the readers' lexers skip to it (`skipToNextLine`: LF, CR, or CR LF). `visit` gets the data start and
 * the text layers named (a count for each, `hintCount`), in any spelling `hasNameToken` accepts, in the
 * `HINT_WINDOW` bytes before the keyword and after the last `endstream`, when a dictionary's `>>`
 * could be the token a reader reads just before the keyword: only whitespace and comments between
 * them, as poppler's and pdf.js's parsers take a stream only right after its dictionary. A name in a
 * content stream's text, ahead of the word `stream` there, is no hint. Generous where it cannot tell:
 * a `%` after a `>>` is taken to open a comment, and a `>>` anywhere (in a string, in a comment) to
 * end a dictionary. `visit` returns false to stop. Linear: each byte is looked at a bounded number of
 * times, and the next line break is remembered.
 */
export function streamDataStarts(bytes: Uint8Array, visit: (dataStart: number, hints: number) => boolean): void {
  // Per layer, where its last `HINT_MAX` names were.
  const named: number[][] = TEXT_LAYERS.map(() => []);
  let floor = 0; // just past the last `endstream`
  let lineEnd = -1;
  // Whether only whitespace and comments came since the last `>>`, and whether in a comment after one.
  let afterDictionary = false;
  let comment = false;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i] as number;
    if (comment) {
      if (byte === 0x0a || byte === 0x0d) comment = false;
    } else if (byte === 0x3e) {
      afterDictionary = bytes[i - 1] === 0x3e;
    } else if (byte === 0x25) {
      comment = afterDictionary;
    } else if (byte !== 0x73 && PDF_SPACE[byte] !== 1) {
      afterDictionary = false;
    }
    if (byte === 0x2f) {
      const layer = layerNameAt(bytes, i);
      if (layer >= 0) {
        const positions = named[layer] as number[];
        positions.push(i);
        if (positions.length > HINT_MAX) positions.shift();
      }
      continue;
    }
    if (byte !== 0x73) continue;
    const dictionary = afterDictionary;
    if (!comment) afterDictionary = false;
    if (!startsWithAscii(bytes, i, "stream")) continue;
    const after = i + "stream".length;
    if (after < bytes.length && NAME_END[bytes[after] as number] !== 1) continue; // `streams`, `streamX`
    if (i > 0 && NAME_END[bytes[i - 1] as number] !== 1) {
      if (i >= 3 && startsWithAscii(bytes, i - 3, "end")) floor = after;
      continue;
    }
    if (lineEnd < after) {
      lineEnd = after;
      while (lineEnd < bytes.length && bytes[lineEnd] !== 0x0a && bytes[lineEnd] !== 0x0d) lineEnd += 1;
    }
    const dataStart = bytes[lineEnd] === 0x0d && bytes[lineEnd + 1] === 0x0a ? lineEnd + 2 : Math.min(lineEnd + 1, bytes.length);
    const from = Math.max(floor, i - HINT_WINDOW);
    let hints = 0;
    if (dictionary) {
      for (let k = 0; k < named.length; k += 1) for (const position of named[k] as number[]) if (position >= from) hints += 1 << (HINT_BITS * k);
    }
    if (!visit(dataStart, hints)) return;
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
