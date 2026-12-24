import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { ServiceKey } from "@/contracts/keys";
import { buildIdentityPorts, type IdentityEnv } from "@/platform/identity/adapters";
import { issueSession } from "@/platform/identity/session";
import { createTokenCipher, type SessionStore, type StoredSession } from "@/platform/identity/session-store";

import {
  buildChatHttpDeps,
  buildSessionReader,
  chatHttpDepsForRequest,
  chatPostgrestBase,
  readChatPageState,
  type ChatSessionPorts,
} from "./adapters";
import { CONVERSATION_ID, ORG_COMPANY1, ORG_COMPANY2, RUN_ID, USER_A2, USER_ACCESS_TOKEN, contextFor } from "./chat-fixtures";
import { handleChatPost } from "./http";
import { CHAT_RPCS } from "./store";

describe("chatPostgrestBase — chat RPCs go to PostgREST, not the project root (R-5)", () => {
  it("appends /rest/v1 to the project URL that Auth also uses", () => {
    expect(chatPostgrestBase({ SUPABASE_URL: "https://ref.supabase.co" })).toBe(
      "https://ref.supabase.co/rest/v1",
    );
    expect(
      chatPostgrestBase({ SUPABASE_URL: "https://ref.supabase.co/" }),
    ).toBe("https://ref.supabase.co/rest/v1");
  });

  it("keeps a URL that already names /rest/v1", () => {
    expect(
      chatPostgrestBase({ SUPABASE_URL: "https://ref.supabase.co/rest/v1" }),
    ).toBe("https://ref.supabase.co/rest/v1");
  });

  it("returns undefined when the binding is missing or blank, so chat stays not-configured", () => {
    expect(chatPostgrestBase({})).toBeUndefined();
    expect(chatPostgrestBase({ SUPABASE_URL: "  " })).toBeUndefined();
  });
});

/*
 * T-117 PR-1: characterisation of the production composition root as it is on `main` — every part
 * that is not wired yet is absent, and the turn refuses cleanly (T-117 Goal). Security claims use
 * the loopback harness (COORDINATION.md §6a): a plain Node listener on 127.0.0.1 with `listen(0)`,
 * driven by the real `fetch`, so "nothing dialled" means nothing arrived on a socket.
 *
 * Only one listener is needed: on `main` the database (Auth's project URL, and PostgREST under it)
 * is the one base URL the root reads from its bindings, and corpus search dials the same one
 * (`search.test.ts`). Model calls have no base URL to point anywhere — the gateway bundle is `null` —
 * which the `runDeps` assertions below pin directly.
 *
 * Every value here is synthetic (AGENTS.md §4.6-4.7): the "keys" are shape-only strings.
 */

const SYNTHETIC_ANON_KEY = "synthetic-publishable-key-shape-only";
const NOW = 1_800_000_000;
const CIPHER = { currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-0000000000" } };
const MEMBERSHIP = "6a000000-0000-4000-8000-000000000001";

interface Seen {
  path: string;
  headers: IncomingMessage["headers"];
  body: Record<string, unknown> | null;
}

let server: Server;
let base = "";
const seen: Seen[] = [];
/** What the listener answers with; one value for every request unless `route` answers first. */
let reply = { status: 200, body: "null" };
/** #529: a per-path answer, for the one test that needs Auth and PostgREST to answer differently. */
let route: ((path: string) => { status: number; body: string } | undefined) | null = null;

beforeAll(async () => {
  server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += String(chunk);
    });
    req.on("end", () => {
      seen.push({
        path: req.url ?? "",
        headers: req.headers,
        body: raw === "" ? null : (JSON.parse(raw) as Record<string, unknown>),
      });
      const answer = route?.(req.url ?? "") ?? reply;
      res.writeHead(answer.status, { "content-type": "application/json" });
      res.end(answer.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  seen.length = 0;
  reply = { status: 200, body: "null" };
  route = null;
});

/** Database bindings at the listener; the session bindings (`SESSION_DB`, `SESSION_TOKEN_KEY`) absent. */
function loopbackEnv(): Partial<IdentityEnv> {
  // `ChatEnv` does not name the anon key, but the Cloudflare env `chatEnv()` returns carries every
  // binding, and `buildIdentityPorts` reads it from there.
  return { SUPABASE_URL: base, SUPABASE_ANON_KEY: SYNTHETIC_ANON_KEY };
}

function wellFormedBody(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    conversationId: CONVERSATION_ID,
    clientMessageId: "cm-0001",
    idempotencyKey: "idem-0001",
    expertKey: "gpr-field-officer",
    messages: [{ role: "user", parts: [{ type: "text", text: "Was grid four surveyed twice?" }] }],
    ...overrides,
  };
}

function chatPost(payload: unknown, headers: Record<string, string> = {}): Request {
  return new Request("https://company1.terraoi.app/api/chat", {
    method: "POST",
    body: JSON.stringify(payload),
    headers: { "content-type": "application/json", origin: "https://company1.terraoi.app", ...headers },
  });
}

describe("buildChatHttpDeps — the production root fails closed with nothing bound", () => {
  it("builds from an empty env, with a catalog that refuses to answer and no waitUntil unless one is passed", async () => {
    const deps = buildChatHttpDeps({});
    await expect(deps.catalogFor(contextFor(), USER_ACCESS_TOKEN).grants(contextFor())).rejects.toMatchObject({ kind: "not_configured" });
    expect(seen).toHaveLength(0);
    expect("waitUntil" in deps).toBe(false);

    const waitUntil = (): void => undefined;
    expect(buildChatHttpDeps({}, { waitUntil }).waitUntil).toBe(waitUntil);
  });

  it("with no gateway databases bound there is no gateway, and a null token gives a store and a search that dial nothing", async () => {
    const context = contextFor();
    const root = buildChatHttpDeps(loopbackEnv());
    const run = root.runDeps(context, null);
    const search = await run.search.search({
      context,
      question: "Was grid four surveyed twice?",
      serviceKey: ServiceKey.parse("uav-compliance"),
      projectId: null,
      collectionIds: ["2c000000-0000-4000-8000-000000000001"],
    });
    expect(search).toMatchObject({ packs: [], diagnostics: "backend_failure" });
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(root.gatewayFor(context)).resolves.toBeNull();
    expect(logged.mock.calls).toEqual([["gateway bundle unavailable", { reason: "config_db_unbound" }]]);
    logged.mockRestore();
    expect(run.runAudit).toBeNull();
    const audited = buildChatHttpDeps({
      ...loopbackEnv(),
      RUN_AUDIT_DB: { connectionString: "postgres://audit.invalid/audit" },
    }).runDeps(context, null);
    expect(audited.runAudit).not.toBeNull();

    const result = await run.store.getRun(context, { runId: RUN_ID });
    expect(result).toMatchObject({ ok: false, kind: "not_configured" });
    expect(seen).toHaveLength(0);
  });

  it("with no SUPABASE_URL the store is not configured even with a token, and nothing is dialled", async () => {
    const context = contextFor();
    const result = await buildChatHttpDeps({}).runDeps(context, USER_ACCESS_TOKEN).store.getRun(context, { runId: RUN_ID });
    expect(result).toMatchObject({ ok: false, kind: "not_configured" });
    expect(seen).toHaveLength(0);
  });

  it("with a token the store dials <SUPABASE_URL>/rest/v1 as the caller; the anon key rides only as apikey", async () => {
    const context = contextFor();
    await buildChatHttpDeps(loopbackEnv()).runDeps(context, USER_ACCESS_TOKEN).store.getRun(context, { runId: RUN_ID });

    expect(seen).toHaveLength(1);
    expect(seen[0]?.path).toBe(`/rest/v1/rpc/${CHAT_RPCS.getRun}`);
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${USER_ACCESS_TOKEN}`);
    // FAQ-0027 (#366, #384): the publishable key is sent as `apikey` on every tenant RPC, and never as
    // the bearer or anywhere else in the request.
    expect(seen[0]?.headers.apikey).toBe(SYNTHETIC_ANON_KEY);
    const otherHeaders = Object.fromEntries(Object.entries(seen[0]?.headers ?? {}).filter(([name]) => name !== "apikey"));
    expect(JSON.stringify({ ...seen[0], headers: otherHeaders })).not.toContain(SYNTHETIC_ANON_KEY);
  });
});

describe("buildChatHttpDeps — the pre-delivery re-check (#322)", () => {
  it("refuses without the session access token, before anything is dialled", async () => {
    const context = contextFor();
    const run = buildChatHttpDeps(loopbackEnv()).runDeps(context, null);
    await expect(run.recheck(context)).rejects.toThrow("chat re-check requires the session access token");
    expect(seen).toHaveLength(0);
  });

  it("with a token reads current_policy_revision_v1 as the caller for the context's tenant", async () => {
    reply = { status: 200, body: "7" };
    const context = contextFor({ organisationId: ORG_COMPANY2, host: "company2.terraoi.app" });
    const run = buildChatHttpDeps(loopbackEnv()).runDeps(context, USER_ACCESS_TOKEN);

    await expect(run.recheck(context)).resolves.toEqual({ policyRevision: 7, tenantOn: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.path).toBe("/rest/v1/rpc/current_policy_revision_v1");
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${USER_ACCESS_TOKEN}`);
    expect(seen[0]?.body).toEqual({ p_organisation_id: ORG_COMPANY2 });
  });

  it("a refused revision read throws, so runChat fails closed rather than delivering", async () => {
    reply = { status: 403, body: JSON.stringify({ code: "42501", message: "synthetic refusal" }) };
    const context = contextFor();
    const run = buildChatHttpDeps(loopbackEnv()).runDeps(context, USER_ACCESS_TOKEN);
    await expect(run.recheck(context)).rejects.toThrow();
  });
});

describe("chatHttpDepsForRequest — outside a Cloudflare context", () => {
  it("falls back to an empty env: no waitUntil, and a session read refuses with no_session", async () => {
    const deps = chatHttpDepsForRequest();
    expect("waitUntil" in deps).toBe(false);
    await expect(deps.catalogFor(contextFor(), USER_ACCESS_TOKEN).grants(contextFor())).rejects.toMatchObject({ kind: "not_configured" });
    await expect(deps.session(chatPost(wellFormedBody()))).resolves.toEqual({ ok: false, reason: "no_session" });
  });
});

describe("POST /api/chat through the production root with every binding absent", () => {
  it("refuses a well-formed POST before the stream opens, and dials nothing", async () => {
    const response = await handleChatPost(chatPost(wellFormedBody()), buildChatHttpDeps({}));
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toMatchObject({ error: "no_session" });
    expect(seen).toHaveLength(0);
  });

  it("still dials nothing when the database bindings point at the listener but the session ones are absent", async () => {
    const response = await handleChatPost(chatPost(wellFormedBody()), buildChatHttpDeps(loopbackEnv()));
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(seen).toHaveLength(0);
  });

  it.each([
    ["organisationId", ORG_COMPANY1],
    ["userId", USER_A2],
    ["role", "admin"],
    ["host", "company2.terraoi.app"],
    ["model", "synthetic-model"],
  ])("a body carrying %s gets a 400 and reaches nothing", async (key, value) => {
    const response = await handleChatPost(chatPost(wellFormedBody({ [key]: value })), buildChatHttpDeps(loopbackEnv()));
    expect(response.status).toBe(400);
    const text = await response.text();
    expect(JSON.parse(text)).toMatchObject({ error: "invalid_envelope" });
    expect(text).not.toContain(String(value));
    expect(seen).toHaveLength(0);
  });
});

describe("buildSessionReader — the host comes from request.url only", () => {
  function memoryStore(): SessionStore & { hostsAsked: string[] } {
    const rows = new Map<string, StoredSession>();
    const hostsAsked: string[] = [];
    return {
      hostsAsked,
      async insert({ sessionKey, session }) {
        rows.set(sessionKey, session);
      },
      async find({ sessionKey, host }) {
        hostsAsked.push(host);
        return rows.get(sessionKey) ?? null;
      },
      async revoke() {},
      async replaceTokens() {
        return false;
      },
    };
  }

  async function harness() {
    const store = memoryStore();
    const session = await issueSession({
      userId: USER_A2,
      host: "company1.terraoi.app",
      now: NOW,
      secureTransport: true,
      store,
      cipher: createTokenCipher(CIPHER),
      tokens: { accessToken: USER_ACCESS_TOKEN, refreshToken: "synthetic-refresh-token", expiresAt: NOW + 3600 },
    });
    const hostsLookedUp: string[] = [];
    const tokensUsed: string[] = [];
    const ports: ChatSessionPorts = {
      sessionStore: () => store,
      tokenCipher: () => createTokenCipher(CIPHER),
      tokenRefresher: () => ({ refresh: async () => null }),
      now: () => NOW,
      findHost: async (host) => {
        hostsLookedUp.push(host);
        if (host === "company1.terraoi.app") return { organisationId: ORG_COMPANY1, organisationStatus: "active" };
        if (host === "company2.terraoi.app") return { organisationId: ORG_COMPANY2, organisationStatus: "active" };
        return null;
      },
      findMembership: async (organisationId, accessToken) => {
        tokensUsed.push(accessToken);
        return organisationId === ORG_COMPANY1
          ? { membershipId: MEMBERSHIP, status: "active", roles: ["member"], permittedServiceKeys: [], permittedProjectIds: [] }
          : null;
      },
      policyRevision: async () => 3,
      currentAccess: async () => ({ permittedServiceKeys: ["uav-compliance"], permittedProjectIds: [], policyRevision: 4 }),
    };
    const cookie = `${session.cookie.name}=${session.cookie.value}`;
    return { store, ports, cookie, hostsLookedUp, tokensUsed };
  }

  it("ignores x-toi-routed-host and a host in the body: the tenant is the URL's", async () => {
    const { store, ports, cookie, hostsLookedUp, tokensUsed } = await harness();
    const read = buildSessionReader({}, {}, ports);
    const request = new Request("https://company1.terraoi.app/api/chat", {
      method: "POST",
      headers: { cookie, "x-toi-routed-host": "company2.terraoi.app", "content-type": "application/json" },
      body: JSON.stringify(wellFormedBody({ host: "company2.terraoi.app", organisationId: ORG_COMPANY2 })),
    });

    const result = await read(request);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context.host).toBe("company1.terraoi.app");
    expect(result.context.organisationId).toBe(ORG_COMPANY1);
    expect(result.accessToken).toBe(USER_ACCESS_TOKEN);
    // FAQ-0022: the lists and the revision come from the one access read, not from the membership.
    expect(result.context.permittedServiceKeys).toEqual(["uav-compliance"]);
    expect(result.context.policyRevision).toBe(4);
    expect(hostsLookedUp).toEqual(["company1.terraoi.app"]);
    expect(store.hostsAsked.every((host) => host === "company1.terraoi.app")).toBe(true);
    expect(tokensUsed).toEqual([USER_ACCESS_TOKEN]);
  });

  it("a company1 cookie sent to company2's URL is no session, whatever the routed-host header says", async () => {
    const { ports, cookie, hostsLookedUp } = await harness();
    const read = buildSessionReader({}, {}, ports);
    const request = new Request("https://company2.terraoi.app/api/chat", {
      method: "POST",
      headers: { cookie, "x-toi-routed-host": "company1.terraoi.app" },
    });

    await expect(read(request)).resolves.toEqual({ ok: false, reason: "no_session" });
    expect(hostsLookedUp).toEqual([]);
  });

  it("without injected ports, production reads SESSION_DB, and with it absent there is no session", async () => {
    const { cookie } = await harness();
    const read = buildSessionReader({});
    const request = new Request("https://company1.terraoi.app/api/chat", { method: "POST", headers: { cookie } });
    await expect(read(request)).resolves.toEqual({ ok: false, reason: "no_session" });
  });

  // T-117 PR-8: the picker filters by `permittedServiceKeys`, so the page's context must carry the
  // same access read a chat turn gets (FAQ-0022), not the membership's empty lists.
  it("readChatPageState fills the page context from the one access read, for the routed host only", async () => {
    const { ports, cookie, hostsLookedUp, tokensUsed } = await harness();
    const state = await readChatPageState(new Headers({ cookie, "x-toi-routed-host": "company1.terraoi.app" }), {}, {}, ports);

    expect(state.kind).toBe("ready");
    if (state.kind !== "ready") return;
    expect(state.context.organisationId).toBe(ORG_COMPANY1);
    expect(state.context.permittedServiceKeys).toEqual(["uav-compliance"]);
    expect(state.context.policyRevision).toBe(4);
    expect(state.accessToken).toBe(USER_ACCESS_TOKEN);
    expect(hostsLookedUp).toEqual(["company1.terraoi.app"]);
    expect(tokensUsed).toEqual([USER_ACCESS_TOKEN]);
  });

  it("readChatPageState blocks the page when the access read fails, rather than rendering with empty lists", async () => {
    const { ports, cookie } = await harness();
    const failing: ChatSessionPorts = {
      ...ports,
      currentAccess: async () => {
        throw new Error("synthetic-backend-detail");
      },
    };
    const state = await readChatPageState(new Headers({ cookie, "x-toi-routed-host": "company1.terraoi.app" }), {}, {}, failing);

    expect(state.kind).toBe("blocked");
    expect(JSON.stringify(state)).not.toContain("synthetic-backend-detail");
  });
});

// #529 (ADR-0003 §5), loopback: an hour into a session the stored access token is at its expiry. The
// production ports refresh it over a real socket, and the membership read that follows carries the
// rotated token, not the expired one. Only the session row store is in memory.
describe("buildSessionReader — a near-expiry session reads tenancy with the rotated token (#529)", () => {
  const EXPIRED_ACCESS = "synthetic-access-token-expiring";
  const ROTATED_ACCESS = "synthetic-access-token-rotated";

  it("refreshes over the wire, writes the pair back, and uses the new token for current_membership_v1", async () => {
    const rows = new Map<string, StoredSession>();
    const store: SessionStore = {
      async insert({ sessionKey, session }) {
        rows.set(sessionKey, session);
      },
      async find({ sessionKey }) {
        return rows.get(sessionKey) ?? null;
      },
      async revoke() {},
      async replaceTokens(sessionKey, replacement) {
        const row = rows.get(sessionKey);
        if (!row || row.revokedAt !== null) return false;
        rows.set(sessionKey, { ...row, ...replacement });
        return true;
      },
    };
    const session = await issueSession({
      userId: USER_A2,
      host: "company1.terraoi.app",
      now: NOW,
      secureTransport: true,
      store,
      cipher: createTokenCipher(CIPHER),
      tokens: { accessToken: EXPIRED_ACCESS, refreshToken: "synthetic-refresh-token-1", expiresAt: NOW + 3600 },
    });

    route = (path) => {
      if (path === "/auth/v1/token?grant_type=refresh_token") {
        return {
          status: 200,
          body: JSON.stringify({
            access_token: ROTATED_ACCESS,
            refresh_token: "synthetic-refresh-token-2",
            expires_in: 3600,
            token_type: "bearer",
          }),
        };
      }
      if (path.endsWith("/rpc/current_membership_v1")) {
        return {
          status: 200,
          body: JSON.stringify([{ membership_id: MEMBERSHIP, organisation_id: ORG_COMPANY1, status: "active" }]),
        };
      }
      if (path.endsWith("/rpc/current_access_v1")) {
        return { status: 200, body: JSON.stringify([{ service_keys: [], project_ids: [], policy_revision: 3 }]) };
      }
      return undefined;
    };

    const real = buildIdentityPorts(loopbackEnv());
    const ports: ChatSessionPorts = {
      sessionStore: () => store,
      tokenCipher: () => createTokenCipher(CIPHER),
      tokenRefresher: real.tokenRefresher,
      now: () => NOW + 3600,
      findHost: async () => ({ organisationId: ORG_COMPANY1, organisationStatus: "active" }),
      findMembership: real.findMembership,
      policyRevision: real.policyRevision,
      currentAccess: real.currentAccess,
    };

    const read = buildSessionReader({}, {}, ports);
    const result = await read(
      new Request("https://company1.terraoi.app/api/chat", {
        method: "POST",
        headers: { cookie: `${session.cookie.name}=${session.cookie.value}` },
      }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.accessToken).toBe(ROTATED_ACCESS);

    const refresh = seen.filter((call) => call.path === "/auth/v1/token?grant_type=refresh_token");
    expect(refresh).toHaveLength(1);
    expect(refresh[0]?.body).toEqual({ refresh_token: "synthetic-refresh-token-1" });
    expect(refresh[0]?.headers.apikey).toBe(SYNTHETIC_ANON_KEY);

    const membership = seen.filter((call) => call.path.endsWith("/rpc/current_membership_v1"));
    expect(membership).toHaveLength(1);
    expect(membership[0]?.headers.authorization).toBe(`Bearer ${ROTATED_ACCESS}`);
    expect(JSON.stringify(seen.map((call) => call.headers.authorization))).not.toContain(EXPIRED_ACCESS);

    const row = rows.get(session.sessionKey) as StoredSession;
    expect(row.tokenExpiresAt).toBe(NOW + 3600 + 3600);
    expect(await createTokenCipher(CIPHER).open(row.refreshCiphertext)).toBe("synthetic-refresh-token-2");
  });
});

// #684 (ADR-0003 §5): a chat run is long, so the chat request path refreshes a token with 10 minutes
// or less left. Same loopback shape as #529 above: the refresh and the reads go over a real socket.
describe("buildSessionReader — a chat request starts with more than 10 minutes on its token (#684)", () => {
  const STORED_ACCESS = "synthetic-access-token-stored";
  const ROTATED_ACCESS = "synthetic-access-token-rotated";
  const REFRESH_PATH = "/auth/v1/token?grant_type=refresh_token";

  async function readWith(secondsLeft: number, refreshStatus = 200) {
    const rows = new Map<string, StoredSession>();
    const store: SessionStore = {
      async insert({ sessionKey, session }) {
        rows.set(sessionKey, session);
      },
      async find({ sessionKey }) {
        return rows.get(sessionKey) ?? null;
      },
      async revoke() {},
      async replaceTokens(sessionKey, replacement) {
        const row = rows.get(sessionKey);
        if (!row || row.revokedAt !== null) return false;
        rows.set(sessionKey, { ...row, ...replacement });
        return true;
      },
    };
    const session = await issueSession({
      userId: USER_A2,
      host: "company1.terraoi.app",
      now: NOW,
      secureTransport: true,
      store,
      cipher: createTokenCipher(CIPHER),
      tokens: { accessToken: STORED_ACCESS, refreshToken: "synthetic-refresh-token-1", expiresAt: NOW + 3600 },
    });

    route = (path) => {
      if (path === REFRESH_PATH) {
        return {
          status: refreshStatus,
          body: JSON.stringify({
            access_token: ROTATED_ACCESS,
            refresh_token: "synthetic-refresh-token-2",
            expires_in: 3600,
            token_type: "bearer",
          }),
        };
      }
      if (path.endsWith("/rpc/current_membership_v1")) {
        return {
          status: 200,
          body: JSON.stringify([{ membership_id: MEMBERSHIP, organisation_id: ORG_COMPANY1, status: "active" }]),
        };
      }
      if (path.endsWith("/rpc/current_access_v1")) {
        return { status: 200, body: JSON.stringify([{ service_keys: [], project_ids: [], policy_revision: 3 }]) };
      }
      if (path.endsWith("/rpc/current_policy_revision_v1")) return { status: 200, body: "3" };
      return undefined;
    };

    const real = buildIdentityPorts(loopbackEnv());
    const read = buildSessionReader({}, {}, {
      sessionStore: () => store,
      tokenCipher: () => createTokenCipher(CIPHER),
      tokenRefresher: real.tokenRefresher,
      now: () => NOW + 3600 - secondsLeft,
      findHost: async () => ({ organisationId: ORG_COMPANY1, organisationStatus: "active" }),
      findMembership: real.findMembership,
      policyRevision: real.policyRevision,
      currentAccess: real.currentAccess,
    });
    const result = await read(
      new Request("https://company1.terraoi.app/api/chat", {
        method: "POST",
        headers: { cookie: `${session.cookie.name}=${session.cookie.value}` },
      }),
    );
    return { result, refreshes: seen.filter((call) => call.path === REFRESH_PATH) };
  }

  it.each([300, 600])("with %i seconds left refreshes, and the run uses the new token", async (secondsLeft) => {
    const { result, refreshes } = await readWith(secondsLeft);
    expect(refreshes).toHaveLength(1);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.accessToken).toBe(ROTATED_ACCESS);

    seen.length = 0;
    await buildChatHttpDeps(loopbackEnv()).runDeps(result.context, result.accessToken).recheck(result.context);
    expect(seen.map((call) => call.headers.authorization)).toEqual([`Bearer ${ROTATED_ACCESS}`]);
  });

  it("with more than 10 minutes left makes no refresh call", async () => {
    const { result, refreshes } = await readWith(601);
    expect(refreshes).toHaveLength(0);
    expect(result).toMatchObject({ ok: true, accessToken: STORED_ACCESS });
  });

  it("with 5 minutes left and a failed refresh serves the stored token", async () => {
    const { result, refreshes } = await readWith(300, 500);
    expect(refreshes).toHaveLength(1);
    expect(result).toMatchObject({ ok: true, accessToken: STORED_ACCESS });
  });

  it("never serves an expired token after a failed refresh", async () => {
    const { result, refreshes } = await readWith(0, 500);
    expect(refreshes).toHaveLength(1);
    expect(result.ok).toBe(false);
    expect(seen.filter((call) => call.headers.authorization === `Bearer ${STORED_ACCESS}`)).toEqual([]);
  });

  // #641 rule 5: chat requests and answer ratings share this reader.
  it("with an expired token, a refused refresh (400) is no_session, so the caller is asked to sign in", async () => {
    const { result, refreshes } = await readWith(0, 400);
    expect(refreshes).toHaveLength(1);
    expect(result).toEqual({ ok: false, reason: "no_session" });
    expect(seen.filter((call) => call.path !== REFRESH_PATH)).toEqual([]);
  });

  it.each([401, 409, 429, 500])("with an expired token, a refresh that fails with %i is backend_failure", async (status) => {
    const { result, refreshes } = await readWith(0, status);
    expect(refreshes).toHaveLength(1);
    expect(result).toEqual({ ok: false, reason: "backend_failure" });
  });
});

// #641 rule 5: the chat page reads the same token, and maps a failure the same way.
describe("readChatPageState — a refresh that is refused or fails (#641)", () => {
  async function pageStateWith(refresh: () => Promise<"refused" | null>) {
    const rows = new Map<string, StoredSession>();
    const store: SessionStore = {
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
    const session = await issueSession({
      userId: USER_A2,
      host: "company1.terraoi.app",
      now: NOW,
      secureTransport: true,
      store,
      cipher: createTokenCipher(CIPHER),
      tokens: { accessToken: USER_ACCESS_TOKEN, refreshToken: "synthetic-refresh-token", expiresAt: NOW + 3600 },
    });
    const tokensUsed: string[] = [];
    const state = await readChatPageState(
      new Headers({ "x-toi-routed-host": "company1.terraoi.app", cookie: `${session.cookie.name}=${session.cookie.value}` }),
      {},
      {},
      {
        sessionStore: () => store,
        tokenCipher: () => createTokenCipher(CIPHER),
        tokenRefresher: () => ({ refresh }),
        // The access token expired a second ago; the session itself has seven hours left.
        now: () => NOW + 3601,
        findHost: async () => ({ organisationId: ORG_COMPANY1, organisationStatus: "active" }),
        findMembership: async (_organisationId, accessToken) => {
          tokensUsed.push(accessToken);
          return { membershipId: MEMBERSHIP, status: "active", roles: ["member"], permittedServiceKeys: [], permittedProjectIds: [] };
        },
        policyRevision: async () => 3,
        currentAccess: async () => ({ permittedServiceKeys: [], permittedProjectIds: [], policyRevision: 3 }),
      },
    );
    return { state, tokensUsed };
  }

  it("a refused refresh is no_session: the page sends the visitor to sign in", async () => {
    const { state, tokensUsed } = await pageStateWith(async () => "refused");
    expect(state).toMatchObject({ kind: "blocked", reason: "no_session" });
    expect(tokensUsed).toEqual([]);
  });

  it("a failed refresh is backend_failure: the page says temporarily unavailable", async () => {
    const { state, tokensUsed } = await pageStateWith(async () => null);
    expect(state).toMatchObject({ kind: "blocked", reason: "backend_failure" });
    expect(tokensUsed).toEqual([]);
  });
});
