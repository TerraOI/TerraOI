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
   * dictionary has no `/Filter` entry and no `/Filter` or `/F` key a reader could take for one
   * (`plausibleFilterReadings`), which means the payload is genuinely uncompressed. A present but
   * unreadable value, or such a key, yields `[UNREADABLE_FILTER]` instead, so a malformed entry is
   * never mistaken for "stored as written".
   */
  filters: string[];
  /**
   * Set only when `data` was read up to `endstream` (no usable `/Length`) and ended in CR LF: the
   * same bytes with that CR kept. Either the EOL was CR LF or it was a lone LF after a data byte of
   * 0x0D (§7.3.8.1 allows both), and only the decoder can tell; `inflateStream` tries both.
   */
  dataWithCr?: Uint8Array;
  /** `plausibleFilterReadings(dict)`, when reading `filters` already took that pass. */
  readings?: FilterReadings;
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
 * that way. A fragment without its leading `<<` (what `readStream` passes when the object's body does
 * not start with one) is balanced only when one `>>` closes it, with no `[` left open, and nothing
 * but whitespace or comments follows.
 *
 * Nor may it answer that way while a real reader could find a filter this scan does not: `[]` is
 * also refused when `plausibleFilterReadings` finds a `/Filter` or `/F` key anywhere in the
 * dictionary (escaped, abbreviated, nested or past an early `>>`). The strict chain is otherwise
 * unchanged: what it reads is what the extractor decodes.
 */
export function parseFilterChain(dict: string): string[] {
  return filterChainAndReadings(dict).filters;
}

/** `parseFilterChain`, with the readings it computed on the way (only when the strict chain is `[]`). */
function filterChainAndReadings(dict: string): { filters: string[]; readings?: FilterReadings } {
  const own = ownFilterChain(dict);
  if (own === null) return { filters: [UNREADABLE_FILTER] };
  if (own.length > 0) return { filters: own };
  const readings = plausibleFilterReadings(dict);
  return { filters: readings.any ? [UNREADABLE_FILTER] : own, readings };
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
  let brackets = 0;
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
    if (ch === "[") brackets += 1;
    else if (ch === "]") brackets -= 1;
    i += 1;
  }
  if (rooted) return closed ? [] : null;
  if (!closed || brackets !== 0) return null;
  // Unrooted: whatever follows the `>>` that closed it is outside every dictionary this scan knows.
  for (;;) {
    while (isPdfWhitespace(dict, i)) i += 1;
    if (dict[i] !== "%") break;
    i = skipPdfComment(dict, i);
  }
  return i >= dict.length ? [] : null;
}

/** ISO 32000-1 §8.9.7 (Table 94): the abbreviated filter names, which poppler and pdf.js accept anywhere. */
const FILTER_ABBREVIATIONS = new Map([
  ["AHx", "ASCIIHexDecode"],
  ["A85", "ASCII85Decode"],
  ["LZW", "LZWDecode"],
  ["Fl", FLATE_FILTER],
  ["RL", "RunLengthDecode"],
  ["CCF", "CCITTFaxDecode"],
  ["DCT", "DCTDecode"],
]);
/** Text encodings over a zlib stream that capture decodes to meter it (`decodeTextLayers`). */
const TEXT_FILTERS = new Set(["ASCIIHexDecode", "ASCII85Decode"]);
/**
 * Distinct inflatable readings capture meters in one dictionary. No real writer gives more than one;
 * two leave room for a `/Filter` and an `/F` that disagree, and keep a stream at two inflates.
 */
export const MAX_INFLATABLE_READINGS = 2;

export interface FilterReadings {
  /** Some `/Filter` or `/F` key in the dictionary has a name, or an array starting with one, as value. */
  any: boolean;
  /**
   * The distinct readings whose stored bytes are a zlib stream, possibly under ASCIIHex/ASCII85 text
   * layers: each is those text layers then `FlateDecode` (full names), at most `MAX_INFLATABLE_READINGS`.
   */
  inflatable: string[][];
  /** More distinct inflatable readings than that: the rest were not kept. */
  overflow: boolean;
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
 * Where the name token starting at `at` (just past its `/`) ends, when it decodes to `Filter` or `F`;
 * -1 for any other name. Compares escaped bytes in place: it runs at every `/`, so it allocates nothing.
 */
function filterKeyEnd(text: string, at: number): number {
  const key = "Filter";
  let matched = 0;
  let i = at;
  while (i < text.length && NAME_END[text.charCodeAt(i)] !== 1) {
    const hi = text.charCodeAt(i) === 0x23 ? hexDigit(text.charCodeAt(i + 1)) : -1;
    const lo = hi >= 0 ? hexDigit(text.charCodeAt(i + 2)) : -1;
    if (matched === key.length || (lo >= 0 ? hi * 16 + lo : text.charCodeAt(i)) !== key.charCodeAt(matched)) return -1;
    matched += 1;
    i += lo >= 0 ? 3 : 1;
  }
  return matched === 1 || matched === key.length ? i : -1;
}

function skipWhitespaceAndComments(text: string, at: number): number {
  let i = at;
  for (;;) {
    while (PDF_SPACE[text.charCodeAt(i)] === 1) i += 1;
    if (text.charCodeAt(i) !== 0x25) return i;
    i = skipPdfComment(text, i);
  }
}

/**
 * A loose `/Filter` value: one name, or the names an array starts with, decoded and with
 * abbreviations expanded. Undefined when it is no name at all (no reading); otherwise the inflatable
 * reading it starts with (text layers, then FlateDecode), or null when it starts with anything else.
 * It stops at the first name that decides which.
 */
function readLooseFilterValue(text: string, at: number): string[] | null | undefined {
  let i = skipWhitespaceAndComments(text, at);
  const inArray = text.charCodeAt(i) === 0x5b; // `[`
  if (inArray) i = skipWhitespaceAndComments(text, i + 1);
  let layers: string[] | undefined;
  for (let count = 0; text.charCodeAt(i) === 0x2f && count < MAX_FILTER_NAMES; count += 1) {
    const read = decodeNameAt(text, i + 1, MAX_FILTER_NAME_CHARS);
    if (read.name === "") break;
    const name = FILTER_ABBREVIATIONS.get(read.name) ?? read.name;
    if (name === FLATE_FILTER) return [...(layers ?? []), name];
    if (!inArray || !TEXT_FILTERS.has(name)) return null;
    (layers ??= []).push(name);
    i = read.next;
    while (i < text.length && NAME_END[text.charCodeAt(i)] !== 1) i += 1; // the rest of a capped name
    i = skipWhitespaceAndComments(text, i);
  }
  return layers ? null : undefined;
}

/**
 * Every way a real reader might read a stream's filter from its dictionary bytes (everything before
 * `stream`), in one linear pass. `parseFilterChain` reads the chain the way the spec writes it; a
 * reader is more forgiving, and what it inflates is what capture has to meter:
 *
 * - poppler and pdf.js take `/F` when `/Filter` is absent, and accept the abbreviated names of
 *   §8.9.7 (Table 94) in any stream: `<< /F /Fl >>` is FlateDecode to them;
 * - a key or value may be spelled with `#xx` escapes (§7.3.5): `/Fil#74er /Flate#44ecode`;
 * - a key with no value takes the next token as its value, `>>` included, so `<< /Foo >> /Filter
 *   /FlateDecode >>` keeps reading past the first `>>`, and a `/Filter` that looks nested may be the
 *   stream's own.
 *
 * So every `/Filter` or `/F` key token counts, at any depth and past any `>>`; only strings (literal
 * and hex) and comments are skipped, as every lexer skips them. A value that is not a name or an
 * array of names (a file specification string or dictionary, §7.3.8.2 Table 5, or a reference) is
 * not a filter. Each key reads at most `MAX_FILTER_NAMES` names of its value, so the pass stays
 * linear.
 */
export function plausibleFilterReadings(dict: string): FilterReadings {
  const readings: FilterReadings = { any: false, inflatable: [], overflow: false };
  const seen = new Set<string>();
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
      const close = dict.charCodeAt(i + 1) === 0x3c ? i + 1 : dict.indexOf(">", i + 1);
      i = close < 0 ? dict.length : close + 1;
      continue;
    }
    i += 1;
    if (code !== 0x2f) continue;
    const keyEnd = filterKeyEnd(dict, i);
    if (keyEnd < 0) continue;
    const inflatable = readLooseFilterValue(dict, keyEnd);
    if (inflatable === undefined) continue;
    readings.any = true;
    if (inflatable === null) continue;
    const id = inflatable.join("/");
    if (seen.has(id)) continue;
    seen.add(id);
    if (readings.inflatable.length < MAX_INFLATABLE_READINGS) readings.inflatable.push(inflatable);
    else readings.overflow = true;
  }
  return readings;
}

/** Bytes that end a name token (§7.2.2 whitespace and delimiters), as a table: hot in `hasNameToken`. */
const NAME_END = new Uint8Array(256);
for (const ch of PDF_DELIMITERS) NAME_END[ch.charCodeAt(0)] = 1;
/** §7.2.2 whitespace, as a table (`charCodeAt` past the end is NaN, which reads as not whitespace). */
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
  const { filters, readings } = filterChainAndReadings(dict);
  const single = filters.length === 1 && filters[0] !== UNREADABLE_FILTER ? (filters[0] as string) : null;
  const stream: PdfStreamData = { dict, data: bytes.subarray(dataStart, dataEnd), filter: single, filters };
  if (dataWithCr) stream.dataWithCr = dataWithCr;
  if (readings) stream.readings = readings;
  return stream;
}

/**
 * `inflateBounded` on a stream's stored bytes, and once more with the CR `readStream` dropped when
 * that reading was ambiguous (`dataWithCr`) and the first one is not a zlib stream. At most two
 * inflates of the same stored bytes, each under the same budget.
 */
export async function inflateStream(stream: PdfStreamData, budgetBytes: number): Promise<InflateResult> {
  const first = await inflateBounded(stream.data, budgetBytes);
  if (first.ok || first.reason === "budget" || !stream.dataWithCr) return first;
  const second = await inflateBounded(stream.dataWithCr, budgetBytes);
  return second.ok || second.reason === "budget" ? second : { ...second, produced: first.produced + second.produced };
}

/**
 * `produced` on a failure is what was decoded before it (both tries, for `inflateStream`): a zlib
 * stream damaged near its end decodes nearly all of itself first, so a caller that meters failed
 * inflates charges it.
 */
export type InflateResult = { ok: true; data: Uint8Array } | { ok: false; reason: "budget" | "corrupt"; produced: number };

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
  if (budgetBytes <= 0) return { ok: false, reason: "budget", produced: 0 };
  // RFC 1950 §2.2: deflate (8), a window of at most 32K, a header checksum, and no preset dictionary
  // (which DecompressionStream cannot supply). The decoder rejects anything else too; checked here
  // so a guess at a filter (`plausibleFilterReadings`) that is not zlib costs no decoder setup.
  const [cmf = 0, flg = 0] = data;
  if (format === "deflate" && ((cmf & 0x0f) !== 8 || cmf >> 4 > 7 || ((cmf << 8) | flg) % 31 !== 0 || flg & 0x20)) {
    return { ok: false, reason: "corrupt", produced: 0 };
  }
  let total = 0;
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
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > budgetBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "budget", produced: total };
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
    return { ok: false, reason: "corrupt", produced: total };
  }
}

/**
 * Undoes ASCIIHexDecode (§7.4.2) and ASCII85Decode (§7.4.3) layers, outermost first, so capture can
 * meter the zlib stream under them. As leniently as a reader, so a stray byte cannot hide what a
 * reader inflates: ASCIIHex skips a character that is not a hex digit (pdf.js); ASCII85 takes any
 * byte but whitespace, `~` and a group-leading `z` as a digit, and a group wraps at 2^32 (poppler
 * and pdf.js both). One pass per layer; ASCIIHex halves its input,
 * ASCII85 keeps at most 4/5 of it except `z` (four zero bytes from one), so the output is capped at
 * `maxBytes` ("budget").
 */
export function decodeTextLayers(data: Uint8Array, layers: readonly string[], maxBytes: number): Uint8Array | "budget" {
  let input = data;
  for (const layer of layers) {
    const hex = layer === "ASCIIHexDecode";
    const [base, size] = hex ? [16, 2] : [85, 5];
    let out = new Uint8Array(Math.min(maxBytes, input.length) + 4);
    let n = 0;
    let group = 0;
    let count = 0;
    // The bytes of a group, high first: one for ASCIIHex, `kept` of four for ASCII85.
    const emit = (kept: number): boolean => {
      for (let k = hex ? 0 : 3; k > (hex ? -1 : 3 - kept); k -= 1) {
        if (n >= maxBytes) return false;
        if (n === out.length) {
          const grown = new Uint8Array(Math.min(maxBytes, out.length * 2) + 4);
          grown.set(out);
          out = grown;
        }
        out[n++] = Math.floor(group / 256 ** k) % 256;
      }
      return true;
    };
    for (let i = 0; i < input.length; i += 1) {
      const code = input[i] as number;
      if (code === (hex ? 0x3e : 0x7e)) break; // `>` and `~>` end the data
      if (isWhitespace(code) || code === 0) continue;
      const zeros = !hex && code === 0x7a && count === 0;
      const digit = hex ? hexDigit(code) : code - 0x21; // poppler and pdf.js take any other byte as a digit
      if (digit < 0 && hex) continue;
      group = zeros ? 0 : (group * base + digit) >>> 0;
      count = zeros ? size : count + 1;
      if (count < size) continue;
      if (!emit(4)) return "budget";
      group = 0;
      count = 0;
    }
    if (count > (hex ? 0 : 1)) {
      // A final partial group: ASCIIHex pads with 0, ASCII85 with `u` and keeps count - 1 bytes.
      for (let k = count; k < size; k += 1) group = (group * base + (hex ? 0 : 84)) >>> 0;
      if (!emit(count - 1)) return "budget";
    }
    input = out.subarray(0, n);
  }
  return input;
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
