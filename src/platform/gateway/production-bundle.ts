import { ClearanceMatrix } from "@/contracts/provider-route";
import type { ProviderKey } from "@/contracts/keys";
import type { TenantContext } from "@/contracts/tenant-context";
import { createRunAuditStoreFromSql, type RunAuditDbBinding } from "@/platform/audit/run-audit-sql";
import type { RunAuditStore } from "@/platform/audit/run-audit";
import { createProductionMeterPort, type BudgetGatewayEnv } from "@/platform/budgets/ledger-sql";

import {
  createClaudeAdapter,
  createDeepSeekAdapter,
  createLocalBoxAdapter,
  createOpenRouterAdapter,
  createWorkersAiAdapter,
  type FetchImpl,
  type ProviderAdapter,
} from "./adapters";
import { createProductionHealthObservationSink, type GatewayEnv } from "./bundle";
import type { GatewayDeps } from "./call";
import { CircuitBook } from "./circuit";
import { effectiveClearance, type CircuitPolicy, type GatewayConfiguration, type ProviderEndpoint } from "./config";
import { createGatewayConfigurationRepository } from "./config-repository";
import { storingCircuitChanges } from "./health";
import type { ConfigDbBinding, ConfigSql } from "./health-config-db";
import { createProviderSwitchReader } from "./provider-switch";
import { readProvidersReportedDown, withReportedDown } from "./reported-down";

/**
 * T-116 (T-117 PR-5b): the one production builder of `GatewayDeps` (#178, #297 D-1).
 *
 * - **Per request** (D-12). Configuration, tenant policy, adapters, meter, switch reader and audit
 *   store are built for one `TenantContext`. Only the in-memory `CircuitBook` is shared; it holds
 *   provider health and nothing of a tenant's.
 * - **All or nothing** (D-8, D-9). A missing database, a failed or malformed read, or no durable run
 *   audit gives `null`, and the caller answers `unavailable`. There is no default chain, no-op meter
 *   or in-memory audit store to fall back to.
 * - **A missing provider secret removes that adapter only** (D-7). The router then skips the provider
 *   as `no_adapter`; the clearance filter is untouched, so no other provider gains anything by it.
 * - **A partial tenant policy is completed by denial** (#802). A tenant that has any policy row must
 *   have one for every data class; a class with no row clears no provider.
 * - **Clearance is already narrowed** (#825 N1). `config.clearance` is the platform baseline
 *   intersected with the completed tenant policy, so a call that omits `tenantPolicy` stays narrow.
 * - **Code order is the authority** (#803). The repository refuses a stored `route_position` order
 *   that disagrees with `DEFAULT_TASK_CHAIN_ORDER`, so a disagreeing table gives no bundle.
 */

/**
 * The provider names are fixed here (D-7). The Workers AI pair is the one `embed.ts` already reads:
 * its token is limited to Workers AI on one account. The Access pair is sent to the box only.
 */
export interface GatewayBundleEnv extends GatewayEnv, BudgetGatewayEnv {
  TOI_LOCAL_BOX_BASE_URL?: string | undefined;
  TOI_LOCAL_BOX_ACCESS_CLIENT_ID?: string | undefined;
  TOI_LOCAL_BOX_ACCESS_CLIENT_SECRET?: string | undefined;
  TOI_WORKERS_AI_ACCOUNT_ID?: string | undefined;
  TOI_WORKERS_AI_TOKEN?: string | undefined;
  TOI_CLAUDE_API_KEY?: string | undefined;
  TOI_DEEPSEEK_API_KEY?: string | undefined;
  TOI_OPENROUTER_API_KEY?: string | undefined;
  /** Hyperdrive to the run-audit store, as `toi_run_audit` (#831). */
  RUN_AUDIT_DB?: RunAuditDbBinding | null | undefined;
}

/** `GatewayDeps` with a run audit that is always there, plus the policy each call must be given. */
export interface ProductionGatewayBundle extends GatewayDeps {
  runAudit: RunAuditStore;
  /**
   * The stored policy, with every data class that has no row filled in as an empty list (#802). The
   * caller passes it as `tenantPolicy` on every gateway call; it can only narrow.
   */
  tenantPolicy: ClearanceMatrix;
}

export interface ProductionGatewayBundleOptions {
  /** Injected in tests; production opens a short-lived client from the given binding. */
  openSql?: (binding: ConfigDbBinding) => ConfigSql;
  fetchImpl?: FetchImpl;
  /** Cloudflare's `ctx.waitUntil`: keeps the Worker alive for a health row written after the answer. */
  waitUntil?: ((task: Promise<unknown>) => void) | undefined;
}

function isSet(value: string | null | undefined): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** A blank connection string counts as unbound: the driver would otherwise try its own defaults. */
function boundTo(binding: ConfigDbBinding | null | undefined): ConfigDbBinding | null {
  return binding && isSet(binding.connectionString) ? binding : null;
}

function isHttpsUrl(value: string): boolean {
  return URL.canParse(value) && new URL(value).protocol === "https:";
}

function adapterFor(endpoint: ProviderEndpoint, env: GatewayBundleEnv, fetchImpl: FetchImpl): ProviderAdapter | null {
  switch (endpoint.providerKey) {
    case "local_box": {
      const baseUrl = env.TOI_LOCAL_BOX_BASE_URL;
      if (!isSet(baseUrl) || !isHttpsUrl(baseUrl)) return null;
      const secrets = () => {
        const tokenId = env.TOI_LOCAL_BOX_ACCESS_CLIENT_ID;
        const tokenSecret = env.TOI_LOCAL_BOX_ACCESS_CLIENT_SECRET;
        return isSet(tokenId) && isSet(tokenSecret) ? { tokenId, tokenSecret } : undefined;
      };
      return secrets() === undefined ? null : createLocalBoxAdapter({ endpoint, baseUrl, secrets, fetchImpl });
    }
    case "workers_ai": {
      const accountId = env.TOI_WORKERS_AI_ACCOUNT_ID;
      if (!isSet(accountId) || !isSet(env.TOI_WORKERS_AI_TOKEN)) return null;
      return createWorkersAiAdapter({ endpoint, accountId, apiToken: () => env.TOI_WORKERS_AI_TOKEN, fetchImpl });
    }
    case "claude":
      if (!isSet(env.TOI_CLAUDE_API_KEY)) return null;
      return createClaudeAdapter({ endpoint, apiKey: () => env.TOI_CLAUDE_API_KEY, fetchImpl });
    case "deepseek":
      if (!isSet(env.TOI_DEEPSEEK_API_KEY)) return null;
      return createDeepSeekAdapter({ endpoint, apiKey: () => env.TOI_DEEPSEEK_API_KEY, fetchImpl });
    case "openrouter":
      // The model pin stays the reviewed list in adapters.ts. Taking it from the endpoint row would
      // let a mis-set row choose its own upstream.
      if (!isSet(env.TOI_OPENROUTER_API_KEY)) return null;
      return createOpenRouterAdapter({ endpoint, apiKey: () => env.TOI_OPENROUTER_API_KEY, fetchImpl });
    default:
      return null;
  }
}

function adaptersFor(config: GatewayConfiguration, env: GatewayBundleEnv, fetchImpl: FetchImpl) {
  // A redirect is an answer, never followed: `fetch` would carry the credential header to the new
  // host. Cloudflare Access answers a refused service token with a redirect to its login page.
  const noRedirect: FetchImpl = (url, init) => fetchImpl(url, { ...init, redirect: "manual" });
  const adapters = new Map<ProviderKey, ProviderAdapter>();
  for (const endpoint of config.endpoints) {
    const adapter = adapterFor(endpoint, env, noRedirect);
    if (adapter !== null) adapters.set(endpoint.providerKey, adapter);
  }
  return adapters;
}

/** The only state requests share (D-12). A changed circuit policy starts a new book. */
let shared: { policy: string; book: CircuitBook } | undefined;

function sharedCircuitBook(policy: CircuitPolicy): CircuitBook {
  const key = JSON.stringify([policy.openAfterFailures, policy.cooldownMs, policy.checkIntervalMs]);
  if (shared?.policy !== key) shared = { policy: key, book: new CircuitBook(policy) };
  return shared.book;
}

const POLICY_CLASSES = Object.keys(ClearanceMatrix.shape) as (keyof ClearanceMatrix)[];

/**
 * #802 option 2: a tenant that has any `tenant_provider_policy` row must have one for every data
 * class. A class with no row clears no provider, so deleting a row can only narrow.
 */
function completePolicy(stored: Partial<ClearanceMatrix>): ClearanceMatrix {
  const policy = {} as ClearanceMatrix;
  for (const cls of POLICY_CLASSES) policy[cls] = [...(stored[cls] ?? [])];
  return policy;
}

function unavailable(reason: "config_db_unbound" | "budget_db_unbound" | "run_audit_unbound"): null {
  console.error("gateway bundle unavailable", { reason });
  return null;
}

/** The gateway for this caller's request, or `null` when any part of it cannot be established. */
export async function createProductionGatewayBundle(
  env: GatewayBundleEnv,
  context: TenantContext,
  options: ProductionGatewayBundleOptions = {},
): Promise<ProductionGatewayBundle | null> {
  const configDb = boundTo(env.CONFIG_DB);
  if (configDb === null) return unavailable("config_db_unbound");
  const budgetDb = boundTo(env.BUDGET_DB);
  if (budgetDb === null) return unavailable("budget_db_unbound");
  // The run audit's database comes only from the environment (#831). A binding, not a store, so an
  // in-memory store cannot be passed.
  const runAuditDb = boundTo(env.RUN_AUDIT_DB);
  if (runAuditDb === null) return unavailable("run_audit_unbound");

  const { openSql } = options;
  const opening = (binding: ConfigDbBinding) => (openSql === undefined ? {} : { openSql: () => openSql(binding) });

  // One meter for the whole request: a reservation must be closed on the port that made it.
  const meter = createProductionMeterPort({ BUDGET_DB: budgetDb }, opening(budgetDb), {
    userIdForRun: () => context.userId,
  });
  if (meter === null) return unavailable("budget_db_unbound");
  const runAudit = createRunAuditStoreFromSql({ binding: runAuditDb, ...opening(runAuditDb) });
  if (runAudit === null) return unavailable("run_audit_unbound");

  const configDeps = { binding: configDb, ...opening(configDb) };
  // Side by side, so the health read adds no wait of its own to a normal request (#1036).
  const [loaded, reportedDown] = await Promise.all([
    // The repository logs its own scrubbed reason.
    createGatewayConfigurationRepository(configDeps).load(context),
    readProvidersReportedDown(configDeps),
  ]);
  if (loaded === null) return null;

  const book = sharedCircuitBook(loaded.config.circuit);
  const healthRows = createProductionHealthObservationSink({ CONFIG_DB: configDb }, opening(configDb), ({ providerKey }) =>
    console.error("provider health write failed", { providerKey }),
  );

  const tenantPolicy = completePolicy(loaded.tenantPolicy);
  return {
    // Already narrowed (#825 N1): a call that leaves out `tenantPolicy` still cannot widen access.
    config: { ...loaded.config, clearance: effectiveClearance(loaded.config, tenantPolicy) },
    tenantPolicy,
    adapters: adaptersFor(loaded.config, env, options.fetchImpl ?? ((url, init) => fetch(url, init))),
    health: withReportedDown(
      healthRows === null ? book : storingCircuitChanges(book, healthRows, options.waitUntil),
      reportedDown,
    ),
    meter,
    providerSwitches: createProviderSwitchReader(configDeps),
    runAudit,
  };
}
