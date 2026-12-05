/**
 * Decodes XML character data taken from an OOXML part by a regex (T-212). Follows the DOCX order
 * (docx-extract.ts): the named references, then range-checked numeric references, then `&amp;` last,
 * so `&amp;#60;` stays the literal text `&#60;` instead of decoding twice. Whitespace is untouched.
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
