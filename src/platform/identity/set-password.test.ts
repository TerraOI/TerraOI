import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ROUTED_HOST_HEADER } from "@/platform/tenancy/page-host";

import { buildIdentityPorts, type FetchImpl } from "./adapters";
import { issueCsrfToken, issueSessionCsrfToken } from "./csrf";
import { brokenOff } from "./request-fixtures";
import { issueSession, SESSION_COOKIE_BASE } from "./session";
import { createUserSessionRevoker, type SessionSql } from "./session-db";
import {
  buildSetPasswordView,
  handleSetPassword,
  MIN_PASSWORD_LENGTH,
  SET_PASSWORD_PATH,
  type SetPasswordPorts,
} from "./set-password";
import { issueSetPasswordGrant, SET_PASSWORD_GRANT_COOKIE_BASE } from "./set-password-grant";
import { createTokenCipher, type SessionStore, type StoredSession } from "./session-store";

/**
 * T-201 / #181 B1: the set-password half of recovery. A completed recovery link issues a session and
 * lands here; this surface calls GoTrue's `PUT /auth/v1/user` with that session's access token so
 * the forgotten password is actually replaced.
 */

const SECRET = "synthetic-test-secret-not-a-real-key-0000000000";
const CIPHER = { currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-000000000" } };
const NOW = 1_800_000_000;
const HOST_A = "company1.terraoi.app";
const C1 = "11111111-1111-4111-8111-111111111111";
const OWNER1 = "00000000-0000-4000-8000-0000000000a1";
const NEW_PASSWORD = "correct-horse-battery-staple";

function fakeJwt(what: string, sub: string): string {
  const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
  return `${b64('{"alg":"ES256","typ":"JWT"}')}.${b64(`{"sub":"${sub}"}`)}.${b64(`synthetic-signature-${what}`)}`;
}
const JWT_IN_TEXT = /eyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/;

function memoryStore(): SessionStore & { rows: Map<string, StoredSession> } {
  const rows = new Map<string, StoredSession>();
  return {
    rows,
    async insert({ sessionKey, session }) {
      rows.set(sessionKey, session);
    },
    async find({ sessionKey }) {
      return rows.get(sessionKey) ?? null;
    },
    async revoke(sessionKey, at) {
      const row = rows.get(sessionKey);
      if (row) rows.set(sessionKey, { ...row, revokedAt: at });
    },
    async replaceTokens(sessionKey, replacement) {
      const row = rows.get(sessionKey);
      if (!row || row.revokedAt !== null) return false;
      rows.set(sessionKey, { ...row, ...replacement });
      return true;
    },
  };
}

interface Harness {
  ports: SetPasswordPorts;
  store: SessionStore & { rows: Map<string, StoredSession> };
  updates: Array<{ accessToken: string; password: string }>;
  updateResult: "updated" | "rejected" | "refused";
  /** The save ends without an answer. */
  boom: boolean;
  /** Every revocation call, and what each one answers in turn ("ran" once the list is used up). */
  revocations: Array<{ userId: string; host: string; now: number }>;
  revokeAnswers: Array<"ran" | "false" | "throw">;
  /** Provider and revocation calls in the order they happened. */
  order: string[];
  allowRequest: boolean;
  limiterKeys: Array<{ host: string; material: string }>;
  sessionCookie: string;
  grantCookie: string;
}

async function harness(overrides: Partial<Harness> = {}): Promise<Harness> {
  const store = memoryStore();
  const cipher = createTokenCipher(CIPHER);
  const issued = await issueSession({
    userId: OWNER1,
    host: HOST_A,
    tokens: {
      accessToken: fakeJwt("access", OWNER1),
      refreshToken: fakeJwt("refresh", OWNER1),
      expiresAt: NOW + 3600,
    },
    store,
    cipher,
    now: NOW,
    secureTransport: true,
  });
  const grant = await issueSetPasswordGrant({
    host: HOST_A,
    userId: OWNER1,
    secret: SECRET,
    now: NOW,
    secureTransport: true,
  });
  const state: Harness = {
    ports: {} as SetPasswordPorts,
    store,
    updates: [],
    updateResult: "updated",
    boom: false,
    revocations: [],
    revokeAnswers: [],
    order: [],
    allowRequest: true,
    limiterKeys: [],
    sessionCookie: `${issued.cookie.name}=${issued.cookie.value}`,
    grantCookie: `${grant.name}=${grant.value}`,
    ...overrides,
  };
  state.ports = {
    now: () => NOW,
    signingSecret: () => SECRET,
    sessionStore: () => state.store,
    tokenCipher: () => cipher,
    tokenRefresher: () => ({ refresh: async () => null }),
    findHost: async (host) => (host === HOST_A ? { organisationId: C1, organisationStatus: "active" } : null),
    revokeUserSessions: async (input) => {
      state.order.push("revoke");
      state.revocations.push(input);
      const answer = state.revokeAnswers.shift() ?? "ran";
      if (answer === "throw") throw new Error(`session store down for ${input.userId}`);
      if (answer === "false") return false;
      // As `revoke_user_sessions_v1` does it: every live row of the user, the calling session included.
      for (const [key, row] of state.store.rows) {
        if (row.userId === input.userId && row.revokedAt === null) state.store.rows.set(key, { ...row, revokedAt: input.now });
      }
      return true;
    },
    updatePassword: async (input) => {
      state.order.push("update");
      if (state.boom) throw new Error("provider unavailable");
      state.updates.push(input);
      return state.updateResult;
    },
    rateLimitKey: async (input) => {
      state.limiterKeys.push(input);
      return `${input.host}|${input.material}`;
    },
    allowIpRequest: async () => true,
    allowRequest: async () => state.allowRequest,
  };
  return state;
}

const locationOf = (response: Response) => new URL(response.headers.get("location") as string);
const outcomeOf = (response: Response) => locationOf(response).searchParams.get("outcome");

/** After a saved password the browser keeps neither the session nor the grant. */
function expectSignedOut(response: Response) {
  const cookies = response.headers.getSetCookie();
  expect(cookies.map((cookie) => cookie.split("=")[0])).toEqual([`__Host-${SESSION_COOKIE_BASE}`, `__Host-${SET_PASSWORD_GRANT_COOKIE_BASE}`]);
  for (const cookie of cookies) expect(cookie).toMatch(/^[^=]+=;.*Max-Age=0/i);
}

async function post(input: {
  password?: string;
  confirm?: string;
  csrf?: string | null;
  origin?: string | null;
  cookie?: string | null;
  now?: number;
  scheme?: "http" | "https";
  broken?: boolean;
  configure?: (h: Harness) => void;
} = {}) {
  const h = await harness();
  if (input.configure) input.configure(h);
  const cookieHeader = input.cookie ?? `${h.sessionCookie}; ${h.grantCookie}`;
  const issued = await issueSessionCsrfToken({ host: HOST_A, secret: SECRET, now: input.now ?? NOW, cookieHeader });
  const csrf = input.csrf === null ? undefined : (input.csrf ?? issued ?? undefined);
  const params = new URLSearchParams();
  if (input.password !== undefined) params.set("password", input.password);
  else params.set("password", NEW_PASSWORD);
  if (input.confirm !== undefined) params.set("confirm", input.confirm);
  else params.set("confirm", input.password ?? NEW_PASSWORD);
  if (csrf !== undefined) params.set("csrf_token", csrf);

  const headers = new Headers();
  if (input.origin !== null) headers.set("origin", input.origin ?? `https://${HOST_A}`);
  headers.set("content-type", "application/x-www-form-urlencoded");
  if (input.cookie !== null) {
    headers.set("cookie", cookieHeader);
  }

  const request = new Request(`${input.scheme ?? "https"}://${HOST_A}/auth/set-password`, {
    method: "POST",
    headers,
    body: params.toString(),
  });
  const response = await handleSetPassword({ request: input.broken === true ? await brokenOff(request) : request, ports: h.ports });
  return { response, h };
}

describe("SET_PASSWORD_PATH", () => {
  it("is the account surface the packet owns", () => {
    expect(SET_PASSWORD_PATH).toBe("/account/set-password");
  });
});

describe("buildSetPasswordView", () => {
  it("issues a CSRF token when the recovery session and grant are live on this host", async () => {
    const h = await harness();
    const view = await buildSetPasswordView({
      request: new Request(`https://${HOST_A}${SET_PASSWORD_PATH}`, {
        headers: { cookie: `${h.sessionCookie}; ${h.grantCookie}` },
      }),
      ports: h.ports,
    });
    expect(view.kind).toBe("form");
    if (view.kind !== "form") return;
    expect(view.host).toBe(HOST_A);
    expect(view.csrfToken.length).toBeGreaterThan(20);
    expect((await post({ csrf: view.csrfToken, cookie: `${h.sessionCookie}; ${h.grantCookie}`, configure: (s) => { s.store = h.store; } })).response.status).toBe(303);
    expect(view.outcome).toBeNull();
  });

  it("without a session redirects to login, never a form for nobody", async () => {
    const h = await harness();
    const view = await buildSetPasswordView({
      request: new Request(`https://${HOST_A}${SET_PASSWORD_PATH}`),
      ports: h.ports,
    });
    expect(view.kind).toBe("redirect");
    if (view.kind !== "redirect") return;
    expect(outcomeOf(view.response)).toBe("unavailable");
  });

  it("an ordinary signed-in session without the recovery grant never gets the form", async () => {
    const h = await harness();
    const view = await buildSetPasswordView({
      request: new Request(`https://${HOST_A}${SET_PASSWORD_PATH}`, {
        headers: { cookie: h.sessionCookie },
      }),
      ports: h.ports,
    });
    // Exactly this: no CSRF token travels with it.
    expect(view).toEqual({ kind: "expired" });
  });

  it("gives a host that is not a live tenant a bare 404, even with a live session and grant", async () => {
    const h = await harness();
    const view = await buildSetPasswordView({
      request: new Request(`https://nosuch.terraoi.app${SET_PASSWORD_PATH}`, {
        headers: { cookie: `${h.sessionCookie}; ${h.grantCookie}` },
      }),
      ports: h.ports,
    });
    expect(view.kind).toBe("redirect");
    if (view.kind !== "redirect") return;
    expect(view.response.status).toBe(404);
    expect(view.response.headers.get("location")).toBeNull();
    expect(view.response.headers.getSetCookie()).toHaveLength(0);
  });
});

describe("handleSetPassword (POST /auth/set-password)", () => {
  it("gives a host that is not a live tenant a bare 404 before any session, limiter or provider work", async () => {
    const h = await harness();
    const host = "nosuch.terraoi.app";
    const cookieHeader = `${h.sessionCookie}; ${h.grantCookie}`;
    const csrf = (await issueSessionCsrfToken({ host, secret: SECRET, now: NOW, cookieHeader })) as string;
    const response = await handleSetPassword({
      request: new Request(`https://${host}/auth/set-password`, {
        method: "POST",
        headers: {
          origin: `https://${host}`,
          "content-type": "application/x-www-form-urlencoded",
          cookie: `${h.sessionCookie}; ${h.grantCookie}`,
        },
        body: new URLSearchParams({ csrf_token: csrf, password: NEW_PASSWORD, confirm: NEW_PASSWORD }).toString(),
      }),
      ports: h.ports,
    });
    expect(response.status).toBe(404);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.getSetCookie()).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
    expect(h.limiterKeys).toHaveLength(0);
  });

  it("updates the password through GoTrue with the session access token and sends the user to sign in again", async () => {
    const { response, h } = await post();
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`https://${HOST_A}/login`);
    expectSignedOut(response);
    expect(h.updates).toHaveLength(1);
    expect(h.updates[0]?.password).toBe(NEW_PASSWORD);
    expect(h.updates[0]?.accessToken).toMatch(/^eyJ/);
    expect(h.limiterKeys).toEqual([
      { host: HOST_A, material: "signin-ip|missing-ip" },
      { host: HOST_A, material: `set-password|${OWNER1}` },
    ]);
    const wire = `${await response.text()}${response.headers.getSetCookie().join("\n")}`;
    expect(wire).not.toMatch(JWT_IN_TEXT);
    expect(wire.toLowerCase()).not.toContain(NEW_PASSWORD);
  });

  // #626: everyone signs in again after the save, and that sign-in reads the membership.
  it("a non-active membership goes to login like everyone else after a successful update", async () => {
    const findMembership = vi.fn(async () => null);
    const { response, h } = await post({ configure: (s) => { Object.assign(s.ports, { findMembership }); } });
    expect(h.updates).toHaveLength(1);
    expect(response.headers.get("location")).toBe(`https://${HOST_A}/login`);
    expectSignedOut(response);
    expect(findMembership).not.toHaveBeenCalled();
  });

  it("a membership read that would fail after a successful update never says the password was not set", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const findMembership = vi.fn(async () => {
        throw new Error("membership read failed");
      });
      const { response, h } = await post({ configure: (s) => { Object.assign(s.ports, { findMembership }); } });
      expect(h.updates).toHaveLength(1);
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(`https://${HOST_A}/login`);
      expectSignedOut(response);
      expect(findMembership).not.toHaveBeenCalled();
      expect(errors).not.toHaveBeenCalled();
    } finally {
      errors.mockRestore();
    }
  });

  it("a too-short or mismatched password never reaches the provider", async () => {
    const short = await post({ password: "x".repeat(MIN_PASSWORD_LENGTH - 1) });
    expect(locationOf(short.response).pathname).toBe(SET_PASSWORD_PATH);
    expect(outcomeOf(short.response)).toBe("rejected");
    expect(short.h.updates).toHaveLength(0);

    const mismatch = await post({ password: NEW_PASSWORD, confirm: "something-else-entirely" });
    expect(outcomeOf(mismatch.response)).toBe("rejected");
    expect(mismatch.h.updates).toHaveLength(0);
  });

  it("keeps the guard chain: origin, CSRF, session, recovery grant", async () => {
    expect((await post({ origin: "https://evil.example" })).response.status).toBe(403);
    expect((await post({ csrf: null })).response.status).toBe(403);
    // #551: this is a signed-in action, so the token must belong to this session.
    const otherSession = await issueSessionCsrfToken({
      host: HOST_A,
      secret: SECRET,
      now: NOW,
      cookieHeader: `__Host-toi_session=${"e".repeat(43)}`,
    });
    for (const csrf of [otherSession as string, await issueCsrfToken({ host: HOST_A, secret: SECRET, now: NOW })]) {
      const refused = await post({ csrf });
      expect(refused.response.status).toBe(403);
      expect(refused.h.updates).toHaveLength(0);
    }
    expect((await post({ now: NOW - 9 * 3600 })).response.status).toBe(403);
    const noSession = await post({ cookie: null });
    expect(outcomeOf(noSession.response)).toBe("unavailable");
    expect(noSession.h.updates).toHaveLength(0);

    const sessionOnly = await harness();
    // The session must be live in the store the POST reads, or this stops at the session check.
    const withoutGrant = await post({
      cookie: sessionOnly.sessionCookie,
      configure: (s) => { s.store = sessionOnly.store; },
    });
    expect(outcomeOf(withoutGrant.response)).toBe("expired");
    expect(withoutGrant.h.updates).toHaveLength(0);
  });

  it("a provider that clearly refuses the save leaves the user on the set-password surface", async () => {
    const rejected = await post({ configure: (s) => { s.updateResult = "rejected"; } });
    expect(locationOf(rejected.response).pathname).toBe(SET_PASSWORD_PATH);
    expect(outcomeOf(rejected.response)).toBe("rejected");

    const refused = await post({ configure: (s) => { s.updateResult = "refused"; } });
    expect(locationOf(refused.response).pathname).toBe(SET_PASSWORD_PATH);
    expect(outcomeOf(refused.response)).toBe("unavailable");
  });

  it("a body that breaks off is a bare 400, with no session read, limit count, save or cookie change (#470)", async () => {
    const find = vi.fn(async () => null);
    const { response, h } = await post({ broken: true, configure: (s) => { s.store.find = find; } });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
    expect(response.headers.getSetCookie()).toHaveLength(0);
    expect(find).not.toHaveBeenCalled();
    expect(h.limiterKeys).toEqual([]);
    expect(h.order).toEqual([]);
  });
});

// #626: until the new password is saved the old one still signs in, so the revocation done when the
// link was opened is not enough. It runs again once the password is saved, and takes this session too.
describe("set-password revokes every session once the password is, or may be, saved (#626, #916)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The session that opened the link, plus one started with the old password before the save. */
  async function withLaterSession() {
    const h = await harness();
    await issueSession({
      userId: OWNER1,
      host: HOST_A,
      tokens: { accessToken: fakeJwt("later", OWNER1), refreshToken: fakeJwt("later-refresh", OWNER1), expiresAt: NOW + 3600 },
      store: h.store,
      cipher: createTokenCipher(CIPHER),
      now: NOW,
      secureTransport: true,
    });
    return h;
  }

  async function submit(configure: (h: Harness) => void = () => {}) {
    const opened = await withLaterSession();
    const { response, h } = await post({
      cookie: `${opened.sessionCookie}; ${opened.grantCookie}`,
      configure: (s) => {
        s.store = opened.store;
        configure(s);
      },
    });
    const live = [...h.store.rows.values()].filter((row) => row.revokedAt === null).length;
    expect(h.store.rows.size).toBe(2);
    return { response, h, live };
  }

  it("a session created between opening the link and saving is revoked, and so is the one that saved", async () => {
    const { response, h, live } = await submit();
    expect(h.order).toEqual(["update", "revoke"]);
    expect(h.revocations).toEqual([{ userId: OWNER1, host: HOST_A, now: NOW }]);
    expect(live).toBe(0);
    expect(response.headers.get("location")).toBe(`https://${HOST_A}/login`);
    expectSignedOut(response);
  });

  it.each([
    ["rejected", (s: Harness) => { s.updateResult = "rejected"; }],
    ["unavailable", (s: Harness) => { s.updateResult = "refused"; }],
  ] as const)("a password update that ends as %s revokes nothing further", async (outcome, configure) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { response, h, live } = await submit(configure);
    expect(h.order).toEqual(["update"]);
    expect(live).toBe(2);
    expect(locationOf(response).pathname).toBe(SET_PASSWORD_PATH);
    expect(outcomeOf(response)).toBe(outcome);
    expect(response.headers.getSetCookie()).toHaveLength(0);
  });

  it.each(["throw", "false"] as const)("a revocation that fails once (%s) is retried, and then the reset is complete", async (answer) => {
    const { response, h, live } = await submit((s) => { s.revokeAnswers = [answer]; });
    expect(h.order).toEqual(["update", "revoke", "revoke"]);
    expect(live).toBe(0);
    expect(response.headers.get("location")).toBe(`https://${HOST_A}/login`);
    expectSignedOut(response);
  });

  it.each(["throw", "false"] as const)("a revocation that fails twice (%s) is logged and never reported as success", async (answer) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { response, h } = await submit((s) => { s.revokeAnswers = [answer, answer]; });
    expect(h.order).toEqual(["update", "revoke", "revoke"]);
    expect(response.headers.get("location")).toBe(`https://${HOST_A}/login?outcome=unavailable`);
    // Without the session cookie cleared, login would send this still-live session on to "/".
    expectSignedOut(response);
    // The whole line: no user id, address, token or database message.
    expect(errors.mock.calls).toEqual([["set-password failed", { host: HOST_A, step: "session_revocation" }]]);
  });

  // #916: the password may have been saved, so this ends like a save, but never says which it was.
  it.each([
    ["at once", [], ["update", "revoke"]],
    ["on the retry", ["throw"], ["update", "revoke", "revoke"]],
  ] as const)("a save with no clear answer signs the user out everywhere (revocation runs %s)", async (_when, answers, order) => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { response, h, live } = await submit((s) => { s.boom = true; s.revokeAnswers = [...answers]; });
    expect(h.order).toEqual(order);
    expect(live).toBe(0);
    expect(response.headers.get("location")).toBe(`https://${HOST_A}/login?outcome=unavailable`);
    expectSignedOut(response);
    expect(errors.mock.calls).toEqual([["set-password failed", { host: HOST_A, step: "updatePassword" }]]);
  });

  it("a save with no clear answer whose revocation fails twice logs both and still clears the cookies", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { response, h } = await submit((s) => { s.boom = true; s.revokeAnswers = ["throw", "false"]; });
    expect(h.order).toEqual(["update", "revoke", "revoke"]);
    expect(response.headers.get("location")).toBe(`https://${HOST_A}/login?outcome=unavailable`);
    expectSignedOut(response);
    expect(errors.mock.calls).toEqual([
      ["set-password failed", { host: HOST_A, step: "updatePassword" }],
      ["set-password failed", { host: HOST_A, step: "session_revocation" }],
    ]);
  });

  // The real adapter decides which Supabase answers are clear, so these go through it.
  const status = (code: number): FetchImpl => async () => ({ ok: code < 300, status: code, json: async () => ({}), text: async () => "{}" });
  const fails = (error: Error): FetchImpl => async () => { throw error; };
  const LOGIN_UNAVAILABLE = "/login?outcome=unavailable";
  const FORM_REJECTED = `${SET_PASSWORD_PATH}?outcome=rejected`;
  const FORM_UNAVAILABLE = `${SET_PASSWORD_PATH}?outcome=unavailable`;

  it.each([
    ["a timeout", fails(new DOMException("timed out", "TimeoutError")), LOGIN_UNAVAILABLE, 0],
    ["a network error", fails(new TypeError("fetch failed")), LOGIN_UNAVAILABLE, 0],
    ["a 500", status(500), LOGIN_UNAVAILABLE, 0],
    ["a 503", status(503), LOGIN_UNAVAILABLE, 0],
    ["a 504", status(504), LOGIN_UNAVAILABLE, 0],
    ["a 400", status(400), FORM_REJECTED, 2],
    ["a 422", status(422), FORM_REJECTED, 2],
    // Not named by the ruling: as before it.
    ["a 302", status(302), FORM_UNAVAILABLE, 2],
    ["a 401", status(401), FORM_UNAVAILABLE, 2],
    ["a 403", status(403), FORM_UNAVAILABLE, 2],
    ["a 429", status(429), FORM_UNAVAILABLE, 2],
  ] as const)("%s from Supabase goes to the right page with the right sessions left", async (_what, fetchImpl, target, liveAfter) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const { updatePassword } = buildIdentityPorts(
      { SUPABASE_URL: "https://synthetic.supabase.co", SUPABASE_ANON_KEY: "synthetic-anon-publishable-key" },
      { fetchImpl },
    );
    const { response, live } = await submit((s) => { s.ports = { ...s.ports, updatePassword }; });
    expect(response.headers.get("location")).toBe(`https://${HOST_A}${target}`);
    expect(live).toBe(liveAfter);
    if (liveAfter === 0) expectSignedOut(response);
    else expect(response.headers.getSetCookie()).toHaveLength(0);
  });

  // #632: a proxy that hands the Worker an `http://` URL must not leave the password change half done.
  it("over http outside development it still saves the password, revokes, and clears the session and the grant", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { response, h } = await post({ scheme: "http" });
    expect(h.updates.map((update) => update.password)).toEqual([NEW_PASSWORD]);
    expect(h.order).toEqual(["update", "revoke"]);
    expect(response.headers.get("location")).toBe(`https://${HOST_A}/login`);
    expectSignedOut(response);
    for (const cookie of response.headers.getSetCookie()) expect(cookie).toContain("; Secure");
    expect(errors.mock.calls).toEqual([["request URL is not https", { host: HOST_A, step: "set-password" }]]);
  });

  it("without the revocation port the password is not changed, and the user can try again", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { response, h, live } = await submit((s) => { s.ports = { ...s.ports, revokeUserSessions: undefined }; });
    expect(h.order).toEqual([]);
    expect(live).toBe(2);
    // Not login: it would send this live session on to "/", as if the password had changed.
    expect(response.headers.get("location")).toBe(`https://${HOST_A}${SET_PASSWORD_PATH}?outcome=unavailable`);
    expect(response.headers.getSetCookie()).toHaveLength(0);
    expect(errors.mock.calls).toEqual([["set-password refused", { host: HOST_A, step: "session_revocation", reason: "unwired" }]]);
  });

  it("with the SESSION_DB-wired port, it calls revoke_user_sessions_v1 with the session's user and the routed host", async () => {
    const sent: Array<{ text: string; values: unknown[] }> = [];
    const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      sent.push({ text: strings.join("?"), values });
      return [{ ran: true }];
    }) as SessionSql;
    sql.end = async () => undefined;
    const { response, h } = await submit((s) => {
      s.ports = { ...s.ports, revokeUserSessions: createUserSessionRevoker({ openSql: () => sql }) ?? undefined };
    });
    expect(h.updates).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]?.text).toContain("toi_identity.revoke_user_sessions_v1(");
    expect(sent[0]?.values.slice(0, 2)).toEqual([OWNER1, HOST_A]);
    expect(response.headers.get("location")).toBe(`https://${HOST_A}/login`);
  });
});

// The grant lasts 15 minutes and the session 8 hours. `/login` sends a live session on to `/`,
// so answering with it dropped the submitted password without a word.
describe("set-password after the recovery grant has run out", () => {
  const MINUTE = 60;

  afterEach(() => {
    vi.doUnmock("next/headers");
    vi.doUnmock("next/navigation");
    vi.doUnmock("@opennextjs/cloudflare");
    vi.doUnmock("./adapters");
    vi.resetModules();
  });

  const at = (h: Harness, minutes: number): SetPasswordPorts => ({ ...h.ports, now: () => NOW + minutes * MINUTE });

  const viewAt = async (minutes: number, cookies: "both" | "session" | "grant", outcome?: string) => {
    const h = await harness();
    const cookie = { both: `${h.sessionCookie}; ${h.grantCookie}`, session: h.sessionCookie, grant: h.grantCookie }[cookies];
    return buildSetPasswordView({
      request: new Request(`https://${HOST_A}${SET_PASSWORD_PATH}`, { headers: { cookie } }),
      ports: at(h, minutes),
      outcome,
    });
  };

  it("after 14 minutes the form is shown and the password is saved", async () => {
    expect((await viewAt(14, "both")).kind).toBe("form");
    const { response, h } = await post({ configure: (s) => { s.ports = at(s, 14); } });
    expect(response.headers.get("location")).toBe(`https://${HOST_A}/login`);
    expect(h.updates).toHaveLength(1);
  });

  it.each(["both", "session"] as const)(
    "after 16 minutes (cookies sent: %s) the POST says so on this surface and updates nothing",
    async (cookies) => {
      const sent = await harness();
      const { response, h } = await post({
        // The cookies are the other harness's, so the POST reads its session row from that store.
        configure: (s) => {
          s.store = sent.store;
          s.ports = at(s, 16);
        },
        cookie: cookies === "both" ? `${sent.sessionCookie}; ${sent.grantCookie}` : sent.sessionCookie,
      });
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(`https://${HOST_A}${SET_PASSWORD_PATH}?outcome=expired`);
      expect(h.updates).toHaveLength(0);
      expect(h.limiterKeys).toHaveLength(0);
    },
  );

  it.each([
    ["both", undefined],
    ["both", "expired"],
    ["both", "rejected"],
    ["session", undefined],
    ["session", "expired"],
    ["session", "unavailable"],
  ] as const)("after 16 minutes (cookies sent: %s, ?outcome=%s) the view has no form and no CSRF token", async (cookies, outcome) => {
    expect(await viewAt(16, cookies, outcome)).toEqual({ kind: "expired" });
  });

  it("a hand-typed ?outcome=expired with a valid grant still shows the form", async () => {
    expect(await viewAt(14, "both", "expired")).toMatchObject({ kind: "form", outcome: null });
  });

  it("without a live session it is still login, whatever the grant or ?outcome= says", async () => {
    for (const outcome of [undefined, "expired"]) {
      const view = await viewAt(16, "grant", outcome);
      expect(view.kind).toBe("redirect");
      if (view.kind !== "redirect") return;
      expect(locationOf(view.response).pathname).toBe("/login");
    }
  });

  it("a grant for another user is not an expired one: refused to login as before", async () => {
    const other = await issueSetPasswordGrant({
      host: HOST_A,
      userId: "00000000-0000-4000-8000-0000000000a2",
      secret: SECRET,
      now: NOW,
      secureTransport: true,
    });
    const h = await harness();
    const cookie = `${h.sessionCookie}; ${other.name}=${other.value}`;
    const view = await buildSetPasswordView({
      request: new Request(`https://${HOST_A}${SET_PASSWORD_PATH}`, { headers: { cookie } }),
      ports: h.ports,
    });
    expect(view.kind).toBe("redirect");
    const refused = await post({ cookie, configure: (s) => { s.store = h.store; } });
    expect(locationOf(refused.response).pathname).toBe("/login");
    expect(refused.h.updates).toHaveLength(0);
  });

  it("the page tells the user the password was not changed and links back, with nothing to submit", async () => {
    const h = await harness();
    const headers = new Headers({ [ROUTED_HOST_HEADER]: HOST_A, cookie: h.sessionCookie });
    vi.doMock("next/headers", () => ({ headers: async () => headers }));
    vi.doMock("next/navigation", () => ({
      redirect: (path: string) => {
        throw new Error(`NEXT_REDIRECT:${path}`);
      },
    }));
    vi.doMock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: {} }) }));
    vi.doMock("./adapters", () => ({ buildIdentityPorts: () => at(h, 16) }));
    const { default: SetPasswordPage } = await import("@/app/(tenant)/account/set-password/page");

    const html = renderToStaticMarkup(await SetPasswordPage({ searchParams: Promise.resolve({ outcome: "expired" }) }));
    expect(html).toContain("needs a recent password reset link");
    expect(html).toContain("Your password was not changed");
    expect(html).toContain('href="/chat"');
    expect(html).not.toMatch(/<form|<input|<button|csrf/i);
  });
});

// T-102 (ports dc71121, AUD-001, by wyuinline): on a partial deploy the real `findHost` throws (no
// Supabase bindings) and `allowRequest` throws (no `IDENTITY_RATE_LIMITER`). Both surfaces answer
// "unavailable" instead of a 500; nothing reaches GoTrue and the recovery grant is left in place.
describe("set-password with unbound bindings (T-102, AUD-001)", () => {
  const BINDING_ERROR = "SUPABASE_URL and SUPABASE_ANON_KEY bindings are required";
  const LIMITER_ERROR = "IDENTITY_RATE_LIMITER binding missing";

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function expectOneFixedLine(errors: { mock: { calls: unknown[][] } }, step: string) {
    expect(errors.mock.calls).toHaveLength(1);
    expect(errors.mock.calls[0]?.[1]).toEqual({ host: HOST_A, step });
    const logged = JSON.stringify(errors.mock.calls);
    expect(logged).not.toContain(BINDING_ERROR);
    expect(logged).not.toContain(LIMITER_ERROR);
  }

  it("the view redirects to login as unavailable when the host lookup throws", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const h = await harness();
    const view = await buildSetPasswordView({
      request: new Request(`https://${HOST_A}${SET_PASSWORD_PATH}`, {
        headers: { cookie: `${h.sessionCookie}; ${h.grantCookie}` },
      }),
      ports: {
        ...h.ports,
        findHost: async () => {
          throw new Error(BINDING_ERROR);
        },
      },
    });
    expect(view.kind).toBe("redirect");
    if (view.kind !== "redirect") return;
    expect(locationOf(view.response).pathname).toBe("/login");
    expect(outcomeOf(view.response)).toBe("unavailable");
    expect(view.response.headers.getSetCookie()).toHaveLength(0);
    expectOneFixedLine(errors, "findHost");
  });

  it("the POST answers unavailable when the host lookup throws, before any session or provider work", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { response, h } = await post({
      configure: (s) => {
        s.ports = {
          ...s.ports,
          findHost: async () => {
            throw new Error(BINDING_ERROR);
          },
        };
      },
    });
    expect(response.status).toBe(303);
    expect(locationOf(response).pathname).toBe("/login");
    expect(outcomeOf(response)).toBe("unavailable");
    expect(response.headers.getSetCookie()).toHaveLength(0);
    expect(h.updates).toHaveLength(0);
    expect(h.limiterKeys).toHaveLength(0);
    expectOneFixedLine(errors, "findHost");
  });

  it.each(["rateLimitKey", "allowRequest"] as const)(
    "a throwing %s answers unavailable on the set-password surface and never reaches GoTrue",
    async (broken) => {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      const { response, h } = await post({
        configure: (s) => {
          s.ports = {
            ...s.ports,
            [broken]: async () => {
              throw new Error(LIMITER_ERROR);
            },
          };
        },
      });
      expect(response.status).toBe(303);
      expect(locationOf(response).pathname).toBe(SET_PASSWORD_PATH);
      expect(outcomeOf(response)).toBe("unavailable");
      // The grant is not cleared: the user can retry once the limiter is bound.
      expect(response.headers.getSetCookie()).toHaveLength(0);
      expect(h.updates).toHaveLength(0);
      expectOneFixedLine(errors, broken);
    },
  );
});
