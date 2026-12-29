/**
 * The fixed text of an Excel number format (#1133): `0.0" kg"` shows 120 as `120 kg`, and the file stores
 * only 120. The text is added to one number that Excel would show with it. A format that does more than that
 * (several sections, conditions, scaling, fractions, exponents) keeps the bare number, with a note.
 */

export interface FormatText {
  before: string;
  after: string;
  /** A whole number is padded with zeros to this many digits; `null` when any number is shown as it is. */
  width: number | null;
}

const SPACE = /^\s*$/;
// Quoted text, an escaped character, a space as wide as a character, or one character.
const TOKEN = /"([^"]*)"|\\([^])|_[^]|general|[^]/gi;
/** Characters that Excel shows as they are without quotes. */
const PLAIN = /^[\s$+\-()!^&'~{}<>=:\u0080-\uffff]$/;
// One number: `#,##0.00`, `0%`. A comma anywhere but between two digits scales the number.
const NUMBER = /^(?:general|([#?0]+(?:,[#?0]+)*)?(?:\.[#?0]*)?%?)$/i;

/**
 * The text a format code puts around its number: `undefined` when it quotes or escapes none, `null` when it
 * does and the number cannot be shown with it.
 */
export function formatText(code: string): FormatText | null | undefined {
  const texts = ["", ""];
  let number = "";
  let quoted = false;
  let simple = true;
  // Text after the number has begun; the number may not go on after it.
  let ended = false;
  for (const [token, inQuotes, escaped] of code.matchAll(TOKEN)) {
    const fixed = inQuotes ?? escaped;
    if (fixed !== undefined && !SPACE.test(fixed)) quoted = true;
    const text = fixed ?? (token.length === 2 ? " " : PLAIN.test(token) ? token : undefined);
    if (text === undefined) {
      if (ended) simple = false;
      number += token;
    } else {
      ended = number !== "";
      texts[ended ? 1 : 0] += text;
    }
  }
  if (!quoted) return undefined;
  const digits = NUMBER.exec(number);
  if (!simple || digits === null || !/[#?0]|general/i.test(number)) return null;
  const whole = digits[1] ?? "";
  const zeros = whole.length - whole.replaceAll("0", "").length;
  // `000` pads. Excel would also show `0,042` or `05.0`, which the plain digits are not.
  if (zeros > 1 && !/^[#?]*0+$/.test(number)) return null;
  return { before: texts[0] ?? "", after: texts[1] ?? "", width: zeros > 1 ? zeros : null };
}

/** `shown`, a number in plain digits, with the format's text; `null` when Excel would show other digits. */
export function withFormatText(shown: string, { before, after, width }: FormatText): string | null {
  const [, sign = "", digits = ""] = /^([+-]?)(.*)$/.exec(shown) ?? [];
  if (width !== null && !/^\d+$/.test(digits)) return null;
  return `${sign === "-" ? "-" : ""}${before}${digits.padStart(width ?? 0, "0")}${after}`.replace(/\s+/g, " ").trim();
}
