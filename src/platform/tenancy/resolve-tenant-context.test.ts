import { afterEach, describe, expect, it, vi } from "vitest";

import { SAFE_FAILURE_MESSAGE, resolveTenantContext, type TenancyStore } from "./resolve-tenant-context";

// Restores NODE_ENV after the development-host case.
afterEach(() => {
  vi.unstubAllEnvs();
});

const C1 = "11111111-1111-4111-8111-111111111111";
const C2 = "22222222-2222-4222-8222-222222222222";
const USER = "00000000-0000-4000-8000-0000000000a1";
const MEMBERSHIP = "55555555-5555-4555-8555-555555555555";

function fakeStore(overrides: Partial<TenancyStore> = {}): TenancyStore {
  return {
    findHost: async (host) =>
      host === "company1.terraoi.app"
        ? { organisationId: C1, organisationStatus: "active" }
        : host === "dead.terraoi.app"
          ? { organisationId: C2, organisationStatus: "suspended" }
          : null,
    findMembership: async (organisationId, userId) =>
      organisationId === C1 && userId === USER
        ? {
            membershipId: MEMBERSHIP,
            status: "active",
            roles: ["member"],
            permittedServiceKeys: [],
            permittedProjectIds: [],
          }
        : null,
    policyRevision: async () => 4,
    ...overrides,
  };
}

const requestFor = (host: string) => ({
  url: `https://${host}/chat`,
  headers: new Headers({ host, "cf-connecting-ip": "203.0.113.7" }),
});

describe("resolveTenantContext (plan §4.1 step 4, F01+F02)", () => {
  it("builds a frozen context for an active member of an active tenant", async () => {
    const result = await resolveTenantContext({
      request: requestFor("company1.terraoi.app"),
      userId: USER,
      store: fakeStore(),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context.organisationId).toBe(C1);
    expect(result.context.host).toBe("company1.terraoi.app");
    expect(result.context.policyRevision).toBe(4);
    expect(Object.isFrozen(result.context)).toBe(true);
  });

  it("refuses every host that is not in the registry, with the same generic reason", async () => {
    for (const host of ["company3.terraoi.app", "company1.terraoi.app.evil.test", "my-app.workers.dev", "127.0.0.1"]) {
      const result = await resolveTenantContext({ request: requestFor(host), userId: USER, store: fakeStore() });
      expect(result.ok).toBe(false);
      if (result.ok) continue;
      expect(["unknown_host", "too_many_labels", "preview_alias", "ip_literal"]).toContain(result.reason);
      expect(SAFE_FAILURE_MESSAGE[result.reason]).not.toContain("terraoi.app");
    }
  });

  it("gives platform and admin hosts no tenant context (the public site is not a default tenant)", async () => {
    for (const host of ["terraoi.app", "www.terraoi.app", "admin.terraoi.app"]) {
      const result = await resolveTenantContext({ request: requestFor(host), userId: USER, store: fakeStore() });
      expect(result).toEqual({ ok: false, reason: "reserved_host" });
    }
  });

  it("a suspended tenant produces nothing even for a member who was valid yesterday", async () => {
    const result = await resolveTenantContext({
      request: requestFor("dead.terraoi.app"),
      userId: USER,
      store: fakeStore({ findMembership: async () => ({ membershipId: MEMBERSHIP, status: "active", roles: [], permittedServiceKeys: [], permittedProjectIds: [] }) }),
    });
    expect(result).toEqual({ ok: false, reason: "tenant_not_live" });
  });

  it("identity without membership grants nothing, and a removed membership grants nothing", async () => {
    const stranger = await resolveTenantContext({
      request: requestFor("company1.terraoi.app"),
      userId: "00000000-0000-4000-8000-0000000000b1",
      store: fakeStore(),
    });
    expect(stranger).toEqual({ ok: false, reason: "not_a_member" });

    const removed = await resolveTenantContext({
      request: requestFor("company1.terraoi.app"),
      userId: USER,
      store: fakeStore({
        findMembership: async () => ({ membershipId: MEMBERSHIP, status: "suspended", roles: [], permittedServiceKeys: [], permittedProjectIds: [] }),
      }),
    });
    expect(removed).toEqual({ ok: false, reason: "membership_not_active" });
  });

  it("an unauthenticated request on a tenant host is a session failure, not a tenant failure", async () => {
    const result = await resolveTenantContext({ request: requestFor("company1.terraoi.app"), userId: null, store: fakeStore() });
    expect(result).toEqual({ ok: false, reason: "no_session" });
  });

  // #18 B1: plan §4.1 orders the checks as registry lookup (step 2) → generic failure for
  // unknown/suspended hosts (step 3) → session and membership (step 4). A signed-out visitor must
  // never be invited to sign in on an address that belongs to no live workspace: that page also
  // needs the host record for branding, so the host check has to come first.
  it("an unknown host with no session is an unknown host, not a sign-in prompt (§4.1 steps 2–4)", async () => {
    const signedOut = await resolveTenantContext({ request: requestFor("nosuch.terraoi.app"), userId: null, store: fakeStore() });
    expect(signedOut).toEqual({ ok: false, reason: "unknown_host" });
    // Identical to what a signed-in visitor gets: the answer never hints that signing in would help,
    // and the message stays the generic one (§4.1 step 3).
    const signedIn = await resolveTenantContext({ request: requestFor("nosuch.terraoi.app"), userId: USER, store: fakeStore() });
    expect(signedIn).toEqual(signedOut);
    expect(SAFE_FAILURE_MESSAGE.unknown_host).toBe("This address is not recognized.");
  });

  it("a suspended tenant with no session is tenant_not_live, not a sign-in prompt", async () => {
    const result = await resolveTenantContext({ request: requestFor("dead.terraoi.app"), userId: null, store: fakeStore() });
    expect(result).toEqual({ ok: false, reason: "tenant_not_live" });
  });

  it("nothing looks a user up before the host is known to name a live tenant", async () => {
    let membershipLookups = 0;
    let hostLookups = 0;
    const store = fakeStore({
      findHost: async (host) => {
        hostLookups += 1;
        return host === "dead.terraoi.app" ? { organisationId: C2, organisationStatus: "suspended" } : null;
      },
      findMembership: async () => {
        membershipLookups += 1;
        return null;
      },
    });
    for (const host of ["dead.terraoi.app", "nosuch.terraoi.app"]) {
      const result = await resolveTenantContext({ request: requestFor(host), userId: null, store });
      expect(result.ok).toBe(false);
    }
    expect(hostLookups).toBe(2);
    expect(membershipLookups).toBe(0);
  });

  it("a spoofed tenant header or query value never reaches the context (AGENTS.md §4.1)", async () => {
    const headers = new Headers({
      host: "company1.terraoi.app",
      "cf-connecting-ip": "203.0.113.7",
      "x-organisation-id": C2,
      "x-tenant": "company2",
    });
    const result = await resolveTenantContext({
      request: { url: "https://company1.terraoi.app/chat", headers },
      userId: USER,
      store: fakeStore(),
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context.organisationId).toBe(C1);
  });

  it("F02: a request replayed onto another tenant's host follows the URL, not the headers", async () => {
    const store = fakeStore({
      findHost: async (host) =>
        host === "company2.terraoi.app"
          ? { organisationId: C2, organisationStatus: "active" }
          : null,
      findMembership: async (organisationId, userId) =>
        organisationId === C2 && userId === USER
          ? {
              membershipId: MEMBERSHIP,
              status: "active",
              roles: ["member"],
              permittedServiceKeys: [],
              permittedProjectIds: [],
            }
          : null,
    });
    // A browser on company1's origin claims company1 in every header it controls. The route it hit
    // is company2's, so company1 must never be resolved from this request.
    const result = await resolveTenantContext({
      request: {
        url: "https://company2.terraoi.app/api/chat",
        headers: new Headers({
          host: "company1.terraoi.app",
          "x-forwarded-host": "company1.terraoi.app",
          "cf-connecting-ip": "203.0.113.7",
          referer: "https://company1.terraoi.app/chat",
          origin: "https://company1.terraoi.app",
          "x-organisation-id": C1,
        }),
      },
      userId: USER,
      store,
    });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context.organisationId).toBe(C2);
    expect(result.context.host).toBe("company2.terraoi.app");
  });

  it("the development host is honored only in a development runtime, when the adapter names it (plan §4.1 step 1)", async () => {
    const local = { url: "http://localhost:3000/chat" };
    const withoutOverride = await resolveTenantContext({ request: local, userId: USER, store: fakeStore() });
    // An explicit port is refused by the adapter, so `next dev` has to name the tenant it simulates.
    expect(withoutOverride).toEqual({ ok: false, reason: "missing_host" });

    vi.stubEnv("NODE_ENV", "development");
    const withOverride = await resolveTenantContext({
      request: local,
      hostOptions: { developmentHost: "company1.terraoi.app" },
      userId: USER,
      store: fakeStore(),
    });
    expect(withOverride.ok).toBe(true);
    if (!withOverride.ok) return;
    expect(withOverride.context.organisationId).toBe(C1);
  });

  // #18 N1: environment-bound. A `developmentHost` that reaches a non-development runtime is
  // ignored, so copied wiring cannot turn any request into a caller-chosen tenant.
  it("ignores a development host outside a development runtime, whatever the adapter passes", async () => {
    for (const env of ["production", "test"]) {
      vi.stubEnv("NODE_ENV", env);
      const result = await resolveTenantContext({
        request: { url: "http://localhost:3000/chat" },
        hostOptions: { developmentHost: "company1.terraoi.app" },
        userId: USER,
        store: fakeStore(),
      });
      expect(result).toEqual({ ok: false, reason: "missing_host" });

      // A real routed request is unaffected by the stray override.
      const routed = await resolveTenantContext({
        request: requestFor("company2.terraoi.app"),
        hostOptions: { developmentHost: "company1.terraoi.app" },
        userId: USER,
        store: fakeStore({
          findHost: async (host) =>
            host === "company2.terraoi.app" ? { organisationId: C2, organisationStatus: "active" } : null,
          findMembership: async (organisationId, userId) =>
            organisationId === C2 && userId === USER
              ? {
                  membershipId: MEMBERSHIP,
                  status: "active",
                  roles: ["member"],
                  permittedServiceKeys: [],
                  permittedProjectIds: [],
                }
              : null,
        }),
      });
      expect(routed.ok).toBe(true);
      if (routed.ok) expect(routed.context.organisationId).toBe(C2);
    }
  });

  it("concurrent requests for different tenants resolve independently (no process-global scope)", async () => {
    const store: TenancyStore = {
      findHost: async (host) =>
        host === "company1.terraoi.app"
          ? { organisationId: C1, organisationStatus: "active" }
          : { organisationId: C2, organisationStatus: "active" },
      findMembership: async () => ({
        membershipId: MEMBERSHIP,
        status: "active",
        roles: ["member"],
        permittedServiceKeys: [],
        permittedProjectIds: [],
      }),
      policyRevision: async (organisationId) => (organisationId === C1 ? 1 : 2),
    };
    const [a, b] = await Promise.all([
      resolveTenantContext({ request: requestFor("company1.terraoi.app"), userId: USER, store }),
      resolveTenantContext({ request: requestFor("company2.terraoi.app"), userId: USER, store }),
    ]);
    expect(a.ok && b.ok).toBe(true);
    if (!a.ok || !b.ok) return;
    expect(a.context.organisationId).toBe(C1);
    expect(b.context.organisationId).toBe(C2);
    expect(a.context.policyRevision).toBe(1);
    expect(b.context.policyRevision).toBe(2);
  });

  it("a store that throws fails closed with a safe reason, never a half-built context", async () => {
    const result = await resolveTenantContext({
      request: requestFor("company1.terraoi.app"),
      userId: USER,
      store: fakeStore({ findMembership: async () => { throw new Error("database down"); } }),
    });
    expect(result).toEqual({ ok: false, reason: "backend_failure" });
    expect(SAFE_FAILURE_MESSAGE.backend_failure).not.toContain("database");
  });
});

describe("D-4: the access lists and the revision come from one scoped read (FAQ-0022)", () => {
  const SITE_A = "41000000-0000-4000-8000-000000000001";
  const access = { permittedServiceKeys: ["uav-compliance"], permittedProjectIds: [SITE_A], policyRevision: 9 };

  it("fills permittedServiceKeys and permittedProjectIds from currentAccess and stamps its revision", async () => {
    const calls: string[] = [];
    const base = fakeStore();
    const store: TenancyStore = {
      ...base,
      findMembership: async (organisationId, userId) => {
        calls.push("membership");
        return base.findMembership(organisationId, userId);
      },
      policyRevision: async () => {
        calls.push("policyRevision");
        return 4;
      },
      currentAccess: async (organisationId) => {
        calls.push(`access:${organisationId}`);
        return access;
      },
    };

    const result = await resolveTenantContext({ request: requestFor("company1.terraoi.app"), userId: USER, store });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context.permittedServiceKeys).toEqual(["uav-compliance"]);
    expect(result.context.permittedProjectIds).toEqual([SITE_A]);
    // The revision is the one read with the lists, not a second read that could straddle a revocation.
    expect(result.context.policyRevision).toBe(9);
    expect(calls).toEqual(["membership", `access:${C1}`]);
    // Roles stay as the membership read gives them; role narrowing is owed (FAQ-0022).
    expect(result.context.roles).toEqual(["member"]);
  });

  it("never reads access before the membership is known to be active", async () => {
    for (const membership of [null, { status: "suspended" as const }, { status: "invited" as const }]) {
      let accessCalls = 0;
      const store = fakeStore({
        findMembership: async () =>
          membership === null
            ? null
            : { membershipId: MEMBERSHIP, status: membership.status, roles: [], permittedServiceKeys: [], permittedProjectIds: [] },
        currentAccess: async () => {
          accessCalls += 1;
          return access;
        },
      });
      const result = await resolveTenantContext({ request: requestFor("company1.terraoi.app"), userId: USER, store });
      expect(result.ok).toBe(false);
      expect(accessCalls).toBe(0);
    }
  });

  it("a failed access read is backend_failure, never a context with empty lists", async () => {
    const store = fakeStore({ currentAccess: async () => { throw new Error("rpc refused"); } });
    const result = await resolveTenantContext({ request: requestFor("company1.terraoi.app"), userId: USER, store });
    expect(result).toEqual({ ok: false, reason: "backend_failure" });
  });

  it("a malformed access read is backend_failure, never a context with empty lists", async () => {
    const malformed: unknown[] = [
      null,
      { ...access, permittedServiceKeys: null },
      { ...access, permittedProjectIds: undefined },
      { ...access, permittedServiceKeys: ["Not A Key"] },
      { ...access, permittedProjectIds: ["not-a-uuid"] },
      { ...access, policyRevision: -1 },
      { ...access, policyRevision: "9" },
      { permittedServiceKeys: ["uav-compliance"], permittedProjectIds: [SITE_A] },
    ];
    for (const value of malformed) {
      const store = fakeStore({ currentAccess: async () => value as never });
      const result = await resolveTenantContext({ request: requestFor("company1.terraoi.app"), userId: USER, store });
      expect(result).toEqual({ ok: false, reason: "backend_failure" });
    }
  });

  it("a genuinely empty access read is an empty list in the context; refusing the turn is the consumer's job", async () => {
    const store = fakeStore({
      currentAccess: async () => ({ permittedServiceKeys: [], permittedProjectIds: [], policyRevision: 3 }),
    });
    const result = await resolveTenantContext({ request: requestFor("company1.terraoi.app"), userId: USER, store });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context.permittedServiceKeys).toEqual([]);
    expect(result.context.permittedProjectIds).toEqual([]);
    expect(result.context.policyRevision).toBe(3);
  });

  it("the lists in the context are copies the store cannot widen afterwards", async () => {
    const keys = ["uav-compliance"];
    const store = fakeStore({ currentAccess: async () => ({ permittedServiceKeys: keys, permittedProjectIds: [], policyRevision: 2 }) });
    const result = await resolveTenantContext({ request: requestFor("company1.terraoi.app"), userId: USER, store });
    keys.push("gpr");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.context.permittedServiceKeys).toEqual(["uav-compliance"]);
    expect(Object.isFrozen(result.context.permittedServiceKeys)).toBe(true);
  });
});
