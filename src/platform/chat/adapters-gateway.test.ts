import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ProductionGatewayBundle } from "@/platform/gateway/production-bundle";

import { buildChatHttpDeps, type ChatEnv } from "./adapters";
import { ORG_COMPANY2, contextFor } from "./chat-fixtures";

/** T-117 PR-6a: the root hands T-116's builder its own environment and the caller's context, per request (D-12). */
const { build } = vi.hoisted(() => ({ build: vi.fn() }));
vi.mock("@/platform/gateway/production-bundle", () => ({ createProductionGatewayBundle: build }));

beforeEach(() => build.mockReset());

describe("buildChatHttpDeps — gatewayFor", () => {
  it("builds nothing until asked, then one bundle per call from the env and that caller's context", async () => {
    const env: Partial<ChatEnv> = { BUDGET_DB: { connectionString: "synthetic" }, TOI_CLAUDE_API_KEY: "synthetic" };
    const bundles = [{ id: 1 }, { id: 2 }] as unknown as ProductionGatewayBundle[];
    build.mockResolvedValueOnce(bundles[0]).mockResolvedValueOnce(bundles[1]);
    const waitUntil = () => undefined;
    const deps = buildChatHttpDeps(env, { waitUntil });
    expect(build).not.toHaveBeenCalled();

    const company1 = contextFor();
    const company2 = contextFor({ organisationId: ORG_COMPANY2, host: "company2.terraoi.app" });
    await expect(deps.gatewayFor(company1)).resolves.toBe(bundles[0]);
    await expect(deps.gatewayFor(company2)).resolves.toBe(bundles[1]);
    expect(build.mock.calls).toEqual([
      [env, company1, { waitUntil }],
      [env, company2, { waitUntil }],
    ]);
  });
});
