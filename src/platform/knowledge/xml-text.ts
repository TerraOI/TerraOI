/**
 * Decodes XML character data taken from an OOXML part by a regex (T-212). One left-to-right pass:
 * each reference is decoded exactly once, so `&amp;#60;` stays the literal text `&#60;` and a
 * numeric reference that yields `&` (`&#x26;#60;`) is not read again as `<`. Whitespace is untouched.
 * Also holds the regex element and attribute helpers the XLSX readers share.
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
 * Matches whole `name` elements. Self-closing first: otherwise a styled blank `<c r="A1" s="3"/>`
 * matches the open-tag alternative and runs on to the next cell's `</c>`, swallowing that cell.
 */
export function elementPattern(name: string): RegExp {
  return new RegExp(
    `<${PREFIX}${name}${NAME_END}[^>]*\\/>|<${PREFIX}${name}${NAME_END}[^>]*>[\\s\\S]*?<\\/\\2${name}>`,
    "g",
  );
}

/** An attribute's value from a start tag: double or single quotes, optional whitespace around `=`. */
export function attr(startTag: string, name: string): string | undefined {
  const m = new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`).exec(startTag);
  return m ? (m[1] ?? m[2]) : undefined;
}
