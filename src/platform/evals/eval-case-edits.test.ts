import { describe, expect, it } from "vitest";

import { MAX_ENTRY_CHARS, MAX_QUESTION_CHARS } from "@/components/evals/edit-limits";
import { EvalCase } from "@/contracts/eval-case";

import { EvalCaseEdits } from "./eval-case-edits";

const ok = (edits: unknown) => EvalCaseEdits.safeParse(edits).success;

describe("EvalCaseEdits (#674)", () => {
  it("takes each of the eight fields alone, and null to take the refusal key away", () => {
    for (const edits of [
      { question: "Synthetic?" },
      { expectedAnswerPoints: ["One."] },
      { forbiddenClaims: [] },
      { expectedClaimTypes: ["source_fact"] },
      { caseType: "must_refuse" },
      { expectedAnswerStatus: "refused" },
      { expectedRefusalKey: null },
      { citationRequired: false },
    ]) {
      expect(ok(edits)).toBe(true);
    }
  });

  it("refuses every other field of a case, and an edit of nothing", () => {
    const editable = Object.keys(EvalCaseEdits.shape);
    const others = Object.keys(EvalCase.shape).filter((key) => !editable.includes(key));
    expect(editable).toHaveLength(8);
    expect(others).toContain("dataClass");
    for (const key of others) expect(ok({ question: "Synthetic?", [key]: "x" })).toBe(false);
    expect(ok({})).toBe(false);
  });

  it("holds texts to the limits of the format and the form, counted in UTF-16 units", () => {
    const pair = "\u{1F6E9}";
    expect(ok({ question: pair.repeat(MAX_QUESTION_CHARS / 2) })).toBe(true);
    expect(ok({ question: `${pair.repeat(MAX_QUESTION_CHARS / 2)}x` })).toBe(false);
    expect(ok({ forbiddenClaims: ["x".repeat(MAX_ENTRY_CHARS)] })).toBe(true);
    expect(ok({ forbiddenClaims: ["x".repeat(MAX_ENTRY_CHARS + 1)] })).toBe(false);
  });

  it.each([
    ["a blank question", { question: " \u200b" }],
    ["a blank answer point", { expectedAnswerPoints: ["One.", " "] }],
    ["no answer points", { expectedAnswerPoints: [] }],
    ["no claim types", { expectedClaimTypes: [] }],
    ["a text the database cannot hold", { question: "a\0b" }],
    ["half a character", { question: "a\ud83d" }],
  ])("refuses %s", (_what, edits) => {
    expect(ok(edits)).toBe(false);
  });
});
