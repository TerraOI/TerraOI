import { describe, expect, it } from "vitest";

import { SHARED_WORD_LIMIT, sharesPassageText } from "./shared-text";

const PASSAGE =
  "Synthetic manual. Before any training flight, confirm the compass calibration is current and record the battery pack serial numbers.";
const TWELVE = "before any training flight, confirm the compass calibration is current and record";
const ELEVEN = "before any training flight, confirm the compass calibration is current and";

describe("sharesPassageText", () => {
  it("draws the line at twelve words in a row", () => {
    expect(SHARED_WORD_LIMIT).toBe(12);
    expect(sharesPassageText([`Must say: ${TWELVE} it.`], [PASSAGE])).toBe(true);
    expect(sharesPassageText([`Must say: ${ELEVEN} write it down.`], [PASSAGE])).toBe(false);
  });

  it.each([
    ["case and punctuation", TWELVE.toUpperCase().replace(",", " -")],
    ["line breaks", TWELVE.replaceAll(" ", "\n  ")],
    ["a soft hyphen and a zero-width space", TWELVE.replace("training", "train\u00ADing").replace("compass", "com\u200Bpass")],
    ["full-width letters", TWELVE.replace("any", "\uFF41\uFF4E\uFF59")],
  ])("is not misled by %s", (_what, text) => {
    expect(sharesPassageText([text], [PASSAGE])).toBe(true);
  });

  it("treats typographic and plain apostrophes, and hyphens and spaces, alike", () => {
    const passage = "The pilot\u2019s pre-flight note is a record of the check, not a permit to fly.";
    expect(sharesPassageText(["the pilot's pre flight note is a record of the check, not"], [passage])).toBe(true);
  });

  it("does not join a run across two texts, or across two passages", () => {
    const [first, second] = [TWELVE.split(" ").slice(0, 6).join(" "), TWELVE.split(" ").slice(6).join(" ")];
    expect(sharesPassageText([first, second], [PASSAGE])).toBe(false);
    expect(sharesPassageText([TWELVE], [first, second])).toBe(false);
  });

  it("checks every text against every passage", () => {
    expect(sharesPassageText(["Short.", TWELVE], ["Another passage.", PASSAGE])).toBe(true);
  });

  it("finds nothing in short or empty text", () => {
    expect(sharesPassageText([], [PASSAGE])).toBe(false);
    expect(sharesPassageText([""], [""])).toBe(false);
    expect(sharesPassageText(["compass calibration"], ["compass calibration"])).toBe(false);
  });
});
