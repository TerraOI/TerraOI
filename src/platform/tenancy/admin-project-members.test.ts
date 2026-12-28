import { describe, expect, it, vi } from "vitest";

import type { TenantContext } from "@/contracts/tenant-context";
import { cookieName } from "@/platform/identity/cookie";
import { issueSessionCsrfToken } from "@/platform/identity/csrf";
import { SESSION_COOKIE_BASE, issueSession } from "@/platform/identity/session";
import { createTokenCipher, type SessionStore, type StoredSession } from "@/platform/identity/session-store";

import { createAdminRpcClient, SAFE_ADMIN_RPC_MESSAGE, type AdminRpcClient, type AdminRpcFailure } from "./admin-rpc";
import {
  buildAdminProjectView,
  buildAdminProjectsView,
  handleProjectMemberAction,
  PROJECT_MEMBER_REFUSED_MESSAGE,
  PROJECT_NOT_FOUND_MESSAGE,
  PROJECTS_UNAVAILABLE_MESSAGE,
  type AdminPorts,
} from "./admin-service";

// T-202, #559: the project members page. Synthetic ids, people, keys and tokens only.

const HOST = "company1.terraoi.app";
const ORG = "00000000-0000-4000-8000-0000000000c1";
const USER = "00000000-0000-4000-8000-0000000000a1";
const FIELD = "00000000-0000-4000-8000-0000000000a2";
const LEFT = "00000000-0000-4000-8000-0000000000a3";
const SITE_D = "41860000-0000-4000-8000-000000000002";
const NOW = 1_800_000_000;
const SECRET = "synthetic-signing-secret-0123456789abcdef";
const CIPHER = createTokenCipher({
  currentVersion: "v1",
  keys: { v1: "synthetic-keyring-v1-not-a-real-key-000000000000" },
});
const PROJECT = { id: SITE_D, key: "site-d", name: "Site D new", visibility: "project" as const };
const MEMBER = {
  userId: LEFT,
  displayName: null,
  email: "left@company1.test",
  status: "suspended" as const,
};
const ME = { userId: USER, displayName: "Company1 Owner", email: "owner1@company1.test" };
const OTHER = { userId: FIELD, displayName: "Company1 Field", email: "field2@company1.test" };
const failure = (kind: AdminRpcFailure["kind"]): AdminRpcFailure => ({
  ok: false,
  kind,
  message: SAFE_ADMIN_RPC_MESSAGE[kind],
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
    async revoke() {},
    async replaceTokens() {
      return false;
    },
  };
}

const jwt = (subject: string) =>
  `${Buffer.from('{"alg":"none"}').toString("base64url")}.${Buffer.from(JSON.stringify({ sub: subject })).toString("base64url")}.c2ln`;

async function harness(overrides: Partial<AdminRpcClient> = {}) {
  const store = memoryStore();
  const issued = await issueSession({
    userId: USER,
    host: HOST,
    now: NOW,
    secureTransport: true,
    store,
    cipher: CIPHER,
    tokens: { accessToken: jwt("access"), refreshToken: jwt("refresh"), expiresAt: NOW + 3600 },
  });
  const rpc = {
    listProjects: vi.fn(async () => ({ ok: true as const, projects: [PROJECT] })),
    listProjectMembers: vi.fn(async () => ({ ok: true as const, members: [MEMBER] })),
    listActiveMembers: vi.fn(async () => ({ ok: true as const, people: [OTHER, ME] })),
    addProjectMember: vi.fn(async () => ({ ok: true as const })),
    removeProjectMember: vi.fn(async () => ({ ok: true as const })),
    ...overrides,
  };
  const ports: AdminPorts = {
    now: () => NOW,
    signingSecret: () => SECRET,
    sessionStore: () => store,
    tokenCipher: () => CIPHER,
    tokenRefresher: () => ({ refresh: async () => null }),
    findHost: async (host) => (host === HOST ? { organisationId: ORG, organisationStatus: "active" } : null),
    findMembership: async () => ({
      membershipId: "00000000-0000-4000-8000-0000000000b1",
      status: "active",
      roles: ["tenant_admin"],
      permittedServiceKeys: [],
      permittedProjectIds: [],
    }),
    sendInvitationEmail: async () => false,
    policyRevision: async () => 1,
    adminRpc: rpc as unknown as AdminRpcClient,
  };
  const cookie = `${cookieName(SESSION_COOKIE_BASE, true)}=${issued.sessionId}`;
  const csrfToken = (await issueSessionCsrfToken({ host: HOST, secret: SECRET, now: NOW, cookieHeader: cookie })) as string;
  const page = (signedIn = true) =>
    new Request(`https://${HOST}/admin/projects`, signedIn ? { headers: { cookie } } : undefined);
  const post = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    handleProjectMemberAction({
      ports,
      request: new Request(`https://${HOST}/admin/projects/members`, {
        method: "POST",
        headers: { cookie, origin: `https://${HOST}`, "content-type": "application/json", ...headers },
        body: JSON.stringify({ csrfToken, action: "add", projectId: SITE_D, userId: FIELD, ...body }),
      }),
    });
  return { rpc, ports, page, post };
}

describe("buildAdminProjectsView (#559)", () => {
  it("lists the projects of the host's organisation as the signed-in admin", async () => {
    const { rpc, ports, page } = await harness();
    const view = await buildAdminProjectsView({ request: page(), ports });
    expect(view).toMatchObject({ kind: "ready", projects: { kind: "listed", items: [PROJECT] } });
    expect(rpc.listProjects).toHaveBeenCalledWith({
      context: expect.objectContaining({ organisationId: ORG }),
      accessToken: jwt("access"),
    });
  });

  it("a failed or refused read is never an empty list", async () => {
    const refused = await harness({ listProjects: async () => failure("tenancy") });
    expect(await buildAdminProjectsView({ request: refused.page(), ports: refused.ports })).toMatchObject({
      kind: "ready",
      projects: { kind: "no_access", message: SAFE_ADMIN_RPC_MESSAGE.tenancy },
    });
    const failed = await harness({ listProjects: async () => failure("backend_failure") });
    expect(await buildAdminProjectsView({ request: failed.page(), ports: failed.ports })).toMatchObject({
      kind: "ready",
      projects: { kind: "unavailable", message: PROJECTS_UNAVAILABLE_MESSAGE },
    });
  });
});

describe("buildAdminProjectView (#559)", () => {
  it("shows the members, and offers the active people who are not in the project yet", async () => {
    const { ports, page } = await harness({
      listProjectMembers: async () => ({ ok: true, members: [MEMBER, { ...OTHER, status: "active" }] }),
    });
    expect(await buildAdminProjectView({ request: page(), ports, projectId: SITE_D })).toMatchObject({
      kind: "ready",
      project: PROJECT,
      members: [MEMBER, { ...OTHER, status: "active" }],
      candidates: [ME],
      userId: USER,
    });
  });

  it("a project that is not listed, or an id that is not one, is not found", async () => {
    const { rpc, ports, page } = await harness();
    const notFound = { kind: "not_found", message: PROJECT_NOT_FOUND_MESSAGE };
    expect(await buildAdminProjectView({ request: page(), ports, projectId: ORG })).toEqual(notFound);
    vi.mocked(rpc.listProjects).mockClear();
    expect(await buildAdminProjectView({ request: page(), ports, projectId: "../members" })).toEqual(notFound);
    expect(rpc.listProjects).not.toHaveBeenCalled();
  });

  it("one failed read makes the page unavailable, and a refused one says so", async () => {
    for (const read of ["listProjects", "listProjectMembers", "listActiveMembers"] as const) {
      const failed = await harness({ [read]: async () => failure("backend_failure") });
      expect(await buildAdminProjectView({ request: failed.page(), ports: failed.ports, projectId: SITE_D })).toEqual({
        kind: "unavailable",
        message: PROJECTS_UNAVAILABLE_MESSAGE,
      });
    }
    const refused = await harness({ listProjects: async () => failure("tenancy") });
    expect(await buildAdminProjectView({ request: refused.page(), ports: refused.ports, projectId: SITE_D })).toEqual({
      kind: "no_access",
      message: SAFE_ADMIN_RPC_MESSAGE.tenancy,
    });
  });

  it("reads nothing for a signed-out visitor", async () => {
    const { rpc, ports, page } = await harness();
    expect(await buildAdminProjectView({ request: page(false), ports, projectId: SITE_D })).toEqual({
      kind: "redirect",
      location: "/login",
    });
    expect(rpc.listProjects).not.toHaveBeenCalled();
    expect(rpc.listActiveMembers).not.toHaveBeenCalled();
  });
});

describe("POST /admin/projects/members (#559)", () => {
  it.each([
    ["add", "addProjectMember", "removeProjectMember"],
    ["remove", "removeProjectMember", "addProjectMember"],
  ] as const)("%s calls %s for the host's organisation", async (action, called, other) => {
    const { rpc, post } = await harness();
    const response = await post({ action });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, action });
    expect(rpc[called]).toHaveBeenCalledWith({
      context: expect.objectContaining({ organisationId: ORG }),
      accessToken: jwt("access"),
      projectId: SITE_D,
      userId: FIELD,
    });
    expect(rpc[other]).not.toHaveBeenCalled();
  });

  it("refuses an organisation in the body, an id that is not one, a foreign Origin and a bad token", async () => {
    const { rpc, post } = await harness();
    expect((await post({ organisationId: ORG })).status).toBe(400);
    expect((await post({ userId: "field2@company1.test" })).status).toBe(400);
    expect((await post({ action: "promote" })).status).toBe(400);
    expect((await post({}, { origin: "https://evil.example" })).status).toBe(403);
    expect((await post({ csrfToken: "forged" })).status).toBe(403);
    expect(rpc.addProjectMember).not.toHaveBeenCalled();
  });

  it("explains a refused change, which can also mean that the person left", async () => {
    const { post } = await harness({ addProjectMember: async () => failure("tenancy") });
    const response = await post({});
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ ok: false, code: "tenancy", message: PROJECT_MEMBER_REFUSED_MESSAGE });
    const down = await harness({ addProjectMember: async () => failure("backend_failure") });
    expect((await down.post({})).status).toBe(503);
  });
});

describe("the three reads on the wire (#559)", () => {
  const CTX = { organisationId: ORG } as TenantContext;
  function via(rows: unknown) {
    const calls: Array<{ url: string; body: unknown }> = [];
    const client = createAdminRpcClient({
      postgrestBaseUrl: "https://db.example/rest/v1",
      publishableKey: "sb_publishable_synthetic",
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), body: JSON.parse(String(init?.body)) });
        return Response.json(rows);
      },
    });
    return { client, calls };
  }
  const auth = { context: CTX, accessToken: jwt("access") };
  const person = { user_id: FIELD, display_name: "Company1 Field", email: "field2@company1.test" };

  it("maps the rows and sends only the context's organisation and the project", async () => {
    const projects = via([PROJECT]);
    expect(await projects.client.listProjects(auth)).toEqual({ ok: true, projects: [PROJECT] });
    const members = via([{ ...person, membership_status: "removed", added_at: "2026-12-26T10:00:00.123456+00:00" }]);
    expect(await members.client.listProjectMembers({ ...auth, projectId: SITE_D })).toEqual({
      ok: true,
      members: [{ ...OTHER, status: "removed" }],
    });
    const people = via([{ ...person, display_name: null }]);
    expect(await people.client.listActiveMembers(auth)).toEqual({
      ok: true,
      people: [{ ...OTHER, displayName: null }],
    });
    expect([...projects.calls, ...members.calls, ...people.calls]).toEqual([
      { url: "https://db.example/rest/v1/rpc/list_admin_projects_v1", body: { p_organisation_id: ORG } },
      { url: "https://db.example/rest/v1/rpc/list_project_members_v1", body: { p_organisation_id: ORG, p_project_id: SITE_D } },
      { url: "https://db.example/rest/v1/rpc/list_active_members_v1", body: { p_organisation_id: ORG } },
    ]);
  });

  it("an unexpected body is a failure, never an empty or shortened list", async () => {
    const down = failure("backend_failure");
    expect(await via([{ ...PROJECT, visibility: "public" }]).client.listProjects(auth)).toEqual(down);
    expect(await via(null).client.listActiveMembers(auth)).toEqual(down);
    expect(
      await via([person, { ...person, membership_status: "active", added_at: "x" }]).client.listProjectMembers({ ...auth, projectId: SITE_D }),
    ).toEqual(down);
  });
});
