import { createTenantContext, type TenantContext } from "@/contracts/tenant-context";
import {
  DEFAULT_PLATFORM_CHAIN,
  PLATFORM_DEFAULT_CLEARANCE,
  type ClearanceMatrix,
  type PlatformProvider,
} from "@/contracts/provider-route";
import type { ProviderKey } from "@/contracts/keys";

import { parseGatewayConfiguration, type GatewayConfiguration, type ProviderEndpoint } from "./config";
import type { HealthProbe } from "./circuit";
import type { AdapterCallOutcome, AdapterCallRequest, ProviderAdapter } from "./adapters";
import type { ProviderSwitchReader, ProviderSwitchState } from "./provider-switch";

/**
 * Synthetic fixtures for the gateway tests (AGENTS.md §4.7: synthetic data only, no secrets).
 * Provider keys are the five platform providers of TOI-ADR-12; model names are placeholders,
 * exactly as issue #9 instructs for `model_providers` rows until the owner supplies real ones.
 */

export function syntheticContext(overrides: Partial<TenantContext> = {}): TenantContext {
  return createTenantContext({
    organisationId: "0f9fd6dd-0f0a-4b02-9b45-2fda5e6d1e01",
    host: "company1.terraoi.app",
    userId: "6f0a1e6a-8f4a-4b57-9e30-1d6b9a0e4a11",
    membershipId: "b1d1e0a6-1a5c-4d7e-9c47-2c1e6a5b0f22",
    membershipStatus: "active",
    roles: ["member"],
    permittedServiceKeys: ["uav"],
    permittedProjectIds: [],
    policyRevision: 1,
    resolvedAt: "2026-11-05T09:00:00.000Z",
    ...overrides,
  });
}

export const RUN_ID = "2b1c6f0e-4a5d-4e33-9b0e-7c2f1a5d8e04";
export const CONVERSATION_ID = "conv-0001";

/** The full `compose` cost order of TOI-ADR-12, as an expert would write it. */
export const FULL_COMPOSE_CHAIN = [...DEFAULT_PLATFORM_CHAIN];

/**
 * Capability tiers here are the plan's §12.4 roles (box/Workers AI mid-tier, Claude the strongest
 * default verifier); DeepSeek and OpenRouter are public-only fallbacks. Real tiers are
 * `model_providers` data, evaluated before an expert release (F35/F36).
 */
export const PROVIDER_ROWS: PlatformProvider[] = [
  {
    providerKey: "local_box",
    capabilityTier: "medium",
    costRank: 1,
    taskClasses: ["route", "condense", "compose", "verify"],
    maxClearedClass: "restricted",
    supportsStructuredOutput: true,
  },
  {
    providerKey: "workers_ai",
    capabilityTier: "medium",
    costRank: 2,
    taskClasses: ["route", "condense", "compose", "verify"],
    maxClearedClass: "internal",
    supportsStructuredOutput: true,
  },
  {
    providerKey: "claude",
    capabilityTier: "large",
    costRank: 3,
    taskClasses: ["route", "condense", "compose", "verify"],
    maxClearedClass: "client_confidential",
    supportsStructuredOutput: true,
  },
  {
    providerKey: "deepseek",
    capabilityTier: "medium",
    costRank: 4,
    taskClasses: ["route", "condense", "compose"],
    maxClearedClass: "public",
    supportsStructuredOutput: false,
  },
  {
    providerKey: "openrouter",
    capabilityTier: "large",
    costRank: 5,
    taskClasses: ["route", "condense", "compose"],
    maxClearedClass: "public",
    supportsStructuredOutput: false,
  },
];

/**
 * M1 endpoints: only Claude carries a recorded, evaluated verifier model, which is what issue #9
 * decided ("the verify chain starts at Claude"). The box gets one only after an F35 run proves a
 * second, adequate model on it.
 */
export const M1_ENDPOINTS: ProviderEndpoint[] = [
  { providerKey: "local_box", model: "open-weights-alpha" },
  { providerKey: "workers_ai", model: "hosted-beta" },
  {
    providerKey: "claude",
    model: "hosted-gamma",
    verifierModel: { model: "hosted-gamma", evalSetVersion: "ev-0001" },
  },
  { providerKey: "deepseek", model: "hosted-delta" },
  { providerKey: "openrouter", model: "hosted-epsilon" },
];

export interface FixtureOptions {
  /** The reviewed platform baseline the tenant policy is narrowed against (issue #16 N4). */
  clearance?: ClearanceMatrix;
  endpoints?: ProviderEndpoint[];
  providers?: PlatformProvider[];
  matrixRevision?: number;
  openAfterFailures?: number;
  cooldownMs?: number;
  /** F37: how often the scheduled pass must re-probe (T-314). */
  checkIntervalMs?: number;
}

export function testConfiguration(options: FixtureOptions = {}): GatewayConfiguration {
  return parseGatewayConfiguration({
    providers: options.providers ?? PROVIDER_ROWS,
    endpoints: options.endpoints ?? M1_ENDPOINTS,
    clearance: options.clearance ?? PLATFORM_DEFAULT_CLEARANCE,
    matrixRevision: options.matrixRevision ?? 7,
    circuit: {
      openAfterFailures: options.openAfterFailures ?? 2,
      cooldownMs: options.cooldownMs ?? 30_000,
      checkIntervalMs: options.checkIntervalMs ?? 30_000,
    },
  });
}

export interface FakeProbe extends HealthProbe {
  providerKey: ProviderKey;
  healthChecks: number;
  /** Mutable so a scheduled-pass test can flip the box offline mid-run. */
  healthy: boolean;
}

/** A recorded health probe: F37 checks are asserted by call counts, never by a real box. */
export function fakeProbe(providerKey: ProviderKey, options: { healthy: boolean }): FakeProbe {
  const probe: FakeProbe = {
    providerKey,
    healthChecks: 0,
    healthy: options.healthy,
    async health() {
      probe.healthChecks += 1;
      return probe.healthy;
    },
  };
  return probe;
}

export function registryOf<T extends { providerKey: ProviderKey }>(...entries: T[]): Map<ProviderKey, T> {
  return new Map(entries.map((entry) => [entry.providerKey, entry]));
}

/**
 * A recorded provider mock (issue #9: "T-115 uses recorded mocks"). `script` is consumed per call
 * and the last entry repeats, so a permanently failing provider is `[failed("connection")]`. The
 * call list is what makes "this provider never saw that payload" an assertion, not a claim.
 */
export interface FakeAdapter extends ProviderAdapter {
  calls: AdapterCallRequest[];
}

export function fakeAdapter(providerKey: ProviderKey, script: AdapterCallOutcome[]): FakeAdapter {
  const calls: AdapterCallRequest[] = [];
  return {
    providerKey,
    calls,
    async complete(request) {
      calls.push(request);
      return script[Math.min(calls.length - 1, script.length - 1)] ?? { ok: false, kind: "connection", possiblyBilled: false };
    },
  };
}

/**
 * A provider answer. `finishReason` defaults to `"stop"` and `usage` to 40 + 12 units; pass
 * `usage: null` for a provider that reports none (issue #87: `"unknown"` handling reads both).
 */
export function answered(
  text: string,
  model: string,
  options: {
    finishReason?: Extract<AdapterCallOutcome, { ok: true }>["finishReason"];
    usage?: { inputUnits: number; outputUnits: number } | null;
  } = {},
): AdapterCallOutcome {
  const usage =
    options.usage === undefined ? { inputUnits: 40, outputUnits: 12 } : options.usage;
  return {
    ok: true,
    text,
    model,
    finishReason: options.finishReason ?? "stop",
    ...(usage === null ? {} : { usage }),
  };
}

export function failed(
  kind: Extract<AdapterCallOutcome, { ok: false }>["kind"],
  possiblyBilled = false,
): AdapterCallOutcome {
  return { ok: false, kind, possiblyBilled };
}

/** A meter port that records the order of reservations and reconciliations (§12.3 evidence). */
export interface RecordingMeter {
  events: string[];
  reserveCalls: Array<{ organisationId: string; runId: string; attemptId: string }>;
  byAttempt: Map<string, { reserved: boolean; reconciled?: string }>;
  reserveThrows: boolean;
  /** The ledger answers no for this tenant (SQLSTATE P0001), as opposed to being unreachable. */
  reserveRefuses: boolean;
  reserve(input: {
    organisationId: string;
    runId: string;
    attemptId: string;
    task: string;
    providerKey: string;
    maxInputUnits: number;
    maxOutputUnits: number;
  }): Promise<{ reservationId: string }>;
  reconcile(input: {
    attemptId: string;
    reservationId: string;
    outcome: "settled" | "released" | "ambiguous";
    usedInputUnits?: number;
    usedOutputUnits?: number;
  }): Promise<void>;
}

export function recordingMeter(): RecordingMeter {
  const meter: RecordingMeter = {
    events: [],
    reserveCalls: [],
    byAttempt: new Map(),
    reserveThrows: false,
    reserveRefuses: false,
    async reserve(input) {
      meter.events.push(`reserve:${input.providerKey}:${input.attemptId}`);
      meter.reserveCalls.push({
        organisationId: input.organisationId,
        runId: input.runId,
        attemptId: input.attemptId,
      });
      meter.byAttempt.set(input.attemptId, { reserved: true });
      if (meter.reserveThrows) throw new Error("synthetic budget authority unavailable");
      if (meter.reserveRefuses) throw Object.assign(new Error("synthetic budget refusal"), { code: "P0001" });
      return { reservationId: `res-${input.attemptId}` };
    },
    async reconcile(input) {
      meter.events.push(`reconcile:${input.outcome}:${input.attemptId}`);
      meter.byAttempt.set(input.attemptId, {
        reserved: meter.byAttempt.get(input.attemptId)?.reserved ?? false,
        reconciled: input.outcome,
      });
    },
  };
  return meter;
}

/**
 * #297 D-14: a provider switch reader for tests. Every provider is `on` unless `overrides` says
 * otherwise; it answers for exactly the providers asked, like the CONFIG_DB reader.
 */
export function allProvidersOn(overrides: Partial<Record<string, ProviderSwitchState>> = {}): ProviderSwitchReader {
  return {
    states: async (providerKeys) =>
      new Map(providerKeys.map((key) => [key, overrides[key] ?? "on"] as [ProviderKey, ProviderSwitchState])),
  };
}
