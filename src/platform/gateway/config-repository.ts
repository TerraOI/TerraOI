import postgres from "postgres";
import { z } from "zod";

import { ClearanceMatrix } from "@/contracts/provider-route";
import type { TenantContext } from "@/contracts/tenant-context";

import { parseGatewayConfiguration, type GatewayConfiguration } from "./config";
import type { ConfigDbBinding, ConfigDbDeps, ConfigSql } from "./health-config-db";

/**
 * T-116 (T-117 PR-5a): the gateway configuration repository over `CONFIG_DB` (#134, FAQ-0020).
 *
 * It reads the reviewed platform configuration and one tenant's recorded provider policy through
 * the two functions of `20261223031000_gateway_config_reads.sql` (PR-4a, #706), as
 * `toi_gateway_config`: one short-lived client per load (`prepare: false`), one read-only
 * transaction, function calls only, never a table read. The role holds no table grant.
 *
 * - **Same parsed type.** The configuration row goes to `parseGatewayConfiguration` unmapped, so
 *   the gateway receives exactly the type it consumes today. Only the source changes.
 * - **Tenant only from `TenantContext`** (AGENTS.md §4.1). `load` takes the context and nothing
 *   else, and the policy read's organisation is `context.organisationId`. The function returns the
 *   stored organisation, which must equal it.
 * - **Per request** (#297 D-12). Nothing is cached or shared between loads.
 * - **Fail closed** (AGENTS.md §4.3, #297 D-8). An unbound binding, a read error, a malformed row,
 *   a failed tenant-policy read or a tenant with no recorded policy gives `null`: no configuration,
 *   so no bundle, and the turn answers `unavailable`. There is no default chain and no "platform
 *   baseline only" result, which would ignore a tenant's narrowing.
 * - **Scrubbed.** `load` never throws. The one log line per failed load carries a reason from the
 *   closed list below and, for a read error, the five-character SQLSTATE. No driver message, row
 *   content, provider or model name, organisation or connection string travels: the raised
 *   messages of the two functions name provider keys, and a driver error can carry the URL.
 */

export type GatewayConfigurationUnavailableReason =
  | "config_db_unbound"
  | "read_failed"
  | "configuration_malformed"
  | "tenant_policy_malformed"
  | "tenant_policy_not_recorded";

export interface LoadedGatewayConfiguration {
  /** The reviewed platform configuration, as `parseGatewayConfiguration` returns it. */
  readonly config: GatewayConfiguration;
  /**
   * The tenant's recorded policy, as stored: the provider list of each data class that has a
   * row. It goes to `effectiveClearance(config, tenantPolicy)`, which can only narrow.
   */
  readonly tenantPolicy: Partial<ClearanceMatrix>;
}

export interface GatewayConfigurationRepository {
  /** The configuration for this caller's tenant, or `null` when it cannot be established. */
  load(context: TenantContext): Promise<LoadedGatewayConfiguration | null>;
}

/** One row of `gateway_config.load_tenant_provider_policy_v1(uuid)`. */
const TenantPolicyRow = z.strictObject({
  organisation_id: z.uuid(),
  policy_recorded: z.boolean(),
  policy: ClearanceMatrix.partial(),
});

const LOG_MESSAGE = "gateway configuration unavailable";

function openFromBinding(binding: ConfigDbBinding): ConfigSql {
  return postgres(binding.connectionString, { prepare: false, max: 1 }) as unknown as ConfigSql;
}

/** Only a well-formed SQLSTATE is passed on; a driver's `code` can otherwise be any text. */
function sqlStateOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

function unavailable(reason: GatewayConfigurationUnavailableReason, sqlState?: string): null {
  console.error(LOG_MESSAGE, sqlState === undefined ? { reason } : { reason, sqlState });
  return null;
}

type Rows = Record<string, unknown>[];

async function readRows(sql: ConfigSql, organisationId: string): Promise<{ configuration: Rows; policy: Rows }> {
  await sql`begin read only`;
  try {
    await sql`set local role toi_gateway_config`;
    const configuration = await sql`select * from gateway_config.load_gateway_configuration_v1()`;
    const policy = await sql`
      select * from gateway_config.load_tenant_provider_policy_v1(${organisationId}::uuid)
    `;
    await sql`commit`;
    return { configuration, policy };
  } catch (inner) {
    try {
      await sql`rollback`;
    } catch {
      // best-effort; the client is closed by the caller
    }
    throw inner;
  }
}

export function createGatewayConfigurationRepository(deps: ConfigDbDeps): GatewayConfigurationRepository {
  const open: (() => ConfigSql) | null =
    deps.openSql ?? (deps.binding ? () => openFromBinding(deps.binding as ConfigDbBinding) : null);

  return {
    async load(context) {
      if (open === null) return unavailable("config_db_unbound");

      let rows: { configuration: Rows; policy: Rows };
      try {
        const sql = open();
        try {
          rows = await readRows(sql, context.organisationId);
        } finally {
          // A close failure must not replace rows that were read and committed, nor stand in for
          // the read's own error. Its text is not logged (it can carry connection detail).
          try {
            await sql.end({ timeout: 5 });
          } catch {
            console.error("gateway configuration client close failed", { step: "end" });
          }
        }
      } catch (error) {
        return unavailable("read_failed", sqlStateOf(error));
      }

      if (rows.configuration.length !== 1) return unavailable("configuration_malformed");
      let config: GatewayConfiguration;
      try {
        config = parseGatewayConfiguration(rows.configuration[0]);
      } catch {
        // ZodError text quotes row content (provider keys, model names): none of it travels.
        return unavailable("configuration_malformed");
      }

      if (rows.policy.length !== 1) return unavailable("tenant_policy_malformed");
      const parsed = TenantPolicyRow.safeParse(rows.policy[0]);
      // The function returns the STORED organisation; it must be the caller's.
      if (!parsed.success || parsed.data.organisation_id !== context.organisationId) {
        return unavailable("tenant_policy_malformed");
      }
      // #297 D-8: an absent policy gives no bundle. The deny-all placeholder is not used as one.
      if (!parsed.data.policy_recorded) return unavailable("tenant_policy_not_recorded");
      // A recorded policy names at least one data class. An empty one would silently mean
      // "platform baseline" in `narrowClearance`, so it is refused as an inconsistent row.
      const tenantPolicy = parsed.data.policy;
      if (Object.keys(tenantPolicy).length === 0) return unavailable("tenant_policy_malformed");

      return Object.freeze({ config, tenantPolicy });
    },
  };
}
