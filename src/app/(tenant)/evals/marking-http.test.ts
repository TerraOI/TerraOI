import { afterEach, describe, expect, it, vi } from "vitest";

import { contextFor } from "@/platform/chat/chat-fixtures";
import type { ChatSessionRead } from "@/platform/chat/http";
import { issueSessionCsrfToken } from "@/platform/identity/csrf";
import { brokenOff } from "@/platform/identity/request-fixtures";
import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { POST } from "./mark/route";
import { handleMarkPost } from "./marking-http";
import { RUN_ID } from "./marking-fixtures";
import { AUTHOR, CASE_ID, ORG } from "./review-fixtures";

// POST /evals/mark through the real CSRF check and the real RPC client; the session and the database behind
// PostgREST are faked. Synthetic ids, keys and tokens only.

const HOST = "company1.terraoi.app";
const NOW = 1_800_000_000;
const SECRET = "synthetic-signing-secret-0123456789abcdef";
const COOKIE = `__Host-toi_session=${"a".repeat(43)}`;
const TOKEN = "synthetic-access-token";
const MARK = { runId: RUN_ID, caseId: CASE_ID, correct: true, unsupportedClaims: 2 };
const csrfFor = (overrides: Partial<Parameters<typeof issueSessionCsrfToken>[0]> = {}) =>
  issueSessionCsrfToken({ host: HOST, secret: SECRET, now: NOW, cookieHeader: COOKIE, ...overrides });

function setup(options: { reply?: Response; session?: ChatSessionRead } = {}) {
  const calls: { url: string; body: unknown; authorization: string | undefined }[] = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(String(init?.body)), authorization: (init?.headers as Record<string, string>).authorization });
    return options.reply ?? new Response(null, { status: 204 });
  };
  const post = async (body: Record<string, unknown> | string, headers: Record<string, string> = {}, broken = false) => {
    const request = new Request(`https://${HOST}/evals/mark`, {
      method: "POST",
      headers: { cookie: COOKIE, origin: `https://${HOST}`, "content-type": "application/json", ...headers },
      body: typeof body === "string" ? body : JSON.stringify({ csrfToken: await csrfFor(), ...body }),
    });
    const response = await handleMarkPost(broken ? await brokenOff(request) : request, {
      session: async () => options.session ?? { ok: true, context: contextFor(), accessToken: TOKEN },
      signingSecret: SECRET,
      now: () => NOW,
      rpc: { postgrestBaseUrl: "http://127.0.0.1:1", publishableKey: "synthetic-publishable-key", fetchImpl },
    });
    return { status: response.status, body: (await response.json()) as { ok: boolean; error?: string; message?: string } };
  };
  return { post, calls };
}

afterEach(() => vi.restoreAllMocks());

describe("POST /evals/mark", () => {
  it("records the mark as the signed-in lead in the host's organisation, and sends no author or time", async () => {
    const h = setup();
    expect(await h.post(MARK)).toEqual({ status: 200, body: { ok: true } });
    expect(h.calls).toEqual([
      {
        url: expect.stringMatching(/\/rpc\/record_eval_mark_v1$/),
        body: { p_organisation_id: ORG, p_run_id: RUN_ID, p_case_id: CASE_ID, p_correct: true, p_unsupported_claims: 2 },
        authorization: `Bearer ${TOKEN}`,
      },
    ]);
  });

  it("refuses a CSRF token that is missing, forged, expired, or of another host or session", async () => {
    const h = setup();
    const tokens = [
      "forged",
      await csrfFor({ now: NOW - 9 * 3600 }),
      await csrfFor({ host: "company2.terraoi.app" }),
      await csrfFor({ cookieHeader: `__Host-toi_session=${"e".repeat(43)}` }),
    ];
    for (const csrfToken of tokens) {
      const refused = await h.post({ ...MARK, csrfToken });
      expect([refused.status, refused.body.error]).toEqual([403, "csrf_invalid"]);
    }
    expect((await h.post(JSON.stringify(MARK))).status).toBe(422);
    expect(h.calls).toHaveLength(0);
  });

  it("refuses another origin, a non-JSON post, an oversized body, broken JSON and a body that breaks off (#470)", async () => {
    const h = setup();
    expect((await h.post(MARK, { origin: "https://company2.terraoi.app" })).status).toBe(403);
    expect((await h.post(MARK, { "content-type": "text/plain" })).status).toBe(415);
    expect((await h.post(`{"pad":"${"x".repeat(8 * 1024)}"}`)).status).toBe(413);
    expect((await h.post("{not json")).status).toBe(422);
    expect((await h.post(MARK, {}, true)).status).toBe(400);
    expect(h.calls).toHaveLength(0);
  });

  it.each([
    ["a forged author", { markedBy: AUTHOR }],
    ["a forged organisation", { organisationId: "22222222-2222-4222-8222-222222222222" }],
    ["a run id that is not an id", { runId: "run-1" }],
    ["no word on correctness", { correct: undefined }],
    ["a correctness that is not yes, no or null", { correct: "yes" }],
    ["a negative count", { unsupportedClaims: -1 }],
    ["a count that is not whole", { unsupportedClaims: 1.5 }],
    ["a count beyond any answer", { unsupportedClaims: 1000 }],
  ])("refuses %s as a validation error and records nothing", async (_label, extra) => {
    const h = setup();
    const refused = await h.post({ ...MARK, ...extra });
    expect([refused.status, refused.body.error]).toEqual([422, "invalid"]);
    expect(h.calls).toHaveLength(0);
  });

  it.each<[string, ChatSessionRead, number]>([
    ["no session", { ok: false, reason: "no_session" }, 401],
    ["a suspended member", { ok: false, reason: "membership_not_active" }, 403],
    ["an outage", { ok: false, reason: "backend_failure" }, 503],
    ["a session without a token", { ok: true, context: contextFor(), accessToken: null }, 503],
  ])("answers %s safely and records nothing", async (_label, session, status) => {
    const h = setup({ session });
    expect((await h.post(MARK)).status).toBe(status);
    expect(h.calls).toHaveLength(0);
  });

  it.each([
    ["42501", 403, "not_permitted"],
    ["23514", 409, "run_not_markable"],
    ["22023", 503, "unavailable"],
  ])("answers SQLSTATE %s with %i, and repeats nothing of the database's text in it or in a log", async (code, status, error) => {
    const logs = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level));
    const h = setup({ reply: Response.json({ code, message: "SYNTHMARK", details: "SYNTHMARK" }, { status: 400 }) });
    const refused = await h.post(MARK);
    expect([refused.status, refused.body.error]).toEqual([status, error]);
    expect(JSON.stringify([refused.body, ...logs.map((spy) => spy.mock.calls)])).not.toContain("SYNTHMARK");
  });

  it("the route itself refuses a post from another origin", async () => {
    const request = new Request(`https://${HOST}/evals/mark`, { method: "POST", headers: { origin: "https://example.test" }, body: "{}" });
    expect((await POST(request)).status).toBe(403);
  });
});
