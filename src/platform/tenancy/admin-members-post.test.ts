import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { cookieName } from "@/platform/identity/cookie";
import { issueCsrfToken, issueSessionCsrfToken } from "@/platform/identity/csrf";
import { SESSION_COOKIE_BASE, issueSession } from "@/platform/identity/session";
import {
  createTokenCipher,
  type SessionStore,
  type StoredSession,
} from "@/platform/identity/session-store";

import { createAdminRpcClient, SAFE_ADMIN_RPC_MESSAGE, type AdminRpcFailureKind } from "./admin-rpc";
import { buildAdminCollectionsView, handleInviteMember, handleMembershipRoleAction, type AdminPorts } from "./admin-service";
import type { FetchImpl } from "./tenant-rpc";

// The guards and failure mapping of POST /admin/members/invite and /admin/members/role (T-202),
// on an authenticated request and through the real admin RPC client, so "no RPC" means nothing was
// dialled. Synthetic ids, keys and tokens only.

const HOST = "company1.terraoi.app";
const OTHER_HOST = "company2.terraoi.app";
const ORG = "00000000-0000-4000-8000-0000000000c1";
const OTHER_ORG = "00000000-0000-4000-8000-0000000000c2";
const USER = "00000000-0000-4000-8000-0000000000a1";
const TARGET = "00000000-0000-4000-8000-0000000000a2";
const ROLE = "00000000-0000-4000-8000-0000000000d1";
const NOW = 1_800_000_000;
const SECRET = "synthetic-signing-secret-0123456789abcdef";
const CIPHER = createTokenCipher({
  currentVersion: "v1",
  keys: { v1: "synthetic-keyring-v1-not-a-real-key-000000000000" },
});
/** Stands for the text a PostgREST error body carries; none of it may reach the reply. */
const DATABASE_TEXT = {
  message: 'duplicate key in relation "membership_roles" on db-internal-host',
  details: "Key (email)=(someone@company2.test) already exists.",
  hint: "check public.role_permissions",
};

function fakeJwt(subject: string): string {
  const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
  return `${b64('{"alg":"none"}')}.${b64(JSON.stringify({ sub: subject }))}.c2ln`;
}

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
  /** What PostgREST answers. The default is the empty success of a void RPC. */
  answer?: () => Response;
  postgrestBaseUrl?: string | undefined;
  /** Whether the provider accepted the invitation email. */
  emailSent?: boolean;
}

type Handler = typeof handleInviteMember;

async function harness(handler: Handler, options: Options = {}) {
  const host = options.host ?? HOST;
  const store = memoryStore();
  const issued = await issueSession({
    userId: USER,
    host,
    now: NOW,
    secureTransport: true,
    store,
    cipher: CIPHER,
    tokens: { accessToken: fakeJwt("access"), refreshToken: fakeJwt("refresh"), expiresAt: NOW + 3600 },
  });
  const calls: Array<{ rpc: string; body: unknown }> = [];
  const emails: Array<Parameters<AdminPorts["sendInvitationEmail"]>[0]> = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    calls.push({ rpc: url.slice(url.lastIndexOf("/") + 1), body: JSON.parse(String(init?.body)) });
    return options.answer?.() ?? new Response("", { status: 200 });
  };
  const ports: AdminPorts = {
    now: () => NOW,
    signingSecret: () => SECRET,
    sessionStore: () => store,
    tokenCipher: () => CIPHER,
    tokenRefresher: () => ({ refresh: async () => null }),
    findHost: async (name) => {
      if (name === HOST) return { organisationId: ORG, organisationStatus: "active" };
      if (name === OTHER_HOST) return { organisationId: OTHER_ORG, organisationStatus: "active" };
      return null;
    },
    findMembership: async () => ({
      membershipId: "00000000-0000-4000-8000-0000000000b1",
      status: "active",
      roles: ["tenant_admin"],
      permittedServiceKeys: [],
      permittedProjectIds: [],
    }),
    policyRevision: async () => 1,
    adminRpc: createAdminRpcClient({
      postgrestBaseUrl: "postgrestBaseUrl" in options ? options.postgrestBaseUrl : "https://db.example/rest/v1",
      publishableKey: "synthetic-publishable-key-not-a-real-key",
      fetchImpl,
    }),
    sendInvitationEmail: async (input) => {
      emails.push(input);
      return options.emailSent ?? true;
    },
  };
  const cookie = `${cookieName(SESSION_COOKIE_BASE, true)}=${issued.sessionId}`;
  const csrfToken = (await issueSessionCsrfToken({ host, secret: SECRET, now: NOW, cookieHeader: cookie })) as string;
  /** `undefined` removes a default header. A string body is sent as it is. */
  const post = (body: unknown, headers: Record<string, string | undefined> = {}, now = NOW) => {
    const merged = Object.entries({
      cookie,
      origin: `https://${host}`,
      "content-type": "application/json",
      ...headers,
    }).filter((entry): entry is [string, string] => entry[1] !== undefined);
    return handler({
      request: new Request(`https://${host}/admin/members`, {
        method: "POST",
        headers: merged,
        body: typeof body === "string" ? body : JSON.stringify(body),
      }),
      ports: { ...ports, now: () => now },
    });
  };
  /** The token the admin page itself puts in its forms. */
  const pageToken = async () => {
    const request = new Request(`https://${host}/admin/members`, { headers: { cookie } });
    const view = await buildAdminCollectionsView({ request, ports });
    if (view.kind !== "ready") throw new Error(`expected the page, got ${view.kind}`);
    return view.csrfToken;
  };
  return { post, cookie, csrfToken, pageToken, calls, emails };
}

const INVITE = { email: "new.person@company1.test", roleId: ROLE };
const INVITE_ARGS = { p_email: "new.person@company1.test", p_role_id: ROLE, p_token_hash: expect.stringMatching(/^[0-9a-f]{64}$/) };
const ROLE_ARGS = { p_user_id: TARGET, p_role_id: ROLE };

const ACTIONS = [
  {
    name: "invite",
    handler: handleInviteMember,
    body: INVITE,
    rpc: "invite_member_v1",
    args: INVITE_ARGS,
    reply: { ok: true, emailSent: true },
  },
  {
    name: "grant",
    handler: handleMembershipRoleAction,
    body: { action: "grant", userId: TARGET, roleId: ROLE },
    rpc: "grant_membership_role_v1",
    args: ROLE_ARGS,
    reply: { ok: true, action: "grant" },
  },
  {
    name: "revoke",
    handler: handleMembershipRoleAction,
    body: { action: "revoke", userId: TARGET, roleId: ROLE },
    rpc: "revoke_membership_role_v1",
    args: ROLE_ARGS,
    reply: { ok: true, action: "revoke" },
  },
] as const;

describe.each(ACTIONS)("admin members $name POST guards (T-202)", (action) => {
  it("dials its own RPC in the organisation of the resolved host", async () => {
    for (const [host, organisation] of [[HOST, ORG], [OTHER_HOST, OTHER_ORG]] as const) {
      const h = await harness(action.handler, { host });
      const response = await h.post({ ...action.body, csrfToken: h.csrfToken });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(action.reply);
      expect(h.calls).toEqual([
        { rpc: action.rpc, body: { ...action.args, p_organisation_id: organisation } },
      ]);
    }
  });

  it("refuses a body naming an organisation or any other extra key", async () => {
    const h = await harness(action.handler);
    for (const extra of ["organisationId", "organisation_id", "p_organisation_id", "status"]) {
      const response = await h.post({ ...action.body, csrfToken: h.csrfToken, [extra]: OTHER_ORG });
      expect(response.status, extra).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false, code: "invalid_request" });
    }
    expect(h.calls).toEqual([]);
  });

  it("refuses a missing or foreign Origin", async () => {
    const h = await harness(action.handler);
    for (const origin of [undefined, `https://${OTHER_HOST}`, `http://${HOST}`, "null"]) {
      const response = await h.post({ ...action.body, csrfToken: h.csrfToken }, { origin });
      expect(response.status, String(origin)).toBe(403);
      expect(await response.json()).toMatchObject({ code: "origin_mismatch" });
    }
    expect(h.calls).toEqual([]);
  });

  it("accepts the page's own token 31 minutes later (#551)", async () => {
    const h = await harness(action.handler);
    const response = await h.post({ ...action.body, csrfToken: await h.pageToken() }, {}, NOW + 31 * 60);
    expect(response.status).toBe(200);
    expect(h.calls).toHaveLength(1);
  });

  it("refuses a missing, forged, other-host, expired, other-session or sign-in page CSRF token", async () => {
    const h = await harness(action.handler);
    const missing = await h.post(action.body);
    expect(missing.status).toBe(400);
    const base = { host: HOST, secret: SECRET, now: NOW, cookieHeader: h.cookie };
    const otherHost = await issueSessionCsrfToken({ ...base, host: OTHER_HOST });
    const expired = await issueSessionCsrfToken({ ...base, now: NOW - 24 * 3600 });
    const otherSession = await issueSessionCsrfToken({ ...base, cookieHeader: `__Host-toi_session=${"e".repeat(43)}` });
    const signInPage = await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW });
    for (const csrfToken of ["forged", otherHost, expired, otherSession, signInPage]) {
      const response = await h.post({ ...action.body, csrfToken });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        code: "csrf_invalid",
        message: expect.stringMatching(/nothing was saved.*copy.*reload.*sign in/i),
      });
    }
    expect(h.calls).toEqual([]);
  });

  it("refuses a request without a session", async () => {
    const h = await harness(action.handler);
    const response = await h.post({ ...action.body, csrfToken: h.csrfToken }, { cookie: undefined });
    expect(response.status).toBe(401);
    expect(await response.json()).toMatchObject({ ok: false, code: "redirect" });
    expect(h.calls).toEqual([]);
  });

  it("refuses a non-JSON content type, an oversized body and a malformed body", async () => {
    const h = await harness(action.handler);
    const valid = { ...action.body, csrfToken: h.csrfToken };
    expect((await h.post(valid, { "content-type": "text/plain" })).status).toBe(415);
    // Valid JSON and valid fields, so only the size limit can answer 413.
    expect((await h.post(`${JSON.stringify(valid)}${" ".repeat(16 * 1024)}`)).status).toBe(413);
    for (const body of ["{not json", "", "null", "[]"]) {
      const response = await h.post(body);
      expect(response.status, body).toBe(400);
      expect(await response.json()).toMatchObject({ code: "invalid_request" });
    }
    expect(h.calls).toEqual([]);
  });

  it("refuses a malformed role id without an RPC", async () => {
    const h = await harness(action.handler);
    for (const roleId of ["admin", "", `${ROLE}x`, null]) {
      const response = await h.post({ ...action.body, roleId, csrfToken: h.csrfToken });
      expect(response.status, String(roleId)).toBe(400);
      expect(await response.json()).toMatchObject({ code: "invalid_request" });
    }
    expect(h.calls).toEqual([]);
  });
});

describe("admin members invite email validation (T-202)", () => {
  it("answers a malformed address with the validation copy and no RPC", async () => {
    const h = await harness(handleInviteMember);
    for (const email of ["not-an-address", "a@b", "two words@company1.test", "a@@company1.test"]) {
      const response = await h.post({ email, roleId: ROLE, csrfToken: h.csrfToken });
      expect(response.status, email).toBe(422);
      expect(await response.json()).toEqual({
        ok: false,
        code: "validation",
        message: SAFE_ADMIN_RPC_MESSAGE.validation,
      });
    }
    expect(h.calls).toEqual([]);
  });

  it("refuses an empty or over-long address at the body schema", async () => {
    const h = await harness(handleInviteMember);
    for (const email of ["", `${"a".repeat(250)}@company1.test`]) {
      const response = await h.post({ email, roleId: ROLE, csrfToken: h.csrfToken });
      expect(response.status).toBe(400);
    }
    expect(h.calls).toEqual([]);
  });

  it("refuses a role action other than grant or revoke", async () => {
    const h = await harness(handleMembershipRoleAction);
    const response = await h.post({ action: "delete", userId: TARGET, roleId: ROLE, csrfToken: h.csrfToken });
    expect(response.status).toBe(400);
    expect(h.calls).toEqual([]);
  });
});

describe("admin members invite: the token and the email (#558)", () => {
  const hashOf = (body: unknown) => (body as { p_token_hash: string }).p_token_hash;

  it("emails the token to the invited address and gives the database only its hash", async () => {
    const h = await harness(handleInviteMember);
    const response = await h.post({ ...INVITE, csrfToken: h.csrfToken });
    expect(h.emails).toHaveLength(1);
    const { token, to, context } = h.emails[0]!;
    expect(to).toBe(INVITE.email);
    expect(context).toMatchObject({ organisationId: ORG, host: HOST });
    expect(hashOf(h.calls[0]?.body)).toBe(createHash("sha256").update(token).digest("hex"));
    expect(JSON.stringify(h.calls)).not.toContain(token);
    // Nor does the admin's browser get it.
    expect(await response.text()).not.toContain(token);
  });

  it("a failed send keeps the invitation, and says only that the email was not sent", async () => {
    const h = await harness(handleInviteMember, { emailSent: false });
    const response = await h.post({ ...INVITE, csrfToken: h.csrfToken });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, emailSent: false });
    expect(h.calls.map((call) => call.rpc)).toEqual(["invite_member_v1"]);
  });

  it("inviting the same address again makes a new token", async () => {
    const h = await harness(handleInviteMember);
    await h.post({ ...INVITE, csrfToken: h.csrfToken });
    await h.post({ ...INVITE, csrfToken: h.csrfToken });
    expect(h.emails[0]?.token).not.toBe(h.emails[1]?.token);
    expect(hashOf(h.calls[0]?.body)).not.toBe(hashOf(h.calls[1]?.body));
  });

  it("sends no email for an invitation the database refused", async () => {
    const h = await harness(handleInviteMember, { answer: refusal("42501", 403) });
    expect((await h.post({ ...INVITE, csrfToken: h.csrfToken })).status).toBe(403);
    expect(h.emails).toEqual([]);
  });
});

const refusal = (code: string | undefined, status: number) => () =>
  new Response(JSON.stringify({ code, ...DATABASE_TEXT }), { status });

type Refusal = [string | undefined, number, number, AdminRpcFailureKind];

const COMMON_REFUSALS: Refusal[] = [
  ["42501", 403, 403, "tenancy"],
  ["28000", 403, 403, "tenancy"],
  ["23503", 409, 409, "constraint"],
  ["23505", 409, 409, "constraint"],
  [undefined, 400, 409, "rejected"],
  [undefined, 500, 503, "backend_failure"],
];
// 23514 means "last admin" only from the revoke RPC; anywhere else it is a refused value. 22023 is
// left unpinned for invite, whose SQL raises it for the arguments and not for a member target.
const REFUSALS: Record<(typeof ACTIONS)[number]["name"], Refusal[]> = {
  invite: [...COMMON_REFUSALS, ["23514", 400, 422, "validation"]],
  grant: [...COMMON_REFUSALS, ["23514", 400, 422, "validation"], ["22023", 400, 409, "target_inactive"]],
  revoke: [...COMMON_REFUSALS, ["23514", 400, 409, "last_admin"], ["22023", 400, 409, "target_inactive"]],
};

describe.each(ACTIONS)("admin members $name POST database refusals (T-202)", (action) => {
  it.each(REFUSALS[action.name])(
    "answers SQLSTATE %s (HTTP %i) with %i %s and fixed copy only",
    async (sqlstate, upstream, status, kind) => {
      const h = await harness(action.handler, { answer: refusal(sqlstate, upstream) });
      const response = await h.post({ ...action.body, csrfToken: h.csrfToken });
      expect(response.status).toBe(status);
      // The exact body: nothing the database said can be in it.
      expect(await response.json()).toEqual({ ok: false, code: kind, message: SAFE_ADMIN_RPC_MESSAGE[kind] });
      expect(h.calls).toHaveLength(1);
    },
  );

  it("answers 503 for an unreachable or unconfigured database without repeating the error", async () => {
    const unreachable = await harness(action.handler, {
      answer: () => {
        throw new Error(DATABASE_TEXT.message);
      },
    });
    const unconfigured = await harness(action.handler, { postgrestBaseUrl: undefined });
    for (const [h, code] of [[unreachable, "backend_failure"], [unconfigured, "not_configured"]] as const) {
      const response = await h.post({ ...action.body, csrfToken: h.csrfToken });
      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({ ok: false, code, message: SAFE_ADMIN_RPC_MESSAGE[code] });
    }
    expect(unconfigured.calls).toEqual([]);
  });
});
