import { describe, expect, it, vi } from "vitest";

import type { TenantContext } from "@/contracts/tenant-context";

import { createAdminRpcClient, SAFE_ADMIN_RPC_MESSAGE, type AdminRpcClient } from "./admin-rpc";
import type { FetchImpl } from "./tenant-rpc";
import { ServiceKey } from "@/contracts/keys";

// T-202 acceptance box: `create_collection_v1` (T-111b) refuses a client_confidential collection with
// no project; a class is never lowered here, and relabeling never widens an audience (#41, plan §6.2).
// Pinned at the client layer with a stubbed fetch; the database side is T-111b's `025` suite.
// Synthetic ids, tokens and keys only.

const ORG = "11111111-1111-4111-8111-111111111111";
const USER = "00000000-0000-4000-8000-0000000000a1";
const COLLECTION = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const PROJECT = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TOKEN = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payload.sig";
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";

const CTX: TenantContext = {
  organisationId: ORG,
  host: "company1.terraoi.test",
  userId: USER,
  membershipId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  membershipStatus: "active",
  roles: ["admin"],
  permittedServiceKeys: [ServiceKey.parse("uav"), ServiceKey.parse("gpr")],
  permittedProjectIds: [],
  policyRevision: 1,
  resolvedAt: "2026-12-09T20:00:00.000Z",
};

function harness(respond: () => Response = () => new Response("null", { status: 200 })) {
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  const fetchImpl = vi.fn<FetchImpl>(async (url, init) => {
    calls.push({ url, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> });
    return respond();
  });
  const client = createAdminRpcClient({
    postgrestBaseUrl: "https://db.example/rest/v1",
    publishableKey: PUBLISHABLE_KEY,
    fetchImpl,
  });
  return { client, calls, fetchImpl };
}

const RENAME = { context: CTX, accessToken: TOKEN, collectionId: COLLECTION, name: "UAV field ops" };

describe("collection admin acceptance pins (T-202, #41)", () => {
  it("(a) refuses a client_confidential collection with no project, with zero requests", async () => {
    const { client, fetchImpl } = harness();
    const outcome = await client.createCollection({
      context: CTX,
      accessToken: TOKEN,
      key: "client-a",
      name: "Client A",
      service: "uav",
      dataClass: "client_confidential",
      projectId: null,
    });
    expect(outcome).toMatchObject({ ok: false, kind: "validation" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("(b) rename sends only the tenant (from context), the collection id and the name", async () => {
    const { client, calls } = harness();
    await expect(client.renameCollection(RENAME)).resolves.toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://db.example/rest/v1/rpc/update_collection_v1");
    // Exactly these keys: no class, project or audience argument exists to lower or widen.
    expect(calls[0]?.body).toEqual({
      p_organisation_id: ORG,
      p_collection_id: COLLECTION,
      p_name: "UAV field ops",
    });
  });

  it("(b) caller-supplied class, project or organisation fields never reach the wire", async () => {
    const { client, calls } = harness();
    const smuggled = {
      ...RENAME,
      dataClass: "public",
      projectId: PROJECT,
      organisationId: "22222222-2222-4222-8222-222222222222",
    } as unknown as Parameters<AdminRpcClient["renameCollection"]>[0];
    await client.renameCollection(smuggled);
    expect(Object.keys(calls[0]?.body ?? {}).sort()).toEqual([
      "p_collection_id",
      "p_name",
      "p_organisation_id",
    ]);
    expect(calls[0]?.body.p_organisation_id).toBe(ORG);
  });

  it("(c) no admin client method dials review_reclass_v1 or a knowledge table", async () => {
    const { client, calls } = harness(
      () => new Response(JSON.stringify(COLLECTION), { status: 200 }),
    );
    await client.createCollection({
      context: CTX,
      accessToken: TOKEN,
      key: "uav-ops",
      name: "UAV ops",
      service: "uav",
      dataClass: "internal",
      projectId: null,
    });
    await client.renameCollection(RENAME);
    const methods = Object.keys(client).sort();
    expect(methods).toContain("renameCollection");
    expect(methods.some((m) => /reclass|dataclass|classify/i.test(m))).toBe(false);
    for (const call of calls) {
      expect(call.url).toMatch(/\/rpc\/(create|update)_collection_v1$/);
      expect(call.url).not.toMatch(/review_reclass_v1|knowledge_/);
    }
  });

  it("(d) refuses a bad collection id, an empty name or a 201-character name before dialling", async () => {
    const { client, fetchImpl } = harness();
    for (const input of [
      { ...RENAME, collectionId: "not-a-uuid" },
      { ...RENAME, name: "" },
      { ...RENAME, name: "   " },
      { ...RENAME, name: "x".repeat(201) },
    ]) {
      await expect(client.renameCollection(input)).resolves.toEqual({
        ok: false,
        kind: "validation",
        message: SAFE_ADMIN_RPC_MESSAGE.validation,
      });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    await expect(client.renameCollection({ ...RENAME, name: "x".repeat(200) })).resolves.toEqual({
      ok: true,
    });
  });

  it("(e) 42501 (not found, foreign, or not permitted) is one tenancy answer that leaks nothing", async () => {
    const { client } = harness(
      () =>
        new Response(
          JSON.stringify({ code: "42501", message: "collection not found in this organization" }),
          { status: 403, headers: { "content-type": "application/json" } },
        ),
    );
    const outcome = await client.renameCollection(RENAME);
    expect(outcome).toEqual({ ok: false, kind: "tenancy", message: SAFE_ADMIN_RPC_MESSAGE.tenancy });
    expect(JSON.stringify(outcome)).not.toMatch(/not found|collection|organization/i);
  });

  it("maps 22023 from update_collection_v1 to a validation answer, not member copy", async () => {
    const { client } = harness(
      () =>
        new Response(JSON.stringify({ code: "22023", message: "hidden detail" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
    );
    await expect(client.renameCollection(RENAME)).resolves.toEqual({
      ok: false,
      kind: "validation",
      message: SAFE_ADMIN_RPC_MESSAGE.validation,
    });
  });
});
