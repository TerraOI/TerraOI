import { describe, expect, it } from "vitest";

import { createTenantContext, type TenantContext } from "@/contracts/tenant-context";
import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { listKnowledgeSubmissionNames } from "./submission-names";
import type { SubmissionListScope } from "./submission-list";
import { SAFE_SUBMISSION_RPC_MESSAGE } from "./submission-rpc";

/** #824 / ADR-0021: the client for `knowledge_submission_names_v1`. */

const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";
const BASE = "https://postgrest.test";
const TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1In0.sig";
const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const CALLER = "00000000-0000-4000-8000-0000000000a1";
const SUBMISSION = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
const VERSION = "71000000-0000-4000-8000-000000000824";
const HIDDEN = "71000000-0000-4000-8000-000000000825";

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

function readableCited(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    source_version_id: VERSION,
    readable: true,
    source_title: "synthetic-824-manual.pdf",
    source_kind: "upload",
    version_number: 1,
    ...overrides,
  };
}

function hiddenCited(): Record<string, unknown> {
  return {
    source_version_id: HIDDEN,
    readable: false,
    source_title: null,
    source_kind: null,
    version_number: null,
  };
}

function namesRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    submission_id: SUBMISSION,
    author_name: "Company1 Field",
    project_name: "Site A survey",
    cited_sources: [readableCited(), hiddenCited()],
    ...overrides,
  };
}

async function names(scope: SubmissionListScope, status: number, body: unknown, organisationId = ORG_A) {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  const outcome = await listKnowledgeSubmissionNames(
    { context: context(organisationId), accessToken: TOKEN, scope },
    { postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl },
  );
  return { outcome, calls };
}

describe("listKnowledgeSubmissionNames", () => {
  it("sends the scope and the context's organisation, and nothing else", async () => {
    for (const [scope, org] of [["own", ORG_A], ["review", ORG_B]] as const) {
      const { calls } = await names(scope, 200, [], org);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe(`${BASE}/rpc/knowledge_submission_names_v1`);
      expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ p_scope: scope, p_organisation_id: org });
    }
  });

  it("maps author and project names, and a cited title only for a readable source", async () => {
    const { outcome } = await names("review", 200, [namesRow()]);
    expect(outcome).toEqual({
      ok: true,
      names: [
        {
          submissionId: SUBMISSION,
          authorName: "Company1 Field",
          projectName: "Site A survey",
          citedSources: [
            { sourceVersionId: VERSION, readable: true, sourceTitle: "synthetic-824-manual.pdf", sourceKind: "upload", versionNumber: 1 },
            { sourceVersionId: HIDDEN, readable: false, sourceTitle: null, sourceKind: null, versionNumber: null },
          ],
        },
      ],
    });
  });

  it("keeps a readable source that has no stored title", async () => {
    const { outcome } = await names("review", 200, [
      namesRow({ cited_sources: [readableCited({ source_title: null, source_kind: "note" })] }),
    ]);
    expect(outcome).toMatchObject({
      ok: true,
      names: [{ citedSources: [{ sourceVersionId: VERSION, readable: true, sourceTitle: null, sourceKind: "note" }] }],
    });
  });

  it("refuses an unknown scope without dialling", async () => {
    const { outcome, calls } = await names("all" as SubmissionListScope, 200, []);
    expect(outcome).toEqual({ ok: false, kind: "validation", message: SAFE_SUBMISSION_RPC_MESSAGE.validation });
    expect(calls).toHaveLength(0);
  });

  it.each([
    ["not an array", { rows: [] }],
    ["an unknown column", [namesRow({ organisation_id: ORG_A })]],
    ["a title on an unreadable cited source", [namesRow({ cited_sources: [{ ...hiddenCited(), source_title: "hidden.pdf" }] })]],
    ["a kind on an unreadable cited source", [namesRow({ cited_sources: [{ ...hiddenCited(), source_kind: "upload" }] })]],
    ["a version number on an unreadable cited source", [namesRow({ cited_sources: [{ ...hiddenCited(), version_number: 1 }] })]],
    ["an object key on a cited source", [namesRow({ cited_sources: [readableCited({ object_ref: "knowledge/x" })] })]],
    ["an empty author name", [namesRow({ author_name: "" })]],
    ["a bad submission id", [namesRow({ submission_id: "nope" })]],
    ["the same submission twice", [namesRow(), namesRow()]],
    ["the same cited version twice", [namesRow({ cited_sources: [readableCited(), readableCited()] })]],
  ])("fails closed on %s", async (_name, body) => {
    expect((await names("review", 200, body)).outcome).toEqual(BACKEND);
  });

  it("own fails closed on a row that names an author", async () => {
    expect((await names("own", 200, [namesRow()])).outcome).toEqual(BACKEND);
  });

  it("maps a refusal to safe text", async () => {
    const { outcome } = await names("review", 403, { code: "28000", message: "not an active member of this organization" });
    expect(outcome).toEqual({ ok: false, kind: "tenancy", message: SAFE_SUBMISSION_RPC_MESSAGE.tenancy });
  });

  it("answers a missing function as an outage", async () => {
    expect((await names("review", 404, { code: "PGRST202", message: "internal detail" })).outcome).toEqual(BACKEND);
  });
});
