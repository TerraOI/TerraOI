import { z } from "zod";

import { ProviderKey, VersionTag } from "@/contracts/keys";
import { ClearanceMatrix, PlatformProvider, narrowClearance } from "@/contracts/provider-route";

/**
 * Gateway configuration (plan §6.1 `model_providers` / `provider_routes`, §12.4).
 *
 * **Provenance (issue #16 N4, AGENTS.md §4.3).** Every value here is *reviewed configuration*: a
 * human recorded the rows, and the supervisor's review of that configuration is what makes it
 * authoritative. Nothing in this repository may build a `GatewayConfiguration` from a request, a
 * query string, a header, a model output, a tenant-editable setting or an application default.
 * `clearance` is the platform baseline the tenant's own policy is *narrowed against* — see
 * `effectiveClearance` below and `narrowClearance` in the frozen contract.
 *
 * The `model_providers` table exists (`20261113074600_provider_configuration.sql`, #143), but the
 * gateway does not read it yet: the configuration is injected rather than read from a store until
 * the CONFIG_DB configuration repository and `load_gateway_configuration_v1` land (T-116 PR-4a and
 * PR-5a; T-117 D-1, FAQ-0020). Injection keeps the port testable and does not change any contract.
 */

/**
 * Deployment-side route detail that the frozen `PlatformProvider` shape does not carry: which
 * model a provider actually serves, and — for issue #9 — whether a **separate, evaluated** model
 * is available for the verifier role. `verifierModel` is recorded only after an F35 run proves the
 * model adequate (§12.1, §14.1); while it is absent the provider is not verifier-eligible. That is
 * how "M1 `verify` starts at Claude" stays configuration instead of a code branch.
 */
export const ProviderEndpoint = z.strictObject({
  providerKey: ProviderKey,
  model: z.string().min(1).max(128),
  contextWindowUnits: z.number().int().positive().optional(),
  verifierModel: z
    .strictObject({
      model: z.string().min(1).max(128),
      evalSetVersion: VersionTag,
    })
    .optional(),
});
export type ProviderEndpoint = z.infer<typeof ProviderEndpoint>;

/**
 * F37 circuit + scheduled-probe policy (§12.4: open after repeated failures, cooldown;
 * §17.1: local-box offline detected within one check interval).
 */
export const CircuitPolicy = z.strictObject({
  openAfterFailures: z.number().int().positive().default(3),
  cooldownMs: z.number().int().positive().default(60_000),
  /** How often the scheduled F37 pass must re-probe each provider that exposes `health()`. */
  checkIntervalMs: z.number().int().positive().default(30_000),
});
export type CircuitPolicy = z.infer<typeof CircuitPolicy>;

/**
 * The longest one "out of quota" mark may last (#533): a longer `Retry-After` is cut to this, and a
 * reached spend limit is held for it, so a provider is asked again at least once an hour.
 */
export const MAX_QUOTA_HOLD_MS = 3_600_000;

export const GatewayConfiguration = z
  .strictObject({
    providers: z.array(PlatformProvider).min(1),
    endpoints: z.array(ProviderEndpoint),
    clearance: ClearanceMatrix,
    // Written into the run audit with every route so a decision can be replayed (F40).
    matrixRevision: z.number().int().nonnegative(),
    circuit: CircuitPolicy,
  })
  .superRefine((config, ctx) => {
    const rows = new Set(config.providers.map((row) => row.providerKey));
    for (const [index, row] of config.providers.entries()) {
      for (const other of config.providers.slice(index + 1)) {
        if (other.providerKey === row.providerKey) {
          ctx.addIssue({ code: "custom", path: ["providers", index], message: "duplicate provider row" });
        }
      }
    }
    config.endpoints.forEach((endpoint, index) => {
      if (!rows.has(endpoint.providerKey)) {
        ctx.addIssue({
          code: "custom",
          path: ["endpoints", index],
          message: `endpoint for '${endpoint.providerKey}' has no model_providers row`,
        });
      }
    });
  });
export type GatewayConfiguration = z.infer<typeof GatewayConfiguration>;

/** Fail closed on malformed configuration: a typo must not widen clearance or enable a provider. */
export function parseGatewayConfiguration(input: unknown): GatewayConfiguration {
  return GatewayConfiguration.parse(input);
}

/**
 * The single place the tenant's recorded policy meets the reviewed platform baseline: intersect
 * only, so a tenant list can never widen clearance (§12.4, issue #16 N4). `ProviderEndpoint` takes
 * no part in this decision — it carries deployment facts (which model, which context window, which
 * verifier model an F35 run approved) and can only ever *narrow* what the baseline permits.
 */
export function effectiveClearance(
  config: GatewayConfiguration,
  tenantPolicy: Partial<ClearanceMatrix> | undefined,
): ClearanceMatrix {
  return narrowClearance(tenantPolicy, config.clearance);
}
