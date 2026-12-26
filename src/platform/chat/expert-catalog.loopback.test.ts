import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { buildIdentityPorts, type IdentityEnv } from "@/platform/identity/adapters";
import { issueSession } from "@/platform/identity/session";
import { createTokenCipher, type SessionStore, type StoredSession } from "@/platform/identity/session-store";

import { buildChatHttpDeps, buildSessionReader, type ChatSessionPorts } from "./adapters";
import {
  CONVERSATION_ID,
  ORG_COMPANY1,
  ORG_COMPANY2,
  USER_A2,
  USER_B1,
  configDbReturning,
  contextFor,
  provisionalExpert,
  releaseRowFor,
  type RecordingConfigDb,
  type ReleaseRow,
} from "./chat-fixtures";
import { ExpertCatalogUnavailable, createChatExpertCatalog } from "./expert-catalog";
import { chatRequest } from "./http";
import { CHAT_RPCS } from "./store";

/**
 * T-117 PR-3a: the registry-backed catalog, over a real socket (COORDINATION.md §6a). The listener is
 * a scripted stand-in for PostgREST on 127.0.0.1 with `listen(0)`; every request to it is the real
 * `fetch`. It decides by the bearer and `p_organisation_id` it receives, as the scoped RPCs do, but it
 * runs no SQL: `075` and `018` prove the SQL. Every value is synthetic (AGENTS.md §4.6-4.7).
 *
 * T-117 PR-3c: the definition comes from `load_expert_release_v1`, through the real release reader
 * over a scripted CONFIG_DB (`configDbReturning`). `config.rows` is what that function would return
 * for an organisation, key and version; pgTAP `075` proves which rows it really returns.
 */

const EXPERT = "gpr-field-officer";
const SERVICE = "uav-compliance";
const PUBLISHABLE_KEY = "synthetic-publishable-key-shape-only";
const TOKEN_A = "synthetic-company1-user-token";
const TOKEN_B = "synthetic-company2-user-token";
const NOW = 1_800_000_000;
const CIPHER = { currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-0000000000" } };
const LIST = "list_authorized_experts_v1";
const CHAT_RPC_NAMES: readonly string[] = Object.values(CHAT_RPCS);
/** What a widened RPC could leak: planted in every row, and never allowed past the catalog. */
const PLANTED = {
  model_chains: { compose: ["planted-provider-chain"] },
  collection_bindings: ["planted-collection-binding"],
  prompt_body: "planted-prompt-body",
};
const PLANTED_TEXT = /planted-|model_chains|collection_bindings|prompt_body|SYNTHETIC_RELEASE_BODY|51000000/;
const RELEASE_BODY = "SYNTHETIC_RELEASE_BODY";
const COLLECTION = "51000000-0000-4000-8000-000000000001";
const RELEASE_TEMPLATES = {
  no_evidence: "Released: nothing you can read answers this.",
  insufficient_support: "Released: the documents do not support an answer.",
  out_of_scope: "Released: outside this expert.",
  unavailable: "Released: try again shortly.",
};

/** The published release of `EXPERT` at `version`, as CONFIG_DB would return it for `organisationId`. */
function release(organisationId: string, version = "1.0.0"): ReleaseRow {
  const fixture = provisionalExpert(EXPERT);
  if (fixture === null) throw new Error("the provisional fixture should exist");
  return releaseRowFor({ ...fixture, version, refusalTemplates: RELEASE_TEMPLATES, collectionBindings: [COLLECTION] }, organisationId, {
    prompt_body: RELEASE_BODY,
  });
}

/** The scripted CONFIG_DB: `rows` plays `load_expert_release_v1` and may throw. */
const config: { rows: (organisationId: string, expertKey: string, version: string) => ReleaseRow[]; db: RecordingConfigDb } = {
  rows: () => [],
  db: configDbReturning(() => []),
};

type Row = Record<string, unknown>;
/** `raw` is written as it is, for the replies that are not JSON. */
type Reply = { status: number; body?: unknown; raw?: string };

function row(overrides: Row = {}): Row {
  return { expert_key: EXPERT, expert_version: "1.0.0", service_key: SERVICE, status: "published", ...PLANTED, ...overrides };
}

const refusedBy = (code: string): Reply => ({ status: 403, body: { code, message: "synthetic refusal", details: null, hint: null } });

const db = {
  members: new Map<string, { org: string; status: string }>(),
  services: new Map<string, string[]>(),
  /** One entry per read of the list, the last one repeating; each is rows, or a scripted reply. */
  lists: new Map<string, (Row[] | Reply)[]>(),
  /** A scripted reply for one RPC, before anything else is looked at. */
  override: new Map<string, Reply>(),
  calls: [] as { rpc: string; path: string; args: Row; authorization: string | undefined; apikey: unknown }[],
};

function callsTo(rpc: string) {
  return db.calls.filter((call) => call.rpc === rpc);
}
function chatWrites() {
  return db.calls.filter((call) => CHAT_RPC_NAMES.includes(call.rpc));
}

function answerFor(rpc: string, args: Row, bearer: string): Reply {
  const scripted = db.override.get(rpc);
  if (scripted !== undefined) return scripted;
  const org = String(args.p_organisation_id);
  const member = db.members.get(bearer);
  if (rpc === "current_membership_v1") {
    const own = member !== undefined && member.org === org;
    return { status: 200, body: own ? [{ membership_id: "6a000000-0000-4000-8000-000000000001", organisation_id: org, status: member.status }] : [] };
  }
  // `set_tenant_scope`: 28000 unless the caller is an active member of exactly this organisation.
  if (member === undefined || member.org !== org || member.status !== "active") return refusedBy("28000");
  switch (rpc) {
    case "current_access_v1":
      return { status: 200, body: [{ service_keys: db.services.get(org) ?? [], project_ids: [], policy_revision: 3 }] };
    case "current_policy_revision_v1":
      return { status: 200, body: 3 };
    case LIST: {
      const queue = db.lists.get(org) ?? [[]];
      const next = (queue.length > 1 ? queue.shift() : queue[0]) ?? [];
      return Array.isArray(next) ? { status: 200, body: next } : next;
    }
    case CHAT_RPCS.ensureConversation:
      return { status: 200, body: { id: args.p_conversation_id, projectId: args.p_project_id } };
    case CHAT_RPCS.appendUserMessage:
      return { status: 200, body: "4a010000-0000-4000-8000-000000000001" };
    case CHAT_RPCS.startRun:
      return { status: 200, body: args.p_run_id };
    case CHAT_RPCS.getRun:
      return {
        status: 200,
        body: {
          id: args.p_run_id,
          conversationId: CONVERSATION_ID,
          status: "running",
          answerStatus: null,
          dataClass: "internal",
          policyRevision: 3,
          expertKey: EXPERT,
          expertVersions: null,
          corpusGenerations: null,
          asOf: null,
          withheld: false,
          answer: null,
          startedAt: "2026-12-22 09:00:00+00",
          completedAt: null,
        },
      };
    case CHAT_RPCS.completeRun: {
      const answer = args.p_answer as Row;
      return {
        status: 200,
        body: {
          runId: args.p_run_id,
          conversationId: CONVERSATION_ID,
          messageId: "4a020000-0000-4000-8000-000000000001",
          status: answer.status,
          dataClass: answer.dataClass,
          completedAt: "2026-12-22 09:00:01+00",
        },
      };
    }
    default:
      return { status: 404, body: { code: "PGRST202", message: "not scripted" } };
  }
}

let server: Server;
let base = "";

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += String(chunk)));
    req.on("end", () => {
      const path = req.url ?? "";
      const rpc = path.replace(/^\/rest\/v1\/rpc\//, "");
      const args = JSON.parse(raw === "" ? "{}" : raw) as Row;
      const authorization = req.headers.authorization;
      db.calls.push({ rpc, path, args, authorization, apikey: req.headers.apikey });
      const reply = answerFor(rpc, args, (authorization ?? "").replace(/^Bearer /, ""));
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(reply.raw ?? JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  db.members = new Map([
    [TOKEN_A, { org: ORG_COMPANY1, status: "active" }],
    [TOKEN_B, { org: ORG_COMPANY2, status: "active" }],
  ]);
  db.services = new Map([
    [ORG_COMPANY1, [SERVICE]],
    [ORG_COMPANY2, [SERVICE]],
  ]);
  db.lists = new Map([[ORG_COMPANY1, [[row()]]]]);
  db.override.clear();
  db.calls.length = 0;
  // Company1 has version 1.0.0 published, and nothing else exists.
  config.rows = (org, key, version) => (org === ORG_COMPANY1 && key === EXPERT && version === "1.0.0" ? [release(org)] : []);
  config.db = configDbReturning((org, key, version) => config.rows(org, key, version));
});

/** Reads that failed or cannot be understood. None of them says "nothing is granted". */
const BROKEN_READS: [string, Reply][] = [
  ["a server error", { status: 500, body: { code: "XX000", message: "planted-database-detail" } }],
  ["a rejected request", { status: 404, body: { code: "PGRST202", message: "planted-database-detail" } }],
  ["a body that is not JSON", { status: 200, raw: "<html>planted-proxy-page</html>" }],
  ["an empty body", { status: 200, raw: "" }],
  ["an object instead of rows", { status: 200, body: { expert_key: EXPERT } }],
  ["a row with no status", { status: 200, body: [row({ status: undefined })] }],
  ["a status outside the registry's three", { status: 200, body: [row({ status: "planted-status" })] }],
  ["an expert key the contract rejects", { status: 200, body: [row({ expert_key: "Planted-Key!" })] }],
  ["a service key the contract rejects", { status: 200, body: [row({ service_key: "Planted-Key!" })] }],
  ["one good row beside one malformed row", { status: 200, body: [row(), { expert_key: "planted-key" }] }],
];

describe("createChatExpertCatalog", () => {
  const catalog = (accessToken: string | null = TOKEN_A) =>
    createChatExpertCatalog({ accessToken }, { postgrestBaseUrl: `${base}/rest/v1`, publishableKey: PUBLISHABLE_KEY });

  it("grants a published expert, read as the caller for the context's tenant and nothing else", async () => {
    await expect(catalog().grants(contextFor())).resolves.toEqual([{ expertKey: EXPERT, expertVersion: "1.0.0", serviceKey: SERVICE, projectIds: [] }]);
    expect(db.calls).toEqual([
      {
        rpc: LIST,
        path: `/rest/v1/rpc/${LIST}`,
        args: { p_organisation_id: ORG_COMPANY1 },
        authorization: `Bearer ${TOKEN_A}`,
        apikey: PUBLISHABLE_KEY,
      },
    ]);
  });

  it("serves only published releases: registered and withdrawn rows are no grant (D-5)", async () => {
    db.lists.set(ORG_COMPANY1, [
      [
        row({ expert_key: "expert-registered", status: "registered" }),
        row({ expert_key: "expert-withdrawn", status: "withdrawn" }),
        row({ expert_key: "expert-published" }),
      ],
    ]);
    const grants = await catalog().grants(contextFor());
    expect(grants.map((grant) => grant.expertKey)).toEqual(["expert-published"]);
  });

  it("carries no model chain, collection binding or prompt body, even if the RPC returned them", async () => {
    expect(JSON.stringify(await catalog().grants(contextFor()))).not.toMatch(PLANTED_TEXT);
  });

  it("a member the scope refuses (28000) has zero grants, which is an answer and not an error", async () => {
    db.members.set(TOKEN_A, { org: ORG_COMPANY1, status: "suspended" });
    await expect(catalog().grants(contextFor())).resolves.toEqual([]);
    expect(callsTo(LIST)).toHaveLength(1);
  });

  it("another tenant's token gets nothing for this context", async () => {
    await expect(catalog(TOKEN_B).grants(contextFor())).resolves.toEqual([]);
  });

  it("reads again on every call, so a removed grant is seen", async () => {
    db.lists.set(ORG_COMPANY1, [[row()], []]);
    const one = catalog();
    await expect(one.grants(contextFor())).resolves.toHaveLength(1);
    await expect(one.grants(contextFor())).resolves.toEqual([]);
  });

  it.each(BROKEN_READS)("%s throws, and is never an empty list", async (_name, reply) => {
    db.lists.set(ORG_COMPANY1, [reply]);
    const error = await catalog().grants(contextFor()).then(
      (grants) => grants,
      (thrown: unknown) => thrown,
    );
    expect(error).toBeInstanceOf(ExpertCatalogUnavailable);
    expect(error).toMatchObject({ kind: "backend_failure" });
    expect(String(error)).not.toMatch(/planted|XX000|PGRST|list_authorized/i);
  });

  it.each([
    ["no access token", { accessToken: null }, {}],
    ["no PostgREST base", {}, { postgrestBaseUrl: undefined }],
    ["no publishable key", {}, { publishableKey: undefined }],
  ])("%s throws as not configured, and dials nothing", async (_name, credentials, config) => {
    const unbound = createChatExpertCatalog(
      { accessToken: TOKEN_A, ...credentials },
      { postgrestBaseUrl: `${base}/rest/v1`, publishableKey: PUBLISHABLE_KEY, ...config },
    );
    await expect(unbound.grants(contextFor())).rejects.toMatchObject({ kind: "not_configured" });
    expect(db.calls).toEqual([]);
  });
});

/** The production root and session reader; only the session row, the clock and the host lookup are local. */
async function signedIn(host: string, userId: string, accessToken: string, bound: { configDb: boolean } = { configDb: true }) {
  const rows = new Map<string, StoredSession>();
  const store: SessionStore = {
    insert: async ({ sessionKey, session }) => void rows.set(sessionKey, session),
    find: async ({ sessionKey }) => rows.get(sessionKey) ?? null,
    revoke: async () => {},
    replaceTokens: async () => false,
  };
  const session = await issueSession({
    userId,
    host,
    now: NOW,
    secureTransport: true,
    store,
    cipher: createTokenCipher(CIPHER),
    tokens: { accessToken, refreshToken: "synthetic-refresh-token", expiresAt: NOW + 3600 },
  });
  const env: Partial<IdentityEnv> = { SUPABASE_URL: base, SUPABASE_ANON_KEY: PUBLISHABLE_KEY };
  const real = buildIdentityPorts(env);
  const ports: ChatSessionPorts = {
    sessionStore: () => store,
    tokenCipher: () => createTokenCipher(CIPHER),
    tokenRefresher: () => ({ refresh: async () => null }),
    now: () => NOW,
    findHost: async (asked) => ({
      organisationId: asked === "company2.terraoi.app" ? ORG_COMPANY2 : ORG_COMPANY1,
      organisationStatus: "active",
    }),
    findMembership: real.findMembership,
    policyRevision: real.policyRevision,
    currentAccess: real.currentAccess,
  };
  const production = buildChatHttpDeps(env, { hostOptions: {} });
  const deps = {
    ...production,
    session: buildSessionReader(env, {}, ports),
    // The real reader over the scripted CONFIG_DB; unbound, it is the production root's own `null`.
    loadRelease: bound.configDb ? config.db.loadRelease : production.loadRelease,
  };
  return async (headers: Record<string, string> = {}, extra: Row = {}) => {
    const handled = await chatRequest(
      new Request(`https://${host}/api/chat`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: `https://${host}`, cookie: `${session.cookie.name}=${session.cookie.value}`, ...headers },
        body: JSON.stringify({
          conversationId: CONVERSATION_ID,
          clientMessageId: "cm-0001",
          idempotencyKey: "idem-0001",
          expertKey: EXPERT,
          messages: [{ role: "user", parts: [{ type: "text", text: "Was grid four surveyed twice?" }] }],
          ...extra,
        }),
      }),
      deps,
    );
    const text = await handled.response.text();
    return { status: handled.response.status, type: handled.response.headers.get("content-type") ?? "", text, outcome: await handled.outcome };
  };
}

const company1 = () => signedIn("company1.terraoi.app", USER_A2, TOKEN_A);
const company2 = () => signedIn("company2.terraoi.app", USER_B1, TOKEN_B);

describe("POST /api/chat through the production root and the registry catalog", () => {
  function expectRefusal(result: { status: number; type: string; text: string }, status: number, error: string) {
    expect({ status: result.status, error: (JSON.parse(result.text) as Row).error }).toEqual({ status, error });
    expect(result.type).toContain("application/json");
    expect(result.text).not.toMatch(PLANTED_TEXT);
    expect(chatWrites()).toEqual([]);
  }

  it("a granted, published expert opens the stream, after two reads of the grant and one of the access", async () => {
    const result = await (await company1())();
    expect(result.outcome).toMatchObject({ kind: "delivered" });
    expect(result.status).toBe(200);
    expect(result.type).toContain("text/event-stream");
    // No gateway is bound: only template text is delivered.
    expect(result.text).toContain('"claims":[]');
    expect(result.text).not.toMatch(PLANTED_TEXT);
    expect(callsTo("current_access_v1")).toHaveLength(1);
    expect(callsTo(LIST)).toHaveLength(2);
    // One release read behind each grant read, for the session's tenant and the pinned version.
    expect(config.db.loads).toEqual([
      [ORG_COMPANY1, EXPERT, "1.0.0"],
      [ORG_COMPANY1, EXPERT, "1.0.0"],
    ]);
  });

  it("the delivered template and version are the release's, not an in-code definition's (#297 D-3)", async () => {
    const result = await (await company1())();
    expect(result.text).toContain(RELEASE_TEMPLATES.unavailable);
    expect(result.text).toContain(`${EXPERT}@1.0.0`);
    expect(result.text).not.toContain("provisional");
    // The release binds a collection, so the search is dialled with it and nothing wider (D-13).
    expect(JSON.stringify(db.calls)).toContain(COLLECTION);
  });

  it("an expert that is not granted is a 403 before the stream opens", async () => {
    db.lists.set(ORG_COMPANY1, [[row({ expert_key: "another-expert" })]]);
    const result = await (await company1())();
    expectRefusal(result, 403, "expert_not_permitted");
    expect(result.text).not.toContain("another-expert");
    expect(config.db.opens()).toBe(0);
  });

  it("a grant that disappears between the two reads is a 403, and nothing is stored", async () => {
    db.lists.set(ORG_COMPANY1, [[row()], []]);
    expectRefusal(await (await company1())(), 403, "expert_not_permitted");
    expect(callsTo(LIST)).toHaveLength(2);
    // Only the first read, where the grant still stood, reached CONFIG_DB.
    expect(config.db.opens()).toBe(1);
  });

  it("company1's expert is refused for a company2 session, whatever tenant the headers name", async () => {
    const result = await (await company2())({ "x-toi-routed-host": "company1.terraoi.app", "x-organisation-id": ORG_COMPANY1 });
    expectRefusal(result, 403, "expert_not_permitted");
    expect(callsTo(LIST).map((call) => call.args)).toEqual([{ p_organisation_id: ORG_COMPANY2 }]);
    expect(JSON.stringify(db.calls)).not.toContain(ORG_COMPANY1);
    expect(config.db.opens()).toBe(0);
  });

  it("the loader is asked for the session's tenant, whatever tenant the headers name", async () => {
    db.lists.set(ORG_COMPANY2, [[row()]]);
    const result = await (await company2())({ "x-toi-routed-host": "company1.terraoi.app", "x-organisation-id": ORG_COMPANY1 });
    // Company2 holds a grant row, but CONFIG_DB has no release for company2: company1's is not served.
    expectRefusal(result, 403, "expert_not_permitted");
    expect(config.db.loads).toEqual([[ORG_COMPANY2, EXPERT, "1.0.0"]]);
  });

  it("a body that names a tenant is a 400, and no grant is read for it", async () => {
    expectRefusal(await (await company2())({}, { organisationId: ORG_COMPANY1 }), 400, "invalid_envelope");
    expect(db.calls).toEqual([]);
    expect(config.db.opens()).toBe(0);
  });

  it("a member deactivated after the session read has zero grants: refused, not an error", async () => {
    db.lists.set(ORG_COMPANY1, [refusedBy("28000")]);
    expectRefusal(await (await company1())(), 403, "expert_not_permitted");
  });

  it("a member already deactivated is stopped at the session, before any grant is read", async () => {
    db.members.set(TOKEN_A, { org: ORG_COMPANY1, status: "suspended" });
    expectRefusal(await (await company1())(), 403, "membership_not_active");
    expect(callsTo(LIST)).toEqual([]);
  });

  it.each(["registered", "withdrawn"])("a %s release is refused, and CONFIG_DB is not opened", async (status) => {
    db.lists.set(ORG_COMPANY1, [[row({ status })]]);
    expectRefusal(await (await company1())(), 403, "expert_not_permitted");
    expect(config.db.opens()).toBe(0);
  });

  it("a pin on a withdrawn v1 is never served the published v2", async () => {
    db.lists.set(ORG_COMPANY1, [[row({ status: "withdrawn" })]]);
    config.rows = (org) => [release(org, "2.0.0")];
    expectRefusal(await (await company1())(), 403, "expert_not_permitted");
    expect(config.db.opens()).toBe(0);
  });

  it("a published pin on v1 is not served a v2 row, even if CONFIG_DB returns one", async () => {
    config.rows = (org) => [release(org, "2.0.0")];
    expectRefusal(await (await company1())(), 503, "backend_failure");
    expect(config.db.loads).toEqual([[ORG_COMPANY1, EXPERT, "1.0.0"]]);
  });

  it("an expert switched off (D-14) is refused before the stream opens: the loader returns nothing", async () => {
    config.rows = () => [];
    expectRefusal(await (await company1())(), 403, "expert_not_permitted");
    expect(config.db.opens()).toBe(1);
  });

  it("without CONFIG_DB a granted turn is a 503, never an in-code definition", async () => {
    const result = await (await signedIn("company1.terraoi.app", USER_A2, TOKEN_A, { configDb: false }))();
    expectRefusal(result, 503, "backend_failure");
    expect(result.outcome).toEqual({ kind: "refused_request", status: 503, reason: "expert_catalog_not_configured" });
  });

  it("a CONFIG_DB read that fails is a 503 that carries nothing from the driver", async () => {
    config.rows = () => {
      throw new Error("planted-driver-detail");
    };
    expectRefusal(await (await company1())(), 503, "backend_failure");
  });

  it("a service missing from current_access_v1 is out of scope, although the grant row names it", async () => {
    db.services.set(ORG_COMPANY1, ["gpr"]);
    expectRefusal(await (await company1())(), 403, "out_of_scope");
    expect(config.db.opens()).toBe(0);
  });

  it.each(BROKEN_READS)("%s on the first read is a 503, not a refusal", async (_name, reply) => {
    db.lists.set(ORG_COMPANY1, [reply]);
    const result = await (await company1())();
    expectRefusal(result, 503, "backend_failure");
    expect(result.outcome).toEqual({ kind: "refused_request", status: 503, reason: "expert_catalog_backend_failure" });
  });

  it("a failure on the second read is a 503 too, and nothing is stored", async () => {
    db.lists.set(ORG_COMPANY1, [[row()], { status: 500, body: { code: "XX000" } }]);
    expectRefusal(await (await company1())(), 503, "backend_failure");
    expect(callsTo(LIST)).toHaveLength(2);
  });

  it("an access read that fails is a 503, never an empty service list", async () => {
    db.override.set("current_access_v1", { status: 200, body: [] });
    expectRefusal(await (await company1())(), 503, "backend_failure");
    expect(callsTo(LIST)).toEqual([]);
  });
});
