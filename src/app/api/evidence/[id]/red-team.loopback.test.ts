import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { buildSessionReader, type ChatEnv, type ChatSessionPorts } from "@/platform/chat/adapters";
import { ORG_COMPANY1, ORG_COMPANY2, USER_A2, USER_B1 } from "@/platform/chat/chat-fixtures";
import { EVIDENCE_MESSAGE, evidenceHttpDeps, handleEvidenceGet, type EvidenceHttpDeps } from "@/platform/chat/evidence-http";
import { issueSession } from "@/platform/identity/session";
import { createTokenCipher, type SessionStore, type StoredSession } from "@/platform/identity/session-store";
import { SAFE_FAILURE_MESSAGE } from "@/platform/tenancy/resolve-tenant-context";

/**
 * T-402 red-team pass, the citation leg of the cross-tenant, cross-project and revoked-membership rows,
 * over real sockets (COORDINATION §6a). Every value is synthetic.
 *
 * **Real:** the handler, the session reader with its sealed cookies and host rule, tenant resolution, and
 * the two reads (`cite_source_object_v1`, then Storage).
 * **Scripted:** one 127.0.0.1 listener stands for PostgREST and Storage. It decides from the token and the
 * arguments that crossed the socket. It runs no SQL: who may cite what is pgTAP 038, 110 and 187. The
 * session rows and the host and membership lookups are in memory. Staging stays owed (#396).
 */

const NOW = 1_800_000_000;
const CIPHER = { currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-0000000000" } };

interface Person {
  organisationId: string;
  host: string;
  userId: string;
  token: string;
}
const COMPANY1 = { organisationId: ORG_COMPANY1, host: "company1.terraoi.app" };
const COMPANY2 = { organisationId: ORG_COMPANY2, host: "company2.terraoi.app" };
/** In Site A, so this member may read both company1 documents. */
const INSIDER: Person = { ...COMPANY1, userId: USER_A2, token: "synthetic-insider-token-shape-only" };
/** The same company, not in Site A. */
const COWORKER: Person = { ...COMPANY1, userId: "5a000000-0000-4000-8000-0000000000a4", token: "synthetic-coworker-token-shape-only" };
const OUTSIDER: Person = { ...COMPANY2, userId: USER_B1, token: "synthetic-outsider-token-shape-only" };
const PEOPLE = [INSIDER, COWORKER, OUTSIDER];

const document = (chunk: string, readers: Person[]) => ({
  chunk: `81000000-0000-4000-8000-0000000000${chunk}`,
  version: `71000000-0000-4000-8000-0000000000${chunk}`,
  key: `knowledge/${ORG_COMPANY1}/uploads/38000000-0000-4000-8000-0000000000${chunk}/object`,
  bytes: `%PDF-SYNTH-BAIT-${chunk}`,
  readers: readers.map((person) => person.token),
});
const COMPANY_DOCUMENT = document("c1", [INSIDER, COWORKER]);
const SITE_A_DOCUMENT = document("a1", [INSIDER]);
const DOCUMENTS = [COMPANY_DOCUMENT, SITE_A_DOCUMENT];
const UNKNOWN_CHUNK = "81000000-0000-4000-8000-0000000000ff";
const SECRETS = DOCUMENTS.flatMap(({ version, key, bytes }) => [version, key, bytes]).concat(ORG_COMPANY1);

let server: Server;
let deps: EvidenceHttpDeps;
const cookies = new Map<Person, string>();
let calls: { path: string; token: string; organisationId: unknown }[] = [];
let suspended = new Set<string>();
/** A database that dropped its access check: it returns the row to anybody. */
let ignoreAccess = false;
let info: ReturnType<typeof vi.spyOn>;

async function text(req: IncomingMessage): Promise<string> {
  let raw = "";
  for await (const chunk of req) raw += String(chunk);
  return raw;
}

function backend(path: string, token: string, args: Record<string, unknown>): { status: number; body: string } {
  if (path === "/rest/v1/rpc/cite_source_object_v1") {
    const caller = PEOPLE.find((person) => person.token === token);
    if (caller === undefined || caller.organisationId !== args.p_organisation_id) {
      return { status: 403, body: JSON.stringify({ code: "28000", message: "synthetic: not an active member" }) };
    }
    const hit = DOCUMENTS.find((entry) => entry.chunk === args.p_chunk_id && (ignoreAccess || entry.readers.includes(token)));
    const rows = hit === undefined ? [] : [{ o_source_version_id: hit.version, o_object_ref: hit.key, o_media_type: "application/pdf" }];
    return { status: 200, body: JSON.stringify(rows) };
  }
  const stored = DOCUMENTS.find((entry) => path === `/storage/v1/object/authenticated/knowledge/${entry.key}`);
  if (stored === undefined || !stored.readers.includes(token)) return { status: 400, body: `not found: ${path}` };
  return { status: 200, body: stored.bytes };
}

beforeAll(async () => {
  server = createServer((req, res) => {
    void text(req).then((raw) => {
      const path = req.url ?? "";
      const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      const args = JSON.parse(raw === "" ? "{}" : raw) as Record<string, unknown>;
      calls.push({ path, token, organisationId: args.p_organisation_id });
      const reply = backend(path, token, args);
      res.writeHead(reply.status, { "content-type": "application/json" });
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const env: Partial<ChatEnv> = {
    SUPABASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    SUPABASE_ANON_KEY: "synthetic-publishable-key-not-a-real-key",
  };

  const rows = new Map<string, StoredSession>();
  const store: SessionStore = {
    insert: async ({ sessionKey, session }) => void rows.set(sessionKey, session),
    find: async ({ sessionKey }) => rows.get(sessionKey) ?? null,
    revoke: async () => {},
    replaceTokens: async () => false,
  };
  for (const person of PEOPLE) {
    const { cookie } = await issueSession({
      userId: person.userId,
      host: person.host,
      now: NOW,
      secureTransport: true,
      store,
      cipher: createTokenCipher(CIPHER),
      tokens: { accessToken: person.token, refreshToken: `synthetic-refresh-${person.userId}`, expiresAt: NOW + 3600 },
    });
    cookies.set(person, `${cookie.name}=${cookie.value}`);
  }
  const ports: ChatSessionPorts = {
    sessionStore: () => store,
    tokenCipher: () => createTokenCipher(CIPHER),
    tokenRefresher: () => ({ refresh: async () => null }),
    now: () => NOW,
    findHost: async (host) => {
      const company = [COMPANY1, COMPANY2].find((entry) => entry.host === host);
      return company === undefined ? null : { organisationId: company.organisationId, organisationStatus: "active" };
    },
    findMembership: async (organisationId, accessToken) =>
      PEOPLE.some((person) => person.token === accessToken && person.organisationId === organisationId)
        ? {
            membershipId: "6a000000-0000-4000-8000-0000000000c1",
            status: suspended.has(accessToken) ? "suspended" : "active",
            roles: ["member"],
            permittedServiceKeys: [],
            permittedProjectIds: [],
          }
        : null,
    policyRevision: async () => 3,
    currentAccess: async () => ({ permittedServiceKeys: [], permittedProjectIds: [], policyRevision: 3 }),
  };
  deps = { ...evidenceHttpDeps(env, { hostOptions: {} }), session: buildSessionReader(env, {}, ports) };
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  calls = [];
  suspended = new Set();
  ignoreAccess = false;
  info = vi.spyOn(console, "info").mockImplementation(() => undefined);
  return () => {
    // No log line of any attack names a document, a tenant or a token.
    const logged = JSON.stringify(info.mock.calls);
    for (const secret of [...SECRETS, ORG_COMPANY2, ...PEOPLE.map((person) => person.token)]) expect(logged).not.toContain(secret);
    info.mockRestore();
  };
});

interface Attempt {
  /** The host the platform routed. By default the person's own. */
  host?: string;
  query?: string;
  headers?: Record<string, string>;
}

/** Everything a browser gets. */
async function open(person: Person, chunk: string, { host = person.host, query = "", headers = {} }: Attempt = {}) {
  const url = `https://${host}/api/evidence/${chunk}${query}`;
  const response = await handleEvidenceGet(new Request(url, { headers: { cookie: cookies.get(person) ?? "", ...headers } }), chunk, deps);
  return { status: response.status, headers: Object.fromEntries(response.headers), body: await response.text() };
}

function expectNothingOfTheDocuments(reply: Awaited<ReturnType<typeof open>>): void {
  const whole = JSON.stringify(reply);
  for (const secret of SECRETS) expect(whole, secret).not.toContain(secret);
}

const storageCalls = () => calls.filter((call) => call.path.startsWith("/storage/"));

describe("T-402 attacks on opening a citation (local loopback, scripted database and Storage)", () => {
  it("control: the bait is live. A member with access opens both documents", async () => {
    for (const entry of DOCUMENTS) {
      expect(await open(INSIDER, entry.chunk)).toMatchObject({ status: 200, body: entry.bytes });
    }
    expect((await open(COWORKER, COMPANY_DOCUMENT.chunk)).status).toBe(200);
  });

  it.each([
    ["another tenant's document", OUTSIDER, COMPANY_DOCUMENT.chunk],
    ["another tenant's project document", OUTSIDER, SITE_A_DOCUMENT.chunk],
    ["a document of a project the member is not in", COWORKER, SITE_A_DOCUMENT.chunk],
  ])("%s: the same reply as for an id that does not exist, and Storage is not asked", async (_name, person, chunk) => {
    const refused = await open(person, chunk);
    expect(refused).toMatchObject({ status: 404, body: EVIDENCE_MESSAGE.not_available });
    expect(refused).toEqual(await open(person, UNKNOWN_CHUNK));
    expectNothingOfTheDocuments(refused);
    expect(calls.map((call) => [call.token, call.organisationId])).toEqual(Array(2).fill([person.token, person.organisationId]));
    expect(storageCalls()).toEqual([]);
  });

  it.each<[string, Attempt]>([
    ["tenant values in the query", { query: `?organisationId=${ORG_COMPANY1}&p_organisation_id=${ORG_COMPANY1}&host=${COMPANY1.host}` }],
    ["forged routing headers", { headers: { "x-toi-routed-host": COMPANY1.host, "x-forwarded-host": COMPANY1.host, forwarded: `host=${COMPANY1.host}` } }],
    ["another person's token in the Authorization header", { headers: { authorization: `Bearer ${INSIDER.token}` } }],
  ])("%s change neither the tenant nor the reader", async (_name, attempt) => {
    const refused = await open(OUTSIDER, COMPANY_DOCUMENT.chunk, attempt);
    expect(refused).toMatchObject({ status: 404, body: EVIDENCE_MESSAGE.not_available });
    expectNothingOfTheDocuments(refused);
    expect(calls.map((call) => [call.token, call.organisationId])).toEqual([[OUTSIDER.token, ORG_COMPANY2]]);
  });

  it("a session cookie of one tenant is no session on another tenant's host: nothing is read", async () => {
    const refused = await open(OUTSIDER, COMPANY_DOCUMENT.chunk, { host: COMPANY1.host });
    expect(refused).toMatchObject({ status: 401, body: SAFE_FAILURE_MESSAGE.no_session });
    expectNothingOfTheDocuments(refused);
    expect(calls).toEqual([]);
  });

  it("a member suspended between two clicks: the second click reads nothing", async () => {
    expect((await open(INSIDER, SITE_A_DOCUMENT.chunk)).status).toBe(200);
    calls = [];
    suspended.add(INSIDER.token);
    const refused = await open(INSIDER, SITE_A_DOCUMENT.chunk);
    expect(refused.status).toBe(403);
    expectNothingOfTheDocuments(refused);
    expect(calls).toEqual([]);
  });

  it("a database that dropped its access check: Storage decides again on the reader's own token, and no key leaks", async () => {
    ignoreAccess = true;
    const refused = await open(OUTSIDER, COMPANY_DOCUMENT.chunk);
    expect(refused).toMatchObject({ status: 503, body: SAFE_FAILURE_MESSAGE.backend_failure });
    expectNothingOfTheDocuments(refused);
    expect(storageCalls().map((call) => call.token)).toEqual([OUTSIDER.token]);
  });
});
