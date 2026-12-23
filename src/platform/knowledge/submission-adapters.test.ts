import { afterEach, describe, expect, it, vi } from "vitest";

import { cookieName } from "@/platform/identity/cookie";
import {
  SESSION_COOKIE_BASE,
  issueSession,
} from "@/platform/identity/session";
import {
  createTokenCipher,
  type SessionStore,
  type StoredSession,
  type TokenCipher,
} from "@/platform/identity/session-store";

import {
  submissionDeps,
  submissionDepsForRequest,
  type SubmissionIdentityPorts,
} from "./submission-adapters";

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "00000000-0000-4000-8000-0000000000a1";
const HOST = "company1.terraoi.app";
const NOW = 1_800_000_000;
const TOKEN_KEY = "synthetic-session-token-key-32b!!!!";
const ACCESS = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJhY2Nlc3MifQ.sig";
const REFRESH = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJyZWZyZXNoIn0.sig";
const SUPABASE_URL = "https://example.supabase.co";
// Shape only: no '.', no `sb_secret_` prefix, so the privileged-key check lets it through.
const SYNTHETIC_ANON_KEY = "synthetic-publishable-key-not-a-real-key";
const COLLECTION = "22222222-2222-4222-8222-222222222222";
const SUBMISSION = "77777777-7777-4777-8777-777777777777";

afterEach(() => {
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

function ports(store: SessionStore, overrides?: Partial<SubmissionIdentityPorts>): SubmissionIdentityPorts {
  return {
    sessionStore: () => store,
    tokenCipher: () => cipher(),
    tokenRefresher: () => ({ refresh: async () => null }),
    now: () => NOW,
    findHost: async (host) =>
      host === HOST
        ? { organisationId: ORG, organisationStatus: "active" as const }
        : null,
    findMembership: async () => ({
      membershipId: "55555555-5555-4555-8555-555555555555",
      status: "active" as const,
      roles: ["member"],
      permittedServiceKeys: [],
      permittedProjectIds: [],
    }),
    policyRevision: async () => 1,
    ...overrides,
  };
}

function request(cookieHeader?: string): Request {
  return new Request(`https://${HOST}/api/knowledge/submissions`, {
    method: "POST",
    headers: cookieHeader ? { cookie: cookieHeader } : {},
  });
}

describe("submissionDeps / submissionDepsForRequest", () => {
  it("unbound: empty env returns null (503 seam)", async () => {
    expect(submissionDeps({})).toBeNull();
    expect(await submissionDepsForRequest(request(), {})).toBeNull();
  });

  it("unbound: URL without session store / cipher returns null", async () => {
    expect(
      await submissionDepsForRequest(request(), {
        SUPABASE_URL,
        SESSION_TOKEN_KEY: TOKEN_KEY,
        // no SESSION_DB → buildIdentityPorts.sessionStore() is null
      }),
    ).toBeNull();
  });

  it("bound without session: deps resolve to no_session, not null", async () => {
    const store = memoryStore();
    const deps = await submissionDepsForRequest(
      request(),
      { SUPABASE_URL },
      {},
      ports(store),
    );
    expect(deps).not.toBeNull();
    expect(await deps!.resolveContext(request())).toEqual({ ok: false, reason: "no_session" });
    expect(await deps!.accessToken(request())).toBeNull();
  });

  // #641 rule 5: the access token expired a second ago and the refresh did not produce a new one.
  it.each([
    ["a refused refresh", "no_session", "refused"],
    ["a failed refresh", "backend_failure", null],
  ] as const)("with an expired access token, %s resolves to %s, with no token", async (_label, reason, answer) => {
    const store = memoryStore();
    const issued = await issueSession({
      userId: USER,
      host: HOST,
      now: NOW,
      secureTransport: true,
      store,
      cipher: cipher(),
      tokens: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: NOW + 3600 },
    });
    const cookieHeader = `${cookieName(SESSION_COOKIE_BASE, true)}=${issued.sessionId}`;
    const deps = await submissionDepsForRequest(
      request(cookieHeader),
      { SUPABASE_URL },
      {},
      ports(store, { now: () => NOW + 3601, tokenRefresher: () => ({ refresh: async () => answer }) }),
    );
    expect(deps).not.toBeNull();
    expect(await deps!.resolveContext(request(cookieHeader))).toEqual({ ok: false, reason });
    expect(await deps!.accessToken(request(cookieHeader))).toBeNull();
  });

  it("bound with opaque session: seals TenantContext and access token", async () => {
    const store = memoryStore();
    const issued = await issueSession({
      userId: USER,
      host: HOST,
      now: NOW,
      secureTransport: true,
      store,
      cipher: cipher(),
      tokens: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: NOW + 3600 },
    });
    const cookieHeader = `${cookieName(SESSION_COOKIE_BASE, true)}=${issued.sessionId}`;
    const deps = await submissionDepsForRequest(
      request(cookieHeader),
      { SUPABASE_URL },
      {},
      ports(store),
    );
    expect(deps).not.toBeNull();
    const resolution = await deps!.resolveContext(request(cookieHeader));
    expect(resolution.ok).toBe(true);
    if (!resolution.ok) throw new Error("expected ok");
    expect(resolution.context.organisationId).toBe(ORG);
    expect(resolution.context.userId).toBe(USER);
    expect(await deps!.accessToken(request(cookieHeader))).toBe(ACCESS);
    expect(deps!.client).toBeDefined();
  });

  it("bound: the RPC client sends the bound anon key only as apikey, beside the caller's Bearer (#385 N3)", async () => {
    const seen: { url: string; method: string; headers: Record<string, string>; body: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers: Record<string, string> = {};
        new Headers(init?.headers).forEach((value, name) => {
          headers[name.toLowerCase()] = value;
        });
        seen.push({
          url: typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
          method: init?.method ?? "GET",
          headers,
          body: typeof init?.body === "string" ? init.body : "",
        });
        return new Response(JSON.stringify(SUBMISSION), { status: 200, headers: { "content-type": "application/json" } });
      }),
    );
    const store = memoryStore();
    const issued = await issueSession({
      userId: USER,
      host: HOST,
      now: NOW,
      secureTransport: true,
      store,
      cipher: cipher(),
      tokens: { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: NOW + 3600 },
    });
    const cookieHeader = `${cookieName(SESSION_COOKIE_BASE, true)}=${issued.sessionId}`;
    const deps = await submissionDepsForRequest(
      request(cookieHeader),
      { SUPABASE_URL, SUPABASE_ANON_KEY: SYNTHETIC_ANON_KEY },
      {},
      ports(store),
    );
    expect(deps).not.toBeNull();
    const resolution = await deps!.resolveContext(request(cookieHeader));
    if (!resolution.ok) throw new Error("expected ok");
    const accessToken = await deps!.accessToken(request(cookieHeader));
    expect(accessToken).toBe(ACCESS);

    const outcome = await deps!.client.submit({
      context: resolution.context,
      accessToken: accessToken!,
      collectionId: COLLECTION,
      kind: "note",
      proposedText: "Grid four was surveyed twice.",
      contextDataClass: "internal",
    });
    expect(outcome).toEqual({ ok: true, id: SUBMISSION });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`${SUPABASE_URL}/rest/v1/rpc/submit_employee_knowledge_v1`);
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${ACCESS}`);
    // FAQ-0027 (#366, #385): the publishable key is the `apikey` header, and nowhere else.
    expect(seen[0]?.headers.apikey).toBe(SYNTHETIC_ANON_KEY);
    const otherHeaders = Object.fromEntries(Object.entries(seen[0]?.headers ?? {}).filter(([name]) => name !== "apikey"));
    expect(JSON.stringify({ ...seen[0], headers: otherHeaders })).not.toContain(SYNTHETIC_ANON_KEY);
  });
});
