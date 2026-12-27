import { describe, expect, it, vi } from "vitest";

import { completeMagicLink, type MagicLinkCallbackPorts } from "./complete-magic-link";
import { createLoginState, LOGIN_STATE_COOKIE_BASE } from "./login-state";
import { SESSION_COOKIE_BASE, readSession } from "./session";
import { createTokenCipher, type SessionStore, type StoredSession } from "./session-store";

const SECRET = "synthetic-test-secret-not-a-real-key-0000000000";
// A synthetic keyring for the at-rest sealing; the real value is the `SESSION_TOKEN_KEY` Worker
// secret and never appears in this repo (AGENTS.md §4.6).
const CIPHER = { currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-000000000" } };
const NOW = 1_800_000_000;
const HOST_A = "company1.terraoi.app";
const HOST_B = "company2.terraoi.app";
const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const OWNER1 = "00000000-0000-4000-8000-0000000000a1";
const INVITED = "00000000-0000-4000-8000-0000000000c1";
const LEFT = "00000000-0000-4000-8000-0000000000a3";
const MEMBERSHIP = "55555555-5555-4555-8555-555555555555";

/**
 * Pattern-shaped Supabase material: three base64url segments whose first two decode to JSON, exactly
 * like a real access or refresh token. Nothing here is a credential — but a leak test that used a
 * short placeholder would not catch a real token, so the shape has to match (#37's hard condition).
 */
function fakeJwt(what: string): string {
  const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
  return `${b64('{"alg":"ES256","typ":"JWT"}')}.${b64(`{"sub":"${OWNER1}","email":"owner1@company1.test"}`)}.${b64(`synthetic-signature-${what}`)}`;
}
const ACCESS_TOKEN = fakeJwt("access");
const REFRESH_TOKEN = fakeJwt("refresh");

/** An exchange result carrying the pair #37 option (b) needs; the fixtures differ only in identity. */
function identityOf(userId: string, email: string, emailVerified: boolean) {
  return {
    ok: true as const,
    userId,
    email,
    emailVerified,
    accessToken: ACCESS_TOKEN,
    refreshToken: REFRESH_TOKEN,
    tokenExpiresAt: NOW + 3600,
  };
}
/** `eyJ…`.`eyJ…`.`…` — a Supabase JWT in any text the browser can read. */
const JWT_IN_TEXT = /eyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/;

/** The in-memory stand-in for the session row; the SQL half is pgTAP's 014_identity_session. */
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

type Membership = { membershipId: string; status: "invited" | "active" | "suspended" | "removed"; roles: string[]; permittedServiceKeys: string[]; permittedProjectIds: string[] };

interface Harness {
  ports: MagicLinkCallbackPorts;
  store: SessionStore & { rows: Map<string, StoredSession> };
  exchanges: Array<{ code: string; state: string; host: string; codeVerifier: string }>;
  memberships: string[];
  redeemed: Array<{ organisationId: string; accessToken: string }>;
  identity:
    | { ok: true; userId: string; email: string; emailVerified: boolean; accessToken: string; refreshToken: string; tokenExpiresAt: number }
    | { ok: false; reason: "invalid_or_expired" };
  membershipFor: (organisationId: string, userId: string, callIndex: number) => Membership | null;
  redeemResult: "redeemed" | "not_found" | "email_mismatch";
  boom: boolean;
  /** The claim RPC itself fails (an outage, an unreadable answer): the caller must not get access. */
  redeemBoom: boolean;
  /** Overridden by the cases that want to test the unwired deployment (#75). */
  sessionStore: () => SessionStore | null;
  tokenCipher: () => ReturnType<typeof createTokenCipher> | null;
}

function harness(overrides: Partial<Harness> = {}): Harness {
  const state: Harness = {
    exchanges: [],
    memberships: [],
    redeemed: [],
    identity: {
      ok: true,
      userId: OWNER1,
      email: "owner1@company1.test",
      emailVerified: true,
      accessToken: ACCESS_TOKEN,
      refreshToken: REFRESH_TOKEN,
      tokenExpiresAt: NOW + 3600,
    },
    membershipFor: (organisationId, userId) =>
      organisationId === C1 && userId === OWNER1
        ? { membershipId: MEMBERSHIP, status: "active", roles: ["member"], permittedServiceKeys: [], permittedProjectIds: [] }
        : organisationId === C1 && userId === LEFT
          ? { membershipId: MEMBERSHIP, status: "suspended", roles: [], permittedServiceKeys: [], permittedProjectIds: [] }
          : organisationId === C1 && userId === INVITED
            ? { membershipId: MEMBERSHIP, status: "invited", roles: [], permittedServiceKeys: [], permittedProjectIds: [] }
            : null,
    redeemResult: "redeemed",
    boom: false,
    redeemBoom: false,
    ports: {} as MagicLinkCallbackPorts,
    // Defaults a case may replace: an unwired deployment returns null from either (#75).
    store: memoryStore(),
    sessionStore: () => state.store,
    tokenCipher: () => createTokenCipher(CIPHER),
  };
  Object.assign(state, overrides);
  state.ports = {
    now: () => NOW,
    signingSecret: () => SECRET,
    sessionStore: () => state.sessionStore(),
    tokenCipher: () => state.tokenCipher(),
    findHost: async (host) =>
      host === HOST_A ? { organisationId: C1, organisationStatus: "active" } : host === HOST_B ? { organisationId: C2, organisationStatus: "active" } : null,
    exchangeLoginCode: async (input) => {
      if (state.boom) throw new Error("provider unavailable");
      state.exchanges.push(input);
      return state.identity;
    },
    // The read takes no user: whose membership row comes back follows the token the flow is holding,
    // exactly as `current_membership_v1` keys on `auth.uid()`. A token that is not the one this flow
    // exchanged resolves to no user at all.
    findMembership: async (organisationId, accessToken) => {
      if (state.boom) throw new Error("database unavailable");
      const userId = state.identity.ok && state.identity.accessToken === accessToken ? state.identity.userId : "";
      state.memberships.push(`${organisationId}:${userId}`);
      return state.membershipFor(organisationId, userId, state.memberships.length);
    },
    // `redeem_invitation_v1` keys on `auth.uid()` and the address in `auth.users`, so the fake is handed
    // only the tenant and the token, exactly as the RPC is.
    redeemInvitation: async (input) => {
      state.redeemed.push(input);
      if (state.redeemBoom) throw new Error("claim unavailable");
      return state.redeemResult;
    },
  };
  return state;
}

async function callback(input: {
  host?: string;
  code?: string | null;
  state?: string | null;
  cookieHeader?: string | null;
  query?: Record<string, string>;
  scheme?: "http" | "https";
  configure?: (h: Harness) => void;
}) {
  const h = harness();
  if (input.configure) input.configure(h);

  const host = input.host ?? HOST_A;
  let cookieHeader = input.cookieHeader ?? null;
  let stateParam = input.state ?? null;
  if (input.cookieHeader === undefined && input.state === undefined) {
    // The normal case: this browser asked for the link on this host and got the state cookie then.
    const loginState = await createLoginState({ host, secret: SECRET, now: NOW, secureTransport: input.scheme !== "http" || process.env.NODE_ENV !== "development" });
    cookieHeader = `${loginState.cookie.name}=${loginState.cookie.value}`;
    stateParam = loginState.nonce;
  }

  const params = new URLSearchParams();
  if (input.code !== null) params.set("code", input.code ?? "synthetic-auth-code");
  if (stateParam !== null) params.set("state", stateParam);
  for (const [key, value] of Object.entries(input.query ?? {})) params.set(key, value);

  const url = `${input.scheme ?? "https"}://${host}/auth/callback${params.size > 0 ? `?${params.toString()}` : ""}`;
  const response = await completeMagicLink({
    request: new Request(url, { headers: cookieHeader === null ? undefined : new Headers({ cookie: cookieHeader }) }),
    ports: h.ports,
  });
  return { response, h };
}

const locationOf = (response: Response) => new URL(response.headers.get("location") as string);
const cookies = (response: Response) => response.headers.getSetCookie();
const sessionCookie = (response: Response) => cookies(response).find((c) => c.startsWith(`${SESSION_COOKIE_BASE}`) || c.startsWith(`__Host-${SESSION_COOKIE_BASE}`)) ?? "";

// The callback is the piece an attacker can hand to a victim: a link, plus maybe a code. Everything
// here is checked before the provider is contacted, and no failure path produces a session or reads
// tenant data (plan §4.2 tests: cross-tenant callback replay, invite for tenant A on tenant B's host).
describe("completeMagicLink (GET /auth/callback)", () => {
  it("establishes a host-only session for an active member", async () => {
    const { response, h } = await callback({});
    expect(response.status).toBe(303);
    expect(locationOf(response).host).toBe(HOST_A);
    expect(locationOf(response).pathname).toBe("/");

    const cookie = sessionCookie(response);
    expect(cookie).toMatch(/^__Host-toi_session=[A-Za-z0-9_.-]+; Path=\/; Max-Age=28800; HttpOnly; Secure; SameSite=Lax$/);
    expect(cookie).not.toMatch(/domain=/i);
    expect(h.exchanges).toHaveLength(1);
    expect(h.exchanges[0]?.host).toBe(HOST_A);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("consumes the login state so the same callback URL cannot be replayed in this browser", async () => {
    const { response } = await callback({});
    const cleared = cookies(response).find((c) => c.startsWith(`__Host-${LOGIN_STATE_COOKIE_BASE}=`)) ?? "";
    expect(cleared).toContain("Max-Age=0");
    expect(cleared).not.toMatch(/domain=/i);
  });

  // Acceptance item: a callback URL for tenant A replayed on tenant B's host fails, without the
  // provider ever being contacted.
  it("refuses tenant A's link and state cookie on tenant B's host", async () => {
    const loginState = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
    const { response, h } = await callback({
      host: HOST_B,
      cookieHeader: `${loginState.cookie.name}=${loginState.cookie.value}`,
      state: loginState.nonce,
    });
    expect(response.status).toBe(303);
    expect(locationOf(response).searchParams.get("outcome")).toBe("link_invalid");
    expect(locationOf(response).host).toBe(HOST_B);
    expect(h.exchanges).toHaveLength(0);
    expect(h.memberships).toHaveLength(0);
    expect(sessionCookie(response)).toBe("");
  });

  it("refuses a link opened in a browser that never asked for one", async () => {
    const loginState = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
    for (const cookieHeader of [null, "theme=dark"]) {
      const { response, h } = await callback({ cookieHeader, state: loginState.nonce });
      expect(locationOf(response).searchParams.get("outcome")).toBe("link_invalid");
      expect(h.exchanges).toHaveLength(0);
      expect(sessionCookie(response)).toBe("");
    }
  });

  it("refuses a callback whose state parameter was swapped for another", async () => {
    const mine = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
    const theirs = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
    const { response, h } = await callback({
      cookieHeader: `${mine.cookie.name}=${mine.cookie.value}`,
      state: theirs.nonce,
    });
    expect(locationOf(response).searchParams.get("outcome")).toBe("link_invalid");
    expect(h.exchanges).toHaveLength(0);
  });

  it("refuses an expired login state", async () => {
    const loginState = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
    const h = harness();
    h.ports = { ...h.ports, now: () => NOW + 601 };
    const response = await completeMagicLink({
      request: new Request(`https://${HOST_A}/auth/callback?code=synthetic&state=${loginState.nonce}`, {
        headers: new Headers({ cookie: `${loginState.cookie.name}=${loginState.cookie.value}` }),
      }),
      ports: h.ports,
    });
    expect(locationOf(response).searchParams.get("outcome")).toBe("link_invalid");
    expect(h.exchanges).toHaveLength(0);
  });

  // Acceptance item: an expired or already-used link gives a safe error, no session, no tenant data.
  it("an invalid, expired or already-used code grants nothing", async () => {
    const { response, h } = await callback({ configure: (state) => { state.identity = { ok: false, reason: "invalid_or_expired" }; } });
    expect(response.status).toBe(303);
    expect(locationOf(response).searchParams.get("outcome")).toBe("link_invalid");
    expect(locationOf(response).pathname).toBe("/login");
    expect(sessionCookie(response)).toBe("");
    expect(h.memberships).toHaveLength(0);
    expect(cookies(response).join("\n")).not.toContain("toi_session");
  });

  it("refuses a callback with no code, or with no state parameter", async () => {
    const noCode = await callback({ code: null });
    expect(locationOf(noCode.response).searchParams.get("outcome")).toBe("link_invalid");
    expect(noCode.h.exchanges).toHaveLength(0);
    expect(sessionCookie(noCode.response)).toBe("");

    const noState = await callback({ state: null });
    expect(locationOf(noState.response).searchParams.get("outcome")).toBe("link_invalid");
    expect(noState.h.exchanges).toHaveLength(0);
    expect(sessionCookie(noState.response)).toBe("");
  });

  // #44 ruling: one message for an invalid, expired or already-used link, so the page never says which.
  it("an expired, used, refused or foreign link all answer with the same location", async () => {
    const loginState = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW - 601, secureTransport: true });
    const answers = [
      await callback({ configure: (state) => { state.identity = { ok: false, reason: "invalid_or_expired" }; } }),
      await callback({ cookieHeader: `${loginState.cookie.name}=${loginState.cookie.value}`, state: loginState.nonce }),
      await callback({ cookieHeader: null, state: loginState.nonce }),
      // What the provider sends for a spent link: no code, and its own words in the query.
      await callback({ code: null, query: { error: "access_denied", error_code: "otp_expired", error_description: "Email link is invalid or has expired" } }),
    ];
    expect(new Set(answers.map(({ response }) => response.headers.get("location")))).toEqual(
      new Set([`https://${HOST_A}/login?outcome=link_invalid`]),
    );
    for (const { response, h } of answers) {
      expect(sessionCookie(response)).toBe("");
      expect(h.memberships).toHaveLength(0);
    }
  });

  it("a fault the provider reports on the callback stays unavailable: the link was not the problem", async () => {
    for (const error of ["server_error", "temporarily_unavailable"]) {
      const { response, h } = await callback({ code: null, query: { error } });
      expect(locationOf(response).searchParams.get("outcome"), error).toBe("unavailable");
      expect(h.exchanges).toHaveLength(0);
      expect(sessionCookie(response)).toBe("");
    }
  });

  // Nobody signing in with Microsoft followed a link, so no failure of that attempt may mention one.
  it("a failed Entra attempt is unavailable, never link_invalid", async () => {
    const entraState = (now: number) =>
      createLoginState({ host: HOST_A, secret: SECRET, now, secureTransport: true, provider: "entra" });
    const live = await entraState(NOW);
    const old = await entraState(NOW - 601);
    const cookieOf = (state: typeof live) => `${state.cookie.name}=${state.cookie.value}`;
    const answers = {
      "refused code": await callback({
        cookieHeader: cookieOf(live),
        state: live.nonce,
        configure: (state) => { state.identity = { ok: false, reason: "invalid_or_expired" }; },
      }),
      cancelled: await callback({ cookieHeader: cookieOf(live), state: live.nonce, code: null, query: { error: "access_denied" } }),
      "expired state": await callback({ cookieHeader: cookieOf(old), state: old.nonce }),
      "another tab's state": await callback({ cookieHeader: cookieOf(live), state: old.nonce }),
    };
    for (const [name, { response }] of Object.entries(answers)) {
      expect(locationOf(response).searchParams.get("outcome"), name).toBe("unavailable");
      expect(sessionCookie(response), name).toBe("");
    }
  });

  it("refuses an identity whose email the provider did not verify", async () => {
    const { response, h } = await callback({
      configure: (state) => {
        state.identity = identityOf(INVITED, "user@example.test", false);
      },
    });
    expect(locationOf(response).searchParams.get("outcome")).toBe("unavailable");
    expect(sessionCookie(response)).toBe("");
    expect(h.memberships).toHaveLength(0);
    expect(h.redeemed).toHaveLength(0);
  });

  it("offers a legacy invited row to the claim with the user's own token and no address", async () => {
    const { response, h } = await callback({
      configure: (state) => {
        state.identity = identityOf(INVITED, " User@Example.test ", true);
        state.membershipFor = (organisationId, userId, callIndex) =>
          organisationId === C1 && userId === INVITED
            ? { membershipId: MEMBERSHIP, status: callIndex > 1 ? "active" : "invited", roles: ["member"], permittedServiceKeys: [], permittedProjectIds: [] }
            : null;
      },
    });
    // `redeem_invitation_v1` reads the caller from the token and the verified address from
    // `auth.users` (#186 note item 2): the port carries no user id and no address to get wrong.
    expect(h.redeemed).toEqual([{ organisationId: C1, accessToken: ACCESS_TOKEN, invitationToken: null }]);
    // The handler does not take "redeemed" on trust: it re-reads current membership state.
    expect(h.memberships.length).toBeGreaterThanOrEqual(2);
    expect(locationOf(response).href).toBe(`https://${HOST_A}/account?joined=1`);
    expect(sessionCookie(response)).toContain("__Host-toi_session=");
  });

  // The #179 model: an invitee holds a `tenant_invitations` row and **no** membership row, so a claim
  // gated on an `invited` row would never run. No row is what the claim is for.
  it("with no membership row, a redeemed claim is re-read and an active row lands on the name step (#878)", async () => {
    const { response, h } = await callback({
      configure: (state) => {
        state.identity = identityOf(INVITED, "user@example.test", true);
        state.membershipFor = (organisationId, userId, callIndex) =>
          organisationId === C1 && userId === INVITED && callIndex > 1
            ? { membershipId: MEMBERSHIP, status: "active", roles: ["member"], permittedServiceKeys: [], permittedProjectIds: [] }
            : null;
      },
    });
    expect(h.redeemed).toEqual([{ organisationId: C1, accessToken: ACCESS_TOKEN, invitationToken: null }]);
    expect(h.memberships).toEqual([`${C1}:${INVITED}`, `${C1}:${INVITED}`]);
    expect(locationOf(response).href).toBe(`https://${HOST_A}/account?joined=1`);
    expect(sessionCookie(response)).toContain("__Host-toi_session=");
  });

  // #558: the invitation link was opened before sign-in and left its token in a cookie on this host.
  it("hands the claim the token from this browser's invitation cookie, and clears it once redeemed", async () => {
    const token = "invitation-token-0123456789-abcdefghijklmno";
    for (const [answer, cleared] of [["redeemed", true], ["not_found", false], ["email_mismatch", false]] as const) {
      const loginState = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
      const { response, h } = await callback({
        cookieHeader: `${loginState.cookie.name}=${loginState.cookie.value}; __Host-toi_invitation=${token}`,
        state: loginState.nonce,
        configure: (state) => {
          state.identity = identityOf(INVITED, "user@example.test", true);
          state.membershipFor = () => null;
          state.redeemResult = answer;
        },
      });
      expect(h.redeemed).toEqual([{ organisationId: C1, accessToken: ACCESS_TOKEN, invitationToken: token }]);
      expect(cookies(response).some((c) => c.startsWith("__Host-toi_invitation=;")), answer).toBe(cleared);
      // Neither the answer's address nor its cookies repeat the token.
      expect(JSON.stringify([...response.headers])).not.toContain(token);
    }
  });

  it("a redeemed answer whose re-read still finds no active row grants no access", async () => {
    const { response, h } = await callback({
      configure: (state) => {
        state.identity = identityOf(INVITED, "user@example.test", true);
        state.membershipFor = () => null;
      },
    });
    expect(h.redeemed).toHaveLength(1);
    expect(h.memberships).toHaveLength(2);
    expect(locationOf(response).searchParams.get("outcome")).toBe("not_a_member");
  });

  for (const answer of ["not_found", "email_mismatch"] as const) {
    it(`with no membership row, a claim answering ${answer} lands on the no-access surface`, async () => {
      const { response, h } = await callback({
        configure: (state) => {
          state.identity = identityOf(INVITED, "user@example.test", true);
          state.membershipFor = () => null;
          state.redeemResult = answer;
        },
      });
      expect(h.redeemed).toEqual([{ organisationId: C1, accessToken: ACCESS_TOKEN, invitationToken: null }]);
      // Only "redeemed" earns a re-read.
      expect(h.memberships).toEqual([`${C1}:${INVITED}`]);
      expect(locationOf(response).searchParams.get("outcome")).toBe("not_a_member");
      expect(locationOf(response).pathname).toBe("/login");
      expect(sessionCookie(response)).toContain("__Host-toi_session=");
    });
  }

  it("a claim that throws is a failure: unavailable, and no session cookie", async () => {
    const { response, h } = await callback({
      configure: (state) => {
        state.identity = identityOf(INVITED, "user@example.test", true);
        state.membershipFor = () => null;
        state.redeemBoom = true;
      },
    });
    expect(h.redeemed).toHaveLength(1);
    expect(locationOf(response).searchParams.get("outcome")).toBe("unavailable");
    expect(sessionCookie(response)).toBe("");
    expect(h.store.rows.size).toBe(0);
  });

  it("an invite cannot be redeemed on another tenant", async () => {
    const { response, h } = await callback({
      host: HOST_B,
      configure: (state) => {
        state.identity = identityOf(INVITED, "user@example.test", true);
        // The invitation is company1's: `redeem_invitation_v1` keyed on company2 finds nothing.
        state.redeemResult = "not_found";
      },
    });
    expect(locationOf(response).searchParams.get("outcome")).toBe("not_a_member");
    // company2 is the organization under discussion, because company2 is the host that was routed:
    // the claim is asked of company2 and of nothing else.
    expect(h.memberships).toEqual([`${C2}:${INVITED}`]);
    expect(h.redeemed).toEqual([{ organisationId: C2, accessToken: ACCESS_TOKEN, invitationToken: null }]);
    expect(locationOf(response).pathname).toBe("/login");
    expect(locationOf(response).host).toBe(HOST_B);
  });

  it("a failed invite claim still grants only a session, never access", async () => {
    const { response, h } = await callback({
      configure: (state) => {
        state.identity = identityOf(INVITED, "someone@example.test", true);
        state.redeemResult = "email_mismatch";
      },
    });
    expect(h.redeemed).toHaveLength(1);
    expect(locationOf(response).searchParams.get("outcome")).toBe("not_a_member");
    expect(locationOf(response).pathname).toBe("/login");
    expect(sessionCookie(response)).toContain("__Host-toi_session=");
  });

  it("a suspended membership gets the no-access outcome and no redemption attempt", async () => {
    const { response, h } = await callback({
      configure: (state) => {
        state.identity = identityOf(LEFT, "left@company1.test", true);
      },
    });
    expect(locationOf(response).searchParams.get("outcome")).toBe("not_a_member");
    expect(h.redeemed).toHaveLength(0);
    expect(sessionCookie(response)).toContain("__Host-toi_session=");
  });

  it("ignores a redirect target carried in the callback query", async () => {
    const { response } = await callback({ query: { redirect_to: "https://evil.example/x", next: "//evil.example" } });
    expect(locationOf(response).host).toBe(HOST_A);
    expect(locationOf(response).pathname).toBe("/");
    expect(response.headers.getSetCookie().join("\n")).not.toContain("evil.example");
  });

  it("derives the PKCE verifier from the login state and never takes it from the request", async () => {
    const loginState = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
    const { response, h } = await callback({
      cookieHeader: `${loginState.cookie.name}=${loginState.cookie.value}`,
      state: loginState.nonce,
      query: { code_verifier: "attacker-supplied-verifier-00000000000000000" },
    });
    expect(h.exchanges).toHaveLength(1);
    const verifier = h.exchanges[0]?.codeVerifier as string;
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(verifier).not.toContain("attacker");
    // The value the magic-link request hashed into its challenge, so the sign-in still completes.
    expect(verifier).toBe(loginState.codeVerifier);
    expect(sessionCookie(response)).toContain("__Host-toi_session=");
  });

  it("gives a host that is not a live tenant nothing at all", async () => {
    const { response, h } = await callback({ host: "nosuch.terraoi.app" });
    expect(response.status).toBe(404);
    expect(h.exchanges).toHaveLength(0);
    expect(response.headers.getSetCookie()).toHaveLength(0);
  });

  it("a provider or database failure fails closed with no session", async () => {
    const { response, h } = await callback({ configure: (state) => { state.boom = true; } });
    expect(locationOf(response).searchParams.get("outcome")).toBe("unavailable");
    expect(h.exchanges).toHaveLength(0);
    expect(sessionCookie(response)).toBe("");
  });

  it("without a signing secret nobody is signed in", async () => {
    const loginState = await createLoginState({ host: HOST_A, secret: SECRET, now: NOW, secureTransport: true });
    const h = harness();
    h.ports = { ...h.ports, signingSecret: () => null };
    const response = await completeMagicLink({
      request: new Request(`https://${HOST_A}/auth/callback?code=synthetic&state=${loginState.nonce}`, {
        headers: new Headers({ cookie: `${loginState.cookie.name}=${loginState.cookie.value}` }),
      }),
      ports: h.ports,
    });
    expect(locationOf(response).searchParams.get("outcome")).toBe("unavailable");
    expect(h.exchanges).toHaveLength(0);
    expect(sessionCookie(response)).toBe("");
  });

  it("the session it issues is scoped to the host that was routed, not to the parent domain", async () => {
    const { response, h } = await callback({});
    const setCookies = cookies(response).join("\n");
    expect(setCookies).not.toMatch(/domain=/i);
    expect(setCookies).toContain("__Host-");
    const session = sessionCookie(response).split(";")[0] as string;
    expect(await readSession({ cookieHeader: session, host: HOST_B, now: NOW, store: h.store })).toEqual({
      ok: false,
      reason: "host_mismatch",
    });
    expect(await readSession({ cookieHeader: session, host: HOST_A, now: NOW, store: h.store })).toEqual({
      ok: true,
      userId: OWNER1,
      sessionId: session.split("=")[1] as string,
      expiresAt: NOW + 28800,
    });
  });

  // ---- #37 option (b): the callback writes a row, and the browser gets an opaque id only --------

  it("the session is a server-side row: user, issuing host and the token pair sealed, keyed by a hash", async () => {
    const { response, h } = await callback({});
    const sessionValue = (sessionCookie(response).split(";")[0] as string).split("=")[1] as string;
    expect(h.store.rows.size).toBe(1);
    const [sessionKey, row] = [...h.store.rows.entries()][0] as [string, StoredSession];
    expect(sessionKey).not.toBe(sessionValue);
    expect(row.userId).toBe(OWNER1);
    expect(row.host).toBe(HOST_A);
    expect(row.revokedAt).toBeNull();
    // Encrypted at rest: the plaintext pair from the exchange is nowhere in the row.
    expect(row.accessCiphertext).not.toContain(ACCESS_TOKEN);
    expect(row.refreshCiphertext).not.toContain(REFRESH_TOKEN);
    expect(JSON.stringify(row)).not.toMatch(JWT_IN_TEXT);
  });

  it("no Supabase JWT reaches the browser: not in a Set-Cookie value, not in the body, not in the location", async () => {
    const { response } = await callback({});
    const setCookies = response.headers.getSetCookie();
    expect(setCookies.length).toBeGreaterThan(0);
    for (const cookie of setCookies) expect(cookie).not.toMatch(JWT_IN_TEXT);
    const body = await response.text();
    expect(body).not.toMatch(JWT_IN_TEXT);
    const location = response.headers.get("location") as string;
    expect(location).not.toMatch(JWT_IN_TEXT);
    // The whole wire, in one assertion: every header this response sends.
    const everyHeader = [...response.headers.entries()].map(([name, value]) => `${name}: ${value}`).join("\n");
    expect(`${everyHeader}\n${body}`).not.toMatch(JWT_IN_TEXT);
    expect(`${everyHeader}\n${body}`).not.toContain(ACCESS_TOKEN);
    expect(`${everyHeader}\n${body}`).not.toContain(REFRESH_TOKEN);
  });

  it("with no session store wired, no session is minted: the callback refuses instead of falling back to a self-contained cookie (#75)", async () => {
    const { response, h } = await callback({ configure: (state) => { state.sessionStore = () => null; } });
    expect(sessionCookie(response)).toBe("");
    expect(locationOf(response).searchParams.get("outcome")).toBe("unavailable");
    expect(h.store.rows.size).toBe(0);
    // The guard runs before the provider is contacted, so an unwired deployment never burns a code.
    expect(h.exchanges).toHaveLength(0);
  });

  // T-102 (ports dc71121, AUD-001, by wyuinline): a partial deploy without the Supabase bindings makes
  // the real `findHost` throw. That is the same service fault as a missing signing secret, so it gets
  // the same answer — not a 500 — and the single-use state is left alone for a retry once fixed.
  it("a throwing host lookup fails closed as unavailable: no session, no provider call, no state consumed", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { response, h } = await callback({
      configure: (state) => {
        state.ports = {
          ...state.ports,
          findHost: async () => {
            throw new Error("SUPABASE_URL and SUPABASE_ANON_KEY bindings are required");
          },
        };
      },
    });
    expect(response.status).toBe(303);
    expect(locationOf(response).host).toBe(HOST_A);
    expect(locationOf(response).pathname).toBe("/login");
    expect(locationOf(response).searchParams.get("outcome")).toBe("unavailable");
    expect(cookies(response)).toHaveLength(0);
    expect(h.store.rows.size).toBe(0);
    expect(h.exchanges).toHaveLength(0);
    expect(h.memberships).toHaveLength(0);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(errors.mock.calls[0]?.[1]).toEqual({ host: HOST_A, step: "findHost" });
    expect(JSON.stringify(errors.mock.calls)).not.toContain("SUPABASE_URL and SUPABASE_ANON_KEY bindings are required");
    errors.mockRestore();
  });

  it("over http outside development is unavailable before the provider: the code and the state stay unspent (#996)", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { response, h } = await callback({ scheme: "http" });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(`https://${HOST_A}/login?outcome=unavailable`);
    expect(cookies(response)).toEqual([]);
    expect(h.exchanges).toEqual([]);
    expect(h.memberships).toEqual([]);
    expect(h.store.rows.size).toBe(0);
    expect(errors.mock.calls).toEqual([["request URL is not https", { host: HOST_A, step: "callback" }]]);
    errors.mockRestore();
  });

  it("over http in development still signs in (#996)", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const { response, h } = await callback({ scheme: "http" });
    vi.unstubAllEnvs();
    expect(h.exchanges).toHaveLength(1);
    expect(cookies(response).map((cookie) => cookie.split("=")[0])).toEqual(expect.arrayContaining(["toi_session", "toi_login_state"]));
  });

  it("with no token cipher wired, no session is minted either: tokens are never stored in the clear", async () => {
    const { response, h } = await callback({ configure: (state) => { state.tokenCipher = () => null; } });
    expect(sessionCookie(response)).toBe("");
    expect(locationOf(response).searchParams.get("outcome")).toBe("unavailable");
    expect(h.store.rows.size).toBe(0);
    expect(h.exchanges).toHaveLength(0);
  });

  it("an exchange that returns no token pair grants no session", async () => {
    const { response, h } = await callback({
      configure: (state) => {
        state.identity = { ok: true, userId: OWNER1, email: "owner1@company1.test", emailVerified: true, accessToken: "", refreshToken: "", tokenExpiresAt: 0 };
      },
    });
    expect(sessionCookie(response)).toBe("");
    expect(locationOf(response).searchParams.get("outcome")).toBe("unavailable");
    expect(h.store.rows.size).toBe(0);
  });

  it("a stranger with a live identity still gets a session row, and still gets the no-access outcome", async () => {
    const { response, h } = await callback({
      configure: (state) => {
        state.identity = {
          ok: true, userId: INVITED, email: "nobody@example.test", emailVerified: true,
          accessToken: ACCESS_TOKEN, refreshToken: REFRESH_TOKEN, tokenExpiresAt: NOW + 3600,
        };
        state.membershipFor = () => null;
      },
    });
    expect(locationOf(response).searchParams.get("outcome")).toBe("not_a_member");
    expect(h.store.rows.size).toBe(1);
    expect([...h.store.rows.values()][0]?.userId).toBe(INVITED);
  });
});
