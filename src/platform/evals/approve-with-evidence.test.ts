import { describe, expect, it } from "vitest";

import { createTenantContext } from "@/contracts/tenant-context";
import { SAFE_TENANT_RPC_MESSAGE, type FetchImpl } from "@/platform/tenancy/tenant-rpc";

import {
  APPROVE_WITH_EVIDENCE_MESSAGE,
  approveEvalCaseWithEvidence,
  EVIDENCE_PROBLEM_MESSAGE,
  evidenceProblem,
  type EvidenceQuote,
} from "./approve-with-evidence";

const ORG = "11111111-1111-4111-8111-111111111111";
const TOKEN =
  "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIwMDAwMDAwMC0wMDAwLTQwMDAtODAwMC0wMDAwMDAwMDAwMDEiLCJleHAiOjE4MDAwMDM2MDB9.c2ln";
// Synthetic publishable key for tests only (#366 ruling, FAQ-0027): not JWT-shaped, not a real key.
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";
const VERSION = "71000000-0000-4000-8000-000000000001";
const CHUNK = "81000000-0000-4000-8000-000000000001";

const CTX = createTenantContext({
  organisationId: ORG,
  host: "company1.terraoi.test",
  userId: "00000000-0000-4000-8000-0000000000a2",
  membershipId: "55555555-5555-4555-8555-555555555555",
  membershipStatus: "active",
  roles: ["member"],
  permittedServiceKeys: [],
  permittedProjectIds: [],
  policyRevision: 1,
  resolvedAt: "2026-11-11T00:00:00.000Z",
});

/** `sent` holds the approvals and `read` the passage reads, which get `passages` unless told otherwise. */
function transport(status: number, body: unknown, reading?: { status: number; body: unknown }) {
  const sent: { url: string; body: Record<string, unknown> }[] = [];
  const read: Record<string, unknown>[] = [];
  const fetchImpl: FetchImpl = async (input, init) => {
    const args = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>;
    if (input.endsWith("/rpc/read_eval_source_chunks_v1")) {
      read.push(args);
      return new Response(JSON.stringify(reading?.body ?? [chunkRow(args.p_chunk_id)]), {
        status: reading?.status ?? 200,
        headers: { "content-type": "application/json" },
      });
    }
    sent.push({ url: input, body: args });
    return new Response(status === 204 ? null : JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { sent, read, deps: { postgrestBaseUrl: "http://127.0.0.1:1", publishableKey: PUBLISHABLE_KEY, fetchImpl } };
}
const CASE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CASE = { id: CASE_ID, question: "What must be checked before a training flight?", payload: {} };
const PASSAGE =
  "Synthetic manual: before any training flight, confirm the compass calibration is current and record the battery pack serial numbers.";
const COPIED = "Before any training flight, confirm the compass calibration is current and record it.";
const OTHER_CHUNK = "81000000-0000-4000-8000-000000000003";
const OTHER_PASSAGE = "Synthetic manual, second passage:  exactly as picked \u{1F6E1}\n in the shed.";
const chunkRow = (chunkId: unknown) => ({
  o_file_name: null,
  o_version_number: 1,
  o_chunk_id: chunkId,
  o_chunk_index: 0,
  o_locator: {},
  o_body_text: chunkId === OTHER_CHUNK ? OTHER_PASSAGE : PASSAGE,
  o_next_index: null,
  o_data_class: "public",
});
const quote = (overrides: Record<string, unknown> = {}) =>
  ({ sourceVersionId: VERSION, chunkId: CHUNK, quotedText: "compass calibration is current", ...overrides }) as EvidenceQuote;

describe("approveEvalCaseWithEvidence", () => {
  it.each([
    ["204", 204, null],
    ["JSON null", 200, null],
  ])("succeeds on %s, sending only the case and the quotes", async (_what, status, body) => {
    const { sent, deps } = transport(status, body);
    const quotedText = "  exactly as picked \u{1F6E1}\n";
    expect(await approveEvalCaseWithEvidence(CTX, TOKEN, { evalCase: CASE, revision: 3, evidence: [quote({ chunkId: OTHER_CHUNK, quotedText })] }, deps)).toEqual({
      ok: true,
    });
    expect(sent[0]?.url).toMatch(/\/rpc\/approve_eval_case_with_evidence_v2$/);
    expect(sent[0]?.body).toEqual({
      p_organisation_id: ORG,
      p_case_id: CASE_ID,
      p_revision: 3,
      p_evidence: [{ sourceVersionId: VERSION, chunkId: OTHER_CHUNK, quotedText }],
    });
  });

  it.each([
    ["no quote", []],
    ["eleven quotes", Array.from({ length: 11 }, () => quote())],
    ["a forged span", [quote({ span: { startChar: 0, endChar: 4 } })]],
    ["a forged data class", [quote({ dataClass: "public" })]],
    ["a chunk id that is not one", [quote({ chunkId: "c1" })]],
    ["an empty quote", [quote({ quotedText: "" })]],
    ["white space only", [quote({ quotedText: " \n\u00A0\u200B\u3000" })]],
    ["4,001 characters", [quote({ quotedText: "a".repeat(4001) })]],
    ["2,001 emoji, which are 4,002 units", [quote({ quotedText: "\u{1F6E1}".repeat(2001) })]],
    ["half a surrogate pair", [quote({ quotedText: "a\uD83D" })]],
    ["a null character", [quote({ quotedText: "a\0b" })]],
  ])("refuses %s without sending it", async (_what, evidence) => {
    const { sent, read, deps } = transport(204, null);
    expect(await approveEvalCaseWithEvidence(CTX, TOKEN, { evalCase: CASE, revision: 3, evidence }, deps)).toEqual({
      ok: false,
      reason: "evidence_invalid",
      employeeMessage: APPROVE_WITH_EVIDENCE_MESSAGE.evidence_invalid,
    });
    expect([...sent, ...read]).toHaveLength(0);
  });

  it.each([
    ["42501", 403, "not_permitted"],
    ["23514", 400, "source_revoked"],
    ["22023", 400, "not_accepted"],
  ] as const)("gives SQLSTATE %s its own reason, and none of the server's words", async (code, status, reason) => {
    const { deps } = transport(status, { code, message: "internal detail" });
    expect(await approveEvalCaseWithEvidence(CTX, TOKEN, { evalCase: CASE, revision: 3, evidence: [quote()] }, deps)).toEqual({
      ok: false,
      reason,
      employeeMessage: APPROVE_WITH_EVIDENCE_MESSAGE[reason],
    });
  });

  it.each([
    ["28000", 403, "tenancy"],
    ["40P01", 500, "backend_failure"],
    ["23503", 409, "backend_failure"],
  ] as const)("keeps the shared message for SQLSTATE %s", async (code, status, reason) => {
    const { deps } = transport(status, { code, message: "internal detail" });
    expect(await approveEvalCaseWithEvidence(CTX, TOKEN, { evalCase: CASE, revision: 3, evidence: [quote()] }, deps)).toEqual({
      ok: false,
      reason,
      employeeMessage: SAFE_TENANT_RPC_MESSAGE[reason],
    });
  });

  it("answers an id that is not one like an unknown case, and invents no success", async () => {
    const { sent, deps } = transport(200, { approved: true });
    expect(await approveEvalCaseWithEvidence(CTX, TOKEN, { evalCase: { ...CASE, id: "nope" }, revision: 3, evidence: [quote()] }, deps)).toMatchObject({
      reason: "not_permitted",
    });
    expect(sent).toHaveLength(0);
    expect(await approveEvalCaseWithEvidence(CTX, TOKEN, { evalCase: CASE, revision: 3, evidence: [quote()] }, deps)).toMatchObject({
      ok: false,
      reason: "backend_failure",
    });
  });

  it("reads each quoted passage itself, by its own version and chunk", async () => {
    const { read, deps } = transport(204, null);
    const evidence = [quote(), quote({ chunkId: OTHER_CHUNK, quotedText: "exactly as picked" })];
    expect(await approveEvalCaseWithEvidence(CTX, TOKEN, { evalCase: CASE, revision: 3, evidence }, deps)).toEqual({ ok: true });
    expect(read.map((args) => [args.p_organisation_id, args.p_source_version_id, args.p_chunk_id, args.p_limit])).toEqual([
      [ORG, VERSION, CHUNK, 1],
      [ORG, VERSION, OTHER_CHUNK, 1],
    ]);
  });

  it.each([
    ["the case repeats a passage", { ...CASE, question: COPIED }, quote(), undefined, "text_copied", null],
    ["a quote is not in its passage", CASE, quote({ quotedText: "Compass" }), undefined, "quote_not_found", 0],
    ["a passage is withheld", CASE, quote(), { status: 200, body: [] }, "passage_unavailable", 0],
  ] as const)("does not approve when %s", async (_what, evalCase, bad, reading, reason, quoteIndex) => {
    const { sent, deps } = transport(204, null, reading);
    expect(await approveEvalCaseWithEvidence(CTX, TOKEN, { evalCase, revision: 3, evidence: [bad] }, deps)).toEqual({
      ok: false,
      reason,
      quoteIndex,
      employeeMessage: EVIDENCE_PROBLEM_MESSAGE[reason],
    });
    expect(sent).toHaveLength(0);
  });

  it("does not approve when a passage cannot be read", async () => {
    const { sent, deps } = transport(204, null, { status: 500, body: { code: "XX000", message: "internal detail" } });
    expect(await approveEvalCaseWithEvidence(CTX, TOKEN, { evalCase: CASE, revision: 3, evidence: [quote()] }, deps)).toEqual({
      ok: false,
      reason: "backend_failure",
      employeeMessage: SAFE_TENANT_RPC_MESSAGE.backend_failure,
    });
    expect(sent).toHaveLength(0);
  });
});

describe("evidenceProblem", () => {
  const passages = [{ sourceVersionId: VERSION, chunkId: CHUNK, text: PASSAGE }];
  const evalCase = { question: "What must be checked before a training flight?", payload: {} };
  const copied = COPIED;

  it("finds nothing wrong with an exact quote and a case in its own words", () => {
    expect(evidenceProblem(evalCase, [quote(), quote({ chunkId: CHUNK.toUpperCase() })], passages)).toBeNull();
  });

  it.each([
    ["passage_unavailable", quote({ chunkId: "81000000-0000-4000-8000-000000000002" })],
    ["passage_unavailable", quote({ sourceVersionId: "71000000-0000-4000-8000-000000000002" })],
    ["quote_not_found", quote({ quotedText: "Compass calibration is current" })],
  ] as const)("reports %s with the quote at fault", (reason, bad) => {
    expect(evidenceProblem(evalCase, [quote(), bad], passages)).toEqual({
      reason,
      quoteIndex: 1,
      employeeMessage: EVIDENCE_PROBLEM_MESSAGE[reason],
    });
  });

  it.each([
    ["question", { question: copied, payload: {} }],
    ["an answer point", { ...evalCase, payload: { expectedAnswerPoints: ["Short.", copied] } }],
    ["a forbidden claim", { ...evalCase, payload: { forbiddenClaims: [copied] } }],
    ["the source note", { ...evalCase, payload: { expectedSource: copied } }],
  ])("reports a passage copied into %s", (_where, theCase) => {
    expect(evidenceProblem(theCase, [quote()], passages)).toMatchObject({ reason: "text_copied", quoteIndex: null });
  });

  it("checks every quoted passage for copied text, not only the last", () => {
    const both = [...passages, { sourceVersionId: VERSION, chunkId: OTHER_CHUNK, text: OTHER_PASSAGE }];
    const other = quote({ chunkId: OTHER_CHUNK, quotedText: "exactly as picked" });
    const theCase = { question: copied, payload: {} };
    expect(evidenceProblem(theCase, [quote(), other], both)).toMatchObject({ reason: "text_copied" });
    expect(evidenceProblem(theCase, [other, quote()], both)).toMatchObject({ reason: "text_copied" });
  });
});
