import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { EvalCase } from "@/contracts/eval-case";
import { contextFor } from "@/platform/chat/chat-fixtures";
import { getEvalCaseReview } from "@/platform/evals/eval-case-review";

import { CASE_ID, EVIDENCE, NO_CITATION, REVIEWER, detailRow } from "./review-fixtures";
import { approvalBlock, evidenceBlock } from "./review-view";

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
  it("accepts a valid case that needs no evidence", async () => {
    expect(approvalBlock(await read(NO_CITATION))).toBeNull();
  });

  it("asks for evidence again when a case already holds some, with or without a quote, because SQL does (ADR-0018)", async () => {
    expect(approvalBlock(await read({}))?.code).toBe("evidence_missing");
    expect(approvalBlock(await read({ payload: { ...base, citationRequired: false } }))?.code).toBe("evidence_missing");
    const quoted = await read({ payload: { ...base, expectedEvidence: [{ ...EVIDENCE, quotedText: "Synthetic" }] } });
    expect(approvalBlock(quoted)?.code).toBe("evidence_missing");
    expect(evidenceBlock(quoted, REVIEWER)).toBeNull();
    expect(quoted.payload.expectedEvidence?.[0]?.quotedText).toBe("Synthetic"); // still there to show
  });

  it.each<[string, Record<string, unknown>]>([
    ["holds evidence", { ...base, expectedAnswerStatus: "refused", expectedRefusalKey: "no_evidence", citationRequired: false }],
    ["requires a citation", { ...base, caseType: "out_of_scope", expectedEvidence: [] }],
  ])("refuses a case that expects no answer from a document but %s, because SQL refuses it either way", async (_what, payload) => {
    const stored = await read({ payload, case_type: payload.caseType });
    expect(approvalBlock(stored)?.code).toBe("takes_no_evidence");
    expect(evidenceBlock(stored, REVIEWER)?.code).toBe("takes_no_evidence");
  });

  it("lets the columns win over the payload, as the export does", async () => {
    const stale = { caseId: "x".repeat(64), question: "Stale", dataClass: "public", status: "drafted", approvedBy: null, approvedAt: null };
    expect(approvalBlock(await read({ payload: { ...NO_CITATION.payload, ...stale } }))).toBeNull();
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

describe("evidenceBlock", () => {
  it.each<[string, Record<string, unknown>]>([
    ["needs a citation and has none", { payload: { ...base, expectedEvidence: [] } }],
    ["needs no citation", NO_CITATION],
    ["has a source that was replaced", { source_state: "superseded" }],
    ["has evidence that does not hold now", { source_state: "evidence_outdated" }],
    // The approval writes the evidence and the project scope itself.
    ["does not say its project scope", { payload: { ...without("projectScope"), expectedEvidence: [] } }],
  ])("lets evidence be chosen for a case that %s", async (_what, overrides) => {
    expect(evidenceBlock(await read(overrides), REVIEWER)).toBeNull();
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["a revoked source", { source_state: "revoked" }, "source_not_current"],
    ["a pilot case", { origin: "pilot", payload: { rating: "incorrect" } }, "takes_no_evidence"],
    ["a refusal", { payload: { ...base, expectedAnswerStatus: "refused", expectedRefusalKey: "no_evidence", citationRequired: false } }, "takes_no_evidence"],
    ["no answer points", { payload: { ...base, expectedAnswerPoints: undefined } }, "answer_points_missing"],
    ["no expected source", { payload: { ...base, expectedSource: undefined }, expected_source_version_ids: [] }, "source_missing"],
    ["no word on citations", { payload: without("citationRequired") }, "invalid_when_approved"],
  ])("refuses %s before a reviewer spends time on it", async (_what, overrides, code) => {
    const block = evidenceBlock(await read(overrides), REVIEWER);
    expect(block?.code).toBe(code);
    expect(block?.message).not.toMatch(/attached evidence|project scope/);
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
        // Every draft that asks for an answer from a document can be approved with evidence.
        const refusal = draft.expectedAnswerStatus === "refused" || draft.expectedAnswerStatus === "unavailable";
        const takesNone = refusal || draft.caseType === "must_refuse" || draft.caseType === "out_of_scope";
        const evidence = evidenceBlock(row, REVIEWER)?.code ?? null;
        if (evidence !== (takesNone ? "takes_no_evidence" : null)) wrong.push(`${file}, with evidence: ${evidence}`);
        checked += 1;
      }
    }
    expect(wrong).toEqual([]);
    expect(checked).toBeGreaterThan(0);
  });
});
