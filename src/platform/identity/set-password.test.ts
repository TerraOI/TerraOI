import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ROUTED_HOST_HEADER } from "@/platform/tenancy/page-host";

import { issueCsrfToken, issueSessionCsrfToken } from "./csrf";
import { issueSession } from "./session";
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
const MEMBERSHIP = "55555555-5555-4555-8555-555555555555";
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
  updateResult: "updated" | "rejected";
  boom: boolean;
  membershipStatus: "active" | "suspended" | null;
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
    membershipStatus: "active",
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
    findMembership: async () =>
      state.membershipStatus === null
        ? null
        : {
            membershipId: MEMBERSHIP,
            status: state.membershipStatus,
            roles: state.membershipStatus === "active" ? ["member"] : [],
            permittedServiceKeys: [],
            permittedProjectIds: [],
          },
    updatePassword: async (input) => {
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

async function post(input: {
  password?: string;
  confirm?: string;
  csrf?: string | null;
  origin?: string | null;
  cookie?: string | null;
  now?: number;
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

  const response = await handleSetPassword({
    request: new Request(`https://${HOST_A}/auth/set-password`, {
      method: "POST",
      headers,
      body: params.toString(),
    }),
    ports: h.ports,
  });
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

  it("updates the password through GoTrue with the session access token and sends an active member home", async () => {
    const { response, h } = await post();
    expect(response.status).toBe(303);
    expect(locationOf(response).pathname).toBe("/");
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

  it("a non-active membership lands on the no-access surface after a successful update", async () => {
    const { response, h } = await post({ configure: (s) => { s.membershipStatus = null; } });
    expect(outcomeOf(response)).toBe("not_a_member");
    expect(h.updates).toHaveLength(1);
  });

  it("a membership read that fails after a successful update never says the password was not set", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { response, h } = await post({
        configure: (s) => {
          s.ports = {
            ...s.ports,
            findMembership: async () => {
              throw new Error("membership read failed");
            },
          };
        },
      });
      expect(h.updates).toHaveLength(1);
      // The password is saved: not the set-password form again, and not the workspace without a
      // membership answer. Login says only that the service is unavailable, and its own gate reads
      // membership before it routes anyone in.
      expect(response.status).toBe(303);
      expect(locationOf(response).pathname).toBe("/login");
      expect(outcomeOf(response)).toBe("unavailable");
      // The grant has done its job, so it is cleared exactly as on the other post-update answers.
      const cookies = response.headers.getSetCookie();
      expect(cookies).toHaveLength(1);
      expect(cookies[0]).toContain(SET_PASSWORD_GRANT_COOKIE_BASE);
      expect(cookies[0]).toMatch(/Max-Age=0/i);
      expect(errors.mock.calls).toEqual([["set-password failed", { host: HOST_A, step: "membership" }]]);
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

  it("a provider rejection or outage stays on the set-password surface", async () => {
    const rejected = await post({ configure: (s) => { s.updateResult = "rejected"; } });
    expect(locationOf(rejected.response).pathname).toBe(SET_PASSWORD_PATH);
    expect(outcomeOf(rejected.response)).toBe("rejected");

    const boom = await post({ configure: (s) => { s.boom = true; } });
    expect(outcomeOf(boom.response)).toBe("unavailable");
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
    expect(locationOf(response).pathname).toBe("/");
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
