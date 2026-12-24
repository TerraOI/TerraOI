import { TextRuns } from "./pdf-format";

/**
 * The two standard simple-font encodings the PDF reader decodes (ISO 32000-1 Annex D; owner decision,
 * #650). Which one applies is read for the whole document, not for each font: a document that names
 * one of them, and nothing below, is decoded with it.
 */
export type SimpleEncoding = "WinAnsiEncoding" | "MacRomanEncoding";

/** Names that say a font's bytes are not one of the two, so this reader cannot tell what they show. */
const UNDECODED = ["Differences", "MacExpertEncoding", "Type3"] as const;

/** Every name `encodingOf` decides on: what a scan of the file has to look for. */
export const ENCODING_NAMES: readonly string[] = ["WinAnsiEncoding", "MacRomanEncoding", ...UNDECODED];

/** The one encoding `names` allow, null when they hold none, "unsupported" when the document routes. */
export function encodingOf(names: ReadonlySet<string>): SimpleEncoding | null | "unsupported" {
  const win = names.has("WinAnsiEncoding");
  const mac = names.has("MacRomanEncoding");
  if ((win && mac) || UNDECODED.some((name) => names.has(name))) return "unsupported";
  return win ? "WinAnsiEncoding" : mac ? "MacRomanEncoding" : null;
}

/** Bytes 0x80 up. A byte the encoding leaves undefined is U+FFFD: a visible loss, one for one. */
const HIGH_BYTES: Record<SimpleEncoding, readonly string[]> = {
  // Code page 1252, which leaves 81, 8D, 8F, 90 and 9D undefined; 0xA0 up is Latin-1.
  WinAnsiEncoding: [
    ..."€\uFFFD‚ƒ„…†‡ˆ‰Š‹Œ\uFFFDŽ\uFFFD\uFFFD‘’“”•–—˜™š›œ\uFFFDžŸ",
    ...Array.from({ length: 96 }, (_, i) => String.fromCharCode(0xa0 + i)),
  ],
  // Mac OS Roman, with 0xDB the currency sign, as PDF's table has it (Mac OS 8.5 made it the euro),
  // and 0xF0, Apple's logo, undefined (no Unicode character). The fi and fl ligatures are two letters.
  MacRomanEncoding: [
    ..."ÄÅÇÉÑÖÜáàâäãåçéèêëíìîïñóòôöõúùûü",
    ..."†°¢£§•¶ß®©™´¨≠ÆØ∞±≤≥¥µ∂∑∏π∫ªº\u03A9æø",
    ..."¿¡¬√ƒ≈\u2206«»…\u00A0ÀÃÕŒœ–—“”‘’÷◊ÿŸ⁄¤‹›",
    "fi",
    "fl",
    ..."‡·‚„‰ÂÊÁËÈÍÎÏÌÓÔ\uFFFDÒÚÛÙıˆ˜¯˘˙˚¸˝˛ˇ",
  ],
};

const HIGH = /[\x80-\xff]/;
const CHUNK = 8192;

/** A string's bytes (one character each) as text. A part at a time: one string may be a whole page. */
export function decodeShown(value: string, encoding: SimpleEncoding): string {
  if (!HIGH.test(value)) return value;
  const table = HIGH_BYTES[encoding];
  const out = new TextRuns();
  for (let at = 0; at < value.length; at += CHUNK) {
    out.push(value.slice(at, at + CHUNK).replace(/[\x80-\xff]/g, (ch) => table[ch.charCodeAt(0) - 0x80] as string));
  }
  return out.toString();
}
