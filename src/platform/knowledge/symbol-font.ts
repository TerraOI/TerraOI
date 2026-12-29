/**
 * Characters that Word's Insert > Symbol writes as `<w:sym w:font="Symbol" w:char="F0B1"/>` (#1120): a code
 * of the Symbol font, not text. `50 ± 5 mm` was stored as `50 5 mm`. The table follows Unicode's mapping of
 * Adobe's Symbol encoding. Parts of large brackets, the euro and the card suits are left out.
 */

/** The characters from one code on, without gaps. */
const FROM: readonly (readonly [number, string])[] = [
  [0x20, " !∀#∃%&∋()∗+,−./0123456789:;<=>?"],
  [0x40, "≅ΑΒΧΔΕΦΓΗΙϑΚΛΜΝΟΠΘΡΣΤΥςΩΞΨΖ[∴]⊥_"],
  [0x61, "αβχδεφγηιϕκλμνοπθρστυϖωξψζ{|}∼"],
  [0xa1, "ϒ′≤⁄∞ƒ"],
  [0xab, "↔←↑→↓°±″≥×∝∂•÷≠≡≈…"],
  [0xc4, "⊗⊕∅∩∪⊃⊇⊄⊂⊆∈∉∠∇®©™∏√⋅¬∧∨⇔⇐⇑⇒⇓◊"],
  [0xe2, "®©™∑"],
  [0xf2, "∫"],
];

export const SYMBOL_FONT: ReadonlyMap<number, string> = new Map(
  FROM.flatMap(([first, characters]) => [...characters].map((c, i): [number, string] => [first + i, c])),
);

/** The character of a `w:sym` element, or null when its meaning is not known: any font but Symbol, too. */
export function symbolCharacter(font: string | undefined, char: string | undefined): string | null {
  // Word adds F000 to the code, to keep it out of the way of real characters.
  const code = /^(?:[Ff]0|00)?([\da-fA-F]{2})$/.exec(char ?? "")?.[1];
  if (font?.toLowerCase() !== "symbol" || code === undefined) return null;
  return SYMBOL_FONT.get(Number.parseInt(code, 16)) ?? null;
}
