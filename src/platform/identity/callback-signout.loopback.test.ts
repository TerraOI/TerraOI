import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { completeMagicLink, type MagicLinkCallbackPorts } from "./complete-magic-link";
import { issueCsrfToken, issueSessionCsrfToken } from "./csrf";
import { buildLoginView, type LoginView, type LoginViewPorts } from "./login-view";
import { handleMagicLinkRequest, type MagicLinkRequestPorts } from "./request-magic-link";
import { createTokenCipher, type SessionStore, type StoredSession } from "./session-store";
import { handleSignOut } from "./sign-out";

/**
 * T-102, supervisor ruling of 2026-11-09: the real callback and sign-out handlers over Node `http`
 * (`listen(0)` on `127.0.0.1`, closed in `afterAll`, COORDINATION.md §6a). The assertions read the
 * response headers as a client received them, never a `Response` object.
 *
 * **What is real.** `handleMagicLinkRequest`, `completeMagicLink` and `handleSignOut`, with their
 * guards, cookies, login state and session code. `buildLoginView` then reads the cookie that crossed
 * the socket, to show which surface it leads to.
 *
 * **What is injected.** The mailbox and the provider's code exchange, the session rows (in memory; the
 * SQL half is pgTAP slot 014) and the host and membership reads. The listener speaks plain http, so
 * `serve` rebuilds the `https://<Host>` URL the edge would deliver. No handler is loosened for it.
 *
 * **What this does not prove.** The route files' bindings, a browser's own cookie handling, or
 * staging, which stays owed (#94).
 */

const HOST = "company1.terraoi.app";
const OTHER_HOST = "company2.terraoi.app";
const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const MEMBERSHIP = "55555555-5555-4555-8555-555555555555";
const NOW = 1_800_000_000;
const SECRET = "synthetic-test-secret-not-a-real-key-0000000000";
const CIPHER = createTokenCipher({ currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-000000000" } });

const PEOPLE = {
  "owner1@company1.test": { userId: "00000000-0000-4000-8000-0000000000a1", status: "active" },
  "left@company1.test": { userId: "00000000-0000-4000-8000-0000000000a3", status: "suspended" },
} as const;
type Address = keyof typeof PEOPLE;

/** Shaped like a Supabase JWT, so a leak of one is recognisable. Nothing here is a credential. */
function fakeJwt(sub: string, what: string): string {
  const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
  return `${b64('{"alg":"ES256","typ":"JWT"}')}.${b64(`{"sub":"${sub}"}`)}.${b64(`synthetic-signature-${what}`)}`;
}
const JWT_IN_TEXT = /eyJ[A-Za-z0-9_-]{4,}\.eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/;

// ---------------------------------------------------------------- the fakes behind the ports
const rows = new Map<string, StoredSession>();
const store: SessionStore = {
  insert: async ({ sessionKey, session }) => void rows.set(sessionKey, session),
  find: async ({ sessionKey }) => rows.get(sessionKey) ?? null,
  revoke: async (sessionKey, at) => {
    const row = rows.get(sessionKey);
    if (row) rows.set(sessionKey, { ...row, revokedAt: at });
  },
  replaceTokens: async () => false,
};

/** The mailbox: one entry per email, with the link its reader would open. */
const mailbox: { to: string; link: string }[] = [];
/** Codes the provider has issued and not yet exchanged. Each is good for one exchange. */
const codes = new Map<string, { email: string; codeVerifier: string }>();
const claims: unknown[] = [];

const ports: MagicLinkRequestPorts & MagicLinkCallbackPorts & LoginViewPorts = {
  now: () => NOW,
  signingSecret: () => SECRET,
  sessionStore: () => store,
  tokenCipher: () => CIPHER,
  rateLimitKey: async ({ host, material }) => `${host}|${material}`,
  allowIpRequest: async () => true,
  allowEmailRequest: async () => true,
  allowRequest: async () => true,
  findHost: async (host) =>
    host === HOST ? { organisationId: C1, organisationStatus: "active" } : host === OTHER_HOST ? { organisationId: C2, organisationStatus: "active" } : null,
  sendMagicLink: async ({ email, redirectTo, codeVerifier }) => {
    const code = `synthetic-code-${mailbox.length + 1}`;
    codes.set(code, { email, codeVerifier });
    mailbox.push({ to: email, link: `${redirectTo}&code=${code}` });
    return "accepted";
  },
  exchangeLoginCode: async ({ code, codeVerifier }) => {
    const issued = codes.get(code);
    codes.delete(code);
    if (issued === undefined || issued.codeVerifier !== codeVerifier) return { ok: false, reason: "invalid_or_expired" };
    const { userId } = PEOPLE[issued.email as Address];
    return {
      ok: true,
      userId,
      email: issued.email,
      emailVerified: true,
      accessToken: fakeJwt(userId, "access"),
      refreshToken: fakeJwt(userId, "refresh"),
      tokenExpiresAt: NOW + 3600,
    };
  },
  // Whose row comes back follows the token, as `current_membership_v1` keys on `auth.uid()`.
  findMembership: async (organisationId, accessToken) => {
    const person = Object.values(PEOPLE).find(({ userId }) => fakeJwt(userId, "access") === accessToken);
    if (organisationId !== C1 || person === undefined) return null;
    return { membershipId: MEMBERSHIP, status: person.status, roles: [], permittedServiceKeys: [], permittedProjectIds: [] };
  },
  redeemInvitation: async (input) => {
    claims.push(input);
    return "not_found";
  },
  policyRevision: async () => 1,
  entraSignInAvailable: async () => false,
  tokenRefresher: () => ({
    refresh: async () => {
      throw new Error("no refresh is due in these cases");
    },
  }),
};

// ---------------------------------------------------------------- the listener
let server: Server;
let port = 0;

/** Stands in for the edge and the Next adapter: the routed host is `Host`, and the scheme is https. */
async function serve(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body = "";
  for await (const chunk of req) body += String(chunk);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string" && !["host", "connection"].includes(name)) headers.set(name, value);
  }
  const url = new URL(`https://${req.headers.host}${req.url}`);
  const request = new Request(url, { method: req.method, headers, ...(req.method === "POST" ? { body } : {}) });
  const handlers: Record<string, () => Promise<Response>> = {
    "/auth/magic-link": () => handleMagicLinkRequest({ request, ports }),
    "/auth/callback": () => completeMagicLink({ request, ports }),
    "/auth/sign-out": () => handleSignOut({ request, ports }),
  };
  const response = await (handlers[url.pathname]?.() ?? new Response(null, { status: 418 }));
  // A flat list keeps every `Set-Cookie` as its own line; an object would keep only the last one.
  res.writeHead(response.status, [...response.headers].flat());
  res.end(Buffer.from(await response.arrayBuffer()));
}

beforeAll(async () => {
  server = createServer((req, res) => void serve(req, res).catch(() => res.destroy()));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  port = (server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

beforeEach(() => {
  rows.clear();
  mailbox.length = 0;
  codes.clear();
  claims.length = 0;
});

// ---------------------------------------------------------------- the client
interface Wire {
  status: number;
  location: string | undefined;
  cacheControl: string | undefined;
  /** Every `Set-Cookie` line, in order, exactly as it was received. */
  setCookies: string[];
  /** All header lines and the body, for "this appears nowhere" checks. */
  text: string;
  body: string;
}

/** `node:http` and not `fetch`, because `fetch` may not set the `Host` header the listener routes on. */
function send(method: "GET" | "POST", target: string, options: { headers?: Record<string, string>; form?: Record<string, string> } = {}): Promise<Wire> {
  const url = new URL(target);
  const body = options.form === undefined ? "" : new URLSearchParams(options.form).toString();
  const headers: Record<string, string> = { host: url.host, ...options.headers };
  if (method === "POST") Object.assign(headers, { "content-type": "application/x-www-form-urlencoded", "content-length": String(Buffer.byteLength(body)) });
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method, path: `${url.pathname}${url.search}`, headers, agent: false }, (res) => {
      let received = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (received += chunk));
      res.on("error", reject);
      res.on("end", () => {
        const lines: [string, string][] = [];
        for (let i = 0; i < res.rawHeaders.length; i += 2) lines.push([res.rawHeaders[i] ?? "", res.rawHeaders[i + 1] ?? ""]);
        resolve({
          status: res.statusCode ?? 0,
          location: res.headers.location,
          cacheControl: res.headers["cache-control"],
          setCookies: lines.filter(([name]) => name.toLowerCase() === "set-cookie").map(([, value]) => value),
          text: [...lines.map(([name, value]) => `${name}: ${value}`), received].join("\n"),
          body: received,
        });
      });
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** One `Set-Cookie` line, split. `attributes` is every attribute on it, so an extra one fails too. */
function cookieOn(wire: Wire, name: string): { value: string; attributes: string[]; pair: string } {
  const matching = wire.setCookies.filter((line) => line.startsWith(`${name}=`));
  expect(matching, `exactly one Set-Cookie for ${name}`).toHaveLength(1);
  const [pair = "", ...attributes] = (matching[0] ?? "").split("; ");
  return { value: pair.slice(name.length + 1), attributes: attributes.sort(), pair };
}

const SESSION = "__Host-toi_session";
const LOGIN_STATE = "__Host-toi_login_state";
/** Every attribute the ruling names, and no `Domain`: that absence is what makes the cookie host-only. */
const attributesWith = (maxAge: number) => ["HttpOnly", `Max-Age=${maxAge}`, "Path=/", "SameSite=Lax", "Secure"];

const csrfFor = (host: string) => issueCsrfToken({ host, secret: SECRET, now: NOW });
/** The token of a signed-in page, bound to the session cookie it was opened with (#551). */
const pageCsrf = (host: string, cookieHeader: string) => issueSessionCsrfToken({ host, secret: SECRET, now: NOW, cookieHeader });

/** Asks for a link, reads it out of the mailbox and opens it, each step a request over the socket. */
async function openMagicLink(email: Address): Promise<Wire> {
  const asked = await send("POST", `https://${HOST}/auth/magic-link`, {
    headers: { origin: `https://${HOST}` },
    form: { email, csrf_token: await csrfFor(HOST) },
  });
  expect(asked.location).toBe(`https://${HOST}/login?outcome=link_sent`);
  const mail = mailbox.at(-1);
  expect(mail?.to).toBe(email);
  return send("GET", mail?.link ?? "", { headers: { cookie: cookieOn(asked, LOGIN_STATE).pair } });
}

/** Which surface `/login` shows to a browser that holds this cookie. */
const loginSurface = (cookie: string): Promise<LoginView> =>
  buildLoginView({ request: new Request(`https://${HOST}/login`, { headers: { cookie } }), ports });

describe("GET /auth/callback over a socket", () => {
  it("an active member gets one host-only session cookie with every required attribute", async () => {
    const wire = await openMagicLink("owner1@company1.test");

    expect(wire.status).toBe(303);
    expect(wire.location).toBe(`https://${HOST}/`);
    expect(wire.cacheControl).toBe("no-store");

    const session = cookieOn(wire, SESSION);
    expect(session.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(session.attributes).toEqual(attributesWith(8 * 60 * 60));

    // The login state is spent on the same response, and nothing else is set.
    const state = cookieOn(wire, LOGIN_STATE);
    expect(state.value).toBe("");
    expect(state.attributes).toEqual(attributesWith(0));
    expect(wire.setCookies).toHaveLength(2);

    // The provider's tokens stay on the server (#37), and the cookie value is not the row key.
    expect(wire.text).not.toMatch(JWT_IN_TEXT);
    expect([...rows.keys()]).toHaveLength(1);
    expect(rows.has(session.value)).toBe(false);
    expect(await loginSurface(session.pair)).toEqual({ kind: "signed_in" });
  });

  it("left@company1.test (suspended) gets the no-access answer and no tenant data", async () => {
    const wire = await openMagicLink("left@company1.test");

    expect(wire.status).toBe(303);
    expect(wire.location).toBe(`https://${HOST}/login?outcome=not_a_member`);
    expect(wire.cacheControl).toBe("no-store");
    expect(wire.body).toBe("");

    const { userId } = PEOPLE["left@company1.test"];
    for (const hidden of [C1, MEMBERSHIP, userId, "left@company1.test", "suspended"]) expect(wire.text).not.toContain(hidden);
    expect(wire.text).not.toMatch(JWT_IN_TEXT);
    // A suspended member is never offered an invitation claim, which could reactivate them.
    expect(claims).toEqual([]);

    // The session proves only that a sign-in happened. It carries the same protection, and the login
    // page answers it with the no-access surface.
    const session = cookieOn(wire, SESSION);
    expect(session.attributes).toEqual(attributesWith(8 * 60 * 60));
    expect(await loginSurface(session.pair)).toEqual({ kind: "no_access", reason: "membership_not_active" });
  });
});

describe("POST /auth/sign-out over a socket", () => {
  it("expires the same cookie with matching attributes and revokes the stored session", async () => {
    const issued = cookieOn(await openMagicLink("owner1@company1.test"), SESSION);
    expect([...rows.values()].map((row) => row.revokedAt)).toEqual([null]);

    const wire = await send("POST", `https://${HOST}/auth/sign-out`, {
      headers: { origin: `https://${HOST}`, cookie: issued.pair },
      form: { csrf_token: (await pageCsrf(HOST, issued.pair)) ?? "" },
    });

    expect(wire.status).toBe(303);
    expect(wire.location).toBe(`https://${HOST}/login`);
    expect(wire.cacheControl).toBe("no-store");

    // A browser replaces a cookie only when name, host and path match, so apart from its lifetime the
    // expired one must equal the one the callback set.
    const cleared = cookieOn(wire, SESSION);
    const withoutLifetime = (attributes: string[]) => attributes.filter((attribute) => !attribute.startsWith("Max-Age="));
    expect(cleared.value).toBe("");
    expect(cleared.attributes).toEqual(attributesWith(0));
    expect(withoutLifetime(cleared.attributes)).toEqual(withoutLifetime(issued.attributes));

    expect([...rows.values()].map((row) => row.revokedAt)).toEqual([NOW]);
    // A copy of the cookie kept from before the sign-out no longer signs anybody in.
    expect((await loginSurface(issued.pair)).kind).toBe("sign_in");
  });

  const refused: [string, { origin?: string; csrf: (cookie: string) => Promise<string | null> }][] = [
    ["no Origin", { csrf: (cookie) => pageCsrf(HOST, cookie) }],
    ["a sibling tenant's Origin", { origin: `https://${OTHER_HOST}`, csrf: (cookie) => pageCsrf(HOST, cookie) }],
    ["an http Origin", { origin: `http://${HOST}`, csrf: (cookie) => pageCsrf(HOST, cookie) }],
    ["no CSRF token", { origin: `https://${HOST}`, csrf: async () => null }],
    ["a forged CSRF token", { origin: `https://${HOST}`, csrf: async () => "forged" }],
    ["a sibling tenant's CSRF token", { origin: `https://${HOST}`, csrf: (cookie) => pageCsrf(OTHER_HOST, cookie) }],
    ["a sign-in page's CSRF token", { origin: `https://${HOST}`, csrf: () => csrfFor(HOST) }],
    ["another session's CSRF token", { origin: `https://${HOST}`, csrf: () => pageCsrf(HOST, `${SESSION}=${"e".repeat(43)}`) }],
  ];

  it.each(refused)("with %s it is refused and changes nothing", async (_name, { origin, csrf }) => {
    const issued = cookieOn(await openMagicLink("owner1@company1.test"), SESSION);
    const before = structuredClone([...rows]);

    const token = await csrf(issued.pair);
    const wire = await send("POST", `https://${HOST}/auth/sign-out`, {
      headers: { cookie: issued.pair, ...(origin === undefined ? {} : { origin }) },
      form: token === null ? {} : { csrf_token: token },
    });

    expect(wire.status).toBe(403);
    expect(wire.setCookies).toEqual([]);
    expect([...rows]).toEqual(before);
    expect(await loginSurface(issued.pair)).toEqual({ kind: "signed_in" });
  });
});
