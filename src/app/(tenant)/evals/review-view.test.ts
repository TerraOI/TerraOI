import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { EvalCase } from "@/contracts/eval-case";
import { contextFor } from "@/platform/chat/chat-fixtures";
import { getEvalCaseReview } from "@/platform/evals/eval-case-review";

import { CASE_ID, EVIDENCE, detailRow } from "./review-fixtures";
import { approvalBlock } from "./review-view";

/** The case as the real client parses it from a database row. */
async function read(overrides: Record<string, unknown>) {
  const outcome = await getEvalCaseReview(contextFor(), "synthetic-access-token", CASE_ID, {
    postgrestBaseUrl: "http://127.0.0.1:1",
    publishableKey: "synthetic-publishable-key",
    fetchImpl: async () => new Response(JSON.stringify([detailRow(overrides)])),
  });
  if (!outcome.ok || outcome.case === null) throw new Error("the row was not readable");
  return outcome.case;
}

const base = detailRow().payload;
const without = (key: keyof typeof base) => Object.fromEntries(Object.entries(base).filter(([name]) => name !== key));

describe("approvalBlock asks the EvalCase contract about the approved form", () => {
  it("accepts a valid case, with or without a quote on its evidence", async () => {
    expect(approvalBlock(await read({}))).toBeNull();
    const quoted = await read({ payload: { ...base, expectedEvidence: [{ ...EVIDENCE, quotedText: "Synthetic" }] } });
    expect(approvalBlock(quoted)).toBeNull();
    expect(quoted.payload.expectedEvidence?.[0]?.quotedText).toBe("Synthetic"); // still there to show
  });

  it("lets the columns win over the payload, as the export does", async () => {
    const stale = { caseId: "x".repeat(64), question: "Stale", dataClass: "public", status: "drafted", approvedBy: null, approvedAt: null };
    expect(approvalBlock(await read({ payload: { ...base, ...stale } }))).toBeNull();
    // The column is too long for the contract although the payload's own value is fine.
    const long = await read({ case_key: "K".repeat(65), payload: { ...base, caseId: "UAV-E012" } });
    expect(approvalBlock(long)?.message).toContain("case key");
  });

  it.each<[string, Record<string, unknown>, string[]]>([
    ["a refusal without a refusal key", { ...base, expectedAnswerStatus: "refused", citationRequired: false }, ["expected refusal"]],
    ["an answer with a refusal key", { ...base, expectedRefusalKey: "no_evidence" }, ["expected refusal"]],
    ["no word on citations", without("citationRequired"), ["whether a citation is required"]],
    ["repeated claim types", { ...base, expectedClaimTypes: ["source_fact", "source_fact"] }, ["expected claim types"]],
    ["no case type or expected status", { ...without("expectedAnswerStatus"), caseType: undefined }, ["case type", "expected answer status"]],
    ["a pilot's keys on another case", { ...base, rating: "incorrect" }, ["pilot rating"]],
  ])("refuses %s and names the fields in plain words", async (_label, payload, named) => {
    const block = approvalBlock(await read({ payload }));
    expect(block?.code).toBe("invalid_when_approved");
    for (const words of named) expect(block?.message).toContain(words);
    // EvalCase stops before its cross-field rules when a field is malformed, so the list may be partial.
    expect(block?.message).toContain("at least");
    expect(block?.message).not.toMatch(/expected[A-Z]|citationRequired|ADR|invalid_|evidence is attached/);
  });

  it("tells a refusal that asks for a citation that the flag is wrong, not that evidence is missing", async () => {
    const payload = { ...base, expectedAnswerStatus: "refused", expectedRefusalKey: "no_evidence", citationRequired: true };
    for (const expectedEvidence of [[], [EVIDENCE]]) {
      const block = approvalBlock(await read({ payload: { ...payload, expectedEvidence } }));
      expect(block?.code).toBe("citation_flag_wrong");
      expect(block?.message).not.toMatch(/evidence/i);
    }
  });
});

describe("the committed drafts, as approvable cases", () => {
  it("can approve every draft that needs no citation, and no other", async () => {
    const root = join(process.cwd(), "evals");
    let checked = 0;
    const wrong: string[] = [];
    for (const expert of ["uav-expert", "gpr-expert"]) {
      for (const file of readdirSync(join(root, expert, "drafts")).filter((name) => name.endsWith(".json"))) {
        const draft = EvalCase.parse(JSON.parse(readFileSync(join(root, expert, "drafts", file), "utf8")));
        // The columns `create_eval_case_draft_v1` takes from the file; the payload is the file itself.
        // The SYNTH- fixtures name no version id. Whether a reviewer may read the row is ADR-0016's rule.
        const row = await read({
          case_key: draft.caseId,
          expert_key: draft.expertKey,
          origin: draft.origin,
          case_type: draft.caseType,
          question: draft.question,
          data_class: draft.dataClass,
          payload: draft,
          expected_source_version_ids: [],
          source_state: "none",
        });
        // Drafts carry no evidence, so each file's own flag says whether its approved form is valid.
        const code = approvalBlock(row)?.code ?? null;
        if (code !== (draft.citationRequired ? "evidence_missing" : null)) wrong.push(`${file}: ${code}`);
        checked += 1;
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(0);
  });
});
