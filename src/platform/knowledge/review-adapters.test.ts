import { afterEach, describe, expect, it, vi } from "vitest";

// The routes read their bindings from the Cloudflare context; tests set them per case.
const cloudflare = vi.hoisted(() => ({ env: {} as Record<string, unknown> }));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({ env: cloudflare.env }),
}));

import { POST as decisionPost } from "@/app/api/knowledge/review/decision/route";
import { POST as authorityPost } from "@/app/api/knowledge/review/authority/route";
import { POST as publishPost } from "@/app/api/knowledge/review/publish/route";
import { POST as reclassPost } from "@/app/api/knowledge/review/reclass/route";
import { POST as revokePost } from "@/app/api/knowledge/review/revoke/route";
import { cookieName } from "@/platform/identity/cookie";
import { SESSION_COOKIE_BASE, issueSession } from "@/platform/identity/session";
import {
  createTokenCipher,
  type SessionStore,
  type StoredSession,
  type TokenCipher,
} from "@/platform/identity/session-store";

import { reviewDeps, reviewDepsForRequest, type ReviewIdentityPorts } from "./review-adapters";
import { handlePublishKnowledgeVersion, handleReclassCollection } from "./review-handlers";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
const USER = "00000000-0000-4000-8000-0000000000a1";
const COLLECTION = "33333333-3333-4333-8333-333333333333";
const VERSION = "44444444-4444-4444-8444-444444444444";
const RETURNED = "66666666-6666-4666-8666-666666666666";
const HOST = "company1.terraoi.app";
const NOW = 1_800_000_000;
const TOKEN_KEY = "synthetic-session-token-key-32b!!!!";
const ACCESS = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJhY2Nlc3MifQ.sig";
const REFRESH = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJyZWZyZXNoIn0.sig";
const SUPABASE_URL = "https://example.supabase.co";
// Synthetic publishable key (#366 ruling, FAQ-0027): not a real key, not JWT-shaped, not a canary.
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";

afterEach(() => {
  cloudflare.env = {};
  vi.unstubAllGlobals();
});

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

function cipher(): TokenCipher {
  return createTokenCipher({ currentVersion: "v1", keys: { v1: TOKEN_KEY } });
}

function ports(store: SessionStore, overrides?: Partial<ReviewIdentityPorts>): ReviewIdentityPorts {
  return {
    sessionStore: () => store,
    tokenCipher: () => cipher(),
    tokenRefresher: () => ({ refresh: async () => null }),
    now: () => NOW,
    findHost: async (host) =>
      host === HOST ? { organisationId: ORG, organisationStatus: "active" as const } : null,
    findMembership: async () => ({
      membershipId: "55555555-5555-4555-8555-555555555555",
      status: "active" as const,
      roles: ["reviewer"],
      permittedServiceKeys: [],
      permittedProjectIds: [],
    }),
    policyRevision: async () => 1,
    ...overrides,
  };
}

function request(
  path: string,
  options: { cookieHeader?: string; host?: string; body?: unknown } = {},
): Request {
  const origin = `https://${options.host ?? HOST}`;
  const headers: Record<string, string> = { origin, "content-type": "application/json" };
  if (options.cookieHeader) headers.cookie = options.cookieHeader;
  return new Request(`${origin}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(options.body ?? {}),
  });
}

async function signedInCookie(store: SessionStore): Promise<string> {
  const issued = await issueSession({
    userId: USER,
    host: HOST,
    now: NOW,
    secureTransport: true,
    store,
    cipher: cipher(),
    tokens: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: NOW + 3600 },
  });
  return `${cookieName(SESSION_COOKIE_BASE, true)}=${issued.sessionId}`;
}

describe("reviewDeps / reviewDepsForRequest", () => {
  it("unbound: empty env returns null (503 seam)", async () => {
    expect(reviewDeps({})).toBeNull();
    expect(await reviewDepsForRequest(request("/api/knowledge/review/publish"), {})).toBeNull();
  });

  it("unbound: empty env returns null even when the ports are fully bound", async () => {
    // Pins the SUPABASE_URL guard itself: store and cipher are present, only the URL is missing.
    expect(
      await reviewDepsForRequest(request("/api/knowledge/review/publish"), {}, {}, ports(memoryStore())),
    ).toBeNull();
    expect(
      await reviewDepsForRequest(
        request("/api/knowledge/review/publish"),
        { SUPABASE_URL: "   " },
        {},
        ports(memoryStore()),
      ),
    ).toBeNull();
  });

  it("unbound: URL without session store / cipher returns null", async () => {
    expect(
      await reviewDepsForRequest(request("/api/knowledge/review/publish"), {
        SUPABASE_URL,
        SESSION_TOKEN_KEY: TOKEN_KEY,
        // no SESSION_DB → buildIdentityPorts.sessionStore() is null
      }),
    ).toBeNull();
    expect(
      await reviewDepsForRequest(
        request("/api/knowledge/review/publish"),
        { SUPABASE_URL },
        {},
        ports(memoryStore(), { tokenCipher: () => null }),
      ),
    ).toBeNull();
  });

  it("bound, unusable host (explicit port): deps resolve to unknown_host with no token", async () => {
    const store = memoryStore();
    const deps = await reviewDepsForRequest(
      request("/api/knowledge/review/publish", { host: `${HOST}:8443` }),
      { SUPABASE_URL },
      {},
      ports(store),
    );
    expect(deps).not.toBeNull();
    const probe = request("/api/knowledge/review/publish");
    expect(await deps!.resolveContext(probe)).toEqual({ ok: false, reason: "unknown_host" });
    expect(await deps!.accessToken(probe)).toBeNull();
  });

  it("bound without session: deps resolve to no_session, not null", async () => {
    const store = memoryStore();
    const deps = await reviewDepsForRequest(
      request("/api/knowledge/review/publish"),
      { SUPABASE_URL },
      {},
      ports(store),
    );
    expect(deps).not.toBeNull();
    const probe = request("/api/knowledge/review/publish");
    expect(await deps!.resolveContext(probe)).toEqual({ ok: false, reason: "no_session" });
    expect(await deps!.accessToken(probe)).toBeNull();
  });

  it("bound with opaque session: seals TenantContext and access token", async () => {
    const store = memoryStore();
    const cookieHeader = await signedInCookie(store);
    const req = request("/api/knowledge/review/publish", { cookieHeader });
    const deps = await reviewDepsForRequest(req, { SUPABASE_URL }, {}, ports(store));
    expect(deps).not.toBeNull();
    const resolution = await deps!.resolveContext(req);
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) throw new Error("expected ok");
    expect(resolution.context.organisationId).toBe(ORG);
    expect(resolution.context.userId).toBe(USER);
    expect(await deps!.accessToken(req)).toBe(ACCESS);
    expect(deps!.client).toBeDefined();
  });

  // #641 rule 5: the access token expired a second ago and the refresh did not produce a new one.
  it.each([
    ["a refused refresh", "no_session", "refused"],
    ["a failed refresh", "backend_failure", null],
  ] as const)("with an expired access token, %s resolves to %s, with no token", async (_label, reason, answer) => {
    const store = memoryStore();
    const cookieHeader = await signedInCookie(store);
    const req = request("/api/knowledge/review/publish", { cookieHeader });
    const deps = await reviewDepsForRequest(
      req,
      { SUPABASE_URL },
      {},
      ports(store, { now: () => NOW + 3601, tokenRefresher: () => ({ refresh: async () => answer }) }),
    );
    expect(deps).not.toBeNull();
    expect(await deps!.resolveContext(req)).toEqual({ ok: false, reason });
    expect(await deps!.accessToken(req)).toBeNull();
  });

  it("a refused membership seals no access token", async () => {
    const store = memoryStore();
    const cookieHeader = await signedInCookie(store);
    const req = request("/api/knowledge/review/publish", { cookieHeader });
    const deps = await reviewDepsForRequest(
      req,
      { SUPABASE_URL },
      {},
      ports(store, { findMembership: async () => null }),
    );
    expect(deps).not.toBeNull();
    expect(await deps!.resolveContext(req)).toEqual({ ok: false, reason: "not_a_member" });
    expect(await deps!.accessToken(req)).toBeNull();
  });

  it("membership is read with the caller's token, never without one", async () => {
    const store = memoryStore();
    const cookieHeader = await signedInCookie(store);
    const seen: Array<string | undefined> = [];
    const deps = await reviewDepsForRequest(
      request("/api/knowledge/review/publish", { cookieHeader }),
      { SUPABASE_URL },
      {},
      ports(store, {
        findMembership: async (_organisationId, accessToken) => {
          seen.push(accessToken);
          return {
            membershipId: "55555555-5555-4555-8555-555555555555",
            status: "active" as const,
            roles: ["reviewer"],
            permittedServiceKeys: [],
            permittedProjectIds: [],
          };
        },
      }),
    );
    expect(deps).not.toBeNull();
    expect(seen).toEqual([ACCESS]);
  });

  it("the RPC dials SUPABASE_URL/rest/v1 as the caller, with the host's org — never the body's", async () => {
    const store = memoryStore();
    const cookieHeader = await signedInCookie(store);
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, init?: RequestInit) => {
        calls.push({ url, init });
        return new Response(JSON.stringify(RETURNED), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }),
    );

    // The body carries no organisation (a body that names one is refused, below); the RPC carries
    // the organisation resolved from the host + membership.
    const req = request("/api/knowledge/review/reclass", {
      cookieHeader,
      body: { collectionId: COLLECTION, newDataClass: "internal" },
    });
    const deps = await reviewDepsForRequest(
      req,
      { SUPABASE_URL: `${SUPABASE_URL}/`, SUPABASE_ANON_KEY: PUBLISHABLE_KEY },
      {},
      ports(store),
    );
    expect(deps).not.toBeNull();
    const response = await handleReclassCollection(req, deps!);
    expect(response.status).toBe(200);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`${SUPABASE_URL}/rest/v1/rpc/review_reclass_v1`);
    const headers = calls[0]!.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${ACCESS}`);
    expect(headers.apikey).toBe(PUBLISHABLE_KEY);
    const sent = JSON.parse(String(calls[0]!.init?.body)) as Record<string, unknown>;
    expect(sent.p_organisation_id).toBe(ORG);
    expect(JSON.stringify(sent)).not.toContain(OTHER_ORG);
  });

  it.each([
    {
      name: "publish",
      handler: handlePublishKnowledgeVersion,
      body: { sourceVersionId: VERSION, organisationId: OTHER_ORG },
    },
    {
      name: "reclass",
      handler: handleReclassCollection,
      body: { collectionId: COLLECTION, newDataClass: "internal", organisationId: OTHER_ORG },
    },
  ])("$name: a strict body that names an organisation is refused before any RPC", async ({ name, handler, body }) => {
    const store = memoryStore();
    const cookieHeader = await signedInCookie(store);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const req = request(`/api/knowledge/review/${name}`, { cookieHeader, body });
    const deps = await reviewDepsForRequest(req, { SUPABASE_URL }, {}, ports(store));
    const response = await handler(req, deps!);
    expect(response.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  // #641 rule 5: `undecryptable` is a fault of this deployment, not a signed-out visitor, so it is 503.
  it("a live session whose sealed tokens cannot be opened resolves to backend_failure with no token", async () => {
    const store = memoryStore();
    const cookieHeader = await signedInCookie(store);
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    // Same key version, different key: the row is found but its tokens do not decrypt.
    const foreignCipher = createTokenCipher({
      currentVersion: "v1",
      keys: { v1: "synthetic-other-token-key-32b!!!!!!" },
    });
    const membershipReads = vi.fn();
    const req = request("/api/knowledge/review/publish", {
      cookieHeader,
      body: { sourceVersionId: VERSION },
    });
    const deps = await reviewDepsForRequest(
      req,
      { SUPABASE_URL },
      {},
      ports(store, { tokenCipher: () => foreignCipher, findMembership: membershipReads }),
    );
    expect(deps).not.toBeNull();
    expect(await deps!.resolveContext(req)).toEqual({ ok: false, reason: "backend_failure" });
    expect(await deps!.accessToken(req)).toBeNull();
    expect(membershipReads).not.toHaveBeenCalled();

    const response = await handlePublishKnowledgeVersion(req, deps!);
    expect(response.status).toBe(503);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("review routes are wired to the caller's session", () => {
  const routes = [
    { name: "decision", post: decisionPost },
    { name: "publish", post: publishPost },
    { name: "revoke", post: revokePost },
    { name: "reclass", post: reclassPost },
    { name: "authority", post: authorityPost },
  ] as const;

  for (const route of routes) {
    it(`${route.name}: missing bindings fail closed with 503 review_unavailable`, async () => {
      cloudflare.env = {};
      const response = await route.post(request(`/api/knowledge/review/${route.name}`));
      expect(response.status).toBe(503);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("review_unavailable");
    });

    it(`${route.name}: bound deployment without a session answers 401, not 503`, async () => {
      cloudflare.env = {
        SUPABASE_URL,
        SESSION_TOKEN_KEY: TOKEN_KEY,
        // Synthetic, unreachable binding: no cookie means the store is never queried.
        SESSION_DB: { connectionString: "postgres://synthetic@127.0.0.1:1/none" },
      };
      const response = await route.post(request(`/api/knowledge/review/${route.name}`));
      expect(response.status).toBe(401);
      const body = (await response.json()) as { error: { code: string } };
      expect(body.error.code).toBe("unauthorized");
    });
  }
});
