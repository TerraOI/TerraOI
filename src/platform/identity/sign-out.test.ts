import { describe, expect, it, vi } from "vitest";

import { handleSignOut, signOutToken } from "./sign-out";
import { brokenOff } from "./request-fixtures";
import { issueSession, readSession } from "./session";
import { createTokenCipher, type SessionStore, type StoredSession } from "./session-store";
import { issueCsrfToken, issueSessionCsrfToken } from "./csrf";

const SECRET = "synthetic-test-secret-not-a-real-key-0000000000";
const CIPHER = { currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-000000000" } };
const NOW = 1_800_000_000;
const HOST = "company1.terraoi.app";
const OTHER = "company2.terraoi.app";
const OWNER1 = "00000000-0000-4000-8000-0000000000a1";
const C1 = "11111111-1111-4111-8111-111111111111";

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

function ports(store: SessionStore | null = memoryStore()) {
  return {
    now: () => NOW,
    signingSecret: () => SECRET,
    sessionStore: () => store,
    findHost: async (host: string) => (host === HOST ? { organisationId: C1, organisationStatus: "active" as const } : null),
  };
}

/** The cookie a page was opened with, for a request that no longer carries one. */
const EARLIER_SESSION = `__Host-toi_session=${"e".repeat(43)}`;

const pageToken = async (cookieHeader: string, host = HOST, now = NOW) =>
  (await issueSessionCsrfToken({ host, secret: SECRET, now, cookieHeader })) as string;

async function post(host: string, options: { origin?: string | null; csrf?: string | null; cookie?: string | null } = {}) {
  const fields = new URLSearchParams();
  if (options.csrf !== null) fields.set("csrf_token", options.csrf ?? (await pageToken(options.cookie ?? EARLIER_SESSION, host)));
  return new Request(`https://${host}/auth/sign-out`, {
    method: "POST",
    headers: {
      ...(options.origin === null ? {} : { origin: options.origin ?? `https://${host}` }),
      "content-type": "application/x-www-form-urlencoded",
      ...(options.cookie === null || options.cookie === undefined ? {} : { cookie: options.cookie }),
    },
    body: fields.toString(),
  });
}

/** Sign in the way the callback does, and return the cookie header the browser would hold. */
async function signedIn(store: SessionStore, host = HOST) {
  const session = await issueSession({
    userId: OWNER1,
    host,
    now: NOW,
    secureTransport: true,
    store,
    cipher: createTokenCipher(CIPHER),
    tokens: { accessToken: "synthetic-access-token", refreshToken: "synthetic-refresh-token", expiresAt: NOW + 3600 },
  });
  return { session, cookieHeader: `${session.cookie.name}=${session.cookie.value}` };
}

// #37 option (b) changed what sign-out can honestly claim: the session is a row now, so sign-out
// revokes it. It is still exact about the guards — a request that is not this origin, with a token
// this host did not sign, does not get to end anyone's session.
describe("handleSignOut (POST /auth/sign-out)", () => {
  it("clears the session cookie, host-only, and returns to the login surface", async () => {
    const store = memoryStore();
    const { cookieHeader } = await signedIn(store);
    const response = await handleSignOut({ request: await post(HOST, { cookie: cookieHeader }), ports: ports(store) });
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location") as string);
    expect(location.host).toBe(HOST);
    expect(location.pathname).toBe("/login");
    expect(response.headers.get("cache-control")).toBe("no-store");

    const cleared = response.headers.getSetCookie();
    expect(cleared).toContain("__Host-toi_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
    expect(cleared.join("\n")).not.toMatch(/domain=/i);
    expect(cleared.join("\n")).not.toContain("Max-Age=28800");
  });

  it("revokes the row, so a copy of the cookie that outlives the browser authenticates nowhere", async () => {
    const store = memoryStore();
    const { session, cookieHeader } = await signedIn(store);
    expect((await readSession({ cookieHeader, host: HOST, now: NOW + 60, store })).ok).toBe(true);

    await handleSignOut({ request: await post(HOST, { cookie: cookieHeader }), ports: ports(store) });

    expect([...store.rows.values()][0]?.revokedAt).toBe(NOW);
    expect(await readSession({ cookieHeader, host: HOST, now: NOW + 60, store })).toEqual({ ok: false, reason: "revoked" });
    expect(session.sessionId).toHaveLength(43);
  });

  it("a sign-out on company2 cannot revoke a company1 session", async () => {
    const store = memoryStore();
    const { cookieHeader } = await signedIn(store, HOST);
    // The host guard is the stored issuing host, so the cookie is not even looked up on the other host.
    await handleSignOut({ request: await post(OTHER, { cookie: cookieHeader, csrf: await pageToken(cookieHeader, OTHER) }), ports: { ...ports(store), findHost: async () => ({ organisationId: C1, organisationStatus: "active" as const }) } });
    expect([...store.rows.values()][0]?.revokedAt).toBeNull();
    expect((await readSession({ cookieHeader, host: HOST, now: NOW + 60, store })).ok).toBe(true);
  });

  it("a store failure is logged as a failed server half, never swallowed into a clean sign-out", async () => {
    const live = memoryStore();
    const { cookieHeader } = await signedIn(live);
    const broken: SessionStore = {
      insert: async () => {},
      find: async () => [...live.rows.values()][0] as StoredSession,
      revoke: async () => {
        throw new Error("connection lost");
      },
      replaceTokens: async () => true,
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await handleSignOut({ request: await post(HOST, { cookie: cookieHeader }), ports: ports(broken) });
    // The browser's copy is cleared either way — that is what the user asked for — but the log says
    // the row is still live, so an operator is not told a revocation happened that did not.
    expect(response.status).toBe(303);
    expect(response.headers.getSetCookie()).toContain("__Host-toi_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
    const logged = errors.mock.calls.map((call) => JSON.stringify(call)).join("\n");
    expect(logged).toContain("session_store");
    expect([...live.rows.values()][0]?.revokedAt).toBeNull();
    errors.mockRestore();
  });

  it("with no session store wired, it still clears the cookie and says so in the log (#75)", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await handleSignOut({ request: await post(HOST, { cookie: null }), ports: ports(null) });
    expect(response.status).toBe(303);
    expect(response.headers.getSetCookie()).toContain("__Host-toi_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
    expect(errors.mock.calls.map((call) => JSON.stringify(call)).join("\n")).toContain("session_store");
    errors.mockRestore();
  });

  it("still clears when the request carried no session at all", async () => {
    const response = await handleSignOut({ request: await post(HOST, { cookie: null }), ports: ports() });
    expect(response.status).toBe(303);
    expect(response.headers.getSetCookie()).toContain("__Host-toi_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
  });

  // #632: a proxy that hands the Worker an `http://` URL must not leave the sign-out half done.
  it("over http outside development it still revokes the session and clears both cookies", async () => {
    const store = memoryStore();
    const { cookieHeader } = await signedIn(store);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const request = await post(HOST, { cookie: cookieHeader });
    const response = await handleSignOut({ request: new Request(request.url.replace("https:", "http:"), request), ports: ports(store) });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`https://${HOST}/login`);
    expect(response.headers.getSetCookie()).toEqual([
      "__Host-toi_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
      "__Host-toi_login_state=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
    ]);
    expect([...store.rows.values()][0]?.revokedAt).toBe(NOW);
    expect(errors.mock.calls).toEqual([["request URL is not https", { host: HOST, step: "sign-out" }]]);
    errors.mockRestore();
  });

  it("refuses a request that is not exactly same-origin", async () => {
    for (const origin of [null, "https://company2.terraoi.app", "http://company1.terraoi.app"]) {
      const store = memoryStore();
      const { cookieHeader } = await signedIn(store);
      const response = await handleSignOut({ request: await post(HOST, { origin, cookie: cookieHeader }), ports: ports(store) });
      expect(response.status, String(origin)).toBe(403);
      expect(response.headers.getSetCookie()).toHaveLength(0);
      expect([...store.rows.values()][0]?.revokedAt).toBeNull();
    }
  });

  // #551: the page was open for longer than its token. The person still asked to sign out.
  it("an expired but genuine token still signs the person out", async () => {
    const store = memoryStore();
    const { cookieHeader } = await signedIn(store);
    const csrf = await pageToken(cookieHeader, HOST, NOW - 9 * 3600);
    const response = await handleSignOut({ request: await post(HOST, { csrf, cookie: cookieHeader }), ports: ports(store) });
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get("location") as string).pathname).toBe("/login");
    expect(response.headers.getSetCookie()).toContain("__Host-toi_session=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax");
    expect([...store.rows.values()][0]?.revokedAt).toBe(NOW);
  });

  it("an expired token does not get past the exact Origin check", async () => {
    const store = memoryStore();
    const { cookieHeader } = await signedIn(store);
    const csrf = await pageToken(cookieHeader, HOST, NOW - 9 * 3600);
    const response = await handleSignOut({
      request: await post(HOST, { csrf, cookie: cookieHeader, origin: "https://company2.terraoi.app" }),
      ports: ports(store),
    });
    expect(response.status).toBe(403);
    expect([...store.rows.values()][0]?.revokedAt).toBeNull();
  });

  // The browser drops the cookie when the session ends, so this is what a page left open overnight sends.
  it("an expired token with no session cookie left goes to the login page, not a blank 403", async () => {
    const csrf = await pageToken(EARLIER_SESSION, HOST, NOW - 9 * 3600);
    const response = await handleSignOut({ request: await post(HOST, { csrf, cookie: null }), ports: ports() });
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get("location") as string).pathname).toBe("/login");
  });

  it("refuses without a valid CSRF token for this host and session", async () => {
    const foreign = await pageToken(EARLIER_SESSION, OTHER);
    const otherSession = await pageToken(EARLIER_SESSION);
    const otherSessionExpired = await pageToken(EARLIER_SESSION, HOST, NOW - 9 * 3600);
    const signInPage = await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW });
    for (const csrf of [null, "forged", foreign, otherSession, otherSessionExpired, signInPage]) {
      const store = memoryStore();
      const { cookieHeader } = await signedIn(store);
      const response = await handleSignOut({ request: await post(HOST, { csrf, cookie: cookieHeader }), ports: ports(store) });
      expect(response.status).toBe(403);
      expect(response.headers.getSetCookie()).toHaveLength(0);
      expect([...store.rows.values()][0]?.revokedAt).toBeNull();
    }
  });

  it("refuses the wrong method and a host that is not a live tenant", async () => {
    const get = await handleSignOut({ request: new Request(`https://${HOST}/auth/sign-out`), ports: ports() });
    expect(get.status).toBe(405);

    const unknown = await handleSignOut({ request: await post("nosuch.terraoi.app"), ports: ports() });
    expect(unknown.status).toBe(404);
    expect(unknown.headers.getSetCookie()).toHaveLength(0);
  });

  it("without a signing secret it reports unavailable and clears nothing", async () => {
    const store = memoryStore();
    const { cookieHeader } = await signedIn(store);
    const response = await handleSignOut({
      request: await post(HOST, { cookie: cookieHeader }),
      ports: { ...ports(store), signingSecret: () => null },
    });
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get("location") as string).searchParams.get("outcome")).toBe("unavailable");
    expect(response.headers.getSetCookie()).toHaveLength(0);
    expect([...store.rows.values()][0]?.revokedAt).toBeNull();
  });

  // T-102 (ports dc71121, AUD-001, by wyuinline): without the Supabase bindings the real `findHost`
  // throws. Sign-out answers that like a missing signing secret: "unavailable", nothing revoked and
  // nothing cleared, rather than a 500.
  it("a throwing host lookup fails closed as unavailable and clears nothing", async () => {
    const store = memoryStore();
    const { cookieHeader } = await signedIn(store);
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const response = await handleSignOut({
      request: await post(HOST, { cookie: cookieHeader }),
      ports: {
        ...ports(store),
        findHost: async () => {
          throw new Error("SUPABASE_URL and SUPABASE_ANON_KEY bindings are required");
        },
      },
    });
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get("location") as string);
    expect(location.host).toBe(HOST);
    expect(location.pathname).toBe("/login");
    expect(location.searchParams.get("outcome")).toBe("unavailable");
    expect(response.headers.getSetCookie()).toHaveLength(0);
    expect([...store.rows.values()][0]?.revokedAt).toBeNull();
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0]?.[1]).toEqual({ host: HOST, step: "findHost" });
    expect(JSON.stringify(errors.mock.calls)).not.toContain("SUPABASE_URL and SUPABASE_ANON_KEY bindings are required");
    errors.mockRestore();
  });

  it("a body that breaks off is a bare 400 that revokes nothing and clears no cookie (#470)", async () => {
    const store = memoryStore();
    const { cookieHeader } = await signedIn(store);
    const response = await handleSignOut({ request: await brokenOff(await post(HOST, { cookie: cookieHeader })), ports: ports(store) });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
    expect(response.headers.getSetCookie()).toHaveLength(0);
    expect([...store.rows.values()][0]?.revokedAt).toBeNull();
  });
});

describe("signOutToken", () => {
  it("issues a token the sign-out handler accepts for the same session", async () => {
    const store = memoryStore();
    const { cookieHeader } = await signedIn(store);
    const csrf = (await signOutToken({ host: HOST, cookieHeader, ports: () => ports(store) })) as string;
    const response = await handleSignOut({ request: await post(HOST, { csrf, cookie: cookieHeader }), ports: ports(store) });
    expect(response.status).toBe(303);
    expect([...store.rows.values()][0]?.revokedAt).toBe(NOW);
  });

  it("issues nothing without a session, a host or a signing secret, and never throws", async () => {
    const live = () => ports();
    const unbound = () => {
      throw new Error("bindings are required");
    };
    expect(await signOutToken({ host: HOST, cookieHeader: null, ports: live })).toBeUndefined();
    expect(await signOutToken({ host: null, cookieHeader: EARLIER_SESSION, ports: live })).toBeUndefined();
    expect(await signOutToken({ host: "a b", cookieHeader: EARLIER_SESSION, ports: live })).toBeUndefined();
    const unsigned = () => ({ ...ports(), signingSecret: () => null });
    expect(await signOutToken({ host: HOST, cookieHeader: EARLIER_SESSION, ports: unsigned })).toBeUndefined();
    expect(await signOutToken({ host: HOST, cookieHeader: EARLIER_SESSION, ports: unbound })).toBeUndefined();
  });
});
