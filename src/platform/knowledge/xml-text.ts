/**
 * Decodes XML character data taken from an OOXML part by a regex (T-212). One left-to-right pass:
 * each reference is decoded exactly once, so `&amp;#60;` stays the literal text `&#60;` and a
 * numeric reference that yields `&` (`&#x26;#60;`) is not read again as `<`. Whitespace is untouched.
 * Also holds the element and attribute helpers the XLSX readers share.
 */

const NAMED: Readonly<Record<string, string>> = { lt: "<", gt: ">", quot: '"', apos: "'", amp: "&" };

const REFERENCE = /&(?:(lt|gt|quot|apos|amp)|#[xX]([0-9a-fA-F]{1,6})|#(\d{1,7}));/g;

/**
 * A Unicode scalar value, or U+FFFD. NUL, values past U+10FFFF and the surrogate range
 * U+D800-U+DFFF are refused: a lone surrogate is not valid text, and Postgres `jsonb` rejects
 * the unpaired `\uD8xx` escape `JSON.stringify` writes for it, which would fail the whole store.
 */
function codePoint(n: number): string {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff && (n < 0xd800 || n > 0xdfff)
    ? String.fromCodePoint(n)
    : "�";
}

export function decodeXmlText(text: string): string {
  return text.replace(REFERENCE, (_, name?: string, hex?: string, dec?: string) => {
    if (name !== undefined) return NAMED[name] ?? "";
    return codePoint(hex !== undefined ? Number.parseInt(hex, 16) : Number(dec));
  });
}

// SpreadsheetML elements may carry a namespace prefix (`<x:c>`, as the .NET OpenXML SDK writes them).
// The capture lets a close tag require the same prefix; an unprefixed element captures "".
export const PREFIX = "((?:[A-Za-z_][\\w.-]*:)?)";
// A tag name ends at whitespace, `/` or `>`. `\b` would let `<c:chart` pass as a `<c>` cell.
export const NAME_END = "(?=[\\s/>])";
export const START_TAG = /^<[^>]*>/;

/**
 * Spans of whole `name` elements, matched as the regex
 * `<P name(?=[\s/>])[^>]*\/>|<P name(?=[\s/>])[^>]*>[\s\S]*?<\/P name>` (P the same prefix) would
 * match them, left to right. Self-closing first: otherwise a styled blank `<c r="A1" s="3"/>` would
 * run on to the next cell's `</c>`, swallowing that cell. Linear: that regex re-scanned the rest of
 * the part from every unclosed open tag, so 400 KB of bare `<row>` took seconds. Here the first `>`
 * and each prefix's close tags are found once, in one forward pass each, and reused.
 * An element that never closes is skipped, as the regex skipped it; `onUnclosed` is then called, once
 * per scan, so the caller can say that text was lost.
 */
function* elementSpans(
  xml: string,
  name: string,
  onUnclosed?: () => void,
): Generator<[number, number], undefined> {
  const open = new RegExp(`<${PREFIX}${name}${NAME_END}`, "g");
  const close = new RegExp(`<\\/${PREFIX}${name}>`, "g");
  // Close tags the forward pass has passed, per prefix, in order; `next` skips those already behind.
  // Queries only move forward, so each close tag is found once and skipped or used once.
  const closes = new Map<string, { at: number[]; next: number }>();
  const queueOf = (prefix: string) => {
    const queue = closes.get(prefix) ?? { at: [], next: 0 };
    closes.set(prefix, queue);
    return queue;
  };
  let closesDone = false;
  const nextClose = (prefix: string, from: number): number => {
    const queue = queueOf(prefix);
    while (queue.next < queue.at.length && (queue.at[queue.next] ?? from) < from) queue.next += 1;
    if (queue.next < queue.at.length) return queue.at[queue.next++] ?? -1;
    if (closesDone) return -1;
    // Closes before `from` can serve no later query either.
    close.lastIndex = Math.max(close.lastIndex, from);
    for (let m = close.exec(xml); m !== null; m = close.exec(xml)) {
      const found = m[1] ?? "";
      if (found === prefix) return m.index;
      queueOf(found).at.push(m.index);
    }
    closesDone = true;
    return -1;
  };
  let unclosed = false;
  const skipUnclosed = () => {
    if (!unclosed) onUnclosed?.();
    unclosed = true;
  };
  let tagEnd = -1;
  for (let m = open.exec(xml); m !== null; m = open.exec(xml)) {
    const nameEnd = m.index + m[0].length;
    if (tagEnd < nameEnd) tagEnd = xml.indexOf(">", nameEnd);
    if (tagEnd < 0) {
      skipUnclosed();
      return;
    }
    if (tagEnd > nameEnd && xml[tagEnd - 1] === "/") {
      yield [m.index, tagEnd + 1];
      open.lastIndex = tagEnd + 1;
      continue;
    }
    const prefix = m[1] ?? "";
    const at = nextClose(prefix, tagEnd + 1);
    if (at < 0) {
      skipUnclosed();
      open.lastIndex = m.index + 1;
      continue;
    }
    const end = at + 3 + prefix.length + name.length;
    yield [m.index, end];
    open.lastIndex = end;
  }
}

/** Whole `name` elements of `xml` (any prefix), in order. `onUnclosed`: see `elementSpans`. */
export function* elements(xml: string, name: string, onUnclosed?: () => void): Generator<string, undefined> {
  for (const [start, end] of elementSpans(xml, name, onUnclosed)) yield xml.slice(start, end);
}

/** `xml` with every whole `name` element removed. */
export function withoutElements(xml: string, name: string): string {
  let out = "";
  let from = 0;
  for (const [start, end] of elementSpans(xml, name)) {
    out += xml.slice(from, start);
    from = end;
  }
  return out + xml.slice(from);
}

const CDATA_OPEN = "<![CDATA[";
const CDATA_CLOSE = "]]>";

/**
 * CDATA sections read in one text element. Each is held as a run until the element's close tag
 * matches, so without a cap a `<t>` of `<![CDATA[]]>` costs memory far past its size (60 MiB of it,
 * about 119 KB deflated, held ~824 MB of heap). Spreadsheet writers emit one section, or a few when
 * the text holds `]]>`.
 */
export const MAX_CDATA_SECTIONS = 128;

/**
 * Text of every `name` element (any prefix) that holds text and no markup, in order, matched as the
 * regex `<P name(?=[\s/>])[^>]*>([^<]*)<\/P name>` would match them. References are decoded; the text
 * of a CDATA section, which that regex could not read, is taken literally. Linear: the regex re-scanned
 * to the next `>` from every `<t ` before it, so 180 KB of `<t ` took seconds. The next `>` and the
 * next `<` only move forward, so each is found once and reused, and the content after one `>` is
 * walked once, however many start tags share that `>`.
 * The rest of `xml` is inside a CDATA section that never ends: the scan stops and calls `onUnclosed`.
 * A text element with more than `MAX_CDATA_SECTIONS` CDATA sections: the scan stops and calls
 * `onCdataCap`, so the held runs stay bounded whatever the input.
 */
export function* elementTexts(
  xml: string,
  name: string,
  onUnclosed?: () => void,
  onCdataCap?: () => void,
): Generator<string, undefined> {
  const open = new RegExp(`<${PREFIX}${name}${NAME_END}`, "g");
  let tagEnd = -1;
  let textEnd = -1;
  // The content walked from `walkedFrom` (a `tagEnd`) up to `textEnd`. Cut and decoded only once a
  // close tag matches, so a start tag whose close tag does not match costs no copy.
  let runs: { from: number; to: number; literal: boolean }[] = [];
  let walkedFrom = -1;
  for (let m = open.exec(xml); m !== null; m = open.exec(xml)) {
    // Walked content holds no `<` outside a CDATA section, so a tag found in it is text.
    if (m.index > walkedFrom && m.index < textEnd) {
      open.lastIndex = textEnd;
      continue;
    }
    const nameEnd = m.index + m[0].length;
    if (tagEnd < nameEnd) tagEnd = xml.indexOf(">", nameEnd);
    if (tagEnd < 0) return;
    if (walkedFrom !== tagEnd) {
      runs = [];
      walkedFrom = tagEnd;
      let from = tagEnd + 1;
      let sections = 0;
      for (;;) {
        if (textEnd < from) textEnd = xml.indexOf("<", from);
        if (textEnd < 0) return;
        runs.push({ from, to: textEnd, literal: false });
        if (!xml.startsWith(CDATA_OPEN, textEnd)) break;
        if (++sections > MAX_CDATA_SECTIONS) {
          onCdataCap?.();
          return;
        }
        const literalFrom = textEnd + CDATA_OPEN.length;
        const literalTo = xml.indexOf(CDATA_CLOSE, literalFrom);
        if (literalTo < 0) {
          onUnclosed?.();
          return;
        }
        runs.push({ from: literalFrom, to: literalTo, literal: true });
        from = literalTo + CDATA_CLOSE.length;
      }
    }
    const close = `</${m[1] ?? ""}${name}>`;
    if (xml.startsWith(close, textEnd)) {
      yield runs.map((r) => (r.literal ? xml.slice(r.from, r.to) : decodeXmlText(xml.slice(r.from, r.to)))).join("");
      open.lastIndex = textEnd + close.length;
    } else {
      open.lastIndex = m.index + 1;
    }
  }
}

/** An attribute's value from a start tag: double or single quotes, optional whitespace around `=`. */
export function attr(startTag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(startTag);
  return m ? (m[1] ?? m[2]) : undefined;
}
