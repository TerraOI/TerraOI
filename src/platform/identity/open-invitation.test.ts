import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { MembershipRecord } from "@/platform/tenancy/resolve-tenant-context";

import { handleOpenInvitation, type OpenInvitationPorts } from "./open-invitation";
import { brokenOff } from "./request-fixtures";
import { SESSION_COOKIE_BASE, issueSession } from "./session";
import { createTokenCipher, type SessionStore, type StoredSession } from "./session-store";

const HOST_A = "company1.terraoi.app";
const HOST_B = "company2.terraoi.app";
const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const USER = "00000000-0000-4000-8000-0000000000c1";
const NOW = 1_800_000_000;
const TOKEN = "invitation-token-0123456789-abcdefghijklmno";
const CIPHER = createTokenCipher({ currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-000000000" } });
const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
const jwt = (what: string) => `${b64('{"alg":"none"}')}.${b64(`{"sub":"${USER}"}`)}.${b64(what)}`;

const member = (status: MembershipRecord["status"]): MembershipRecord => ({
  membershipId: "55555555-5555-4555-8555-555555555555",
  status,
  roles: [],
  permittedServiceKeys: [],
  permittedProjectIds: [],
});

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

interface Options {
  host?: string;
  body?: string;
  origin?: string | null;
  method?: string;
  signedIn?: boolean;
  membership?: MembershipRecord | null;
  claim?: "redeemed" | "not_found" | "email_mismatch" | "throws";
  scheme?: "http" | "https";
  breaksOff?: boolean;
}

async function open(options: Options = {}) {
  const host = options.host ?? HOST_A;
  const store = memoryStore();
  const claims: unknown[] = [];
  const headers = new Headers({ "content-type": "application/x-www-form-urlencoded" });
  if (options.origin !== null) headers.set("origin", options.origin ?? `https://${host}`);
  if (options.signedIn === true) {
    const session = await issueSession({
      userId: USER,
      host,
      now: NOW,
      secureTransport: true,
      store,
      cipher: CIPHER,
      tokens: { accessToken: jwt("access"), refreshToken: jwt("refresh"), expiresAt: NOW + 3600 },
    });
    headers.set("cookie", `__Host-${SESSION_COOKIE_BASE}=${session.sessionId}`);
  }
  const ports: OpenInvitationPorts = {
    now: () => NOW,
    sessionStore: () => store,
    tokenCipher: () => CIPHER,
    tokenRefresher: () => ({ refresh: async () => null }),
    findHost: async (name) =>
      name === HOST_A
        ? { organisationId: C1, organisationStatus: "active" }
        : name === HOST_B
          ? { organisationId: C2, organisationStatus: "active" }
          : null,
    findMembership: async () => options.membership ?? null,
    redeemInvitation: async (input) => {
      claims.push(input);
      if (options.claim === "throws") throw new Error(`claim failed for ${TOKEN}`);
      return options.claim ?? "not_found";
    },
  };
  const method = options.method ?? "POST";
  const sent = new Request(`${options.scheme ?? "https"}://${host}/auth/invitation`, {
    method,
    headers,
    ...(method === "GET" ? {} : { body: options.body ?? `token=${TOKEN}` }),
  });
  const request = options.breaksOff === true ? await brokenOff(sent) : sent;
  const response = await handleOpenInvitation({ request, ports });
  return { request, response, claims, cookies: response.headers.getSetCookie() };
}

const KEPT = `__Host-toi_invitation=${TOKEN}; Path=/; Max-Age=86400; HttpOnly; Secure; SameSite=Lax`;
const CLEARED = "__Host-toi_invitation=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax";

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  errors.mockRestore();
});

describe("handleOpenInvitation (POST /auth/invitation)", () => {
  it("keeps the token for the sign-in that follows, and shows nothing about the invitation", async () => {
    const { response, claims, cookies } = await open();
    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(cookies).toEqual([KEPT]);
    expect(claims).toEqual([]);
  });

  it("redeems at once for someone already signed in without a membership", async () => {
    const { response, claims, cookies } = await open({ signedIn: true, claim: "redeemed" });
    expect(response.status).toBe(204);
    expect(claims).toEqual([{ organisationId: C1, accessToken: jwt("access"), invitationToken: TOKEN }]);
    expect(cookies).toEqual([CLEARED]);
  });

  it("claims only for the organisation of the routed host", async () => {
    const { claims } = await open({ host: HOST_B, signedIn: true });
    expect(claims).toEqual([{ organisationId: C2, accessToken: jwt("access"), invitationToken: TOKEN }]);
  });

  it("answers a refused claim exactly as it answers a signed-out visitor", async () => {
    const signedOut = await open();
    for (const claim of ["not_found", "email_mismatch"] as const) {
      const refused = await open({ signedIn: true, claim });
      expect(refused.response.status).toBe(signedOut.response.status);
      expect(refused.cookies).toEqual(signedOut.cookies);
    }
  });

  it("does nothing for a member, active or suspended", async () => {
    for (const status of ["active", "suspended", "removed"] as const) {
      const { response, claims, cookies } = await open({ signedIn: true, membership: member(status) });
      expect(response.status, status).toBe(204);
      expect(claims, status).toEqual([]);
      expect(cookies, status).toEqual([]);
    }
  });

  it("keeps the token when the claim fails, and logs neither the token nor the error", async () => {
    const { response, cookies } = await open({ signedIn: true, claim: "throws" });
    expect(response.status).toBe(204);
    expect(cookies).toEqual([KEPT]);
    expect(errors).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(errors.mock.calls)).not.toContain(TOKEN);
  });

  it("answers a body that breaks off with a 400 the page can tell from a bad link, and claims nothing (#996)", async () => {
    const { response, claims, cookies } = await open({ signedIn: true, breaksOff: true });
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "body_incomplete" });
    expect(claims).toEqual([]);
    expect(cookies).toEqual([]);
    const badLink = await open({ body: "token=short" });
    expect(badLink.response.status).toBe(400);
    expect(await badLink.response.text()).toBe("");
  });

  it("over http outside development is a 503 before the body is read (#996)", async () => {
    for (const signedIn of [false, true]) {
      errors.mockClear();
      const { request, response, claims, cookies } = await open({ signedIn, scheme: "http" });
      expect(response.status).toBe(503);
      expect(request.bodyUsed).toBe(false);
      expect(claims).toEqual([]);
      expect(cookies).toEqual([]);
      expect(errors.mock.calls).toEqual([["request URL is not https", { host: HOST_A, step: "invitation" }]]);
    }
    expect((await open({ scheme: "http", origin: `https://${HOST_B}` })).response.status).toBe(403);
  });

  it("still keeps the token over http in development (#996)", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const { response, cookies } = await open({ scheme: "http" });
    vi.unstubAllEnvs();
    expect(response.status).toBe(204);
    expect(cookies).toEqual([`toi_invitation=${TOKEN}; Path=/; Max-Age=86400; HttpOnly; SameSite=Lax`]);
    expect(errors).not.toHaveBeenCalled();
  });

  it("refuses another site, a missing Origin, GET, an unknown host, and a body that is not a token", async () => {
    const refusals: Array<[Options, number]> = [
      [{ origin: `https://${HOST_B}` }, 403],
      [{ origin: null }, 403],
      [{ method: "GET" }, 405],
      [{ host: "nobody.terraoi.app" }, 404],
      [{ body: "" }, 400],
      [{ body: "token=short" }, 400],
      [{ body: `token=${"x".repeat(5000)}` }, 413],
    ];
    for (const [options, status] of refusals) {
      const { response, claims, cookies } = await open({ signedIn: true, ...options });
      expect(response.status, JSON.stringify(options).slice(0, 60)).toBe(status);
      expect(claims).toEqual([]);
      expect(cookies).toEqual([]);
    }
  });
});
