/**
 * Decodes XML character data taken from an OOXML part by a regex (T-212). Follows the DOCX order
 * (docx-extract.ts): the named references, then range-checked numeric references, then `&amp;` last,
 * so `&amp;#60;` stays the literal text `&#60;` instead of decoding twice. Whitespace is untouched.
 * Also holds the regex element and attribute helpers the XLSX readers share.
 */

function codePoint(n: number): string {
  return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : "�";
}

export function decodeXmlText(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]{1,6});/gi, (_, n: string) => codePoint(Number.parseInt(n, 16)))
    .replace(/&#(\d{1,7});/g, (_, n: string) => codePoint(Number(n)))
    .replace(/&amp;/g, "&");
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
