import { afterEach, describe, expect, it, vi } from "vitest";

import { issueSession } from "./session";
import { createTokenCipher, type SessionStore, type StoredSession } from "./session-store";
import { buildLoginView, type LoginViewPorts } from "./login-view";

const SECRET = "synthetic-test-secret-not-a-real-key-0000000000";
const NOW = 1_800_000_000;
// A synthetic keyring, never a real one: the token half is encrypted at rest under the
// `SESSION_TOKEN_KEY` Worker binding, whose value does not exist in this repo (AGENTS.md §4.6).
const CIPHER = { currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-0000000000" } };

const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const OWNER1 = "00000000-0000-4000-8000-0000000000a1";
const LEFT = "00000000-0000-4000-8000-0000000000a3";
const OUTSIDER = "00000000-0000-4000-8000-0000000000b1";
const MEMBERSHIP = "55555555-5555-4555-8555-555555555555";
const tokenFor = (userId: string) => `synthetic-access-token-for-${userId}`;

/** The in-memory stand-in for `toi_identity.sessions`; the SQL half is pgTAP's job (014). */
function memoryStore(rows: Map<string, StoredSession> = new Map()): SessionStore & { rows: Map<string, StoredSession> } {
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

// The seeded identities and hosts of supabase/seed.sql: the gate is the thing that decides who sees
// the no-access surface, so the fixtures are the ones the staging demo will use. The default is a
// deployment whose sign-in carrier is wired (an empty store and a cipher); the unwired carrier is a
// case of its own below, because the gate withholds the form there.
function ports(overrides: Partial<LoginViewPorts> = {}): LoginViewPorts {
  return {
    now: () => NOW,
    signingSecret: () => SECRET,
    sessionStore: () => memoryStore(),
    tokenCipher: () => createTokenCipher(CIPHER),
    tokenRefresher: () => ({ refresh: async () => null }),
    findHost: async (host) =>
      host === "company1.terraoi.app" || host === "company2.terraoi.app"
        ? { organisationId: host === "company1.terraoi.app" ? C1 : C2, organisationStatus: "active" }
        : null,
    findMembership: async (organisationId, accessToken) =>
      organisationId === C1 && accessToken === tokenFor(OWNER1)
        ? { membershipId: MEMBERSHIP, status: "active", roles: ["member"], permittedServiceKeys: [], permittedProjectIds: [] }
        : organisationId === C1 && accessToken === tokenFor(LEFT)
          ? { membershipId: MEMBERSHIP, status: "suspended", roles: [], permittedServiceKeys: [], permittedProjectIds: [] }
          : null,
    policyRevision: async () => 1,
    entraSignInAvailable: async () => false,
    ...overrides,
  };
}

async function sessionCookieFor(store: SessionStore, userId: string, host = "company1.terraoi.app") {
  const session = await issueSession({
    userId,
    host,
    now: NOW,
    secureTransport: true,
    store,
    cipher: createTokenCipher(CIPHER),
    tokens: { accessToken: tokenFor(userId), refreshToken: "synthetic-refresh-token", expiresAt: NOW + 3600 },
  });
  return `${session.cookie.name}=${session.cookie.value}`;
}

// Vitest runs in a node environment without DOM globals, so the view is exercised through a plain
// Request: the page hands it `new Request(url, { headers })` from the route.
function makeRequest(host: string, cookieHeader: string | null): Request {
  const headers = new Headers();
  if (cookieHeader !== null) headers.set("cookie", cookieHeader);
  return new Request(`https://${host}/login`, { headers });
}

// Restores NODE_ENV after the `next dev` host case (the tenancy adapter binds it to the runtime).
afterEach(() => {
  vi.unstubAllEnvs();
});

describe("whether the view offers Microsoft sign-in (#557, ADR-0003 §3b)", () => {
  /** Answers yes for company1 only, and records every host it was asked about. */
  function entraRead(answer: (host: string) => Promise<boolean> = async (host) => host === "company1.terraoi.app") {
    const asked: string[] = [];
    return {
      asked,
      entraSignInAvailable: async (host: string) => {
        asked.push(host);
        return answer(host);
      },
    };
  }

  it("offers it when the read says yes for the routed host, beside the CSRF token", async () => {
    const read = entraRead();
    const view = await buildLoginView({ request: makeRequest("company1.terraoi.app", null), ports: ports(read) });
    expect(view).toMatchObject({ kind: "sign_in", csrfToken: expect.any(String), microsoft: true });
    expect(read.asked).toEqual(["company1.terraoi.app"]);
  });

  it("does not offer it for a tenant with no issuers", async () => {
    const read = entraRead();
    const view = await buildLoginView({ request: makeRequest("company2.terraoi.app", null), ports: ports(read) });
    expect(view).toMatchObject({ kind: "sign_in", csrfToken: expect.any(String), microsoft: false });
    expect(read.asked).toEqual(["company2.terraoi.app"]);
  });

  it("never asks for an unknown host", async () => {
    const read = entraRead(async () => true);
    const view = await buildLoginView({ request: makeRequest("nosuch.terraoi.app", null), ports: ports(read) });
    expect(view).toEqual({ kind: "unknown_address" });
    expect(read.asked).toEqual([]);
  });

  it("a read that fails hides it, keeps the other methods and logs no error text", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const read = entraRead(async () => { throw new Error("synthetic backend detail"); });
      const view = await buildLoginView({ request: makeRequest("company1.terraoi.app", null), ports: ports(read) });
      expect(view).toMatchObject({ kind: "sign_in", csrfToken: expect.any(String), outcome: null, microsoft: false });
      expect(log.mock.calls).toEqual([
        ["identity backend unavailable", { host: "company1.terraoi.app", step: "entraSignInAvailable" }],
      ]);
    } finally {
      log.mockRestore();
    }
  });

  it("without a CSRF token it neither asks nor offers", async () => {
    const read = entraRead(async () => true);
    for (const overrides of [{ signingSecret: () => null }, { sessionStore: () => null }, { tokenCipher: () => null }]) {
      const view = await buildLoginView({
        request: makeRequest("company1.terraoi.app", null),
        ports: ports({ ...read, ...overrides }),
      });
      expect(view).toMatchObject({ kind: "sign_in", csrfToken: null });
      expect(view).not.toHaveProperty("microsoft", true);
    }
    expect(read.asked).toEqual([]);
  });

  it("takes the host from the routed URL only, never from a header, a cookie or the query", async () => {
    const read = entraRead();
    const request = new Request("https://company2.terraoi.app/login?host=company1.terraoi.app", {
      headers: { "x-forwarded-host": "company1.terraoi.app", cookie: "host=company1.terraoi.app" },
    });
    const view = await buildLoginView({ request, ports: ports(read) });
    expect(view).toMatchObject({ kind: "sign_in", microsoft: false });
    expect(read.asked).toEqual(["company2.terraoi.app"]);
  });

  it("still offers it when a stale session keeps the form, so signing in again can use Microsoft", async () => {
    const store = memoryStore();
    const view = await buildLoginView({
      request: makeRequest("company1.terraoi.app", await sessionCookieFor(store, OWNER1)),
      ports: ports({ ...entraRead(), sessionStore: () => store, findMembership: async () => { throw new Error("JWT expired"); } }),
    });
    expect(view).toMatchObject({ kind: "sign_in", outcome: "unavailable", microsoft: true });
  });
});

describe("buildLoginView (the surface F02 chooses, plan §4.1 step 4, §4.2)", () => {
  it("asks a signed-out visitor on a live tenant host to sign in", async () => {
    const view = await buildLoginView({ request: makeRequest("company1.terraoi.app", null), ports: ports() });
    expect(view.kind).toBe("sign_in");
  });

  it("gives an unregistered address the generic page, never a sign-in prompt", async () => {
    const view = await buildLoginView({ request: makeRequest("nosuch.terraoi.app", null), ports: ports() });
    expect(view).toEqual({ kind: "unknown_address" });
  });

  it("gives a reserved platform host the generic page too", async () => {
    const view = await buildLoginView({ request: makeRequest("admin.terraoi.app", null), ports: ports() });
    expect(view).toEqual({ kind: "unknown_address" });
  });

  it("a suspended tenant is tenant_not_live whatever the session says", async () => {
    const store = memoryStore();
    const view = await buildLoginView({
      request: makeRequest("company1.terraoi.app", await sessionCookieFor(store, OWNER1)),
      ports: ports({ sessionStore: () => store,
    tokenCipher: () => createTokenCipher({ currentVersion: 'v1', keys: { v1: 'test-session-token-key-32b!!!!!!' } }), findHost: async () => ({ organisationId: C1, organisationStatus: "suspended" }) }),
    });
    expect(view).toEqual({ kind: "tenant_not_live" });
  });

  // Acceptance item: a valid identity with no / suspended / invited membership sees the generic
  // no-access page. Identity alone grants nothing (plan §4.2, F02).
  it("a live session for a stranger to this tenant is no_access", async () => {
    const store = memoryStore();
    const view = await buildLoginView({
      request: makeRequest("company1.terraoi.app", await sessionCookieFor(store, OUTSIDER)),
      ports: ports({ sessionStore: () => store }),
    });
    expect(view).toEqual({ kind: "no_access", reason: "not_a_member" });
  });

  it("a live session for a suspended member is no_access, whatever the row said when it was issued", async () => {
    const store = memoryStore();
    const view = await buildLoginView({
      request: makeRequest("company1.terraoi.app", await sessionCookieFor(store, LEFT)),
      ports: ports({ sessionStore: () => store }),
    });
    expect(view).toEqual({ kind: "no_access", reason: "membership_not_active" });
  });

  it("an invited membership grants no access on its own", async () => {
    const store = memoryStore();
    const view = await buildLoginView({
      request: makeRequest("company1.terraoi.app", await sessionCookieFor(store, OUTSIDER)),
      ports: ports({
        sessionStore: () => store,
        findMembership: async () => ({
          membershipId: MEMBERSHIP,
          status: "invited",
          roles: [],
          permittedServiceKeys: [],
          permittedProjectIds: [],
        }),
      }),
    });
    expect(view).toEqual({ kind: "no_access", reason: "membership_not_active" });
  });

  it("an active member of this tenant is signed in", async () => {
    const store = memoryStore();
    const view = await buildLoginView({
      request: makeRequest("company1.terraoi.app", await sessionCookieFor(store, OWNER1)),
      ports: ports({ sessionStore: () => store }),
    });
    expect(view).toEqual({ kind: "signed_in" });
  });

  it("a revoked session is signed out at once, even while the cookie and the membership are valid", async () => {
    const store = memoryStore();
    const cookie = await sessionCookieFor(store, OWNER1);
    const [name, value] = cookie.split("=") as [string, string];
    for (const row of store.rows.values()) row.revokedAt = NOW + 60;
    const view = await buildLoginView({ request: makeRequest("company1.terraoi.app", `${name}=${value}`), ports: ports({ sessionStore: () => store }) });
    expect(view.kind).toBe("sign_in");
  });

  // Acceptance item: the session cookie of company1 is not accepted on company2. It is not a
  // weaker company2 session — it is no session at all, so nothing looks a user up in company2 and
  // the visitor is asked to sign in on the host they actually reached (plan §4.2, F02 cross-host replay).
  it("a company1 session on company2 is no session at all: no membership lookup, no tenant data", async () => {
    const store = memoryStore();
    const lookedUp: string[] = [];
    const view = await buildLoginView({
      request: makeRequest("company2.terraoi.app", await sessionCookieFor(store, OWNER1, "company1.terraoi.app")),
      ports: ports({
        sessionStore: () => store,
    tokenCipher: () => createTokenCipher({ currentVersion: 'v1', keys: { v1: 'test-session-token-key-32b!!!!!!' } }),
        findMembership: async (organisationId) => {
          lookedUp.push(organisationId);
          return null;
        },
      }),
    });
    expect(view.kind).toBe("sign_in");
    expect(lookedUp).toEqual([]);
  });

  it("no denied surface carries a tenant name, host or id (no branding beyond the public login surface)", async () => {
    const store = memoryStore();
    for (const [host, cookie] of [
      ["nosuch.terraoi.app", null],
      ["company1.terraoi.app", await sessionCookieFor(store, OUTSIDER)],
      ["company1.terraoi.app", await sessionCookieFor(store, LEFT)],
    ] as const) {
      const view = await buildLoginView({ request: makeRequest(host, cookie), ports: ports({ sessionStore: () => store }) });
      const serialized = JSON.stringify(view);
      expect(serialized).not.toContain("company1");
      expect(serialized).not.toContain("Company1");
      expect(serialized).not.toContain(C1);
      expect(serialized).not.toContain(OUTSIDER);
    }
  });

  it("a tampered or never-issued session id is treated as signed out, never as a stranger's session", async () => {
    const store = memoryStore();
    const cookie = await sessionCookieFor(store, OWNER1);
    const [name, value] = cookie.split("=") as [string, string];
    const tampered = await buildLoginView({
      request: makeRequest("company1.terraoi.app", `${name}=${value}x`),
      ports: ports({ sessionStore: () => store }),
    });
    expect(tampered.kind).toBe("sign_in");

    const neverIssued = await buildLoginView({
      request: makeRequest("company1.terraoi.app", `${name}=Qh7X3m1pL0aZ8sW2kD5vN9tY4bC6rE0uI1oP3qS7wX2`),
      ports: ports({ sessionStore: () => store }),
    });
    expect(neverIssued.kind).toBe("sign_in");
  });

  it("a backend failure is a safe sign-in page, never a half-resolved context", async () => {
    const store = memoryStore();
    const view = await buildLoginView({
      request: makeRequest("company1.terraoi.app", await sessionCookieFor(store, OWNER1)),
      ports: ports({ sessionStore: () => store,
    tokenCipher: () => createTokenCipher({ currentVersion: 'v1', keys: { v1: 'test-session-token-key-32b!!!!!!' } }), findMembership: async () => { throw new Error("database down"); } }),
    });
    expect(view.kind).toBe("sign_in");
    if (view.kind !== "sign_in") return;
    expect(view.outcome).toBe("unavailable");
  });

  // #172 review follow-up (ports 35f87fd): every sign-in POST — magic link, password, password reset,
  // Entra start — runs `readGuardedFormRequest`, whose first read is the same `findHost` that just
  // failed here, so a form posted from this page would fall into the same failure. No CSRF token means
  // the page renders no posting surface. A query-string `?outcome=unavailable` is a different case:
  // the gate did not fail, and it keeps its token (below).
  it("a host lookup failure issues no CSRF token, so no form posts into the same failure", async () => {
    const hostDown = await buildLoginView({
      request: makeRequest("company1.terraoi.app", null),
      ports: ports({ findHost: async () => { throw new Error("database down"); } }),
    });
    expect(hostDown).toEqual({ kind: "sign_in", csrfToken: null, outcome: "unavailable" });
  });

  // The guarded POST reads only `findHost`, never membership or policy. A session whose JWT has
  // expired (it is never refreshed within the 8 h session) makes the membership read fail while the
  // host read works, and withholding the token there would lock the user out of signing in again
  // until the session ends. So a failure after the host read keeps the form.
  it("a membership or policy read failure on a live session still issues a CSRF token", async () => {
    const csrfShape = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
    const cases: Array<{ name: string; overrides: Partial<LoginViewPorts> }> = [
      { name: "membership read throws", overrides: { findMembership: async () => { throw new Error("JWT expired"); } } },
      { name: "policy read throws", overrides: { policyRevision: async () => { throw new Error("JWT expired"); } } },
    ];
    for (const { name, overrides } of cases) {
      const store = memoryStore();
      const view = await buildLoginView({
        request: makeRequest("company1.terraoi.app", await sessionCookieFor(store, OWNER1)),
        ports: ports({ sessionStore: () => store, ...overrides }),
      });
      expect(view.kind, name).toBe("sign_in");
      if (view.kind !== "sign_in") continue;
      expect(view.outcome, name).toBe("unavailable");
      expect(view.csrfToken, name).toMatch(csrfShape);
    }
  });

  // A sign-in POST only ends in a session through the carrier: `completeMagicLink` (and every other
  // completion, `signInCarrierReady`) refuses with `unavailable` when the store or the cipher is not
  // wired. A form here would send a link whose callback is known to fail, so the gate withholds the
  // token and says `unavailable`, whatever the query string asked for.
  // #641 rule 6: the access token expired a second ago. The provider refused the refresh token, so
  // the visitor is signed out and sees the form they would see with no cookie at all.
  it("after a refused refresh the page offers its normal form, with no unavailable notice", async () => {
    const store = memoryStore();
    const cookie = await sessionCookieFor(store, OWNER1);
    const view = await buildLoginView({
      request: makeRequest("company1.terraoi.app", cookie),
      ports: ports({
        sessionStore: () => store,
        now: () => NOW + 3601,
        tokenRefresher: () => ({ refresh: async () => "refused" }),
      }),
    });
    expect(view).toEqual({ kind: "sign_in", csrfToken: expect.any(String), outcome: null, microsoft: false });
  });

  it("after a failed refresh the page keeps its form and says unavailable", async () => {
    const store = memoryStore();
    const cookie = await sessionCookieFor(store, OWNER1);
    const view = await buildLoginView({
      request: makeRequest("company1.terraoi.app", cookie),
      ports: ports({ sessionStore: () => store, now: () => NOW + 3601, tokenRefresher: () => ({ refresh: async () => null }) }),
    });
    expect(view).toMatchObject({ kind: "sign_in", csrfToken: expect.any(String), outcome: "unavailable" });
  });

  it("with no session store wired, a signed-out visitor gets no CSRF token and an unavailable outcome", async () => {
    for (const outcome of [undefined, "rate_limited", "link_sent"]) {
      const view = await buildLoginView({
        request: makeRequest("company1.terraoi.app", null),
        outcome,
        ports: ports({ sessionStore: () => null }),
      });
      expect(view, String(outcome)).toEqual({ kind: "sign_in", csrfToken: null, outcome: "unavailable" });
    }
  });

  it("with no token cipher wired, a signed-out visitor gets no CSRF token and an unavailable outcome", async () => {
    for (const outcome of [undefined, "rate_limited", "link_sent"]) {
      const view = await buildLoginView({
        request: makeRequest("company1.terraoi.app", null),
        outcome,
        ports: ports({ tokenCipher: () => null }),
      });
      expect(view, String(outcome)).toEqual({ kind: "sign_in", csrfToken: null, outcome: "unavailable" });
    }
  });

  // The backend_failure-with-host-ok case: a live session whose token pair cannot be read because no
  // cipher is wired. Signing in again would hit the same missing cipher, so no form either.
  it("a live session with no token cipher wired gets no CSRF token", async () => {
    const store = memoryStore();
    const view = await buildLoginView({
      request: makeRequest("company1.terraoi.app", await sessionCookieFor(store, OWNER1)),
      ports: ports({ sessionStore: () => store, tokenCipher: () => null }),
    });
    expect(view).toEqual({ kind: "sign_in", csrfToken: null, outcome: "unavailable" });
  });

  it("a membership read failure without a signing secret still issues no CSRF token", async () => {
    const store = memoryStore();
    const view = await buildLoginView({
      request: makeRequest("company1.terraoi.app", await sessionCookieFor(store, OWNER1)),
      ports: ports({
        sessionStore: () => store,
        signingSecret: () => null,
        findMembership: async () => { throw new Error("JWT expired"); },
      }),
    });
    expect(view).toEqual({ kind: "sign_in", csrfToken: null, outcome: "unavailable" });
  });

  it("an untrusted ?outcome=unavailable on a healthy host keeps the CSRF token, so the user can retry", async () => {
    const view = await buildLoginView({
      request: makeRequest("company1.terraoi.app", null),
      outcome: "unavailable",
      ports: ports(),
    });
    expect(view.kind).toBe("sign_in");
    if (view.kind !== "sign_in") return;
    expect(view.outcome).toBe("unavailable");
    expect(view.csrfToken).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  });

  // The gate never turns a query value into the no-access surface: that comes only from a live
  // session plus the membership read (`kind: "no_access"` above). Without a session the
  // whitelisted value passes through as an outcome, and the page must not promote it.
  it("a bare ?outcome=not_a_member with no session stays a sign_in view", async () => {
    const view = await buildLoginView({
      request: makeRequest("company1.terraoi.app", null),
      outcome: "not_a_member",
      ports: ports(),
    });
    expect(view.kind).toBe("sign_in");
  });

  // #37 option (b) means a session only exists as a row. With no store wired — a deployment without
  // the `SESSION_DB` binding (ADR-0003 §3a) — a presented cookie must not be trusted.
  it("with no session store wired, a presented session cookie signs nobody in", async () => {
    const store = memoryStore();
    const cookie = await sessionCookieFor(store, OWNER1);
    const view = await buildLoginView({
      request: makeRequest("company1.terraoi.app", cookie),
      ports: ports({ sessionStore: () => null }),
    });
    expect(view.kind).toBe("sign_in");
  });

  it("a session store that throws is signed out, not signed in", async () => {
    const store = memoryStore();
    const cookie = await sessionCookieFor(store, OWNER1);
    const view = await buildLoginView({
      request: makeRequest("company1.terraoi.app", cookie),
      ports: ports({
        sessionStore: () => ({
          insert: async () => {},
          find: async () => {
            throw new Error("connection lost");
          },
          revoke: async () => {},
          replaceTokens: async () => true,
        }),
      }),
    });
    expect(view.kind).toBe("sign_in");
  });

  // After #37 the session and the CSRF token are two different secrets: the session is a row, so a
  // deployment with no `IDENTITY_SESSION_KEY` still recognizes a live session — and still must not
  // hand out a CSRF token it cannot verify.
  it("without a signing secret a live session is still a session, but the form gets no CSRF token", async () => {
    const store = memoryStore();
    const withCookie = await buildLoginView({
      request: makeRequest("company1.terraoi.app", await sessionCookieFor(store, OWNER1)),
      ports: ports({ sessionStore: () => store, signingSecret: () => null }),
    });
    expect(withCookie).toEqual({ kind: "signed_in" });

    const signedOut = await buildLoginView({
      request: makeRequest("company1.terraoi.app", null),
      ports: ports({ signingSecret: () => null }),
    });
    expect(signedOut.kind).toBe("sign_in");
    if (signedOut.kind !== "sign_in") return;
    expect(signedOut.csrfToken).toBeNull();
  });

  it("carries a host-bound CSRF token for the form on the sign-in surface", async () => {
    const view = await buildLoginView({ request: makeRequest("company1.terraoi.app", null), ports: ports() });
    if (view.kind !== "sign_in") return;
    expect(view.csrfToken).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    // A company2-issued token must not be usable on company1.
    const other = await buildLoginView({ request: makeRequest("company2.terraoi.app", null), ports: ports() });
    if (other.kind !== "sign_in") return;
    expect(other.csrfToken).not.toBe(view.csrfToken);
  });

  it("echoes only a whitelisted outcome, never free text from the query string", async () => {
    const signedIn = await buildLoginView({
      request: makeRequest("company1.terraoi.app", null),
      ports: ports(),
      outcome: "rate_limited",
    });
    expect(signedIn.kind === "sign_in" && signedIn.outcome).toBe("rate_limited");

    const junk = await buildLoginView({
      request: makeRequest("company1.terraoi.app", null),
      ports: ports(),
      outcome: "https://evil.example/Company1 Geotechnics",
    });
    expect(junk.kind === "sign_in" && junk.outcome).toBeNull();
  });

  it("a `next dev` origin only resolves when the adapter names the tenant it simulates (plan §4.1 step 1)", async () => {
    const withoutOverride = await buildLoginView({
      request: new Request("http://localhost:3000/login"),
      ports: ports(),
    });
    expect(withoutOverride).toEqual({ kind: "unknown_address" });

    vi.stubEnv("NODE_ENV", "development");
    const withOverride = await buildLoginView({
      request: new Request("http://localhost:3000/login"),
      ports: ports(),
      hostOptions: { developmentHost: "company1.terraoi.app" },
    });
    expect(withOverride.kind).toBe("sign_in");
  });
});
