import type { ProviderKey } from "@/contracts/keys";

import {
  CircuitBook,
  checkProviderHealth,
  type CircuitChange,
  type HealthProbeRegistry,
  type HealthWriter,
} from "./circuit";
import type { HealthReader } from "./route";

/**
 * T-314 PR-2: F37 scheduled health pass + observation sink (plan §12.4 (b), §17.1, F37).
 *
 * Persistence of `provider_health` rows: T-116 owns the table; T-314 owns
 * `gateway_config.record_provider_health_v1` (#134). Tests use `InMemoryHealthObservationSink` or
 * `createPersistingHealthObservationSink`; production wires the latter over CONFIG_DB as
 * `toi_gateway_config`. Circuit / unhealthy state that chain walking reads stays on `CircuitBook`
 * for the life of the isolate (#45). `reported-down.ts` adds what the stored scheduled checks say (#1036).
 */

export type HealthStatus =
  "healthy" | "degraded" | "down" | "unknown" | "unreachable";

export interface HealthObservation {
  providerKey: ProviderKey;
  checkedAtMs: number;
  status: HealthStatus;
  latencyMs: number | null;
  circuitOpen: boolean;
  observedBy: "scheduled" | "passive";
}

/** Audit/diagnostic view. Never employee-visible (§9.3): it names providers. */
export interface HealthSnapshot {
  providerKey: ProviderKey;
  status: HealthStatus;
  circuitOpen: boolean;
  lastCheckedAtMs: number | null;
  observedBy: "scheduled" | "passive" | null;
  availability: "available" | "circuit_open" | "unhealthy";
}

export interface HealthObservationSink {
  record(observation: HealthObservation): void | Promise<void>;
}

/** Test / isolate-local sink: what would become a `provider_health` insert. */
export class InMemoryHealthObservationSink implements HealthObservationSink {
  readonly observations: HealthObservation[] = [];

  record(observation: HealthObservation): void {
    this.observations.push(observation);
  }
}

export function isHealthCheckDue(
  book: CircuitBook,
  providerKey: ProviderKey,
  nowMs: number,
  checkIntervalMs: number,
): boolean {
  const last = book.snapshot(providerKey).lastCheckedAtMs;
  if (last === null) return true;
  return nowMs - last >= checkIntervalMs;
}

export function readHealthSnapshot(
  book: CircuitBook,
  providerKey: ProviderKey,
  nowMs: number,
): HealthSnapshot {
  const window = book.snapshot(providerKey);
  const availability = book.availability(providerKey, nowMs);
  return {
    providerKey,
    status: book.probeStatus(providerKey),
    circuitOpen: availability === "circuit_open" || window.state === "open",
    lastCheckedAtMs: window.lastCheckedAtMs,
    observedBy: book.lastObservedBy(providerKey),
    availability,
  };
}

/**
 * One scheduled F37 pass: probe every named provider, record what the adapter's `health()` said,
 * and update the circuit book so the next route skips offline providers without waiting on a
 * user-visible call timeout (§17.1).
 */
export async function runScheduledHealthChecks(deps: {
  providerKeys: readonly ProviderKey[];
  probes: HealthProbeRegistry;
  book: CircuitBook;
  nowMs: number;
  sink?: HealthObservationSink;
}): Promise<ReadonlyMap<ProviderKey, boolean>> {
  const results = new Map<ProviderKey, boolean>();

  for (const providerKey of deps.providerKeys) {
    const probe = deps.probes.get(providerKey);
    const started = deps.nowMs;
    let healthy: boolean;
    let latencyMs: number | null = null;
    let status: HealthStatus;

    if (probe?.health === undefined) {
      // Unknown is never reported healthy, and it is not a reason to skip the provider either: the
      // passive circuit governs providers that cannot be probed.
      healthy = false;
      status = "unknown";
      deps.book.noteMissingProbe(providerKey, deps.nowMs);
    } else {
      const before = Date.now();
      try {
        healthy = (await probe.health()) === true;
      } catch {
        // A probe that throws is a failed probe; it must not abort the pass for the providers after it.
        healthy = false;
      }
      latencyMs = Math.max(0, Date.now() - before);
      status = healthy ? "healthy" : "down";
      deps.book.noteScheduledProbe(providerKey, healthy, deps.nowMs);
      // Keep the shared helper's bookkeeping in sync for callers that still use it as the close path.
      if (healthy) {
        deps.book.noteHealthCheck(providerKey, true, deps.nowMs);
      }
    }

    results.set(providerKey, healthy);
    const observation: HealthObservation = {
      providerKey,
      checkedAtMs: started,
      status,
      latencyMs,
      circuitOpen:
        deps.book.availability(providerKey, deps.nowMs) === "circuit_open",
      observedBy: "scheduled",
    };
    await deps.sink?.record(observation);
  }

  return results;
}

/**
 * F37's passive half (#1036, owner 2026-12-27): the chain's circuit book, plus one stored row when failed
 * calls open a provider's circuit and one when a call succeeds again. A row per failure would add a
 * database write to every failing chat.
 *
 * The write is not awaited, so it never holds up an answer; `waitUntil` keeps the Worker alive for it.
 * Each isolate has its own book, so an outage that several isolates meet gives a pair of rows for each,
 * and an isolate that ends during an outage leaves no closing row. The scheduled rows do not depend on
 * either.
 */
export function storingCircuitChanges(
  book: CircuitBook,
  sink: HealthObservationSink,
  waitUntil?: (task: Promise<unknown>) => void,
): HealthReader & HealthWriter {
  const store = (providerKey: ProviderKey, nowMs: number, change: CircuitChange) => {
    if (change === undefined) return;
    const written = Promise.resolve(
      sink.record({
        providerKey,
        checkedAtMs: nowMs,
        status: change === "opened" ? "down" : "healthy",
        latencyMs: null,
        circuitOpen: change === "opened",
        observedBy: "passive",
      }),
    );
    waitUntil?.(written);
  };
  return {
    availability: (providerKey, nowMs) => book.availability(providerKey, nowMs),
    quotaExhausted: (providerKey, nowMs) => book.quotaExhausted(providerKey, nowMs),
    noteQuotaExhausted: (providerKey, nowMs, holdMs) => book.noteQuotaExhausted(providerKey, nowMs, holdMs),
    recordSuccess: (providerKey, nowMs) => store(providerKey, nowMs, book.recordSuccess(providerKey, nowMs)),
    recordFailure: (providerKey, nowMs, kind) => store(providerKey, nowMs, book.recordFailure(providerKey, nowMs, kind)),
  };
}

/** Re-export so F37 callers have one import surface for the single-provider probe. */
export { checkProviderHealth };
