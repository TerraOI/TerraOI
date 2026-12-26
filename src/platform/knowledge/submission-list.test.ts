import { describe, expect, it } from "vitest";

import { createTenantContext, type TenantContext } from "@/contracts/tenant-context";
import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { listKnowledgeSubmissions, type SubmissionListScope } from "./submission-list";
import { SAFE_SUBMISSION_RPC_MESSAGE } from "./submission-rpc";

/** #307 / ADR-0017: the client for `list_knowledge_submissions_v2`. */

// Synthetic publishable key (#366 ruling, FAQ-0027): not a real key and not JWT-shaped.
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";
const BASE = "https://postgrest.test";
const TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1In0.sig";
const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const CALLER = "00000000-0000-4000-8000-0000000000a1";
const AUTHOR = "00000000-0000-4000-8000-0000000000a2";
const SUBMISSION = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
const COLLECTION = "51000000-0000-4000-8000-000000000001";
const PROJECT = "41000000-0000-4000-8000-000000000001";
const VERSION = "71000000-0000-4000-8000-000000000001";

const BACKEND = { ok: false, kind: "backend_failure", message: SAFE_SUBMISSION_RPC_MESSAGE.backend_failure };

function context(organisationId: string): TenantContext {
  return createTenantContext({
    organisationId,
    host: "company1.terraoi.test",
    userId: CALLER,
    membershipId: "55555555-5555-4555-8555-555555555555",
    membershipStatus: "active",
    roles: ["member"],
    permittedServiceKeys: [],
    permittedProjectIds: [],
    policyRevision: 1,
    resolvedAt: "2026-12-22T00:00:00.000Z",
  });
}

function reviewRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: SUBMISSION,
    collection_id: COLLECTION,
    collection_name: "Site A notes (synthetic)",
    project_id: PROJECT,
    kind: "answer",
    proposed_text: "Synthetic proposal.",
    data_class: "client_confidential",
    state: "submitted",
    cited_source_version_ids: [VERSION],
    author_user_id: AUTHOR,
    created_at: "2026-12-22T08:30:00.123456+00:00",
    review_reason: null,
    has_more: false,
    earlier_outcome: null,
    earlier_at: null,
    earlier_collection_name: null,
    ...overrides,
  };
}

const EARLIER = {
  earlier_outcome: "rejected",
  earlier_at: "2026-12-01T10:00:00+00:00",
  earlier_collection_name: "Library (synthetic)",
};

function ownRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return reviewRow({ author_user_id: null, state: "rejected", review_reason: "Out of date.", ...overrides });
}

async function list(scope: SubmissionListScope, status: number, body: unknown, organisationId = ORG_A) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  const outcome = await listKnowledgeSubmissions(
    { context: context(organisationId), accessToken: TOKEN, scope },
    { postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl },
  );
  return { outcome, calls };
}

describe("listKnowledgeSubmissions", () => {
  it("sends the scope and the context's organisation, and nothing else", async () => {
    for (const [scope, org] of [["own", ORG_A], ["review", ORG_B]] as const) {
      const { calls } = await list(scope, 200, [], org);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe(`${BASE}/rpc/list_knowledge_submissions_v2`);
      expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ p_scope: scope, p_organisation_id: org });
    }
  });

  it("maps a review row, with its author", async () => {
    const { outcome } = await list("review", 200, [reviewRow()]);
    expect(outcome).toEqual({
      ok: true,
      hasMore: false,
      submissions: [
        {
          id: SUBMISSION,
          collectionId: COLLECTION,
          collectionName: "Site A notes (synthetic)",
          projectId: PROJECT,
          kind: "answer",
          proposedText: "Synthetic proposal.",
          dataClass: "client_confidential",
          state: "submitted",
          citedSourceVersionIds: [VERSION],
          authorUserId: AUTHOR,
          createdAt: "2026-12-22T08:30:00.123456+00:00",
          reviewReason: null,
          earlierCopy: null,
        },
      ],
    });
  });

  it.each(["rejected", "revoked"])("maps an earlier identical copy that was %s (#683)", async (outcome) => {
    const { outcome: read } = await list("review", 200, [reviewRow({ ...EARLIER, earlier_outcome: outcome })]);
    expect(read).toMatchObject({
      submissions: [{ earlierCopy: { outcome, at: EARLIER.earlier_at, collectionName: "Library (synthetic)" } }],
    });
  });

  it("maps an own row in a decided state, with the review reason and no author", async () => {
    const { outcome } = await list("own", 200, [ownRow({ project_id: null })]);
    expect(outcome).toMatchObject({
      ok: true,
      submissions: [{ state: "rejected", reviewReason: "Out of date.", authorUserId: null, projectId: null }],
    });
  });

  it("reports an empty list as empty, and a cut list as cut", async () => {
    expect((await list("review", 200, [])).outcome).toEqual({ ok: true, submissions: [], hasMore: false });
    expect((await list("review", 200, [reviewRow({ has_more: true })])).outcome).toMatchObject({ hasMore: true });
  });

  it("refuses an unknown scope without dialling", async () => {
    const { outcome, calls } = await list("all" as SubmissionListScope, 200, []);
    expect(outcome).toEqual({ ok: false, kind: "validation", message: SAFE_SUBMISSION_RPC_MESSAGE.validation });
    expect(calls).toHaveLength(0);
  });

  // One bad row fails the whole read: a partial queue would hide work from the reviewer.
  it.each([
    ["not an array", { rows: [] }],
    ["null", null],
    ["an unknown column", [reviewRow({ organisation_id: ORG_A })]],
    ["a missing column", [reviewRow({ has_more: undefined })]],
    ["an unknown data class", [reviewRow({ data_class: "secret" })]],
    ["a restricted row, which M1 cannot store", [reviewRow({ data_class: "restricted" })]],
    ["an unknown state", [reviewRow({ state: "pending" })]],
    ["empty text", [reviewRow({ proposed_text: "" })]],
    ["a bad cited id", [reviewRow({ cited_source_version_ids: ["v1"] })]],
    ["one bad row after a good one", [reviewRow(), reviewRow({ id: "nope" })]],
    ["rows that disagree on has_more", [reviewRow(), reviewRow({ has_more: true })]],
    ["more rows than the cap", Array.from({ length: 101 }, () => reviewRow())],
    ["the caller's own row in review", [reviewRow({ author_user_id: CALLER })]],
    ["a review row without its author", [reviewRow({ author_user_id: null })]],
    ["a decided row in review", [reviewRow({ state: "approved" })]],
    ["an earlier copy without its date", [reviewRow({ ...EARLIER, earlier_at: null })]],
    ["an earlier copy with an unknown outcome", [reviewRow({ ...EARLIER, earlier_outcome: "withdrawn" })]],
  ])("review fails closed on %s", async (_name, body) => {
    expect((await list("review", 200, body)).outcome).toEqual(BACKEND);
  });

  it("own fails closed on a row that names an author", async () => {
    expect((await list("own", 200, [ownRow({ author_user_id: AUTHOR })])).outcome).toEqual(BACKEND);
  });

  it("own fails closed on a row with an earlier copy (#683)", async () => {
    expect((await list("own", 200, [ownRow(EARLIER)])).outcome).toEqual(BACKEND);
  });

  it("maps refusals to safe text, never to an empty list", async () => {
    for (const code of ["28000", "42501"]) {
      const { outcome } = await list("review", 403, { code, message: "not an active member of this organization" });
      expect(outcome).toEqual({ ok: false, kind: "tenancy", message: SAFE_SUBMISSION_RPC_MESSAGE.tenancy });
    }
  });

  // The shared mapping words these as a failed change ("It may already have been made"), which is
  // wrong for a read. PGRST202 is what PostgREST answers when the function is not deployed yet.
  it.each([
    ["404 PGRST202", 404, "PGRST202"],
    ["400 22023", 400, "22023"],
    ["401 PGRST301", 401, "PGRST301"],
    ["500 P0002", 500, "P0002"],
    ["500 XX000", 500, "XX000"],
  ])("answers %s as an outage, never as a failed change", async (_name, status, code) => {
    for (const scope of ["own", "review"] as const) {
      expect((await list(scope, status, { code, message: "internal detail" })).outcome).toEqual(BACKEND);
    }
  });

  it("keeps a missing binding apart from an outage, with the same safe text", async () => {
    const outcome = await listKnowledgeSubmissions(
      { context: context(ORG_A), accessToken: TOKEN, scope: "own" },
      { publishableKey: PUBLISHABLE_KEY },
    );
    expect(outcome).toEqual({ ...BACKEND, kind: "not_configured" });
  });
});
