import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cookieName } from "@/platform/identity/cookie";
import { SESSION_COOKIE_BASE, issueSession } from "@/platform/identity/session";
import {
  createTokenCipher,
  type SessionStore,
  type StoredSession,
  type TokenCipher,
} from "@/platform/identity/session-store";

import { uploadDepsForRequest, type UploadIdentityPorts } from "./upload-adapters";
import type { UploadDeps } from "./upload-session";

/**
 * Wire test for `uploadDepsForRequest` (#385 N3, T-112 ruling 2026-12-05): the anon key bound in the
 * env rides on every capture RPC as `apikey` and nowhere else, beside the caller's own Bearer. Storage
 * carries only the Bearer (#366 status). Pattern: `src/platform/chat/adapters.test.ts`.
 */

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "00000000-0000-4000-8000-0000000000a1";
const COLLECTION = "22222222-2222-4222-8222-222222222222";
const UPLOAD = "33333333-3333-4333-8333-333333333333";
const SOURCE = "44444444-4444-4444-8444-444444444444";
const VERSION = "66666666-6666-4666-8666-666666666666";
const HOST = "company1.terraoi.app";
const NOW = 1_800_000_000;
const TOKEN_KEY = "synthetic-session-token-key-32b!!!!";
const ACCESS = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJhY2Nlc3MifQ.sig";
const REFRESH = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJyZWZyZXNoIn0.sig";
const SUPABASE_URL = "https://example.supabase.co";
// Shape only: no '.', no `sb_secret_` prefix, so the privileged-key check lets it through.
const SYNTHETIC_ANON_KEY = "synthetic-publishable-key-not-a-real-key";
const OBJECT_REF = `${ORG}/${UPLOAD}`;

interface Seen {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

let seen: Seen[] = [];

function rpcReply(name: string): unknown {
  switch (name) {
    case "begin_upload_session_v1":
      return [
        {
          o_session_id: UPLOAD,
          o_object_ref: OBJECT_REF,
          o_max_size_bytes: 1024,
          o_expires_at: "2027-01-15T08:00:00Z",
          o_state: "awaiting_upload",
          o_reused: false,
        },
      ];
    case "find_upload_session_v1":
      return [
        {
          o_session_id: UPLOAD,
          o_organisation_id: ORG,
          o_collection_id: COLLECTION,
          o_created_by: USER,
          o_idempotency_key: "idem-0001",
          o_object_ref: OBJECT_REF,
          o_max_size_bytes: 1024,
          o_state: "awaiting_upload",
          o_reason_code: null,
          o_expires_at: "2027-01-15T08:00:00Z",
          o_created_at: "2027-01-15T07:00:00Z",
          o_source_id: null,
          o_source_version_id: null,
        },
      ];
    case "register_source_version_v1":
      return [{ o_source_id: SOURCE, o_source_version_id: VERSION, o_state: "received", o_already_uploaded: false }];
    case "knowledge_upload_status_v1":
      return [{ o_version_state: "extracting", o_waiting_for_box: true }];
    default:
      return null;
  }
}

async function fakeFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const headers: Record<string, string> = {};
  new Headers(init?.headers).forEach((value, name) => {
    headers[name.toLowerCase()] = value;
  });
  seen.push({ url, method: init?.method ?? "GET", headers, body: typeof init?.body === "string" ? init.body : "" });

  const rpc = /\/rest\/v1\/rpc\/([a-z0-9_]+)$/.exec(url);
  if (rpc) {
    return new Response(JSON.stringify(rpcReply(rpc[1] ?? "")), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (url.includes("/storage/v1/object/upload/sign/")) {
    return new Response(JSON.stringify({ url: `/object/upload/sign/knowledge/${OBJECT_REF}?token=t`, token: "t" }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  return new Response(new Uint8Array([0x25, 0x50, 0x44, 0x46]), { status: 200 });
}

beforeEach(() => {
  seen = [];
  vi.stubGlobal("fetch", vi.fn(fakeFetch));
});

afterEach(() => {
  vi.unstubAllGlobals();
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

function ports(store: SessionStore, overrides?: Partial<UploadIdentityPorts>): UploadIdentityPorts {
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
      roles: ["member"],
      permittedServiceKeys: [],
      permittedProjectIds: [],
    }),
    policyRevision: async () => 1,
    ...overrides,
  };
}

function request(cookieHeader?: string): Request {
  return new Request(`https://${HOST}/api/knowledge/uploads`, {
    method: "POST",
    headers: cookieHeader ? { cookie: cookieHeader } : {},
  });
}

async function boundDeps(): Promise<UploadDeps> {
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
  const deps = await uploadDepsForRequest(
    request(cookieHeader),
    { SUPABASE_URL, SUPABASE_ANON_KEY: SYNTHETIC_ANON_KEY },
    {},
    ports(store),
  );
  if (deps === null) throw new Error("expected bound deps");
  const resolution = await deps.resolveContext(request(cookieHeader));
  expect(resolution.ok).toBe(true);
  return deps;
}

function withoutHeader(entry: Seen, name: string): Seen {
  return { ...entry, headers: Object.fromEntries(Object.entries(entry.headers).filter(([key]) => key !== name)) };
}

describe("uploadDepsForRequest — unbound", () => {
  it("empty env returns null (503 seam) and dials nothing", async () => {
    expect(await uploadDepsForRequest(request(), {})).toBeNull();
    expect(seen).toHaveLength(0);
  });

  it("bound without a session cookie: deps resolve to no_session, and nothing is dialled", async () => {
    const deps = await uploadDepsForRequest(
      request(),
      { SUPABASE_URL, SUPABASE_ANON_KEY: SYNTHETIC_ANON_KEY },
      {},
      ports(memoryStore()),
    );
    expect(deps).not.toBeNull();
    expect(await deps!.resolveContext(request())).toEqual({ ok: false, reason: "no_session" });
    expect(deps!.objects).toBeNull();
    expect(seen).toHaveLength(0);
  });
});

// #641 rule 5: the access token expired a second ago and the refresh did not produce a new one.
describe("uploadDepsForRequest — a refresh that is refused or fails (#641)", () => {
  it.each([
    ["a refused refresh", "no_session", "refused"],
    ["a failed refresh", "backend_failure", null],
  ] as const)("with an expired access token, %s resolves to %s, and nothing is dialled", async (_label, reason, answer) => {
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
    const deps = await uploadDepsForRequest(
      request(cookieHeader),
      { SUPABASE_URL, SUPABASE_ANON_KEY: SYNTHETIC_ANON_KEY },
      {},
      ports(store, { now: () => NOW + 3601, tokenRefresher: () => ({ refresh: async () => answer }) }),
    );
    expect(deps).not.toBeNull();
    expect(await deps!.resolveContext(request(cookieHeader))).toEqual({ ok: false, reason });
    expect(deps!.objects).toBeNull();
    expect(seen).toHaveLength(0);
  });
});

describe("uploadDepsForRequest — the anon key rides only as apikey (#385 N3, FAQ-0027)", () => {
  it("every capture RPC carries apikey = the bound key and the caller's Bearer, and the key nowhere else", async () => {
    const deps = await boundDeps();
    const ids = { uploadId: UPLOAD, organisationId: ORG, userId: USER };

    const begun = await deps.store.beginSession({
      organisationId: ORG,
      collectionId: COLLECTION,
      idempotencyKey: "idem-0001",
      filename: "survey.pdf",
      maxBytes: 1024,
      sessionTtlSeconds: 900,
      maxOpenSessionsPerUser: 5,
    });
    expect(begun.status).toBe("ok");
    expect(await deps.store.findSession(ids)).not.toBeNull();
    expect(
      await deps.store.registerVersion({ ...ids, contentHash: "a".repeat(64), sizeBytes: 4, mediaType: "application/pdf" }),
    ).toMatchObject({ status: "ok" });
    await deps.store.recordOutcome({ ...ids, state: "failed", reason: "object_missing" });

    expect(seen.map((entry) => entry.url)).toEqual([
      `${SUPABASE_URL}/rest/v1/rpc/begin_upload_session_v1`,
      `${SUPABASE_URL}/rest/v1/rpc/find_upload_session_v1`,
      `${SUPABASE_URL}/rest/v1/rpc/register_source_version_v1`,
      `${SUPABASE_URL}/rest/v1/rpc/record_upload_outcome_v1`,
    ]);
    for (const entry of seen) {
      expect(entry.headers.apikey).toBe(SYNTHETIC_ANON_KEY);
      expect(entry.headers.authorization).toBe(`Bearer ${ACCESS}`);
      expect(JSON.stringify(withoutHeader(entry, "apikey"))).not.toContain(SYNTHETIC_ANON_KEY);
    }
  });

  it("the status read travels the same way, and names the tenant from the context", async () => {
    const deps = await boundDeps();
    expect(await deps.store.findStatus({ uploadId: UPLOAD, organisationId: ORG })).toEqual({
      versionState: "extracting",
      waitingForBox: true,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`${SUPABASE_URL}/rest/v1/rpc/knowledge_upload_status_v1`);
    expect(seen[0]?.headers.apikey).toBe(SYNTHETIC_ANON_KEY);
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${ACCESS}`);
    expect(JSON.parse(seen[0]?.body ?? "")).toEqual({ p_upload_session_id: UPLOAD, p_organisation_id: ORG });
  });

  it("Storage reads and signed-upload mints carry only the Bearer: the anon key appears nowhere (#366)", async () => {
    const deps = await boundDeps();
    expect(deps.objects).not.toBeNull();
    expect(deps.signUpload).toBeDefined();

    expect(await deps.objects!.readBounded(OBJECT_REF, 1024)).toMatchObject({ status: "ok" });
    expect(await deps.signUpload!(OBJECT_REF)).toContain("/object/upload/sign/knowledge/");

    expect(seen).toHaveLength(2);
    expect(seen[0]?.url).toContain(`${SUPABASE_URL}/storage/v1/object/authenticated/knowledge/`);
    expect(seen[1]?.url).toContain(`${SUPABASE_URL}/storage/v1/object/upload/sign/knowledge/`);
    for (const entry of seen) {
      expect(entry.headers.authorization).toBe(`Bearer ${ACCESS}`);
      expect(JSON.stringify(entry)).not.toContain(SYNTHETIC_ANON_KEY);
    }
  });
});
