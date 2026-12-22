import postgres from "postgres";

import { ProviderKey } from "@/contracts/keys";

import type { ConfigDbBinding, ConfigDbDeps, ConfigSql } from "./health-config-db";

/**
 * The provider kill switch (plan §17.1, #74, T-304's `toi_control.lifecycle_switches`), read by the
 * gateway. #297 D-14, ruled by the owner on 2026-12-20:
 *
 * - **Read on every call.** `callModelGateway` asks for the chain's providers before routing, so a flip
 *   lands on the next call with no bundle rebuild, whatever lifetime the bundle ends up with (D-12).
 * - **An unreadable switch refuses the call.** A reader that throws, an unbound `CONFIG_DB`, an answer
 *   that names a state other than `on`/`off`, or one that does not cover exactly the providers asked
 *   for, all refuse. An outage of the settings store must never let a switched-off provider through.
 *
 * In SQL a missing row means `on` (`provider_switch_state_v1`, #199); that rule stays in SQL. Here, a
 * provider the answer leaves out is an unreadable answer, and `selectModelRoute` treats a provider
 * absent from the map as off.
 */

export type ProviderSwitchState = "on" | "off";

export interface ProviderSwitchReader {
  /** Every asked provider's state. Throws when the states cannot be read; never guesses. */
  states(providerKeys: readonly ProviderKey[]): Promise<ReadonlyMap<ProviderKey, ProviderSwitchState>>;
}

const UNREADABLE = "provider switch: states could not be read";

function openFromBinding(binding: ConfigDbBinding): ConfigSql {
  return postgres(binding.connectionString, { prepare: false, max: 1 }) as unknown as ConfigSql;
}

/**
 * The production reader over `CONFIG_DB` (#134), as `toi_gateway_config`, which holds EXECUTE on
 * `toi_control.provider_switch_state_v1` (`20261120214000_lifecycle_switches.sql`,
 * `20261126150000_provider_health_writer.sql`). One short read-only transaction per call, one query.
 *
 * Unlike the health sink, this never returns null for an unbound `CONFIG_DB`: the caller is a model
 * call, and "no reader" must refuse that call rather than skip the check.
 */
export function createProviderSwitchReader(deps: ConfigDbDeps): ProviderSwitchReader {
  const open: (() => ConfigSql) | null =
    deps.openSql ?? (deps.binding ? () => openFromBinding(deps.binding as ConfigDbBinding) : null);

  return {
    async states(providerKeys) {
      if (open === null) throw new Error("provider switch: CONFIG_DB is not bound");
      const keys = providerKeys.map((key) => ProviderKey.parse(key));
      if (keys.length === 0) return new Map();

      let rows: Record<string, unknown>[];
      const sql = open();
      try {
        await sql`begin read only`;
        try {
          await sql`set local role toi_gateway_config`;
          rows = await sql`
            select k as provider_key, toi_control.provider_switch_state_v1(k) as state
              from unnest(${keys}::text[]) as k
          `;
          await sql`commit`;
        } catch (inner) {
          try {
            await sql`rollback`;
          } catch {
            // best-effort; the client is closed below
          }
          throw inner;
        }
      } catch {
        // The driver's text can carry the connection string: none of it travels.
        throw new Error(UNREADABLE);
      } finally {
        try {
          await sql.end({ timeout: 5 });
        } catch {
          // A close failure does not change the answer, and its text is not logged.
        }
      }

      const asked = new Set<string>(keys);
      const states = new Map<ProviderKey, ProviderSwitchState>();
      for (const row of rows) {
        const key = row.provider_key;
        const state = row.state;
        if (typeof key !== "string" || !asked.has(key) || states.has(key as ProviderKey)) throw new Error(UNREADABLE);
        if (state !== "on" && state !== "off") throw new Error(UNREADABLE);
        states.set(key as ProviderKey, state);
      }
      if (states.size !== asked.size) throw new Error(UNREADABLE);
      return states;
    },
  };
}
