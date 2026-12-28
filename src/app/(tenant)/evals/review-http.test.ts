import { describe, expect, it } from "vitest";

import { MAX_REASON_CHARS } from "@/components/evals/decision-limits";
import { buildSessionReader, type ChatSessionPorts } from "@/platform/chat/adapters";
import { cookieName } from "@/platform/identity/cookie";
import { issueCsrfToken, issueSessionCsrfToken } from "@/platform/identity/csrf";
import { brokenOff } from "@/platform/identity/request-fixtures";
import { SESSION_COOKIE_BASE, issueSession } from "@/platform/identity/session";
import { createTokenCipher, type SessionStore, type StoredSession } from "@/platform/identity/session-store";
import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { AUTHOR, CASE_ID, EARLIER_APPROVAL, NEW_VERSION_ID, NO_CITATION, ORG, REFUSAL, REVIEWER, VERSION_ID, detailRow } from "./review-fixtures";
import { POST } from "./decide/route";
import { decisionHttpDeps, handleDecisionPost, MAX_DECISION_BODY_BYTES } from "./review-http";

// POST /evals/decide through the real session reader, the real CSRF check and the real RPC clients;
// only the database behind PostgREST is faked. Synthetic ids, keys and tokens only.

const HOST = "company1.terraoi.app";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
const NOW = 1_800_000_000;
const SECRET = "synthetic-signing-secret-0123456789abcdef";
const CIPHER = createTokenCipher({
  currentVersion: "v1",
  keys: { v1: "synthetic-keyring-v1-not-a-real-key-000000000000" },
});

const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
const fakeJwt = (subject: string) => `${b64('{"alg":"none"}')}.${b64(JSON.stringify({ sub: subject }))}.c2ln`;

function memoryStore(): SessionStore {
  const rows = new Map<string, StoredSession>();
  return {
    async insert({ sessionKey, session }) {
      rows.set(sessionKey, session);
    },
    async find({ sessionKey }) {
      return rows.get(sessionKey) ?? null;
    },
    async revoke() {},
    async replaceTokens() {
      return false;
    },
  };
}

type Reply = { status?: number; body: unknown };

const CHUNK = "81000000-0000-4000-8000-000000000004";
const PASSAGE = "Grid four was flown in two passes.\r\nThe wind stayed below the limit.";
const passageRow = (overrides: Record<string, unknown> = {}) => ({
  o_file_name: "synthetic-survey.pdf",
  o_version_number: 2,
  o_chunk_id: CHUNK,
  o_chunk_index: 4,
  o_next_index: null,
  o_locator: { page: 1 },
  o_body_text: PASSAGE,
  o_data_class: "client_confidential",
  ...overrides,
});

async function setup(options: { read?: Reply; decide?: Reply; passage?: Reply; approve?: Reply; membership?: "active" | "suspended" } = {}) {
  const store = memoryStore();
  const accessToken = fakeJwt(REVIEWER);
  const issued = await issueSession({
    userId: REVIEWER,
    host: HOST,
    now: NOW,
    secureTransport: true,
    store,
    cipher: CIPHER,
    tokens: { accessToken, refreshToken: fakeJwt("refresh"), expiresAt: NOW + 3600 },
  });
  const ports: ChatSessionPorts = {
    now: () => NOW,
    sessionStore: () => store,
    tokenCipher: () => CIPHER,
    tokenRefresher: () => ({ refresh: async () => null }),
    findHost: async (host) => (host === HOST ? { organisationId: ORG, organisationStatus: "active" } : null),
    findMembership: async () => ({
      membershipId: "00000000-0000-4000-8000-0000000000b1",
      status: options.membership ?? "active",
      roles: ["eval_reviewer"],
      permittedServiceKeys: [],
      permittedProjectIds: [],
    }),
    policyRevision: async () => 1,
    currentAccess: async () => ({ permittedServiceKeys: [], permittedProjectIds: [], policyRevision: 1 }),
  };
  const calls: { rpc: string; body: Record<string, unknown>; authorization: string | undefined }[] = [];
  const fetchImpl: FetchImpl = async (input, init) => {
    const rpc = input.split("/rpc/")[1] ?? "";
    calls.push({
      rpc,
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      authorization: (init?.headers as Record<string, string>).authorization,
    });
    const reply =
      rpc === "get_eval_case_review_v2"
        ? (options.read ?? { body: [detailRow(NO_CITATION)] })
        : rpc === "read_eval_source_chunks_v1"
          ? (options.passage ?? { body: [passageRow()] })
          : rpc === "approve_eval_case_with_evidence_v2"
            ? (options.approve ?? { body: null })
            : (options.decide ?? { body: null });
    return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
  };
  const cookie = `${cookieName(SESSION_COOKIE_BASE, true)}=${issued.sessionId}`;
  const csrfToken = await issueSessionCsrfToken({ host: HOST, secret: SECRET, now: NOW, cookieHeader: cookie });
  const post = async (body: Record<string, unknown> | string, headers: Record<string, string> = {}, now = NOW, broken = false) => {
    const request = new Request(`https://${HOST}/evals/decide`, {
      method: "POST",
      headers: {
        cookie,
        origin: `https://${HOST}`,
        "content-type": "application/json",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify({ csrfToken, ...body }),
    });
    const response = await handleDecisionPost(
      broken ? await brokenOff(request) : request,
      {
        session: buildSessionReader({}, {}, ports),
        signingSecret: SECRET,
        now: () => now,
        rpc: { postgrestBaseUrl: "http://127.0.0.1:1", publishableKey: "synthetic-publishable-key", fetchImpl },
      },
    );
    return { status: response.status, body: (await response.json()) as { ok: boolean; error?: string; message?: string } };
  };
  const decided = () => calls.filter((call) => call.rpc === "review_eval_case_v2");
  const approved = () => calls.filter((call) => call.rpc === "approve_eval_case_with_evidence_v2");
  return { post, cookie, calls, decided, approved, accessToken };
}

const APPROVE = { caseId: CASE_ID, revision: 3, decision: "approve" };

describe("POST /evals/decide", () => {
  it("approves as the signed-in user in the host's organisation, and sends no reviewer or time", async () => {
    const h = await setup();
    expect(await h.post(APPROVE)).toEqual({ status: 200, body: { ok: true } });
    expect(h.decided()).toEqual([
      {
        rpc: "review_eval_case_v2",
        body: { p_organisation_id: ORG, p_case_id: CASE_ID, p_revision: 3, p_decision: "approve", p_edits: {} },
        authorization: `Bearer ${h.accessToken}`,
      },
    ]);
  });

  it("records a trimmed rejection reason", async () => {
    const h = await setup();
    expect((await h.post({ ...APPROVE, decision: "reject", reason: "  Wrong section  " })).status).toBe(200);
    expect(h.decided()[0]?.body).toMatchObject({ p_decision: "reject", p_edits: { reason: "Wrong section" } });
  });

  it("accepts a page opened 31 minutes ago (#551)", async () => {
    const h = await setup();
    expect((await h.post(APPROVE, {}, NOW + 31 * 60)).status).toBe(200);
  });

  it("refuses a missing, forged, expired, other-host, other-session or sign-in page CSRF token before any case is read", async () => {
    const h = await setup();
    const tokens = [
      "forged",
      await issueSessionCsrfToken({ host: HOST, secret: SECRET, now: NOW - 9 * 3600, cookieHeader: h.cookie }),
      await issueSessionCsrfToken({ host: "company2.terraoi.app", secret: SECRET, now: NOW, cookieHeader: h.cookie }),
      await issueSessionCsrfToken({ host: HOST, secret: SECRET, now: NOW, cookieHeader: `__Host-toi_session=${"e".repeat(43)}` }),
      await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW }),
    ];
    for (const csrfToken of tokens) {
      const refused = await h.post({ ...APPROVE, csrfToken });
      expect([refused.status, refused.body.error]).toEqual([403, "csrf_invalid"]);
      expect(refused.body.message).toMatch(/copy it first/i);
    }
    expect((await h.post(JSON.stringify(APPROVE))).status).toBe(422);
    expect(h.calls).toHaveLength(0);
  });

  it("refuses another origin, a non-JSON post, an oversized body and a body that is not JSON", async () => {
    const h = await setup();
    expect((await h.post(APPROVE, { origin: "https://company2.terraoi.app" })).status).toBe(403);
    expect((await h.post(APPROVE, { "content-type": "text/plain" })).status).toBe(415);
    expect((await h.post(`{"pad":"${"x".repeat(MAX_DECISION_BODY_BYTES)}"}`)).status).toBe(413);
    expect((await h.post("{not json")).status).toBe(422);
    expect(h.calls).toHaveLength(0);
  });

  it("answers 400 with its own error code to a body that breaks off, before any case is read (#470)", async () => {
    const h = await setup();
    const refused = await h.post(APPROVE, {}, NOW, true);
    expect(refused).toEqual({ status: 400, body: { ok: false, error: "invalid", message: "The decision is not valid. Nothing was saved." } });
    expect(h.calls).toHaveLength(0);
  });

  it.each([
    ["a forged reviewer", { reviewerId: AUTHOR }],
    ["a forged organisation", { organisationId: OTHER_ORG }],
    ["a case type", { caseType: "invented" }],
    ["an answer-point list", { expectedAnswerPoints: ["No source"] }],
    ["no revision", { revision: undefined }],
    ["a revision that is not a count", { revision: 0 }],
    ["an unknown decision", { decision: "publish" }],
    ["a case id that is not an id", { caseId: "UAV-E012" }],
    ["a rejection without a reason", { decision: "reject", reason: "   " }],
    ["a rejection reason that is too long", { decision: "reject", reason: "x".repeat(MAX_REASON_CHARS + 1) }],
  ])("refuses %s as a validation error and leaves the case alone", async (_label, extra) => {
    const h = await setup();
    const refused = await h.post({ ...APPROVE, ...extra });
    expect([refused.status, refused.body.error]).toEqual([422, "invalid"]);
    expect(h.calls).toHaveLength(0);
  });

  const EDIT = { ...APPROVE, decision: "edit", edits: { question: "New text?", citationRequired: false } };
  const APPROVED = { ...EARLIER_APPROVAL, status: "approved", approved_by: AUTHOR, approved_at: "2026-12-01T10:00:00+00:00" };

  it.each<[string, Record<string, unknown>]>([
    ["a draft", {}],
    ["an approved case", APPROVED],
    ["a case whose source was replaced", { source_state: "superseded" }],
    ["a case with nothing to approve", { payload: {}, expected_source_version_ids: [] }],
  ])("sends an edit of %s with the revision and only the edited fields (#674)", async (_what, overrides) => {
    const h = await setup({ read: { body: [detailRow(overrides)] } });
    expect(await h.post(EDIT)).toEqual({ status: 200, body: { ok: true } });
    expect(h.decided().map((call) => call.body)).toEqual([
      { p_organisation_id: ORG, p_case_id: CASE_ID, p_revision: 3, p_decision: "edit", p_edits: EDIT.edits },
    ]);
  });

  it.each<[string, Record<string, unknown>]>([
    ["no edits", { edits: undefined }],
    ["an empty edit", { edits: {} }],
    ["a data class", { edits: { ...EDIT.edits, dataClass: "public" } }],
    ["a source", { edits: { ...EDIT.edits, expectedSource: "Another" } }],
    ["an unknown case type", { edits: { caseType: "invented" } }],
    ["evidence beside it", { evidence: [] }],
  ])("refuses an edit with %s as a validation error and reads nothing", async (_what, extra) => {
    const h = await setup();
    const refused = await h.post({ ...EDIT, ...extra });
    expect([refused.status, refused.body.error]).toEqual([422, "invalid"]);
    expect(h.calls).toHaveLength(0);
  });

  it.each<[string, Record<string, unknown>, number, string]>([
    ["the author's own draft", { created_by: REVIEWER }, 403, "own_draft"],
    ["a rejected case", { ...EARLIER_APPROVAL, last_review_decision: "reject" }, 409, "already_decided"],
    ["a case whose source was revoked", { source_state: "revoked" }, 422, "source_not_current"],
    ["an older version", { revision: 4 }, 409, "stale_case"],
  ])("refuses an edit of %s and sends nothing", async (_what, overrides, status, code) => {
    const h = await setup({ read: { body: [detailRow(overrides)] } });
    const refused = await h.post(EDIT);
    expect([refused.status, refused.body.error]).toEqual([status, code]);
    expect(h.decided()).toHaveLength(0);
  });

  it.each<[string, Record<string, unknown>, number, string, RegExp]>([
    ["a conflict", { code: "22023", details: "stale_case" }, 409, "stale_case", /decided or edited/],
    ["an edit that does not fit", { code: "22023" }, 422, "not_accepted", /edit was not accepted.*Nothing was saved/],
    ["a source revoked since the read", { code: "23514" }, 422, "source_not_current", /cannot be edited.*revoked.*Nothing was saved/],
  ])("tells %s apart when SQL refuses the edit", async (_what, body, status, code, message) => {
    const h = await setup({ decide: { status: 400, body: { message: "relation eval_cases", ...body } } });
    const refused = await h.post(EDIT);
    expect([refused.status, refused.body.error]).toEqual([status, code]);
    expect(refused.body.message).toMatch(message);
    expect(refused.body.message).not.toContain("eval_cases");
  });

  it("answers 404 for a case the read does not return (unknown, other tenant, revoked source)", async () => {
    const h = await setup({ read: { body: [] } });
    const refused = await h.post(APPROVE);
    expect([refused.status, refused.body.error]).toEqual([404, "not_available"]);
    expect(h.decided()).toHaveLength(0);
  });

  it.each([
    ["approved", detailRow({ status: "approved", approved_by: AUTHOR, approved_at: "2026-12-01T10:00:00+00:00" })],
    [
      "rejected",
      detailRow({
        last_review_decision: "reject",
        last_review_edits: { reason: "Synthetic" },
        last_reviewer_id: AUTHOR,
        last_reviewed_at: "2026-12-01T10:00:00+00:00",
      }),
    ],
  ])("answers 409 for a case that is already %s and does not overwrite it", async (_label, row) => {
    const h = await setup({ read: { body: [row] } });
    const refused = await h.post(APPROVE);
    expect([refused.status, refused.body.error]).toEqual([409, "already_decided"]);
    expect(h.decided()).toHaveLength(0);
  });

  it("refuses the author's own draft, and approval of answer points that name no source", async () => {
    const own = await setup({ read: { body: [detailRow({ created_by: REVIEWER })] } });
    const ownRefused = await own.post(APPROVE);
    expect([ownRefused.status, ownRefused.body.error]).toEqual([403, "own_draft"]);
    // Nobody else may be able to read it (ADR-0016), so the message must not send the author to someone.
    expect(ownRefused.body.message).toBe("You drafted this case, so you cannot decide it.");
    expect(own.decided()).toHaveLength(0);

    const row = detailRow({ payload: { expectedAnswerPoints: ["Two passes."] }, expected_source_version_ids: [] });
    const sourceless = await setup({ read: { body: [row] } });
    const refused = await sourceless.post(APPROVE);
    expect([refused.status, refused.body.error]).toEqual([422, "source_missing"]);
    expect(sourceless.decided()).toHaveLength(0);
    expect((await sourceless.post({ ...APPROVE, decision: "reject", reason: "Name a source" })).status).toBe(200);
  });

  const base = detailRow().payload;
  const noEvidence = { ...base, expectedEvidence: [] };
  const refusal = {
    ...noEvidence,
    caseType: "must_refuse",
    expectedAnswerStatus: "refused",
    expectedRefusalKey: "no_evidence",
    citationRequired: false,
  };
  const pilot = { rating: "suggest_correction", correction: "Synthetic" };
  it.each<[string, Record<string, unknown>, string]>([
    ["an F34 draft that needs a citation", { payload: noEvidence }, "evidence_missing"],
    ["one that already holds evidence, which SQL refuses too", {}, "evidence_missing"],
    ["one with no evidence key", { payload: { ...base, expectedEvidence: undefined } }, "evidence_missing"],
    ["one that does not say whether it needs a citation", { payload: { ...noEvidence, citationRequired: undefined } }, "invalid_when_approved"],
    ["a refusal that still claims to need a citation", { payload: { ...refusal, citationRequired: true } }, "citation_flag_wrong"],
    ["a refusal without a refusal key", { payload: { ...refusal, expectedRefusalKey: undefined } }, "invalid_when_approved"],
    ["a refusal that does not say whether it needs a citation", { payload: { ...refusal, citationRequired: undefined } }, "invalid_when_approved"],
    ["a case whose source was revoked", { source_state: "revoked" }, "source_not_current"],
    ["a case whose source was replaced", { source_state: "superseded" }, "source_not_current"],
    ["a case whose evidence no longer holds", { source_state: "evidence_outdated" }, "source_not_current"],
    ["a pilot draft whose named source was revoked", { origin: "pilot", payload: pilot, source_state: "revoked" }, "source_not_current"],
    ["empty content", { payload: {}, expected_source_version_ids: [] }, "answer_points_missing"],
  ])("refuses approval of %s and saves nothing; rejecting stays possible", async (_label, overrides, code) => {
    const h = await setup({ read: { body: [detailRow(overrides)] } });
    const refused = await h.post(APPROVE);
    expect([refused.status, refused.body.error]).toEqual([422, code]);
    expect(refused.body.message).not.toMatch(/reject/i);
    expect(h.decided()).toHaveLength(0);
    expect((await h.post({ ...APPROVE, decision: "reject", reason: "Synthetic" })).status).toBe(200);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a must-refuse case that needs no citation", { payload: refusal }],
    ["a refusal for an unavailable service", { payload: { ...refusal, expectedAnswerStatus: "unavailable", expectedRefusalKey: "unavailable" } }],
    ["a clarification case that needs no citation", { payload: { ...noEvidence, caseType: "needs_clarification", expectedAnswerStatus: "partial", citationRequired: false } }],
    ["a pilot draft that says it needs no citation", { origin: "pilot", payload: { ...pilot, citationRequired: false }, expected_source_version_ids: [], source_state: "none" }],
    ["a pilot draft that says nothing about citations", { origin: "pilot", payload: pilot, expected_source_version_ids: [], source_state: "none" }],
    ["a pilot draft that says it needs a citation", { origin: "pilot", payload: { ...pilot, citationRequired: true }, expected_source_version_ids: [], source_state: "none" }],
  ])("approves %s without evidence", async (_label, overrides) => {
    const h = await setup({ read: { body: [detailRow(overrides)] } });
    expect((await h.post(APPROVE)).status).toBe(200);
    expect(h.decided()).toHaveLength(1);
  });

  it.each(["revoked", "superseded", "evidence_outdated"])("lets an approved case whose source state is %s be rejected, not approved", async (source_state) => {
    const h = await setup({ read: { body: [detailRow({ ...EARLIER_APPROVAL, source_state })] } });
    const refused = await h.post(APPROVE);
    expect([refused.status, refused.body.error]).toEqual([422, "source_not_current"]);
    expect(h.decided()).toHaveLength(0);
    expect((await h.post({ ...APPROVE, decision: "reject", reason: "Source withdrawn" })).status).toBe(200);
    expect(h.decided()).toHaveLength(1);
  });

  it.each(["revoked", "superseded", "evidence_outdated"])("lets a case edited earlier be rejected, not approved, once its source state is %s", async (source_state) => {
    const h = await setup({ read: { body: [detailRow({ ...EARLIER_APPROVAL, last_review_decision: "edit", source_state })] } });
    const refused = await h.post(APPROVE);
    expect([refused.status, refused.body.error]).toEqual([422, "source_not_current"]);
    expect(h.decided()).toHaveLength(0);
    expect((await h.post({ ...APPROVE, decision: "reject", reason: "Source withdrawn" })).status).toBe(200);
    expect(h.decided()).toHaveLength(1);
  });

  const AGAIN = { ...APPROVE, sourceVersionIds: [NEW_VERSION_ID] };
  const returned = (overrides: Record<string, unknown> = {}) => ({
    body: [detailRow({ ...REFUSAL, ...EARLIER_APPROVAL, source_state: "superseded", ...overrides })],
  });

  it.each(["superseded", "evidence_outdated"])("approves a refusal case again for the versions read when its source state is %s (ADR-0018)", async (source_state) => {
    const h = await setup({ read: returned({ source_state }) });
    expect((await h.post(AGAIN)).status).toBe(200);
    const sent = h.calls.filter((call) => call.rpc.startsWith("approve") || call.rpc.startsWith("review"));
    expect(sent.map((call) => [call.rpc, call.body])).toEqual([
      ["approve_eval_case_again_v1", { p_organisation_id: ORG, p_case_id: CASE_ID, p_revision: 3, p_source_version_ids: [NEW_VERSION_ID] }],
    ]);
  });

  it.each<[string, Record<string, unknown>, Record<string, unknown>, number, string]>([
    ["an approval that names no version", {}, { sourceVersionIds: undefined }, 422, "source_not_current"],
    ["an empty list of versions", {}, { sourceVersionIds: [] }, 422, "invalid"],
    ["versions together with evidence", {}, { evidence: [{ sourceVersionId: VERSION_ID, chunkId: CHUNK, quotedText: "Grid" }] }, 422, "invalid"],
    ["a case that takes evidence", { case_type: "answerable", payload: detailRow().payload }, {}, 422, "source_not_current"],
    ["a case that takes evidence but holds none", { case_type: "answerable", ...NO_CITATION }, {}, 422, "source_not_current"],
    ["a refusal that needs a citation", { payload: { ...REFUSAL.payload, citationRequired: true } }, {}, 422, "source_not_current"],
    ["a refusal that holds evidence", { payload: { ...REFUSAL.payload, expectedEvidence: detailRow().payload.expectedEvidence } }, {}, 422, "source_not_current"],
    ["a case whose source was revoked", { source_state: "revoked" }, {}, 422, "source_not_current"],
    ["a case whose source did not change", { source_state: "current" }, {}, 422, "not_approved_again"],
    ["the author's own case", { created_by: REVIEWER }, {}, 403, "own_draft"],
    ["an older revision", {}, { revision: 2 }, 409, "stale_case"],
  ])("refuses to approve again: %s", async (_label, row, posted, status, code) => {
    const h = await setup({ read: returned(row) });
    const refused = await h.post({ ...AGAIN, ...posted });
    expect([refused.status, refused.body.error]).toEqual([status, code]);
    expect(h.calls.some((call) => call.rpc === "approve_eval_case_again_v1")).toBe(false);
  });

  it.each([
    ["other versions are published by now", { status: 400, body: { code: "22023", message: "x", details: "stale_case" } }, 409, "stale_case", /case or its source changed.*nothing was saved/i],
    ["the source has no current version", { status: 400, body: { code: "23514", message: "x" } }, 422, "source_not_current", /nothing was saved/i],
    ["SQL does not accept it", { status: 400, body: { code: "22023", message: "x" } }, 422, "not_accepted", /nothing was saved/i],
    ["the permission is gone", { status: 403, body: { code: "42501", message: "x" } }, 403, "not_permitted", /nothing was saved/i],
    ["the reply is not the empty one expected", { body: "synthetic" }, 503, "unavailable", /reload this page to see whether/i],
    ["the database fails", { status: 500, body: {} }, 503, "unavailable", /reload this page to see whether/i],
  ])("says what happened when %s", async (_label, decide, status, code, message) => {
    const h = await setup({ read: returned(), decide });
    const refused = await h.post(AGAIN);
    expect([refused.status, refused.body.error]).toEqual([status, code]);
    expect(refused.body.message).toMatch(message);
  });

  it("keeps a rejection final whatever the source state, and an approval closed while it counts (#674)", async () => {
    const rejected = { ...EARLIER_APPROVAL, last_review_decision: "reject" };
    const cases = [
      { ...rejected, source_state: "revoked" },
      { ...rejected, source_state: "superseded" },
      { ...rejected, source_state: "evidence_outdated" },
      { ...rejected, source_state: "current" },
      { ...EARLIER_APPROVAL, status: "approved", approved_by: AUTHOR, approved_at: "2026-12-01T10:00:00+00:00" },
    ];
    for (const row of cases) {
      const h = await setup({ read: { body: [detailRow(row)] } });
      const refused = await h.post({ ...APPROVE, decision: "reject", reason: "Synthetic" });
      expect([refused.status, refused.body.error]).toEqual([409, "already_decided"]);
      expect(h.decided()).toHaveLength(0);
    }
  });

  it("says that the source changed when SQL refuses the approval for it, not that there is an outage", async () => {
    const h = await setup({ decide: { status: 400, body: { code: "23514", message: "relation eval_cases" } } });
    const refused = await h.post(APPROVE);
    expect([refused.status, refused.body.error]).toEqual([422, "source_not_current"]);
    expect(refused.body.message).toMatch(/revoked or replaced.*evidence.*nothing was saved/i);
    expect(refused.body.message).not.toMatch(/temporarily|eval_cases/);
  });

  const EDITED = { ...EARLIER_APPROVAL, last_review_decision: "edit" };

  it("takes a decision on a case after an edit: approving is a separate decision (#674)", async () => {
    const plain = await setup({ read: { body: [detailRow({ ...NO_CITATION, ...EDITED })] } });
    expect((await plain.post(APPROVE)).status).toBe(200);
    expect(plain.decided()).toHaveLength(1);
    const rejected = await setup({ read: { body: [detailRow(EDITED)] } });
    expect((await rejected.post({ ...APPROVE, decision: "reject", reason: "Synthetic" })).status).toBe(200);
  });

  it("answers a conflict for a decision on an older version of the case, and sends nothing (#674)", async () => {
    for (const body of [APPROVE, { ...APPROVE, decision: "reject", reason: "Synthetic" }, { ...APPROVE, evidence: [QUOTE] }]) {
      const h = await setup({ read: { body: [detailRow({ ...EDITED, revision: 4 })] } });
      const refused = await h.post(body);
      expect([refused.status, refused.body.error]).toEqual([409, "stale_case"]);
      expect(refused.body.message).toMatch(/decided or edited after you opened it\. Nothing was saved\..*reload/);
      expect(h.calls.map((call) => call.rpc)).toEqual(["get_eval_case_review_v2"]);
    }
  });

  it("sends the revision the page showed, and passes on the conflict SQL finds under its lock (#674)", async () => {
    const h = await setup({ decide: { status: 400, body: { code: "22023", message: "relation eval_cases", details: "stale_case" } } });
    const refused = await h.post(APPROVE);
    expect(h.decided()[0]?.body.p_revision).toBe(3);
    expect([refused.status, refused.body.error]).toEqual([409, "stale_case"]);
    expect(refused.body.message).toMatch(/copy it first/);
  });

  it("does not call a decision SQL does not accept an outage", async () => {
    const h = await setup({ decide: { status: 400, body: { code: "22023", message: "relation eval_cases", details: null } } });
    const refused = await h.post(APPROVE);
    expect([refused.status, refused.body.error]).toEqual([422, "not_accepted"]);
    expect(refused.body.message).toMatch(/not accepted.*Nothing was saved/);
  });

  const QUOTE = { sourceVersionId: VERSION_ID, chunkId: CHUNK, quotedText: "flown in two passes.\r\nThe wind" };
  const WITH_EVIDENCE = { ...APPROVE, evidence: [QUOTE] };
  const needsEvidence = detailRow({ payload: noEvidence });

  it("approves with evidence as the signed-in user, and sends only ids and quotes (ADR-0018)", async () => {
    const h = await setup({ read: { body: [needsEvidence] } });
    expect(await h.post(WITH_EVIDENCE)).toEqual({ status: 200, body: { ok: true } });
    expect(h.approved()).toEqual([
      {
        rpc: "approve_eval_case_with_evidence_v2",
        body: { p_organisation_id: ORG, p_case_id: CASE_ID, p_revision: 3, p_evidence: [QUOTE] },
        authorization: `Bearer ${h.accessToken}`,
      },
    ]);
    expect(h.decided()).toHaveLength(0);
  });

  it.each(["superseded", "evidence_outdated"])("approves an approved case again with new evidence when its source state is %s", async (source_state) => {
    const h = await setup({ read: { body: [detailRow({ ...EARLIER_APPROVAL, source_state })] } });
    expect((await h.post(WITH_EVIDENCE)).status).toBe(200);
    expect(h.approved()).toHaveLength(1);
  });

  it("takes ten quotes of the longest length, in the characters that take the most room", async () => {
    // JSON writes this character as six bytes, more than any other a passage can hold.
    const quotedText = "\u0001".repeat(3999) + "x";
    const h = await setup({ read: { body: [needsEvidence] }, passage: { body: [passageRow({ o_body_text: quotedText })] } });
    expect((await h.post({ ...WITH_EVIDENCE, evidence: Array(10).fill({ ...QUOTE, quotedText }) })).status).toBe(200);
    expect(h.approved()).toHaveLength(1);
  });

  it.each<[string, Record<string, unknown>]>([
    ["a forged span", { evidence: [{ ...QUOTE, span: { startChar: 0, endChar: 4 } }] }],
    ["a forged data class", { evidence: [{ ...QUOTE, dataClass: "public" }] }],
    ["a forged class beside the evidence", { dataClass: "public" }],
    ["a forged reviewer", { reviewerId: AUTHOR }],
    ["no quotes", { evidence: [] }],
    ["eleven quotes", { evidence: Array(11).fill(QUOTE) }],
    ["a quote over the limit", { evidence: [{ ...QUOTE, quotedText: "x".repeat(4001) }] }],
    ["a blank quote", { evidence: [{ ...QUOTE, quotedText: " \u200b" }] }],
    ["evidence with a rejection", { decision: "reject", reason: "Synthetic" }],
  ])("refuses %s as a validation error and reads nothing", async (_label, extra) => {
    const h = await setup({ read: { body: [needsEvidence] } });
    const refused = await h.post({ ...WITH_EVIDENCE, ...extra });
    expect([refused.status, refused.body.error]).toEqual([422, "invalid"]);
    expect(h.calls).toHaveLength(0);
  });

  it("checks the CSRF token before it reads a case or a passage", async () => {
    const h = await setup();
    const refused = await h.post({ ...WITH_EVIDENCE, csrfToken: "forged" });
    expect([refused.status, refused.body.error]).toEqual([403, "csrf_invalid"]);
    expect(refused.body.message).toMatch(/quotes/);
    expect(h.calls).toHaveLength(0);
  });

  it.each<[string, Record<string, unknown>, number, string]>([
    ["the reviewer's own draft", { created_by: REVIEWER }, 403, "own_draft"],
    ["a case that already has a decision", { ...EARLIER_APPROVAL, last_review_decision: "reject" }, 409, "already_decided"],
    ["a case whose source was revoked", { source_state: "revoked" }, 422, "source_not_current"],
    ["a case that expects a refusal", { payload: refusal }, 422, "takes_no_evidence"],
    ["a pilot case", { origin: "pilot", payload: pilot }, 422, "takes_no_evidence"],
    ["a case the format would refuse", { payload: { ...noEvidence, expectedClaimTypes: ["source_fact", "source_fact"] } }, 422, "invalid_when_approved"],
  ])("refuses evidence for %s and saves nothing", async (_label, overrides, status, code) => {
    const h = await setup({ read: { body: [detailRow(overrides)] } });
    const refused = await h.post(WITH_EVIDENCE);
    expect([refused.status, refused.body.error]).toEqual([status, code]);
    expect(h.calls.map((call) => call.rpc)).toEqual(["get_eval_case_review_v2"]);
  });

  it("names the quote that is not in its passage, and sends no approval", async () => {
    const h = await setup({ read: { body: [needsEvidence] } });
    const refused = await h.post({ ...WITH_EVIDENCE, evidence: [QUOTE, { ...QUOTE, quotedText: "three passes" }] });
    expect([refused.status, refused.body.error]).toEqual([422, "quote_not_found"]);
    expect(refused.body.message).toMatch(/^Quote 2: .*Nothing was saved\.$/);
    expect(h.approved()).toHaveLength(0);
  });

  it.each<[string, Reply, number, string, RegExp]>([
    ["no permission or a passage they may not cite", { status: 403, body: { code: "42501", message: "relation eval_cases" } }, 403, "not_permitted", /permission.*Nothing was saved/],
    ["a source revoked since the read", { status: 400, body: { code: "23514", message: "relation eval_cases" } }, 422, "source_revoked", /revoked.*Nothing was saved/],
    ["a decision made since the read", { status: 400, body: { code: "22023", message: "relation eval_cases", details: "stale_case" } }, 409, "stale_case", /decided or edited.*Nothing was saved.*quotes again/],
    ["evidence that does not fit", { status: 400, body: { code: "22023", message: "relation eval_cases" } }, 422, "not_accepted", /not accepted.*Nothing was saved/],
    ["an outage", { status: 500, body: { message: "relation eval_cases" } }, 503, "unavailable", /quotes.*another tab/],
  ])("tells %s apart, with no database detail", async (_label, approve, status, code, message) => {
    const h = await setup({ read: { body: [needsEvidence] }, approve });
    const refused = await h.post(WITH_EVIDENCE);
    expect([refused.status, refused.body.error]).toEqual([status, code]);
    expect(refused.body.message).toMatch(message);
    expect(refused.body.message).not.toMatch(/eval_cases|typed a reason/);
  });

  it("wires the route to the bindings: PostgREST under /rest/v1, and no session without them", async () => {
    const env = { SUPABASE_URL: "https://project.supabase.test/", SUPABASE_ANON_KEY: "synthetic-key", IDENTITY_SESSION_KEY: SECRET };
    const deps = decisionHttpDeps(env);
    expect(deps.rpc).toEqual({ postgrestBaseUrl: "https://project.supabase.test/rest/v1", publishableKey: "synthetic-key" });
    expect(deps.signingSecret).toBe(SECRET);
    expect(Math.abs(deps.now() - Date.now() / 1000)).toBeLessThan(5);

    const send = (origin: string) =>
      POST(
        new Request(`https://${HOST}/evals/decide`, {
          method: "POST",
          headers: { origin, "content-type": "application/json" },
          body: JSON.stringify({ ...APPROVE, csrfToken: "synthetic" }),
        }),
      );
    expect((await send(`https://${HOST}`)).status).toBe(401);
    expect((await send("https://company2.terraoi.app")).status).toBe(403);
  });

  it("answers 422 for a case whose stored content is not recognised, and does not call it an outage", async () => {
    const h = await setup({ read: { body: [detailRow({ payload: { hiddenNote: "synthetic-stored-text" } })] } });
    const refused = await h.post(APPROVE);
    expect([refused.status, refused.body.error]).toEqual([422, "payload_unrecognised"]);
    expect(refused.body.message).not.toMatch(/temporarily|try again|drafted again|synthetic-stored-text/i);
    expect(h.decided()).toHaveLength(0);
  });

  it("tells no permission (403) from an outage (503), with no database detail", async () => {
    const denied = await setup({ decide: { status: 403, body: { code: "42501", message: "relation eval_cases" } } });
    const refused = await denied.post(APPROVE);
    expect([refused.status, refused.body.error]).toEqual([403, "not_permitted"]);
    // SQL gives one code for no permission and for a source revoked since the read, so name both.
    expect(refused.body.message).toMatch(/permission.*source/i);
    expect(JSON.stringify(refused.body)).not.toMatch(/42501|eval_cases/);

    const failure = { status: 500, body: { message: `boom ${VERSION_ID}` } };
    for (const options of [{ read: failure }, { decide: failure }]) {
      const down = await (await setup(options)).post(APPROVE);
      expect([down.status, down.body.error]).toEqual([503, "unavailable"]);
      expect(JSON.stringify(down.body)).not.toContain("boom");
    }
  });

  it("refuses a suspended member and a visitor without a session, with no case read", async () => {
    const suspended = await setup({ membership: "suspended" });
    expect((await suspended.post(APPROVE)).status).toBe(403);
    expect(suspended.calls).toHaveLength(0);
    const anonymous = await setup();
    expect((await anonymous.post(APPROVE, { cookie: "" })).status).toBe(401);
    expect(anonymous.calls).toHaveLength(0);
  });
});
