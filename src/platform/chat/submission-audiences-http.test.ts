import { describe, expect, it } from "vitest";

import { brokenOff } from "@/platform/identity/request-fixtures";
import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { ORG_COMPANY1, RUN_ID, SOURCE_VERSION_PUBLIC, USER_ACCESS_TOKEN, contextFor } from "./chat-fixtures";
import { feedbackHttpDeps, type FeedbackSessionRead } from "./feedback-http";
import { handleSubmissionAudiencesPost } from "./submission-audiences-http";

/** T-302: the audience read behind "Save as knowledge" (FAQ-0018, FAQ-0025, FAQ-0026). */

const ORIGIN = "https://company1.terraoi.app";
const URL_ = `${ORIGIN}/knowledge/submissions/audiences`;
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
const PROJECT = "61000000-0000-4000-8000-000000000001";
const SITE = "51000000-0000-4000-8000-000000000001";
const COMPANY = "51000000-0000-4000-8000-000000000002";

const siteRow = { collection_id: SITE, collection_name: "Site A notes", project_id: PROJECT, allowed: true, refused_reason: null };
const companyRow = { collection_id: COMPANY, collection_name: "Handbook", project_id: null, allowed: false, refused_reason: "audience_wider_than_sources" };

function setup(options: { status?: number; body?: unknown; session?: FeedbackSessionRead } = {}) {
  const calls: Array<{ url: string; authorization?: string; body: Record<string, unknown> }> = [];
  let sessions = 0;
  const fetchImpl: FetchImpl = async (url, init) => {
    const headers = init?.headers as Record<string, string>;
    calls.push({ url, authorization: headers.authorization, body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return Response.json(options.body ?? [siteRow, companyRow], { status: options.status ?? 200 });
  };
  const deps = {
    // The production builder, so the PostgREST base and publishable key are the ones really used.
    ...feedbackHttpDeps(
      { SUPABASE_URL: "https://ref.supabase.co", SUPABASE_ANON_KEY: "synthetic-publishable-key-not-a-real-key" },
      { fetchImpl },
    ),
    session: async (): Promise<FeedbackSessionRead> => {
      sessions += 1;
      return options.session ?? { ok: true, context: contextFor(), accessToken: USER_ACCESS_TOKEN };
    },
  };
  return { deps, calls, sessions: () => sessions };
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(URL_, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /knowledge/submissions/audiences", () => {
  it("asks for the run's audiences as the user, in the session's organisation, and names no citation", async () => {
    const { deps, calls } = setup();
    const response = await handleSubmissionAudiencesPost(post({ runId: RUN_ID }), deps);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(calls).toEqual([
      {
        url: "https://ref.supabase.co/rest/v1/rpc/knowledge_submission_audiences_v1",
        authorization: `Bearer ${USER_ACCESS_TOKEN}`,
        body: { p_organisation_id: ORG_COMPANY1, p_agent_run_id: RUN_ID, p_cited_source_version_ids: [] },
      },
    ]);
    const body = await response.json();
    expect(body).toEqual({
      ok: true,
      audiences: [
        { id: SITE, label: "Site A notes (members of its project)", allowed: true },
        {
          id: COMPANY,
          label: "Handbook (everyone in this workspace)",
          allowed: false,
          refusedReason: "not allowed by this answer's sources or data class",
        },
      ],
    });
    expect(JSON.stringify(body)).not.toContain(PROJECT);
  });

  it("says why when the sources belong to different projects", async () => {
    const spanning = [siteRow, companyRow].map((row) => ({ ...row, allowed: false, refused_reason: "sources_span_projects" }));
    const response = await handleSubmissionAudiencesPost(post({ runId: RUN_ID }), setup({ body: spanning }).deps);
    const body = (await response.json()) as { refusal?: string; audiences: Array<{ allowed: boolean }> };
    expect(body.refusal).toMatch(/different projects/);
    expect(body.audiences.every((option) => option.allowed === false)).toBe(true);
  });

  it("refuses a tenant, a citation list, a class or a bad run id in the body before any lookup", async () => {
    for (const body of [
      { runId: RUN_ID, organisationId: OTHER_ORG },
      { runId: RUN_ID, citedSourceVersionIds: [SOURCE_VERSION_PUBLIC] },
      { runId: RUN_ID, dataClass: "public" },
      { runId: "not-a-uuid" },
      {},
      "{not json",
    ]) {
      const { deps, calls, sessions } = setup();
      expect((await handleSubmissionAudiencesPost(post(body), deps)).status).toBe(422);
      expect(sessions()).toBe(0);
      expect(calls).toHaveLength(0);
    }
  });

  it("refuses a cross-origin, originless, non-JSON or oversized request before any lookup", async () => {
    const originless = new Request(URL_, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ runId: RUN_ID }) });
    for (const [request, status] of [
      [post({ runId: RUN_ID }, { origin: "https://company2.terraoi.app" }), 403],
      [originless, 403],
      [post({ runId: RUN_ID }, { "content-type": "text/plain" }), 415],
      [post(JSON.stringify({ runId: RUN_ID }) + " ".repeat(4096)), 413],
    ] as const) {
      const { deps, calls, sessions } = setup();
      expect((await handleSubmissionAudiencesPost(request, deps)).status).toBe(status);
      expect(sessions()).toBe(0);
      expect(calls).toHaveLength(0);
    }
  });

  it("answers 400 with its own error code to a body that breaks off, before any lookup (#470)", async () => {
    const { deps, calls, sessions } = setup();
    const response = await handleSubmissionAudiencesPost(await brokenOff(post({ runId: RUN_ID })), deps);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "invalid", message: "This answer cannot be saved as knowledge." });
    expect(sessions()).toBe(0);
    expect(calls).toHaveLength(0);
  });

  it("answers `refused` for lost sources (42501) and for a forged run (22023), with no detail", async () => {
    for (const code of ["42501", "22023"]) {
      const { deps } = setup({ status: 400, body: { code, message: "version 71 of org 2222" } });
      const response = await handleSubmissionAudiencesPost(post({ runId: RUN_ID }), deps);
      expect(response.status).toBe(403);
      const body = (await response.json()) as { ok: boolean; error: string };
      expect(body).toMatchObject({ ok: false, error: "refused" });
      expect(JSON.stringify(body)).not.toMatch(/42501|22023|org 2222|version/);
    }
  });

  it("answers `unavailable` for an outage or a malformed row, never a partial list", async () => {
    for (const reply of [
      { status: 500, body: { message: "boom: relation knowledge_collections" } },
      { status: 200, body: [siteRow, { ...companyRow, allowed: true }] },
      // PostgREST and gateway refusals that say nothing about the run or its sources.
      { status: 404, body: { code: "PGRST202", message: "boom" } },
      { status: 401, body: { code: "PGRST301", message: "boom" } },
      { status: 429, body: { message: "boom" } },
    ]) {
      const response = await handleSubmissionAudiencesPost(post({ runId: RUN_ID }), setup(reply).deps);
      expect(response.status).toBe(503);
      const body = await response.json();
      expect(body).toMatchObject({ ok: false, error: "unavailable" });
      expect(JSON.stringify(body)).not.toMatch(/boom|knowledge_collections|Site A/);
    }
  });

  it("needs a session and an active membership", async () => {
    const anonymous = setup({ session: { ok: false, reason: "no_session" } });
    expect((await handleSubmissionAudiencesPost(post({ runId: RUN_ID }), anonymous.deps)).status).toBe(401);
    // A guard on this handler only. The production session reader never returns a session without a
    // token: it fails first, as `backend_failure`, which is the 503 below.
    const tokenless = setup({ session: { ok: true, context: contextFor(), accessToken: null } });
    expect((await handleSubmissionAudiencesPost(post({ runId: RUN_ID }), tokenless.deps)).status).toBe(401);
    expect(tokenless.calls).toHaveLength(0);
    const unreadable = setup({ session: { ok: false, reason: "backend_failure" } });
    expect((await handleSubmissionAudiencesPost(post({ runId: RUN_ID }), unreadable.deps)).status).toBe(503);
    const suspended = setup({ session: { ok: false, reason: "membership_not_active" } });
    const response = await handleSubmissionAudiencesPost(post({ runId: RUN_ID }), suspended.deps);
    expect(response.status).toBe(403);
    // Not `refused`: that word means the run or its sources, and the form explains it that way.
    expect(await response.json()).toMatchObject({ error: "membership_not_active" });
    expect([...anonymous.calls, ...suspended.calls]).toHaveLength(0);
  });
});
