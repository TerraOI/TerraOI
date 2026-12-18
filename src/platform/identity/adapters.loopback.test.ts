import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { buildIdentityPorts, type IdentityEnv } from "./adapters";
import { issueCsrfToken } from "./csrf";
import { handlePasswordSignIn } from "./password-signin";
import { createTokenCipher, type SessionStore } from "./session-store";
import { isTenancyReadError } from "./tenancy-data-api";

/**
 * A stalled Supabase over a real socket (COORDINATION.md §6a): `127.0.0.1`, `listen(0)`, closed in
 * `afterAll`, and `buildIdentityPorts` with its own `fetch`. Every Auth call and tenancy read on the
 * sign-in path must give up on its bound, and a timeout must end where any other backend failure on
 * that path ends: never as a wrong password or a bad link.
 */

const HOST = "company1.terraoi.app";
const ORG = "11111111-1111-4111-8111-111111111111";
const OWNER1 = "00000000-0000-4000-8000-0000000000a1";
const SIGNING_KEY = "synthetic-loopback-signing-key-not-a-real-key-0000";
const ANON_KEY = "synthetic-anon-key-not-a-real-key";
const TOKEN_KEY = "synthetic-loopback-token-key-not-a-real-key-0000";
const ACCESS_TOKEN = "synthetic-access-token";
const TIMEOUT_MS = 150;

type Stall = "before_headers" | "mid_body";

let server: Server;
let base = "";
const sockets = new Set<Socket>();
let stall: Stall = "before_headers";
/** Paths that answer normally, so a handler gets as far as the read under test. */
let answered: Record<string, unknown> = {};

function answer(response: ServerResponse, payload: unknown): void {
  response.writeHead(200, { "content-type": "application/json" });
  response.end(JSON.stringify(payload));
}

beforeAll(async () => {
  server = createServer((request: IncomingMessage, response: ServerResponse) => {
    request.resume();
    const path = (request.url ?? "").split("?")[0] ?? "";
    if (path in answered) return answer(response, answered[path]);
    if (stall === "mid_body") {
      response.writeHead(200, { "content-type": "application/json" });
      response.write('{"access_token":');
    }
  });
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  for (const socket of sockets) socket.destroy();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  stall = "before_headers";
  answered = {};
});

const env = (): Partial<IdentityEnv> => ({
  SUPABASE_URL: base,
  SUPABASE_ANON_KEY: ANON_KEY,
  IDENTITY_SESSION_KEY: SIGNING_KEY,
  SESSION_TOKEN_KEY: TOKEN_KEY,
  IDENTITY_RATE_LIMITER: { limit: async () => ({ success: true }) },
});

const ports = () => buildIdentityPorts(env(), { timeoutMs: TIMEOUT_MS });

async function failureOf(call: Promise<unknown>): Promise<unknown> {
  const outcome = await call.then(
    (value) => ({ settled: "resolved" as const, value }),
    (error: unknown) => ({ settled: "rejected" as const, error }),
  );
  if (outcome.settled === "resolved") throw new Error(`expected a failure, got ${JSON.stringify(outcome.value)}`);
  return outcome.error;
}

/** The two exchanges read a session from the body, so a stall after the headers must be bounded too. */
const bodyReadingCalls: Array<[string, () => Promise<unknown>]> = [
  ["exchangeLoginCode", () => ports().exchangeLoginCode({ code: "synthetic-code", state: "s", host: HOST, codeVerifier: "v".repeat(43) })],
  ["exchangePasswordCredentials", () => ports().exchangePasswordCredentials({ email: "owner1@company1.test", password: "correct horse battery staple", host: HOST })],
];

/** These are answered by their status line alone and never read a body. */
const statusOnlyCalls: Array<[string, () => Promise<unknown>]> = [
  ["sendMagicLink", () => ports().sendMagicLink({ email: "owner1@company1.test", redirectTo: `https://${HOST}/auth/callback`, codeVerifier: "v".repeat(43) })],
  ["sendPasswordRecovery", () => ports().sendPasswordRecovery({ email: "owner1@company1.test", redirectTo: `https://${HOST}/auth/callback`, codeVerifier: "v".repeat(43) })],
  ["updatePassword", () => ports().updatePassword({ accessToken: ACCESS_TOKEN, password: "correct horse battery staple" })],
];

const tenancyReads: Array<[string, () => Promise<unknown>]> = [
  ["findHost", () => ports().findHost(HOST)],
  ["findMembership", () => ports().findMembership(ORG, ACCESS_TOKEN)],
  ["policyRevision", () => ports().policyRevision(ORG, ACCESS_TOKEN)],
  ["currentAccess", () => ports().currentAccess(ORG, ACCESS_TOKEN)],
  ["redeemInvitation", () => ports().redeemInvitation({ organisationId: ORG, accessToken: ACCESS_TOKEN })],
  [
    "allowedEntraIssuers",
    () => {
      const read = ports().allowedEntraIssuers;
      if (read === undefined) throw new Error("allowedEntraIssuers is wired whenever the Supabase bindings are");
      return read({ host: HOST, accessToken: ACCESS_TOKEN });
    },
  ],
];

describe.each(["before_headers", "mid_body"] as const)("a Supabase that stalls %s", (mode) => {
  beforeEach(() => {
    stall = mode;
  });

  it.each(mode === "before_headers" ? [...bodyReadingCalls, ...statusOnlyCalls] : bodyReadingCalls)("%s gives up on its bound with a fault, never an answer about the person", async (_name, call) => {
    const error = await failureOf(call());
    expect((error as Error).name).toBe("TimeoutError");
    expect(String((error as Error).message)).not.toContain(ACCESS_TOKEN);
  });

  it.each(tenancyReads)("%s gives up on its bound as a backend failure, never a tenancy refusal", async (_name, call) => {
    const error = await failureOf(call());
    expect(isTenancyReadError(error) && error.kind).toBe("backend_failure");
  });
});

function memoryStore(): SessionStore {
  return {
    insert: async () => {},
    find: async () => null,
    revoke: async () => {},
    replaceTokens: async () => false,
  };
}

async function passwordSignIn() {
  // The real clock: the pair's expiry is counted from it, so a fixed one could expire the pair.
  const now = Math.floor(Date.now() / 1000);
  const csrf = await issueCsrfToken({ host: HOST, secret: SIGNING_KEY, now });
  const store = memoryStore();
  const insert = vi.spyOn(store, "insert");
  const response = await handlePasswordSignIn({
    request: new Request(`https://${HOST}/auth/password`, {
      method: "POST",
      headers: { origin: `https://${HOST}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ email: "owner1@company1.test", password: "correct horse battery staple", csrf_token: csrf }).toString(),
    }),
    ports: {
      ...ports(),
      now: () => now,
      sessionStore: () => store,
      tokenCipher: () => createTokenCipher({ currentVersion: "v1", keys: { v1: TOKEN_KEY } }),
    },
  });
  return { response, insert };
}

const outcomeOf = (response: Response) => new URL(response.headers.get("location") as string).searchParams.get("outcome");

function fakeJwt(sub: string): string {
  const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
  return `${b64('{"alg":"ES256","typ":"JWT"}')}.${b64(`{"sub":"${sub}","exp":1800003600}`)}.${b64("synthetic-signature")}`;
}

describe("a stalled sign-in ends as unavailable, never as a refusal of the person", () => {
  beforeEach(() => {
    answered = { "/rest/v1/rpc/resolve_tenant_host": [{ organisation_id: ORG, organisation_status: "active" }] };
  });

  it.each(["before_headers", "mid_body"] as const)("a password grant that stalls %s is not a wrong password", async (mode) => {
    stall = mode;
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { response, insert } = await passwordSignIn();
      expect(response.status).toBe(303);
      expect(outcomeOf(response)).toBe("unavailable");
      expect(insert).not.toHaveBeenCalled();
      expect(errors.mock.calls).toEqual([["password sign-in failed", { host: HOST, step: "exchangePasswordCredentials" }]]);
    } finally {
      errors.mockRestore();
    }
  });

  it("a membership read that stalls after a good password is not 'not a member'", async () => {
    answered["/auth/v1/token"] = {
      access_token: fakeJwt(OWNER1),
      refresh_token: fakeJwt(`${OWNER1}-refresh`),
      expires_in: 3600,
      user: { id: OWNER1, email: "owner1@company1.test", email_confirmed_at: new Date().toISOString(), app_metadata: { provider: "email" } },
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const { response, insert } = await passwordSignIn();
      expect(response.status).toBe(303);
      expect(outcomeOf(response)).toBe("unavailable");
      expect(insert).not.toHaveBeenCalled();
      expect(errors.mock.calls).toEqual([["password sign-in failed", { host: HOST, step: "membership" }]]);
    } finally {
      errors.mockRestore();
    }
  });
});
