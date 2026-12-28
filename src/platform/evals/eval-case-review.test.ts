import { describe, expect, it } from "vitest";

import { createTenantContext } from "@/contracts/tenant-context";

import { SAFE_TENANT_RPC_MESSAGE, type FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { getEvalCaseReview, listEvalCasesForReview, UNRECOGNISED_PAYLOAD_MESSAGE } from "./eval-case-review";

const ORG = "11111111-1111-4111-8111-111111111111";
const TOKEN =
  "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIwMDAwMDAwMC0wMDAwLTQwMDAtODAwMC0wMDAwMDAwMDAwMDEiLCJleHAiOjE4MDAwMDM2MDB9.c2ln";
// Synthetic publishable key for tests only (#366 ruling, FAQ-0027): not JWT-shaped, not a real key.
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";
const CASE_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_CASE_ID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const VERSION_ID = "71000000-0000-4000-8000-000000000002";
const REVIEWER = "00000000-0000-4000-8000-0000000000a2";
const AUTHOR = "00000000-0000-4000-8000-0000000000a4";

const CTX = createTenantContext({
  organisationId: ORG,
  host: "company1.terraoi.test",
  userId: REVIEWER,
  membershipId: "55555555-5555-4555-8555-555555555555",
  membershipStatus: "active",
  roles: ["member"],
  permittedServiceKeys: [],
  permittedProjectIds: [],
  policyRevision: 1,
  resolvedAt: "2026-11-11T00:00:00.000Z",
});

const SOURCE_TEXT = `SYNTH-UAV-0002 page:1 sourceVersionId:${VERSION_ID}`;

const LIST_ROW = {
  id: CASE_ID,
  case_key: "UAV-E012",
  expert_key: "uav-expert",
  status: "drafted",
  origin: "agent_drafted",
  case_type: "answerable",
  question: "Synthetic: how many passes were flown over grid four?",
  data_class: "client_confidential",
  approved_by: null,
  approved_at: null,
  created_by: AUTHOR,
  source_state: "current",
};

const DETAIL_ROW = {
  ...LIST_ROW,
  payload: {
    expectedAnswerPoints: ["Two passes."],
    expectedClaimTypes: ["source_fact"],
    expectedAnswerStatus: "answered",
    expectedSource: SOURCE_TEXT,
    expectedEvidence: [],
  },
  expected_source_version_ids: [VERSION_ID],
  revision: 3,
  last_review_decision: "reject",
  last_review_edits: { reason: "Synthetic: name the section." },
  last_reviewer_id: REVIEWER,
  last_reviewed_at: "2026-12-01T10:00:00.123456+00:00",
};

/** A complete entry: adding one key to it is the only fault. */
const EVIDENCE = {
  kind: "chunk",
  sourceVersionId: VERSION_ID,
  chunkId: "81000000-0000-4000-8000-000000000004",
  span: { startChar: 0, endChar: 9 },
};

const NEVER_REVIEWED = {
  last_review_decision: null,
  last_review_edits: null,
  last_reviewer_id: null,
  last_reviewed_at: null,
};

function transport(body: unknown, status = 200) {
  const sent: { url: string; body: Record<string, unknown>; apikey: string | undefined }[] = [];
  const fetchImpl: FetchImpl = async (input, init) => {
    sent.push({
      url: input,
      body: JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<string, unknown>,
      apikey: (init?.headers as Record<string, string> | undefined)?.apikey,
    });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { sent, deps: { postgrestBaseUrl: "http://127.0.0.1:1", publishableKey: PUBLISHABLE_KEY, fetchImpl } };
}

const BACKEND_FAILURE = {
  ok: false,
  reason: "backend_failure",
  employeeMessage: SAFE_TENANT_RPC_MESSAGE.backend_failure,
};

describe("getEvalCaseReview", () => {
  it("returns the reviewed payload, the named source versions and the latest review", async () => {
    const { sent, deps } = transport([DETAIL_ROW]);

    const outcome = await getEvalCaseReview(CTX, TOKEN, CASE_ID, deps);

    expect(outcome).toEqual({
      ok: true,
      case: {
        id: CASE_ID,
        caseKey: "UAV-E012",
        expertKey: "uav-expert",
        status: "drafted",
        origin: "agent_drafted",
        caseType: "answerable",
        question: LIST_ROW.question,
        dataClass: "client_confidential",
        approvedBy: null,
        approvedAt: null,
        createdBy: AUTHOR,
        sourceState: "current",
        payload: DETAIL_ROW.payload,
        expectedSourceVersionIds: [VERSION_ID],
        revision: 3,
        latestReview: {
          decision: "reject",
          edits: { reason: "Synthetic: name the section." },
          reviewerId: REVIEWER,
          reviewedAt: "2026-12-01T10:00:00.123456+00:00",
        },
      },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toMatch(/\/rpc\/get_eval_case_review_v2$/);
    expect(sent[0]?.apikey).toBe(PUBLISHABLE_KEY);
    // The tenant comes from the context; nothing else is sent.
    expect(sent[0]?.body).toEqual({ p_organisation_id: ORG, p_case_id: CASE_ID });
  });

  it.each(["none", "revoked", "superseded", "evidence_outdated"])("says when the case's source state is %s", async (state) => {
    const { deps } = transport([{ ...DETAIL_ROW, source_state: state }]);
    const outcome = await getEvalCaseReview(CTX, TOKEN, CASE_ID, deps);
    expect(outcome.ok && outcome.case?.sourceState).toBe(state);
  });

  it("reads a case nobody has reviewed as latestReview: null", async () => {
    const { deps } = transport([{ ...DETAIL_ROW, ...NEVER_REVIEWED }]);
    const outcome = await getEvalCaseReview(CTX, TOKEN, CASE_ID, deps);
    expect(outcome.ok && outcome.case?.latestReview).toBeNull();
  });

  it("accepts a pilot draft's payload (rating and correction, no expected source)", async () => {
    const { deps } = transport([
      {
        ...DETAIL_ROW,
        ...NEVER_REVIEWED,
        origin: "pilot",
        payload: { rating: "suggest_correction", correction: "Synthetic correction." },
        expected_source_version_ids: [],
      },
    ]);
    const outcome = await getEvalCaseReview(CTX, TOKEN, CASE_ID, deps);
    expect(outcome.ok && outcome.case?.payload).toEqual({
      rating: "suggest_correction",
      correction: "Synthetic correction.",
    });
  });

  it("accepts the id in upper case, as a link may carry it: the row comes back in lower case", async () => {
    const { deps } = transport([DETAIL_ROW]);
    const outcome = await getEvalCaseReview(CTX, TOKEN, CASE_ID.toUpperCase(), deps);
    expect(outcome.ok && outcome.case?.id).toBe(CASE_ID);
  });

  it("answers null for no row, the one answer for absent and withheld cases", async () => {
    const { deps } = transport([]);
    expect(await getEvalCaseReview(CTX, TOKEN, CASE_ID, deps)).toEqual({ ok: true, case: null });
  });

  it("answers null for an id that is not a uuid, without a request", async () => {
    const { sent, deps } = transport([DETAIL_ROW]);
    expect(await getEvalCaseReview(CTX, TOKEN, "UAV-E012", deps)).toEqual({ ok: true, case: null });
    expect(sent).toHaveLength(0);
  });

  it.each<[string, unknown]>([
    ["a body that is not an array", DETAIL_ROW],
    ["two rows for one id", [DETAIL_ROW, DETAIL_ROW]],
    ["another case's row", [{ ...DETAIL_ROW, id: OTHER_CASE_ID }]],
    ["an unknown column", [{ ...DETAIL_ROW, organisation_id: ORG }]],
    ["a missing payload", [{ ...DETAIL_ROW, payload: undefined }]],
    ["an unknown case type", [{ ...DETAIL_ROW, case_type: "trivia" }]],
    ["an unknown data class", [{ ...DETAIL_ROW, data_class: "secret" }]],
    ["an unknown source state", [{ ...DETAIL_ROW, source_state: "archived" }]],
    ["a missing source state", [{ ...DETAIL_ROW, source_state: undefined }]],
    ["a half-present review", [{ ...DETAIL_ROW, last_reviewer_id: null }]],
  ])("fails closed on %s", async (_name, body) => {
    const { deps } = transport(body);
    expect(await getEvalCaseReview(CTX, TOKEN, CASE_ID, deps)).toEqual(BACKEND_FAILURE);
  });

  it("accepts bound evidence with the quote the format contract requires (§3), and without it", async () => {
    const payload = { expectedEvidence: [{ ...EVIDENCE, quotedText: "Synthetic" }, EVIDENCE] };
    const { deps } = transport([{ ...DETAIL_ROW, payload }]);
    const outcome = await getEvalCaseReview(CTX, TOKEN, CASE_ID, deps);
    expect(outcome.ok && outcome.case?.payload).toEqual(payload);
  });

  it.each<[string, Record<string, unknown>]>([
    ["an unknown key the reviewer would not be shown", { hiddenNote: "synthetic-stored-text" }],
    ["answer points that are not a list", { expectedAnswerPoints: "synthetic-stored-text" }],
    ["an unknown key inside an evidence entry", { expectedEvidence: [{ ...EVIDENCE, note: "synthetic-stored-text" }] }],
  ])("reports a stored payload with %s as payload_unrecognised, not an outage", async (_name, payload) => {
    const { deps } = transport([{ ...DETAIL_ROW, payload }]);
    const outcome = await getEvalCaseReview(CTX, TOKEN, CASE_ID, deps);
    // Exactly these keys: no content, question or parse detail comes back.
    expect(outcome).toEqual({
      ok: false,
      reason: "payload_unrecognised",
      employeeMessage: UNRECOGNISED_PAYLOAD_MESSAGE,
    });
  });

  it("maps a scope refusal to the safe tenancy message and repeats nothing from the database", async () => {
    const { deps } = transport({ code: "28000", message: "not an active member of this organization" }, 403);
    const outcome = await getEvalCaseReview(CTX, TOKEN, CASE_ID, deps);
    expect(outcome).toEqual({
      ok: false,
      reason: "tenancy",
      employeeMessage: SAFE_TENANT_RPC_MESSAGE.tenancy,
    });
  });
});

describe("listEvalCasesForReview", () => {
  it("returns every column a review queue shows and forwards the status", async () => {
    const { sent, deps } = transport([LIST_ROW]);

    const outcome = await listEvalCasesForReview(CTX, TOKEN, "drafted", deps);

    expect(outcome).toEqual({
      ok: true,
      cases: [
        {
          id: CASE_ID,
          caseKey: "UAV-E012",
          expertKey: "uav-expert",
          status: "drafted",
          origin: "agent_drafted",
          caseType: "answerable",
          question: LIST_ROW.question,
          dataClass: "client_confidential",
          approvedBy: null,
          approvedAt: null,
          createdBy: AUTHOR,
          sourceState: "current",
        },
      ],
    });
    expect(sent[0]?.url).toMatch(/\/rpc\/list_eval_cases_v1$/);
    expect(sent[0]?.body).toEqual({ p_organisation_id: ORG, p_status: "drafted" });
  });

  it("fails closed when any row is malformed, rather than dropping it", async () => {
    const { deps } = transport([LIST_ROW, { ...LIST_ROW, question: null }]);
    expect(await listEvalCasesForReview(CTX, TOKEN, null, deps)).toEqual(BACKEND_FAILURE);
  });

  it("fails closed when a row carries a column it does not know", async () => {
    const { deps } = transport([{ ...LIST_ROW, organisation_id: ORG }]);
    expect(await listEvalCasesForReview(CTX, TOKEN, null, deps)).toEqual(BACKEND_FAILURE);
  });

  it("maps a permission refusal to the safe tenancy message", async () => {
    const { deps } = transport({ code: "42501", message: "permission denied" }, 403);
    const outcome = await listEvalCasesForReview(CTX, TOKEN, null, deps);
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toBe("tenancy");
  });
});
