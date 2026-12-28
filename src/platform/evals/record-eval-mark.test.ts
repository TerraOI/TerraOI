import { describe, expect, it } from "vitest";

import { createTenantContext } from "@/contracts/tenant-context";
import { SAFE_TENANT_RPC_MESSAGE, type FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { recordEvalMark, RUN_NOT_MARKABLE_MESSAGE, type EvalMark } from "./record-eval-mark";

const ORG = "11111111-1111-4111-8111-111111111111";
// Synthetic: neither the token nor the key is a real credential.
const TOKEN = "synthetic-access-token";
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";
const MARK: EvalMark = {
  runId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
  caseId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  correct: true,
  unsupportedClaims: 2,
};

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

async function record(answer: Response, mark: EvalMark = MARK) {
  const sent: { url: string; body: unknown; headers: unknown }[] = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    sent.push({ url, body: JSON.parse(String(init?.body)), headers: init?.headers });
    return answer;
  };
  const outcome = await recordEvalMark(CTX, TOKEN, mark, {
    postgrestBaseUrl: "http://127.0.0.1:1",
    publishableKey: PUBLISHABLE_KEY,
    fetchImpl,
  });
  return { outcome, sent };
}

function refused(code: string): Response {
  return new Response(JSON.stringify({ code, message: "database text" }), { status: 400 });
}

describe("recordEvalMark", () => {
  it("sends the mark with the tenant from the context and the user's own token", async () => {
    const { outcome, sent } = await record(new Response(null, { status: 204 }));

    expect(outcome).toEqual({ ok: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toMatch(/\/rpc\/record_eval_mark_v1$/);
    expect(sent[0]?.headers).toMatchObject({ apikey: PUBLISHABLE_KEY, authorization: `Bearer ${TOKEN}` });
    expect(sent[0]?.body).toEqual({
      p_organisation_id: ORG,
      p_run_id: MARK.runId,
      p_case_id: MARK.caseId,
      p_correct: true,
      p_unsupported_claims: 2,
    });
  });

  it("sends an explicit null for a case that is not answerable", async () => {
    const { sent } = await record(new Response(null, { status: 204 }), { ...MARK, correct: null });
    expect(sent[0]?.body).toMatchObject({ p_correct: null });
  });

  it.each([
    ["42501", "tenancy", SAFE_TENANT_RPC_MESSAGE.tenancy],
    ["28000", "tenancy", SAFE_TENANT_RPC_MESSAGE.tenancy],
    ["23514", "run_not_markable", RUN_NOT_MARKABLE_MESSAGE],
    ["22023", "backend_failure", SAFE_TENANT_RPC_MESSAGE.backend_failure],
  ])("maps SQLSTATE %s to %s without database text", async (code, reason, employeeMessage) => {
    const { outcome } = await record(refused(code));
    expect(outcome).toEqual({ ok: false, reason, employeeMessage });
  });

  it("does not read an unexpected answer as success", async () => {
    const { outcome } = await record(new Response(JSON.stringify({ marked: true }), { status: 200 }));
    expect(outcome).toMatchObject({ ok: false, reason: "backend_failure" });
  });
});
