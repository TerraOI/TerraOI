import { describe, expect, it, vi } from "vitest";

import type { ConfigSql } from "@/platform/gateway/health-config-db";

import { runProviderHealthCheck, type ProviderHealthEnv, type ProviderHealthEvent } from "./provider-health";

const SECRETS = {
  TOI_LOCAL_BOX_ACCESS_CLIENT_ID: "sentinel-access-id",
  TOI_LOCAL_BOX_ACCESS_CLIENT_SECRET: "sentinel-access-secret",
  TOI_WORKERS_AI_TOKEN: "sentinel-workers-token",
  TOI_CLAUDE_API_KEY: "sentinel-claude-key",
  TOI_DEEPSEEK_API_KEY: "sentinel-deepseek-key",
  TOI_OPENROUTER_API_KEY: "sentinel-openrouter-key",
};
const ENV: ProviderHealthEnv = {
  ...SECRETS,
  CONFIG_DB: { connectionString: "postgres://sentinel-db-host/prod" },
  TOI_LOCAL_BOX_BASE_URL: "https://sentinel-box.example.test",
  TOI_WORKERS_AI_ACCOUNT_ID: "synthetic-account",
};
const NOW = Date.parse("2026-12-27T21:00:00Z");

/** Records the arguments of each `record_provider_health_v1` call; `refuse` names a provider it fails for. */
function configDb(refuse?: string) {
  const rows: unknown[][] = [];
  const sql = Object.assign(
    async (strings: TemplateStringsArray, ...values: unknown[]) => {
      if (strings.join("").includes("record_provider_health_v1")) {
        if (values[0] === refuse) throw new Error("23503 sentinel-db-host");
        rows.push(values);
      }
      return [];
    },
    { end: async () => undefined },
  ) as ConfigSql;
  return { rows, openSql: () => sql };
}

function harness(fetchImpl: (url: string) => Promise<Response>, refuse?: string) {
  const db = configDb(refuse);
  const events: ProviderHealthEvent[] = [];
  const run = (env: ProviderHealthEnv = ENV) =>
    runProviderHealthCheck(env, { fetchImpl, openSql: db.openSql, nowMs: NOW, log: (event) => events.push(event) });
  /** `[provider, status, circuit open, observed by, checked at]` of each stored row. */
  const stored = () => db.rows.map(([key, status, , open, by, at]) => [key, status, open, by, at]);
  return { run, events, stored };
}

const row = (key: string, status: string) => [key, status, false, "scheduled", "2026-12-27T21:00:00.000Z"];

describe("runProviderHealthCheck (#1036)", () => {
  it("stores one row for each configured provider, and logs nothing when all is well", async () => {
    const { run, events, stored } = harness(async () => new Response("{}"));

    expect(await run()).toEqual({ checked: 5, notConfigured: [] });
    expect(stored()).toEqual(["local_box", "workers_ai", "claude", "deepseek", "openrouter"].map((k) => row(k, "healthy")));
    expect(events).toEqual([]);
  });

  it("stores a provider that is down as down, and still checks the ones after it", async () => {
    const { run, stored } = harness(async (url) => {
      if (url.includes("sentinel-box")) throw new Error("tunnel down");
      return new Response("{}", { status: url.includes("anthropic") ? 503 : 200 });
    });
    await run();
    expect(stored()).toEqual([
      row("local_box", "down"),
      row("workers_ai", "healthy"),
      row("claude", "down"),
      row("deepseek", "healthy"),
      row("openrouter", "healthy"),
    ]);
  });

  it("names a provider with no key as not configured, and stores no row that calls it healthy or down", async () => {
    const { run, events, stored } = harness(async () => new Response("{}"));

    const result = await run({ ...ENV, TOI_CLAUDE_API_KEY: undefined, TOI_LOCAL_BOX_BASE_URL: undefined });

    expect(result).toEqual({ checked: 3, notConfigured: ["local_box", "claude"] });
    expect(stored().map(([key]) => key)).toEqual(["workers_ai", "deepseek", "openrouter"]);
    expect(events).toEqual([{ kind: "providers_not_configured", providers: ["local_box", "claude"] }]);
  });

  it("asks no provider when the result could not be stored", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}"));
    const { run, events } = harness(fetchImpl);

    for (const CONFIG_DB of [undefined, null, { connectionString: " " }]) {
      expect(await run({ ...ENV, CONFIG_DB })).toEqual({ skipped: "config_db_unbound" });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(events).toEqual(Array(3).fill({ kind: "scheduled_skip", reason: "config_db_unbound" }));
  });

  it("logs a row that could not be stored, and stores the others", async () => {
    const { run, events, stored } = harness(async () => new Response("{}"), "workers_ai");
    await run();
    expect(events).toEqual([{ kind: "provider_health_write_failed", providerKey: "workers_ai" }]);
    expect(stored().map(([key]) => key)).toEqual(["local_box", "claude", "deepseek", "openrouter"]);
  });

  it("writes no key, address or error text to a log", async () => {
    const consoles = (["log", "error", "warn", "info"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const { run, events } = harness(async (url) => {
      throw new Error(`refused ${url} ${Object.values(SECRETS).join(" ")}`);
    }, "claude");

    const result = await run({ ...ENV, TOI_DEEPSEEK_API_KEY: "" });

    expect(events).toHaveLength(2);
    expect(JSON.stringify([result, events, consoles.map((spy) => spy.mock.calls)])).not.toContain("sentinel");
    vi.restoreAllMocks();
  });
});
