import { describe, expect, it } from "vitest";

import { createTenantContext, type TenantContext } from "@/contracts/tenant-context";
import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import {
  classifySubmitAudienceRefusal,
  createSubmissionRpcClient,
  SAFE_SUBMISSION_RPC_MESSAGE,
} from "./submission-rpc";

/**
 * FAQ-0018 TypeScript wiring (T-302, Lane 2): the audience read
 * `knowledge_submission_audiences_v1` and the submit's audience refusals
 * (23514 + DETAIL `sources_span_projects` | `audience_wider_than_sources`).
 */

// Synthetic publishable key (#366 ruling, FAQ-0027): not a real key, not JWT-shaped, not a canary.
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";
const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const USER = "00000000-0000-4000-8000-0000000000a1";
const COLLECTION_TENANT = "51000000-0000-4000-8000-000000000001";
const COLLECTION_P1 = "51000000-0000-4000-8000-000000000002";
const COLLECTION_P2 = "51000000-0000-4000-8000-000000000003";
const PROJECT_1 = "61000000-0000-4000-8000-000000000001";
const PROJECT_2 = "61000000-0000-4000-8000-000000000002";
const VERSION_1 = "71000000-0000-4000-8000-000000000001";
const VERSION_2 = "71000000-0000-4000-8000-000000000002";
const RUN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1In0.sig";
const BASE = "https://postgrest.test";

function context(organisationId: string): TenantContext {
  return createTenantContext({
    organisationId,
    host: "company1.terraoi.test",
    userId: USER,
    membershipId: "55555555-5555-4555-8555-555555555555",
    membershipStatus: "active",
    roles: ["member"],
    permittedServiceKeys: [],
    permittedProjectIds: [],
    policyRevision: 1,
    resolvedAt: "2026-12-03T00:00:00.000Z",
  });
}

function recordingFetch(
  status: number,
  body: unknown,
): { fetchImpl: FetchImpl; calls: Array<{ url: string; init?: RequestInit }> } {
  const calls: Array<{ url: string; init?: RequestInit }> = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  return { fetchImpl, calls };
}

function row(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    collection_id: COLLECTION_P1,
    collection_name: "Project 1 notes",
    project_id: PROJECT_1,
    allowed: true,
    refused_reason: null,
    ...overrides,
  };
}

const BACKEND = { ok: false, kind: "backend_failure", message: SAFE_SUBMISSION_RPC_MESSAGE.backend_failure };

describe("audiences (knowledge_submission_audiences_v1)", () => {
  it("dials the read with the context's organisation and the cited versions only", async () => {
    const t = recordingFetch(200, [row()]);
    const client = createSubmissionRpcClient({ postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl: t.fetchImpl });
    await client.audiences({
      context: context(ORG_A),
      accessToken: TOKEN,
      citedSourceVersionIds: [VERSION_1, VERSION_2],
    });
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]?.url).toBe(`${BASE}/rpc/knowledge_submission_audiences_v1`);
    const body = JSON.parse(String(t.calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      p_cited_source_version_ids: [VERSION_1, VERSION_2],
      p_organisation_id: ORG_A,
    });

    const t2 = recordingFetch(200, []);
    await createSubmissionRpcClient({ postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl: t2.fetchImpl }).audiences({
      context: context(ORG_B),
      accessToken: TOKEN,
    });
    expect(JSON.parse(String(t2.calls[0]?.init?.body))).toEqual({
      p_cited_source_version_ids: [],
      p_organisation_id: ORG_B,
    });
  });

  // FAQ-0025: an answer's or a correction's read names the run; the server derives the cited set from
  // that run's evidence. The organisation still comes only from the context.
  it("sends the run id for an answer's read, with the context's organisation", async () => {
    const t = recordingFetch(200, [row()]);
    const client = createSubmissionRpcClient({ postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl: t.fetchImpl });
    const outcome = await client.audiences({ context: context(ORG_A), accessToken: TOKEN, agentRunId: RUN });
    expect(outcome.ok).toBe(true);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]?.url).toBe(`${BASE}/rpc/knowledge_submission_audiences_v1`);
    expect(JSON.parse(String(t.calls[0]?.init?.body))).toEqual({
      p_agent_run_id: RUN,
      p_cited_source_version_ids: [],
      p_organisation_id: ORG_A,
    });

    // The run and a (subset) citation list travel together; the server refuses ids outside the run.
    const t2 = recordingFetch(200, []);
    await createSubmissionRpcClient({ postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl: t2.fetchImpl }).audiences({
      context: context(ORG_B),
      accessToken: TOKEN,
      agentRunId: RUN,
      citedSourceVersionIds: [VERSION_1],
    });
    expect(JSON.parse(String(t2.calls[0]?.init?.body))).toEqual({
      p_agent_run_id: RUN,
      p_cited_source_version_ids: [VERSION_1],
      p_organisation_id: ORG_B,
    });
  });

  it("a note's read (no run) sends no run id at all", async () => {
    for (const agentRunId of [undefined, null]) {
      const t = recordingFetch(200, []);
      await createSubmissionRpcClient({ postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl: t.fetchImpl }).audiences({
        context: context(ORG_A),
        accessToken: TOKEN,
        citedSourceVersionIds: [VERSION_1],
        agentRunId,
      });
      const body = JSON.parse(String(t.calls[0]?.init?.body)) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["p_cited_source_version_ids", "p_organisation_id"]);
    }
  });

  it("rejects a malformed run id without dialling", async () => {
    const t = recordingFetch(200, []);
    const client = createSubmissionRpcClient({ postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl: t.fetchImpl });
    for (const agentRunId of ["not-a-uuid", "", ` ${RUN}`, `${RUN}x`]) {
      expect(await client.audiences({ context: context(ORG_A), accessToken: TOKEN, agentRunId })).toEqual({
        ok: false,
        kind: "validation",
        message: SAFE_SUBMISSION_RPC_MESSAGE.validation,
      });
    }
    expect(t.calls).toHaveLength(0);
  });

  it("a run the server refuses (22023) is a rejected outcome, never an empty list or raw SQL text", async () => {
    const t = recordingFetch(400, {
      code: "22023",
      message: "the named run is not an answered run of this caller (FAQ-0025)",
      details: null,
      hint: null,
    });
    const outcome = await createSubmissionRpcClient({ postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl: t.fetchImpl }).audiences({
      context: context(ORG_A),
      accessToken: TOKEN,
      agentRunId: RUN,
    });
    expect(outcome).toEqual({ ok: false, kind: "rejected", message: SAFE_SUBMISSION_RPC_MESSAGE.rejected });
    expect(JSON.stringify(outcome)).not.toContain("answered run");
  });

  it("a 4xx without the server's own refusal code is a failure to retry, not a refusal of the run", async () => {
    for (const [status, body] of [
      [404, { code: "PGRST202", message: "no function" }],
      [401, { code: "PGRST301", message: "JWT expired" }],
      [429, { message: "slow down" }],
    ] as const) {
      const t = recordingFetch(status, body);
      const client = createSubmissionRpcClient({ postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl: t.fetchImpl });
      expect(await client.audiences({ context: context(ORG_A), accessToken: TOKEN, agentRunId: RUN })).toEqual(BACKEND);
    }
  });

  it("ignores an organisation smuggled into the input", async () => {
    const t = recordingFetch(200, []);
    const client = createSubmissionRpcClient({ postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl: t.fetchImpl });
    const input = {
      context: context(ORG_A),
      accessToken: TOKEN,
      citedSourceVersionIds: [VERSION_1],
      organisationId: ORG_B,
      p_organisation_id: ORG_B,
    };
    await client.audiences(input);
    const body = JSON.parse(String(t.calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body.p_organisation_id).toBe(ORG_A);
    expect(String(t.calls[0]?.init?.body)).not.toContain(ORG_B);
  });

  it("maps rows to typed audiences with a closed refusal union", async () => {
    const t = recordingFetch(200, [
      row({ collection_id: COLLECTION_TENANT, collection_name: "Company", project_id: null, allowed: false, refused_reason: "audience_wider_than_sources" }),
      row(),
      row({ collection_id: COLLECTION_P2, collection_name: "Project 2", project_id: PROJECT_2, allowed: false, refused_reason: "sources_span_projects" }),
    ]);
    const outcome = await createSubmissionRpcClient({ postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl: t.fetchImpl }).audiences({
      context: context(ORG_A),
      accessToken: TOKEN,
      citedSourceVersionIds: [VERSION_1],
    });
    expect(outcome).toEqual({
      ok: true,
      audiences: [
        {
          collectionId: COLLECTION_TENANT,
          collectionName: "Company",
          projectId: null,
          allowed: false,
          refusedReason: "audience_wider_than_sources",
        },
        { collectionId: COLLECTION_P1, collectionName: "Project 1 notes", projectId: PROJECT_1, allowed: true },
        {
          collectionId: COLLECTION_P2,
          collectionName: "Project 2",
          projectId: PROJECT_2,
          allowed: false,
          refusedReason: "sources_span_projects",
        },
      ],
    });
  });

  it("an empty list is an answer, not a failure", async () => {
    const t = recordingFetch(200, []);
    expect(
      await createSubmissionRpcClient({ postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl: t.fetchImpl }).audiences({
        context: context(ORG_A),
        accessToken: TOKEN,
      }),
    ).toEqual({ ok: true, audiences: [] });
  });

  // Fail closed: anything but a well-formed `allowed: true` row with no reason is not an allowed
  // audience, and one bad row fails the whole read (never a partial list).
  const malformed: Array<[string, unknown]> = [
    ["allowed as a string", [row(), row({ collection_id: COLLECTION_P2, allowed: "true" })]],
    ["allowed null", [row({ allowed: null })]],
    ["allowed missing", [Object.fromEntries(Object.entries(row()).filter(([k]) => k !== "allowed"))]],
    ["allowed true with a refusal reason", [row({ allowed: true, refused_reason: "sources_span_projects" })]],
    ["refused without a reason", [row({ allowed: false, refused_reason: null })]],
    ["an unknown refusal code", [row({ allowed: false, refused_reason: "class_too_high" })]],
    ["a non-uuid collection id", [row({ collection_id: "not-a-uuid" })]],
    ["a non-uuid project id", [row({ project_id: "p1" })]],
    ["an empty collection name", [row({ collection_name: "" })]],
    ["an extra column", [row({ organisation_id: ORG_B })]],
    ["a non-object row", [row(), 42]],
    ["an object instead of rows", row()],
    ["null", null],
  ];
  for (const [label, body] of malformed) {
    it(`treats ${label} as a failure, not a partial list`, async () => {
      const t = recordingFetch(200, body);
      const outcome = await createSubmissionRpcClient({ postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl: t.fetchImpl }).audiences({
        context: context(ORG_A),
        accessToken: TOKEN,
      });
      expect(outcome).toEqual(BACKEND);
    });
  }

  it("rejects invalid cited version ids without dialling", async () => {
    const t = recordingFetch(200, []);
    const client = createSubmissionRpcClient({ postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl: t.fetchImpl });
    const bad = await client.audiences({ context: context(ORG_A), accessToken: TOKEN, citedSourceVersionIds: ["nope"] });
    const tooMany = await client.audiences({
      context: context(ORG_A),
      accessToken: TOKEN,
      citedSourceVersionIds: Array.from({ length: 65 }, () => VERSION_1),
    });
    expect(bad).toEqual({ ok: false, kind: "validation", message: SAFE_SUBMISSION_RPC_MESSAGE.validation });
    expect(tooMany).toEqual({ ok: false, kind: "validation", message: SAFE_SUBMISSION_RPC_MESSAGE.validation });
    expect(t.calls).toHaveLength(0);
  });

  it("an unreadable cited version (42501) is a tenancy refusal, never an empty list", async () => {
    const t = recordingFetch(403, { code: "42501", message: "a cited source version is not readable", details: null });
    const outcome = await createSubmissionRpcClient({ postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl: t.fetchImpl }).audiences({
      context: context(ORG_A),
      accessToken: TOKEN,
      citedSourceVersionIds: [VERSION_1],
    });
    expect(outcome).toEqual({ ok: false, kind: "tenancy", message: SAFE_SUBMISSION_RPC_MESSAGE.tenancy });
    expect(JSON.stringify(outcome)).not.toContain("cited source");
  });

  it("an unbound base is not_configured and dials nothing", async () => {
    const t = recordingFetch(200, []);
    const outcome = await createSubmissionRpcClient({ publishableKey: PUBLISHABLE_KEY, fetchImpl: t.fetchImpl }).audiences({
      context: context(ORG_A),
      accessToken: TOKEN,
    });
    expect(outcome).toEqual({ ok: false, kind: "not_configured", message: SAFE_SUBMISSION_RPC_MESSAGE.not_configured });
    expect(t.calls).toHaveLength(0);
  });
});

describe("classifySubmitAudienceRefusal", () => {
  it("maps 23514 + a known DETAIL to a typed audience refusal", () => {
    expect(classifySubmitAudienceRefusal({ sqlstate: "23514", detail: "sources_span_projects" })).toEqual({
      ok: false,
      kind: "audience_refused",
      reason: "sources_span_projects",
      message: SAFE_SUBMISSION_RPC_MESSAGE.audience_refused,
    });
    expect(classifySubmitAudienceRefusal({ sqlstate: "23514", detail: "audience_wider_than_sources" })).toEqual({
      ok: false,
      kind: "audience_refused",
      reason: "audience_wider_than_sources",
      message: SAFE_SUBMISSION_RPC_MESSAGE.audience_refused,
    });
  });

  it("keeps the class refusal (23514, no DETAIL) and anything unknown out of the audience kind", () => {
    expect(classifySubmitAudienceRefusal({ sqlstate: "23514" })).toBeUndefined();
    expect(classifySubmitAudienceRefusal({ sqlstate: "23514", detail: null })).toBeUndefined();
    expect(classifySubmitAudienceRefusal({ sqlstate: "23514", detail: "Sources_Span_Projects" })).toBeUndefined();
    expect(classifySubmitAudienceRefusal({ sqlstate: "23514", detail: "something else" })).toBeUndefined();
    expect(classifySubmitAudienceRefusal({ sqlstate: "23503", detail: "sources_span_projects" })).toBeUndefined();
    expect(classifySubmitAudienceRefusal({ detail: "sources_span_projects" })).toBeUndefined();
  });
});

describe("submit refusals (FAQ-0018)", () => {
  async function submitAgainst(status: number, body: unknown) {
    const t = recordingFetch(status, body);
    return createSubmissionRpcClient({ postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl: t.fetchImpl }).submit({
      context: context(ORG_A),
      accessToken: TOKEN,
      collectionId: COLLECTION_P1,
      kind: "answer",
      proposedText: "Synthetic answer.",
      contextDataClass: "internal",
      citedSourceVersionIds: [VERSION_1, VERSION_2],
    });
  }

  it("the class refusal (23514 without DETAIL) stays the existing rejected outcome", async () => {
    const outcome = await submitAgainst(400, {
      code: "23514",
      message: "collection does not clear the submission data class",
      details: null,
      hint: null,
    });
    expect(outcome).toEqual({ ok: false, kind: "rejected", message: SAFE_SUBMISSION_RPC_MESSAGE.rejected });
  });

  // tenant-rpc.ts (T-101, protected) classifies by `code` only and drops `details`, so until it
  // surfaces DETAIL the submit cannot tell the audience refusals from the class refusal. Pinned here
  // so the gap fails safe: a generic rejection, never a wrong audience reason and never raw SQL text.
  it("an audience refusal fails safe to rejected while tenant-rpc drops DETAIL", async () => {
    const outcome = await submitAgainst(400, {
      code: "23514",
      message: "the cited sources belong to different projects, so no audience can hold this answer (FAQ-0018)",
      details: "sources_span_projects",
      hint: null,
    });
    expect(outcome).toEqual({ ok: false, kind: "rejected", message: SAFE_SUBMISSION_RPC_MESSAGE.rejected });
    expect(JSON.stringify(outcome)).not.toContain("different projects");
  });
});
