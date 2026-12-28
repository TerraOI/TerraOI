import type { ProviderKey } from "@/contracts/keys";
import { runProductionScheduledHealthChecks, type GatewayEnv } from "@/platform/gateway/bundle";
import { CircuitBook } from "@/platform/gateway/circuit";
import type { ConfigDbDeps } from "@/platform/gateway/health-config-db";
import { createProviderProbes, type ProviderProbeEnv } from "@/platform/gateway/provider-probes";

/**
 * The cron's provider health check (#1036, owner 2026-12-27): one `provider_health` row a minute for
 * each configured provider, so an outage is on record with no visitors too. `provider_availability` and
 * `local_box_uptime` read those rows.
 *
 * The keys of the chat providers are here for this check only. `import-boundary.test.ts` keeps the rest
 * of the Worker away from them, and this module away from anything that can call a model.
 */

export type ProviderHealthEnv = GatewayEnv & ProviderProbeEnv;

/** Provider names and fixed words only: no address, key or error text. */
export type ProviderHealthEvent =
  | { kind: "scheduled_skip"; reason: "config_db_unbound" | "health_check_failed" }
  | { kind: "providers_not_configured"; providers: readonly ProviderKey[] }
  | { kind: "provider_health_write_failed"; providerKey: string };

export type ProviderHealthResult =
  | { checked: number; notConfigured: readonly ProviderKey[] }
  | { skipped: "config_db_unbound" | "health_check_failed" };

export interface ProviderHealthDeps {
  log?: (event: ProviderHealthEvent) => void;
  /** Overridden in tests. */
  fetchImpl?: (url: string, init?: RequestInit) => Promise<Response>;
  openSql?: ConfigDbDeps["openSql"];
  nowMs?: number;
}

export async function runProviderHealthCheck(
  env: ProviderHealthEnv,
  deps: ProviderHealthDeps = {},
): Promise<ProviderHealthResult> {
  const skip = (reason: "config_db_unbound" | "health_check_failed") => {
    deps.log?.({ kind: "scheduled_skip", reason });
    return { skipped: reason };
  };
  if (!env.CONFIG_DB?.connectionString.trim()) return skip("config_db_unbound");
  try {
    const { probes, notConfigured } = createProviderProbes(env, deps.fetchImpl);
    if (notConfigured.length > 0) deps.log?.({ kind: "providers_not_configured", providers: notConfigured });
    const results = await runProductionScheduledHealthChecks({
      env,
      providerKeys: [...probes.keys()],
      probes,
      // The chain's circuits live in the app Worker. This Worker calls no model, so its book starts empty.
      book: new CircuitBook(),
      nowMs: deps.nowMs ?? Date.now(),
      ...(deps.openSql === undefined ? {} : { configDbDeps: { openSql: deps.openSql } }),
      onWriteFailed: (event) => deps.log?.(event),
    });
    return { checked: results.size, notConfigured };
  } catch {
    return skip("health_check_failed");
  }
}
