import { describe, expect, it } from "vitest";

import type { TenantContext } from "@/contracts/tenant-context";

import { buildAdminPorts, type AdminEnv } from "./admin-adapters";
import type { FetchImpl } from "./tenant-rpc";

/** Synthetic publishable key for tests: not a real key, not JWT-shaped (#366 ruling, FAQ-0027). */
const SYNTHETIC_ANON_KEY = "synthetic-publishable-key-not-a-real-key";
const USER_ACCESS_TOKEN = "synthetic-user-access-token";
const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "00000000-0000-4000-8000-0000000000a1";
const ROLE = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const CTX: TenantContext = {
  organisationId: ORG,
  host: "company1.terraoi.test",
  userId: USER,
  membershipId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  membershipStatus: "active",
  roles: ["admin"],
  permittedServiceKeys: [],
  permittedProjectIds: [],
  policyRevision: 1,
  resolvedAt: "2026-12-09T20:00:00.000Z",
};

interface SeenRequest {
  url: string;
  method: string | undefined;
  headers: Record<string, string>;
  body: unknown;
}

function recordingStub(): { fetchImpl: FetchImpl; seen: SeenRequest[] } {
  const seen: SeenRequest[] = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    seen.push({ url, method: init?.method, headers, body: JSON.parse(String(init?.body ?? "null")) as unknown });
    return new Response("null", { status: 200, headers: { "content-type": "application/json" } });
  };
  return { fetchImpl, seen };
}

async function grantVia(env: AdminEnv) {
  const { fetchImpl, seen } = recordingStub();
  const outcome = await buildAdminPorts(env, { fetchImpl }).adminRpc.grantMembershipRole({
    context: CTX,
    accessToken: USER_ACCESS_TOKEN,
    userId: USER,
    roleId: ROLE,
  });
  return { outcome, seen };
}

describe("buildAdminPorts — the wire (#385 N3)", () => {
  it("dials <SUPABASE_URL>/rest/v1 as the caller; the anon key rides only as apikey", async () => {
    const { outcome, seen } = await grantVia({
      SUPABASE_URL: "https://ref.supabase.co",
      SUPABASE_ANON_KEY: SYNTHETIC_ANON_KEY,
    });

    expect(outcome).toEqual({ ok: true });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://ref.supabase.co/rest/v1/rpc/grant_membership_role_v1");
    expect(seen[0]?.method).toBe("POST");
    expect(seen[0]?.headers.authorization).toBe(`Bearer ${USER_ACCESS_TOKEN}`);
    // FAQ-0027 (#366, #385): the publishable key is sent as `apikey`, and never as the bearer or
    // anywhere else in the request.
    expect(seen[0]?.headers.apikey).toBe(SYNTHETIC_ANON_KEY);
    const otherHeaders = Object.fromEntries(Object.entries(seen[0]?.headers ?? {}).filter(([name]) => name !== "apikey"));
    expect(JSON.stringify({ ...seen[0], headers: otherHeaders })).not.toContain(SYNTHETIC_ANON_KEY);
  });

  it("an explicit POSTGREST_BASE_URL wins over SUPABASE_URL", async () => {
    const { seen } = await grantVia({
      POSTGREST_BASE_URL: "https://postgrest.example/rest/v1",
      SUPABASE_URL: "https://ref.supabase.co",
      SUPABASE_ANON_KEY: SYNTHETIC_ANON_KEY,
    });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe("https://postgrest.example/rest/v1/rpc/grant_membership_role_v1");
  });

  it.each(["https://ref.supabase.co/rest/v1", "https://ref.supabase.co/rest/v1/", "https://ref.supabase.co/"])(
    "SUPABASE_URL %s is not double-suffixed",
    async (supabaseUrl) => {
      const { seen } = await grantVia({ SUPABASE_URL: supabaseUrl, SUPABASE_ANON_KEY: SYNTHETIC_ANON_KEY });
      expect(seen).toHaveLength(1);
      expect(seen[0]?.url).toBe("https://ref.supabase.co/rest/v1/rpc/grant_membership_role_v1");
    },
  );

  it("with no SUPABASE_URL the admin RPC is not configured and nothing is dialled", async () => {
    const { outcome, seen } = await grantVia({ SUPABASE_ANON_KEY: SYNTHETIC_ANON_KEY });
    expect(outcome).toMatchObject({ ok: false, kind: "not_configured" });
    expect(seen).toHaveLength(0);
  });
});
