/**
 * Decodes XML character data taken from an OOXML part by a regex (T-212). One left-to-right pass:
 * each reference is decoded exactly once, so `&amp;#60;` stays the literal text `&#60;` and a
 * numeric reference that yields `&` (`&#x26;#60;`) is not read again as `<`. Whitespace is untouched.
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
