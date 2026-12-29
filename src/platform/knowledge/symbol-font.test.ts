import { describe, expect, it } from "vitest";

import { SYMBOL_FONT, WINGDINGS, symbolCharacter } from "./symbol-font";

/**
 * Code in the Symbol font and the Unicode character it shows, read from Unicode's own file
 * (unicode.org, Public/MAPPINGS/VENDORS/ADOBE/symbol.txt). That file has private codes for the serif and
 * sans serif forms of the registered, copyright and trade mark signs; here they are the plain signs.
 */
const PUBLISHED = `
  20:0020 21:0021 22:2200 23:0023 24:2203 25:0025 26:0026 27:220B 28:0028 29:0029 2A:2217 2B:002B 2C:002C 2D:2212
  2E:002E 2F:002F 30:0030 31:0031 32:0032 33:0033 34:0034 35:0035 36:0036 37:0037 38:0038 39:0039 3A:003A 3B:003B
  3C:003C 3D:003D 3E:003E 3F:003F 40:2245 41:0391 42:0392 43:03A7 44:0394 45:0395 46:03A6 47:0393 48:0397 49:0399
  4A:03D1 4B:039A 4C:039B 4D:039C 4E:039D 4F:039F 50:03A0 51:0398 52:03A1 53:03A3 54:03A4 55:03A5 56:03C2 57:03A9
  58:039E 59:03A8 5A:0396 5B:005B 5C:2234 5D:005D 5E:22A5 5F:005F 61:03B1 62:03B2 63:03C7 64:03B4 65:03B5 66:03C6
  67:03B3 68:03B7 69:03B9 6A:03D5 6B:03BA 6C:03BB 6D:03BC 6E:03BD 6F:03BF 70:03C0 71:03B8 72:03C1 73:03C3 74:03C4
  75:03C5 76:03D6 77:03C9 78:03BE 79:03C8 7A:03B6 7B:007B 7C:007C 7D:007D 7E:223C A1:03D2 A2:2032 A3:2264 A4:2044
  A5:221E A6:0192 AB:2194 AC:2190 AD:2191 AE:2192 AF:2193 B0:00B0 B1:00B1 B2:2033 B3:2265 B4:00D7 B5:221D B6:2202
  B7:2022 B8:00F7 B9:2260 BA:2261 BB:2248 BC:2026 C4:2297 C5:2295 C6:2205 C7:2229 C8:222A C9:2283 CA:2287 CB:2284
  CC:2282 CD:2286 CE:2208 CF:2209 D0:2220 D1:2207 D2:00AE D3:00A9 D4:2122 D5:220F D6:221A D7:22C5 D8:00AC D9:2227
  DA:2228 DB:21D4 DC:21D0 DD:21D1 DE:21D2 DF:21D3 E0:25CA E2:00AE E3:00A9 E4:2122 E5:2211 F2:222B`
  .trim()
  .split(/\s+/)
  .map((entry) => entry.split(":").map((hex) => Number.parseInt(hex, 16)) as [number, number]);

describe("symbolCharacter (#1120)", () => {
  it.each(PUBLISHED)("reads code %i as character %i", (code, character) => {
    const hex = code.toString(16).toUpperCase();
    for (const char of [`F0${hex}`, `f0${hex.toLowerCase()}`, `00${hex}`, hex]) {
      expect(symbolCharacter("Symbol", char), char).toBe(String.fromCodePoint(character));
    }
  });

  it("holds no entry that is not in the list above", () => {
    expect(SYMBOL_FONT.size).toBe(PUBLISHED.length);
  });

  it.each([
    ["a code left out of the table", "Symbol", "F0E6"],
    ["a Wingdings code left out of the table", "Wingdings", "F04A"],
    ["another symbol font", "Wingdings 2", "F052"],
    ["a font that is not named", undefined, "F0B1"],
    ["no code", "Symbol", undefined],
    ["a code that is not one of the font's", "Symbol", "20AC"],
  ])("does not guess %s", (_, font, char) => {
    expect(symbolCharacter(font, char)).toBeNull();
  });
});

/** What each code draws, checked by eye in Microsoft's Wingdings font (wingding.ttf). */
const DRAWN: readonly (readonly [string, string])[] = [
  [" ", "20"],
  ["☐", "6F 70 71 72 A8"],
  ["☒", "78 FD"],
  ["☑", "FE"],
  ["✓", "FC"],
  ["✗", "FB"],
  ["←", "DF E7 EF"],
  ["→", "E0 E8 F0"],
  ["↑", "E1 E9 F1"],
  ["↓", "E2 EA F2"],
  ["↖", "E3 EB F5"],
  ["↗", "E4 EC F6"],
  ["↙", "E5 ED F7"],
  ["↘", "E6 EE F8"],
  ["↔", "F3"],
  ["↕", "F4"],
];

describe("symbolCharacter: Wingdings (#1120)", () => {
  it.each(DRAWN)("reads %s", (character, codes) => {
    for (const code of codes.split(" ")) expect(symbolCharacter("Wingdings", `F0${code}`), code).toBe(character);
  });

  it("holds no entry that is not in the list above", () => {
    expect(WINGDINGS.size).toBe(DRAWN.flatMap(([, codes]) => codes.split(" ")).length);
  });
});
