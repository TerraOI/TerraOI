import { describe, expect, it, vi } from "vitest";

import { cookieName } from "@/platform/identity/cookie";
import { SESSION_COOKIE_BASE, issueSession } from "@/platform/identity/session";
import {
  createTokenCipher,
  type SessionStore,
  type StoredSession,
} from "@/platform/identity/session-store";

import { SAFE_ADMIN_RPC_MESSAGE, type AdminRpcClient, type AdminRpcFailureKind } from "./admin-rpc";
import { buildAdminMembersView, INVITATIONS_UNAVAILABLE_MESSAGE, type AdminPorts } from "./admin-service";

// The members page reads invitations with the signed-in admin's own token, only once the session and
// membership resolve, and never turns a failed read into "no invitations" (#179 ruling). Synthetic
// ids, keys and tokens only.

const HOST = "company1.terraoi.app";
const ORG = "00000000-0000-4000-8000-0000000000c1";
const USER = "00000000-0000-4000-8000-0000000000a1";
const NOW = 1_800_000_000;
const CIPHER = createTokenCipher({
  currentVersion: "v1",
  keys: { v1: "synthetic-keyring-v1-not-a-real-key-000000000000" },
});

type ListInvitations = AdminRpcClient["listInvitations"];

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

async function viewWith(
  listInvitations: ListInvitations,
  options: { signedIn?: boolean; member?: boolean; now?: number; refresh?: () => Promise<"refused" | null> } = {},
) {
  const store = memoryStore();
  const issued = await issueSession({
    userId: USER,
    host: HOST,
    now: NOW,
    secureTransport: true,
    store,
    cipher: CIPHER,
    tokens: {
      accessToken: fakeJwt("access"),
      refreshToken: fakeJwt("refresh"),
      expiresAt: NOW + 3600,
    },
  });
  const ports: AdminPorts = {
    now: () => options.now ?? NOW,
    signingSecret: () => "synthetic-signing-secret-0123456789abcdef",
    sessionStore: () => store,
    tokenCipher: () => CIPHER,
    tokenRefresher: () => ({ refresh: options.refresh ?? (async () => null) }),
    findHost: async (host) =>
      host === HOST ? { organisationId: ORG, organisationStatus: "active" } : null,
    findMembership: async () =>
      options.member === false
        ? null
        : {
            membershipId: "00000000-0000-4000-8000-0000000000b1",
            status: "active",
            roles: ["tenant_admin"],
            permittedServiceKeys: [],
            permittedProjectIds: [],
          },
    sendInvitationEmail: async () => false,
    policyRevision: async () => 1,
    adminRpc: { listInvitations } as unknown as AdminRpcClient,
  };
  const cookie = `${cookieName(SESSION_COOKIE_BASE, true)}=${issued.sessionId}`;
  return buildAdminMembersView({
    request: new Request(
      `https://${HOST}/admin/members`,
      options.signedIn === false ? undefined : { headers: { cookie } },
    ),
    ports,
  });
}

function invitation(id: string, expiresAtSeconds: number) {
  return {
    id,
    email: `${id}@company1.test`,
    roleId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    createdAt: new Date((NOW - 3600) * 1000).toISOString(),
    expiresAt: new Date(expiresAtSeconds * 1000).toISOString(),
  };
}

// #641 rule 5: the access token expired a second ago and the refresh did not produce a new one.
describe("buildAdminMembersView with an expired access token (#641)", () => {
  it("a refused refresh sends the visitor to sign in, and reads nothing", async () => {
    const list = vi.fn<ListInvitations>(async () => ({ ok: true, invitations: [] }));
    const view = await viewWith(list, { now: NOW + 3601, refresh: async () => "refused" });
    expect(view).toEqual({ kind: "redirect", location: "/login" });
    expect(list).not.toHaveBeenCalled();
  });

  it("a failed refresh is unavailable, not a redirect to sign in", async () => {
    const list = vi.fn<ListInvitations>(async () => ({ ok: true, invitations: [] }));
    const view = await viewWith(list, { now: NOW + 3601, refresh: async () => null });
    expect(view.kind).toBe("unavailable");
    expect(list).not.toHaveBeenCalled();
  });
});

describe("buildAdminMembersView invitations (T-202, #179 ruling)", () => {
  it("lists for the host's organisation as the signed-in user and marks passed expiries", async () => {
    const rows = [invitation("later", NOW + 1), invitation("now", NOW), invitation("past", NOW - 1)];
    const list = vi.fn<ListInvitations>(async () => ({ ok: true, invitations: rows }));
    const view = await viewWith(list);

    expect(view).toMatchObject({
      kind: "ready",
      invitations: {
        kind: "listed",
        items: [
          { ...rows[0], expired: false },
          { ...rows[1], expired: true },
          { ...rows[2], expired: true },
        ],
      },
    });
    expect(list).toHaveBeenCalledTimes(1);
    expect(list.mock.calls[0]?.[0].context.organisationId).toBe(ORG);
    expect(list.mock.calls[0]?.[0].accessToken).toBe(fakeJwt("access"));
  });

  it("a refused caller keeps the page and gets the admin refusal copy, not an empty list", async () => {
    const view = await viewWith(async () => ({
      ok: false,
      kind: "tenancy",
      message: SAFE_ADMIN_RPC_MESSAGE.tenancy,
    }));
    expect(view).toMatchObject({
      kind: "ready",
      invitations: { kind: "no_access", message: SAFE_ADMIN_RPC_MESSAGE.tenancy },
    });
  });

  it.each<AdminRpcFailureKind>(["backend_failure", "not_configured", "rejected", "target_inactive"])(
    "a %s read is 'could not load', never an empty list",
    async (kind) => {
      const view = await viewWith(async () => ({ ok: false, kind, message: SAFE_ADMIN_RPC_MESSAGE[kind] }));
      expect(view).toMatchObject({
        kind: "ready",
        invitations: { kind: "unavailable", message: INVITATIONS_UNAVAILABLE_MESSAGE },
      });
    },
  );

  it("reads nothing for a signed-out visitor or a non-member", async () => {
    const list = vi.fn<ListInvitations>();
    expect((await viewWith(list, { signedIn: false })).kind).toBe("redirect");
    expect((await viewWith(list, { member: false })).kind).toBe("no_access");
    expect(list).not.toHaveBeenCalled();
  });
});
