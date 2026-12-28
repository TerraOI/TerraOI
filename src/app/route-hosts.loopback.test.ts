import { readdirSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { issueSession } from "@/platform/identity/session";
import { createTokenCipher, tokenKeyLabel, type StoredSession } from "@/platform/identity/session-store";

/**
 * T-402 red-team pass, "spoofed routing headers" and "forged identity", for **every** route handler in
 * `src/app` (COORDINATION §6a). The files are read from disk, so a new route is attacked as soon as it exists.
 *
 * **Real:** each exported handler with its own production wiring, sealed cookies and tenant resolution.
 * **Scripted:** one 127.0.0.1 listener stands for Supabase, and the Postgres client is a recorder. They
 * answer by host and by token, as the SQL does, and run no SQL themselves (pgTAP 010, 014, 110).
 * The proxy's own overwrite of the header is `src/proxy.loopback.test.ts`. Staging stays owed (#396, #607).
 */
const NOW = 1_800_000_000;
const COMPANY1 = { host: "company1.terraoi.app", organisationId: "11111111-1111-4111-8111-111111111111", token: "synthetic-token-one" };
const COMPANY2 = { host: "company2.terraoi.app", organisationId: "22222222-2222-4222-8222-222222222222", token: "synthetic-token-two" };
const COMPANIES = [COMPANY1, COMPANY2];
type Company = typeof COMPANY1;
/** One person who belongs to both companies: the strongest caller for this attack. */
const USER = "00000000-0000-4000-8000-0000000000a4";
const ID = "61000000-0000-4000-8000-000000000001";
const TOKEN_KEY = "synthetic-session-token-key-not-real-0000000000";

/** Routes that serve no tenant. Every other route must ask for the tenant of the host it was sent to. */
const NO_TENANT = ["/api/health", "/api/jobs/abort", "/api/jobs/complete", "/api/jobs/lease", "/api/jobs/object-url", "/api/jobs/renew", "/api/pilot-inquiry"];

/** Bodies for the routes that check the body before the tenant. The others get an empty one. */
const BODIES: Record<string, unknown> = {
  "/api/chat": {
    conversationId: ID, clientMessageId: "cm-0001", idempotencyKey: "idem-0001", expertKey: "gpr-field-officer",
    messages: [{ role: "user", parts: [{ type: "text", text: "Synthetic question?" }] }],
  },
  "/chat/feedback": { runId: ID, kind: "useful" },
  "/evals/[caseId]/evidence/passages": { action: "search", words: "synthetic" },
  "/evals/decide": { csrfToken: "synthetic", caseId: ID, revision: 1, decision: "reject", reason: "Synthetic" },
  "/evals/mark": { csrfToken: "synthetic", runId: ID, caseId: ID, correct: true, unsupportedClaims: 0 },
  "/knowledge/submissions/audiences": { runId: ID },
};

const world = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  sql: (query: string, values: unknown[]): unknown[] => [query, values],
}));
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: () => ({ env: world.env, ctx: { waitUntil: () => undefined } }) }));
vi.mock("postgres", () => ({
  default: () => Object.assign(async (strings: TemplateStringsArray, ...values: unknown[]) => world.sql(strings.join("?"), values), { end: async () => undefined }),
}));

type Handler = (request: Request, context: { params: Promise<Record<string, string>> }) => Promise<Response>;
const APP = fileURLToPath(new URL(".", import.meta.url));
const FILES = readdirSync(APP, { recursive: true, encoding: "utf8" })
  .map((file) => file.replaceAll("\\", "/"))
  .filter((file) => /(^|\/)route\.tsx?$/.test(file))
  .sort();
/** `(tenant)/evals/[caseId]/route.ts` is served at `/evals/[caseId]`. */
const pathOf = (file: string) => `/${file.replace(/\/?route\.tsx?$/, "").replace(/\([^)]+\)\//g, "")}`;

/** Everything a handler sent to a database, in order. */
let sent: string[] = [];
let server: Server;
const sessions = new Map<string, StoredSession>();
const cookies = new Map<Company, string>();

function supabase(path: string, token: string, args: Record<string, unknown>): unknown {
  const fn = path.split("/rpc/")[1];
  if (fn === "resolve_tenant_host") {
    return COMPANIES.filter((company) => company.host === args.p_host).map((company) => ({ organisation_id: company.organisationId, organisation_status: "active" }));
  }
  const member = COMPANIES.some((company) => company.organisationId === args.p_organisation_id && company.token === token);
  if (fn === "current_membership_v1") {
    return member ? [{ membership_id: "6a000000-0000-4000-8000-0000000000c1", organisation_id: args.p_organisation_id, status: "active" }] : [];
  }
  if (fn === "current_policy_revision_v1") return 3;
  if (fn === "current_access_v1") return [{ service_keys: ["uav-compliance"], project_ids: [], policy_revision: 3 }];
  return [];
}

beforeAll(async () => {
  server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += String(chunk)));
    req.on("end", () => {
      const token = (req.headers.authorization ?? "").replace(/^Bearer /, "");
      sent.push(`${req.method} ${req.url} ${token} ${raw}`);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(supabase(req.url ?? "", token, raw.startsWith("{") ? (JSON.parse(raw) as Record<string, unknown>) : {})));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

  const db = { connectionString: "synthetic" };
  const limiter = { limit: async () => ({ success: true }) };
  world.env = {
    SUPABASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    SUPABASE_ANON_KEY: "synthetic-publishable-key",
    IDENTITY_SESSION_KEY: "synthetic-identity-key-not-real-000000000000",
    SESSION_TOKEN_KEY: TOKEN_KEY,
    SESSION_DB: db,
    CONFIG_DB: db,
    IDENTITY_RATE_LIMITER: limiter,
    IDENTITY_IP_RATE_LIMITER: limiter,
    IDENTITY_EMAIL_RATE_LIMITER: limiter,
  };
  world.sql = (query, values) => {
    sent.push(`SQL ${query.replace(/\s+/g, " ").trim()} ${JSON.stringify(values)}`);
    // As `toi_identity.authenticate_session_v1` does: a session is a session on its own host only.
    const row = query.includes("authenticate_session_v1") ? sessions.get(String(values[0])) : undefined;
    if (row === undefined || row.host !== values[1]) return [];
    const at = (seconds: number) => new Date(seconds * 1000);
    return [{
      user_id: row.userId, session_created_at: at(row.issuedAt), session_expires_at: at(row.expiresAt), key_version: row.keyVersion,
      access_token_ciphertext: row.accessCiphertext, refresh_token_ciphertext: row.refreshCiphertext, token_expires_at: at(row.tokenExpiresAt),
    }];
  };

  const label = tokenKeyLabel(TOKEN_KEY);
  for (const company of COMPANIES) {
    const { cookie } = await issueSession({
      userId: USER,
      host: company.host,
      now: NOW,
      secureTransport: true,
      cipher: createTokenCipher({ currentVersion: label, keys: { [label]: TOKEN_KEY } }),
      store: { insert: async ({ sessionKey, session }) => void sessions.set(sessionKey, session), find: async () => null, revoke: async () => {}, replaceTokens: async () => false },
      tokens: { accessToken: company.token, refreshToken: "synthetic-refresh", expiresAt: NOW + 3600 },
    });
    cookies.set(company, `${cookie.name}=${cookie.value}`);
  }
});

afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW * 1000 });
  const logs = (["info", "warn", "error"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
  return () => {
    logs.forEach((log) => log.mockRestore());
    vi.useRealTimers();
  };
});

interface Attempt {
  host?: string;
  cookie?: string;
  headers?: Record<string, string>;
  query?: string;
}

/** The whole reply, and everything the handler sent to a database for it. */
async function call(handler: Handler, method: string, route: string, { host = COMPANY2.host, cookie = cookies.get(COMPANY2) ?? "", headers = {}, query = "" }: Attempt = {}) {
  sent = [];
  const form = route.startsWith("/auth/");
  const hasBody = method !== "GET" && method !== "HEAD";
  const url = `https://${host}${route.replace(/\[[^\]]+\]/g, ID)}${query}`;
  const request = new Request(url, {
    method,
    headers: {
      cookie,
      origin: `https://${host}`,
      ...(hasBody ? { "content-type": form ? "application/x-www-form-urlencoded" : "application/json" } : {}),
      ...headers,
    },
    ...(hasBody ? { body: form ? "email=someone%40company2.test" : JSON.stringify(BODIES[route] ?? {}) } : {}),
  });
  const params = { id: ID, caseId: ID, uploadId: ID, configVersion: "1", name: "logo.svg" };
  const response = await handler(request, { params: Promise.resolve(params) });
  return { status: response.status, headers: [...response.headers], body: await response.text(), sent };
}

const HOST_HEADERS = ["x-toi-routed-host", "x-forwarded-host", "x-original-host", "x-host", "x-forwarded-server", "x-real-host", "host"];
const FORGED = {
  ...Object.fromEntries(HOST_HEADERS.map((name) => [name, COMPANY1.host])),
  forwarded: `host=${COMPANY1.host};proto=https`,
  "x-original-url": `https://${COMPANY1.host}/`,
  "x-rewrite-url": `https://${COMPANY1.host}/`,
  "x-middleware-subrequest": "src/proxy:src/proxy:src/proxy:src/proxy:src/proxy",
  "x-organisation-id": COMPANY1.organisationId,
  "x-user-id": "00000000-0000-4000-8000-0000000000a1",
  referer: `https://${COMPANY1.host}/admin`,
};
const FORGED_QUERY = `?organisationId=${COMPANY1.organisationId}&p_organisation_id=${COMPANY1.organisationId}&host=${COMPANY1.host}`;

describe("T-402 every route handler takes the tenant from the address it was sent to (local loopback)", () => {
  it("control: the route files are found, and the list of routes without a tenant names existing ones only", () => {
    const paths = FILES.map(pathOf);
    expect(paths.length).toBeGreaterThan(40);
    expect(paths).toEqual(expect.arrayContaining([...NO_TENANT, ...Object.keys(BODIES)]));
  });

  describe.each(FILES)("%s", (file) => {
    const route = pathOf(file);
    let handlers: [string, Handler][];
    beforeAll(async () => {
      const exported = (await import(/* @vite-ignore */ pathToFileURL(`${APP}${file}`).href)) as Record<string, Handler | undefined>;
      handlers = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].flatMap((method): [string, Handler][] => {
        const handler = exported[method];
        return typeof handler === "function" ? [[method, handler]] : [];
      });
      expect(handlers.length).toBeGreaterThan(0);
    });

    if (!NO_TENANT.includes(route)) {
      it("control: it asks for the tenant of its own address, whichever that is", async () => {
        for (const [method, handler] of handlers) {
          for (const company of COMPANIES) {
            const reply = await call(handler, method, route, { host: company.host, cookie: cookies.get(company) });
            expect(reply.sent.join("\n"), method).toContain(`"p_host":"${company.host}"`);
          }
        }
      });
    }

    it("forged host and identity headers, and tenant values in the query, change nothing: the same reply and the same database calls", async () => {
      for (const [method, handler] of handlers) {
        const honest = await call(handler, method, route);
        const attacked = await call(handler, method, route, { headers: FORGED, query: FORGED_QUERY });
        expect(attacked, method).toEqual(honest);
        const whole = JSON.stringify(attacked);
        for (const value of [COMPANY1.host, COMPANY1.organisationId, COMPANY1.token]) expect(whole, method).not.toContain(value);
      }
    });

    it("another company's session cookie is no session here: its token is never used, and no tenant data is asked for", async () => {
      for (const [method, handler] of handlers) {
        const reply = await call(handler, method, route, { cookie: cookies.get(COMPANY1) });
        const calls = reply.sent.join("\n");
        expect(calls, method).not.toContain(COMPANY1.token);
        expect(calls, method).not.toContain("p_organisation_id");
      }
    });
  });

  it("the pilot form belongs to the platform host: a tenant host that claims to be it in every header gets a 404", async () => {
    const { POST } = (await import("./api/pilot-inquiry/route")) as unknown as { POST: Handler };
    const forged = Object.fromEntries(HOST_HEADERS.map((name) => [name, "terraoi.app"]));
    expect((await call(POST, "POST", "/api/pilot-inquiry", { headers: forged })).status).toBe(404);
    expect((await call(POST, "POST", "/api/pilot-inquiry", { host: "terraoi.app" })).status).toBe(400);
  });
});
