import { afterEach, describe, expect, it, vi } from "vitest";

import { createTenantContext } from "@/contracts/tenant-context";
import { SAFE_TENANT_RPC_MESSAGE, type FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { listEvalMarkingCases, listEvalMarkingRuns, readEvalAnswer } from "./eval-marking";

const ORG = "11111111-1111-4111-8111-111111111111";
const RUN = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const CASE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
// Synthetic: neither the token nor the key is a real credential.
const TOKEN = "synthetic-access-token";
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
  resolvedAt: "2026-12-26T00:00:00.000Z",
});

const ANSWER = {
  status: "refused",
  refusalKey: "no_evidence",
  runId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  expertVersions: ["synthetic-expert@1.0.0"],
  corpusGenerations: [],
  asOf: "2026-12-26T00:00:00.000Z",
  summary: "SYNTHMARK summary.",
  dataClass: "internal",
  claims: [],
  unknowns: [],
  conflicts: [],
  truncation: [],
};
const RUN_ROW = {
  run_id: RUN,
  expert_key: "uav-expert",
  expert_version: "1.0.0",
  finished_at: "2026-12-26T01:00:00+00:00",
  case_count: 40,
  unmarked_count: 3,
};
const UNMARKED = {
  case_id: CASE,
  case_key: "UAV-T001",
  case_type: "answerable",
  question: "Synthetic question?",
  marked_correct: null,
  unsupported_claims: null,
  marked_at: null,
  marked_by_caller: null,
};

function setup(rows: unknown, status = 200) {
  const sent: { url: string; body: unknown; headers: unknown }[] = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    sent.push({ url, body: JSON.parse(String(init?.body)), headers: init?.headers });
    return Response.json(rows, { status });
  };
  return { sent, deps: { postgrestBaseUrl: "http://127.0.0.1:1", publishableKey: "synthetic-publishable-key", fetchImpl } };
}

afterEach(() => vi.restoreAllMocks());

describe("reading an answer", () => {
  const read = (rows: unknown, status?: number) => {
    const { deps, sent } = setup(rows, status);
    return readEvalAnswer(CTX, TOKEN, { runId: RUN, caseId: CASE }, deps).then((outcome) => ({ outcome, sent }));
  };

  it("asks with the tenant from the context and the user's own token", async () => {
    const { outcome, sent } = await read([{ answer: ANSWER, data_class: "internal" }]);
    expect(outcome).toEqual({ ok: true, answer: ANSWER });
    expect(sent).toEqual([
      expect.objectContaining({
        url: expect.stringMatching(/\/rpc\/get_eval_answer_v1$/),
        body: { p_organisation_id: ORG, p_run_id: RUN, p_case_id: CASE },
        headers: expect.objectContaining({ authorization: `Bearer ${TOKEN}` }),
      }),
    ]);
  });

  it("gives one result for an answer that is withheld, expired or was never stored", async () => {
    expect((await read([])).outcome).toEqual({ ok: true, answer: null });
  });

  it.each([
    ["an answer the contract does not know", [{ answer: { ...ANSWER, summary: "", claims: ["SYNTHMARK"] }, data_class: "internal" }], 200],
    ["an error that repeats the answer", { code: "22023", message: "SYNTHMARK", details: "SYNTHMARK" }, 400],
  ])("neither returns nor logs %s", async (_label, rows, status) => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level));
    const { outcome } = await read(rows, status);
    expect(outcome).toEqual({ ok: false, reason: "backend_failure", employeeMessage: SAFE_TENANT_RPC_MESSAGE.backend_failure });
    expect(JSON.stringify(logs.map((spy) => spy.mock.calls))).not.toContain("SYNTHMARK");
  });
});

describe("the lists", () => {
  it("returns the runs with how many cases still need a mark", async () => {
    const { deps, sent } = setup([RUN_ROW]);
    expect(await listEvalMarkingRuns(CTX, TOKEN, deps)).toEqual({
      ok: true,
      runs: [
        { runId: RUN, expertKey: "uav-expert", expertVersion: "1.0.0", finishedAt: RUN_ROW.finished_at, caseCount: 40, unmarkedCount: 3 },
      ],
    });
    expect(sent[0]?.body).toEqual({ p_organisation_id: ORG });
  });

  it("returns the cases, each with its current mark or null", async () => {
    const marked = { ...UNMARKED, case_type: "must_refuse", unsupported_claims: 0, marked_at: RUN_ROW.finished_at, marked_by_caller: true };
    const { deps } = setup([UNMARKED, marked]);
    const read = await listEvalMarkingCases(CTX, TOKEN, RUN, deps);
    expect(read).toMatchObject({
      ok: true,
      cases: [
        { caseId: CASE, caseKey: "UAV-T001", mark: null },
        { mark: { correct: null, unsupportedClaims: 0, markedByCaller: true } },
      ],
    });
  });

  it("asks nothing for an id that is not one", async () => {
    const { deps, sent } = setup([UNMARKED]);
    expect(await listEvalMarkingCases(CTX, TOKEN, "not-an-id", deps)).toEqual({ ok: true, cases: [] });
    expect(sent).toEqual([]);
  });

  it("fails the whole read on a malformed row, so no case is dropped silently", async () => {
    const { deps } = setup([UNMARKED, { ...UNMARKED, unsupported_claims: 1 }]);
    expect(await listEvalMarkingCases(CTX, TOKEN, RUN, deps)).toMatchObject({ ok: false, reason: "backend_failure" });
  });
});
