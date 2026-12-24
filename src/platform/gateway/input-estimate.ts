/**
 * Input units to reserve before a provider is asked (plan §12.3; #637, ruled by the owner on
 * 2026-12-24): four ASCII letters or spaces are one unit, every other character is one unit, plus a
 * tenth. Chinese, digits and table symbols use far more units a character than English prose does.
 *
 * It is an estimate, not a guaranteed maximum: `call.ts` logs when a provider reports more.
 */
export function estimateInputUnits(texts: readonly string[]): number {
  let letters = 0;
  let other = 0;
  for (const text of texts) {
    for (const character of text) {
      if (/[A-Za-z\s]/.test(character)) letters += 1;
      else other += 1;
    }
  }
  return Math.max(1, Math.ceil((letters / 4 + other) * 1.1));
}
