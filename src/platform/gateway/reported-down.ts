import postgres from "postgres";

import { ProviderKey } from "@/contracts/keys";

import type { ConfigDbBinding, ConfigDbDeps, ConfigSql } from "./health-config-db";
import type { HealthReader } from "./route";
import type { HealthWriter } from "./circuit";

/**
 * F37 for the chain (#1036): the providers that the extraction Worker's minute check found down, so that a
 * question does not wait for an offline box.
 *
 * This is a hint, not a control. The kill switch and the clearance filter refuse when they cannot be read;
 * this read answers "none" instead, and the chain works from the isolate's own circuits as before.
 */

/** The read runs beside the configuration read. A question never waits longer than this for a hint. */
export const REPORTED_DOWN_TIMEOUT_MS = 1_000;

const NONE: ReadonlySet<ProviderKey> = new Set();

function openFromBinding(binding: ConfigDbBinding): ConfigSql {
  return postgres(binding.connectionString, { prepare: false, max: 1 }) as unknown as ConfigSql;
}

async function read(sql: ConfigSql): Promise<ReadonlySet<ProviderKey>> {
  try {
    await sql`begin read only`;
    await sql`set local role toi_gateway_config`;
    const rows = await sql`select provider_key from gateway_config.providers_reported_down_v1()`;
    await sql`commit`;
    return new Set(rows.map((row) => ProviderKey.parse(row.provider_key)));
  } finally {
    // Closing the client also ends a transaction that failed half way.
    await sql.end({ timeout: 5 }).catch(() => undefined);
  }
}

export async function readProvidersReportedDown(deps: ConfigDbDeps): Promise<ReadonlySet<ProviderKey>> {
  const open = deps.openSql ?? (deps.binding ? () => openFromBinding(deps.binding as ConfigDbBinding) : null);
  if (open === null) return NONE;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("timeout")), REPORTED_DOWN_TIMEOUT_MS);
  });
  try {
    return await Promise.race([read(open()), late]);
  } catch {
    // The driver's text can carry the connection string: none of it is logged.
    console.error("provider health read failed");
    return NONE;
  } finally {
    clearTimeout(timer);
  }
}

/** The isolate's own circuits first; then the check. Nothing is written into the shared book. */
export function withReportedDown(
  health: HealthReader & HealthWriter,
  down: ReadonlySet<ProviderKey>,
): HealthReader & HealthWriter {
  if (down.size === 0) return health;
  return {
    availability: (providerKey, nowMs) => {
      const own = health.availability(providerKey, nowMs);
      return own === "available" && down.has(providerKey) ? "reported_down" : own;
    },
    quotaExhausted: (providerKey, nowMs) => health.quotaExhausted(providerKey, nowMs),
    recordSuccess: (providerKey, nowMs) => health.recordSuccess(providerKey, nowMs),
    recordFailure: (providerKey, nowMs, kind) => health.recordFailure(providerKey, nowMs, kind),
    noteQuotaExhausted: (providerKey, nowMs, holdMs) => health.noteQuotaExhausted(providerKey, nowMs, holdMs),
  };
}
