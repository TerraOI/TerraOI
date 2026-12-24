import { describe, expect, it } from "vitest";

import { estimateInputUnits } from "./input-estimate";

/** The estimate the gateway used before #637, for comparing English. */
const charactersOverFour = (text: string) => Math.ceil((text.length / 4) * 1.1);

const ENGLISH = [
  "Before each flight the pilot checks the battery, the propellers and the weather report. ",
  "If the wind is stronger than the limit in the manual, the flight waits until it drops. ",
  "The observer keeps the aircraft in sight and tells the pilot about people or vehicles nearby. ",
  "After landing, the crew records the flight in the log and reports any damage to the site lead.",
].join("");

describe("estimateInputUnits (issue #637 ruling)", () => {
  it.each([
    ["four ASCII letters or spaces are one unit", "abcd EFGH ij".repeat(100), 330],
    ["a Chinese character is one unit", "地".repeat(95), 105],
    ["a digit is one unit", "7".repeat(95), 105],
    ["a symbol is one unit", "|".repeat(95), 105],
    ["a letter outside ASCII is one unit", "é".repeat(95), 105],
    ["a character of two UTF-16 units is one unit", "𠮷".repeat(95), 105],
    ["nothing is still one unit", "", 1],
  ])("%s, plus a tenth", (_rule, text, units) => {
    expect(estimateInputUnits([text])).toBe(units);
  });

  it("rounds once for the whole request, not once for each text", () => {
    expect(estimateInputUnits(Array.from({ length: 40 }, () => "a"))).toBe(estimateInputUnits(["a".repeat(40)]));
  });

  it("raises plain English prose by no more than 10%, and never lowers it", () => {
    const before = charactersOverFour(ENGLISH);
    expect(estimateInputUnits([ENGLISH])).toBeGreaterThanOrEqual(before);
    expect(estimateInputUnits([ENGLISH])).toBeLessThanOrEqual(before * 1.1);
  });
});
