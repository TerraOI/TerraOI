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

/**
 * The Wingdings codes with one clear meaning, by what the font draws: a checklist must tell a ticked box
 * from an empty one. The plain, heavy and outlined form of an arrow are one character here.
 */
export const WINGDINGS: ReadonlyMap<number, string> = new Map([
  [0x20, " "],
  ...[0x6f, 0x70, 0x71, 0x72, 0xa8].map((code): [number, string] => [code, "☐"]),
  ...[0x78, 0xfd].map((code): [number, string] => [code, "☒"]),
  [0xfe, "☑"],
  [0xfc, "✓"],
  [0xfb, "✗"],
  // From 0xDF on, without gaps: eight plain, eight heavy and ten outlined arrows.
  ...[..."←→↑↓↖↗↙↘←→↑↓↖↗↙↘←→↑↓↔↕↖↗↙↘"].map((c, i): [number, string] => [0xdf + i, c]),
]);

const FONTS: ReadonlyMap<string, ReadonlyMap<number, string>> = new Map([
  ["symbol", SYMBOL_FONT],
  ["wingdings", WINGDINGS],
]);

/** The character that a font shows for a code (`w:sym`), or null when its meaning is not known. */
export function symbolCharacter(font: string | undefined, char: string | undefined): string | null {
  // Word adds F000 to the code, to keep it out of the way of real characters.
  const code = /^(?:[Ff]0|00)?([\da-fA-F]{2})$/.exec(char ?? "")?.[1];
  if (code === undefined) return null;
  return FONTS.get(font?.toLowerCase() ?? "")?.get(Number.parseInt(code, 16)) ?? null;
}
