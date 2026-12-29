/**
 * Superscripts in Word and Excel text (#1120). `10⁶` typed as `10` and a raised `6` was stored as `106`.
 * A raised run of only digits and signs is stored in Unicode's own superscripts; any other, such as the
 * `st` of `1st`, stays as it is. Never put a quote through NFKC or NFKD: both turn `10⁶` back into `106`.
 */

/** A piece of one paragraph's or cell's text. */
export interface TextPiece {
  text: string;
  superscript: boolean;
}

// The hyphen, the minus sign and the en dash that Word's AutoCorrect may put for it.
const RAISED: Readonly<Record<string, string>> = {
  ...Object.fromEntries([..."⁰¹²³⁴⁵⁶⁷⁸⁹"].map((raised, digit) => [String(digit), raised])),
  "+": "⁺",
  "-": "⁻",
  "−": "⁻",
  "–": "⁻",
};
const DIGITS_AND_SIGNS = /^\s*[\d+\-−–]+\s*$/;

/**
 * `text` in Unicode superscripts when it is only digits and signs, with any space around them kept.
 * `decode` reads text that is still encoded; text that is not raised is returned as it came.
 */
export function raise(text: string, decode: (text: string) => string = (same) => same): string {
  const plain = decode(text);
  return DIGITS_AND_SIGNS.test(plain) ? plain.replace(/\S/g, (c) => RAISED[c] ?? c) : text;
}

/**
 * The pieces as one text. Neighbors that are both raised are one superscript: Word often splits `-9` in
 * two. For `decode`, see `raise`.
 */
export function joinPieces(pieces: Iterable<TextPiece>, decode?: (text: string) => string): string {
  let out = "";
  let raised = "";
  for (const { text, superscript } of pieces) {
    if (text === "") continue;
    if (superscript) {
      raised += text;
      continue;
    }
    out += raise(raised, decode) + text;
    raised = "";
  }
  return out + raise(raised, decode);
}
