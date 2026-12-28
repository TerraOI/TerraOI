import { describe, expect, it } from "vitest";

import { fakeProbe, registryOf, type FakeProbe } from "./gateway-fixtures";
import { CircuitBook, checkProviderHealth } from "./circuit";

/**
 * F37 circuit state (plan §12.4 chain walking (b): "A circuit opens after repeated failures and
 * closes after a cooldown and successful health check (F37)").
 */

const T0 = 1_730_000_000_000;

describe("circuit state (plan §12.4 (b))", () => {
  it("opens only after repeated failures, not on the first one", () => {
    const book = new CircuitBook({ openAfterFailures: 2, cooldownMs: 30_000 });
    book.recordFailure("local_box", T0, "server_error");
    expect(book.availability("local_box", T0 + 1)).toBe("available");
    book.recordFailure("local_box", T0 + 1, "server_error");
    expect(book.availability("local_box", T0 + 2)).toBe("circuit_open");
  });

  it("a success before the threshold resets the failure count", () => {
    const book = new CircuitBook({ openAfterFailures: 2, cooldownMs: 30_000 });
    book.recordFailure("local_box", T0, "server_error");
    book.recordSuccess("local_box", T0 + 1);
    book.recordFailure("local_box", T0 + 2, "server_error");
    expect(book.availability("local_box", T0 + 3)).toBe("available");
  });

  it("a timeout counts as a failure: nothing came back, so nothing proves the route is alive", () => {
    const book = new CircuitBook({ openAfterFailures: 1, cooldownMs: 30_000 });
    book.recordFailure("workers_ai", T0, "timeout");
    expect(book.availability("workers_ai", T0)).toBe("circuit_open");
  });

  it("an open circuit stays open through the cooldown and becomes usable after it", () => {
    const book = new CircuitBook({ openAfterFailures: 1, cooldownMs: 10_000 });
    book.recordFailure("local_box", T0, "server_error");
    expect(book.availability("local_box", T0 + 9_000)).toBe("circuit_open");
    expect(book.availability("local_box", T0 + 10_000)).toBe("available");
  });

  it("closes after a successful health check even while the cooldown is running", () => {
    const book = new CircuitBook({ openAfterFailures: 1, cooldownMs: 60_000 });
    book.recordFailure("local_box", T0, "server_error");
    expect(book.availability("local_box", T0 + 1)).toBe("circuit_open");
    book.noteHealthCheck("local_box", true, T0 + 2);
    expect(book.availability("local_box", T0 + 3)).toBe("available");
  });

  it("a failed health check keeps the circuit open and restarts the cooldown window", () => {
    const book = new CircuitBook({ openAfterFailures: 1, cooldownMs: 10_000 });
    book.recordFailure("local_box", T0, "server_error");
    book.noteHealthCheck("local_box", false, T0 + 9_000);
    expect(book.availability("local_box", T0 + 15_000)).toBe("circuit_open");
    expect(book.availability("local_box", T0 + 18_999)).toBe("circuit_open");
    expect(book.availability("local_box", T0 + 19_000)).toBe("available");
  });

  it("the cooldown probe re-opens the circuit when the next attempt fails again", () => {
    const book = new CircuitBook({ openAfterFailures: 1, cooldownMs: 10_000 });
    book.recordFailure("local_box", T0, "server_error");
    expect(book.availability("local_box", T0 + 10_000)).toBe("available");
    book.recordFailure("local_box", T0 + 10_001, "server_error");
    expect(book.availability("local_box", T0 + 15_000)).toBe("circuit_open");
  });

  it("a failed scheduled probe on an open circuit restarts the cooldown instead of half-opening", () => {
    const book = new CircuitBook({ openAfterFailures: 1, cooldownMs: 10_000 });
    book.recordFailure("local_box", T0, "server_error");
    // The scheduled pass lands exactly when the cooldown elapses and the provider is still down.
    book.noteScheduledProbe("local_box", false, T0 + 10_000);
    expect(book.availability("local_box", T0 + 10_000)).toBe("circuit_open");
    expect(book.availability("local_box", T0 + 19_999)).toBe("circuit_open");
    expect(book.snapshot("local_box").lastProbeHealthy).toBe(false);
    // A later successful probe closes it.
    book.noteScheduledProbe("local_box", true, T0 + 20_000);
    expect(book.availability("local_box", T0 + 20_001)).toBe("available");
  });

  it("one provider's circuit never affects another provider's chain entry", () => {
    const book = new CircuitBook({ openAfterFailures: 1, cooldownMs: 30_000 });
    book.recordFailure("local_box", T0, "server_error");
    expect(book.availability("local_box", T0 + 1)).toBe("circuit_open");
    expect(book.availability("workers_ai", T0 + 1)).toBe("available");
  });

  it("quota state is reported separately from the circuit", () => {
    const book = new CircuitBook();
    expect(book.quotaExhausted("workers_ai", T0)).toBe(false);
    book.noteQuotaExhausted("workers_ai", T0);
    expect(book.quotaExhausted("workers_ai", T0)).toBe(true);
    expect(book.availability("workers_ai", T0)).toBe("available");
  });

  describe("a provider is out of quota for a window, not for the isolate's life (issue #533)", () => {
    const HOUR = 3_600_000;

    it("lasts the configured cooldown when the provider names no window", () => {
      const book = new CircuitBook({ cooldownMs: 45_000 });
      book.noteQuotaExhausted("claude", T0);
      expect(book.quotaExhausted("claude", T0 + 44_999)).toBe(true);
      expect(book.quotaExhausted("claude", T0 + 45_000)).toBe(false);
      expect(book.quotaExhausted("workers_ai", T0)).toBe(false);
    });

    it("defaults to 60 seconds", () => {
      const book = new CircuitBook();
      book.noteQuotaExhausted("claude", T0);
      expect(book.quotaExhausted("claude", T0 + 59_999)).toBe(true);
      expect(book.quotaExhausted("claude", T0 + 60_000)).toBe(false);
    });

    it("lasts the window it is given, capped at one hour", () => {
      const book = new CircuitBook({ cooldownMs: 45_000 });
      book.noteQuotaExhausted("claude", T0, 5_000);
      expect(book.quotaExhausted("claude", T0 + 4_999)).toBe(true);
      expect(book.quotaExhausted("claude", T0 + 5_000)).toBe(false);
      book.noteQuotaExhausted("workers_ai", T0, 24 * HOUR);
      expect(book.quotaExhausted("workers_ai", T0 + HOUR - 1)).toBe(true);
      expect(book.quotaExhausted("workers_ai", T0 + HOUR)).toBe(false);
    });

    it("a shorter window from another call in flight does not cut a longer one short", () => {
      const book = new CircuitBook({ cooldownMs: 45_000 });
      book.noteQuotaExhausted("claude", T0, HOUR);
      book.noteQuotaExhausted("claude", T0 + 1);
      expect(book.quotaExhausted("claude", T0 + HOUR - 1)).toBe(true);
    });

    it("a later success clears the mark; a failure does not", () => {
      const book = new CircuitBook();
      book.noteQuotaExhausted("claude", T0, HOUR);
      book.recordFailure("claude", T0 + 1, "invalid_output");
      expect(book.quotaExhausted("claude", T0 + 2)).toBe(true);
      book.recordSuccess("claude", T0 + 3);
      expect(book.quotaExhausted("claude", T0 + 4)).toBe(false);
    });
  });

  it("checkProviderHealth asks the adapter's health endpoint and records what it saw (F37)", async () => {
    const book = new CircuitBook({ openAfterFailures: 1, cooldownMs: 60_000 });
    const down = fakeProbe("local_box", { healthy: false });
    const up = fakeProbe("local_box", { healthy: true });
    book.recordFailure("local_box", T0, "server_error");

    expect(await checkProviderHealth("local_box", { probes: registryOf(down), book, nowMs: T0 + 1 })).toBe(false);
    expect(book.availability("local_box", T0 + 2)).toBe("circuit_open");
    expect(down.healthChecks).toBe(1);

    expect(await checkProviderHealth("local_box", { probes: registryOf(up), book, nowMs: T0 + 3 })).toBe(true);
    expect(book.availability("local_box", T0 + 4)).toBe("available");
  });

  it("a provider with no health endpoint is reported unhealthy, never assumed healthy", async () => {
    const book = new CircuitBook();
    const healthy = await checkProviderHealth("claude", { probes: registryOf<FakeProbe>(), book, nowMs: T0 });
    expect(healthy).toBe(false);
    expect(book.snapshot("claude").state).toBe("open");
  });
});

/**
 * Issue #606: the book is keyed by provider and shared by every tenant in the isolate, so a failure
 * one payload caused must not count toward taking that provider away from everyone else.
 */
describe("what a call did to the circuit is reported once per outage (#1036)", () => {
  const fail = (book: CircuitBook, atMs: number) => book.recordFailure("local_box", atMs, "timeout");

  it("many failures and failed trials after a cooldown are one opening, and the next success one closing", () => {
    const book = new CircuitBook({ openAfterFailures: 2, cooldownMs: 1_000 });
    expect([fail(book, 0), fail(book, 1), fail(book, 2)]).toEqual([undefined, "opened", undefined]);
    // Half-open: the trial call fails, and the circuit opens again within the same outage.
    expect(book.availability("local_box", 5_000)).toBe("available");
    expect(fail(book, 5_000)).toBeUndefined();
    expect(book.availability("local_box", 5_001)).toBe("circuit_open");

    expect(book.availability("local_box", 9_000)).toBe("available");
    expect([book.recordSuccess("local_box", 9_000), book.recordSuccess("local_box", 9_001)]).toEqual(["closed", undefined]);
    expect([fail(book, 9_002), fail(book, 9_003)]).toEqual([undefined, "opened"]);
  });

  it("a success with no outage before it, and a failure that is not the provider's, change nothing", () => {
    const book = new CircuitBook({ openAfterFailures: 1 });
    expect(book.recordSuccess("claude", 0)).toBeUndefined();
    expect(book.recordFailure("claude", 1, "invalid_output")).toBeUndefined();
  });
});

describe("only provider faults move the circuit (issue #606)", () => {
  const POLICY = { openAfterFailures: 3, cooldownMs: 10_000 };

  it.each(["context_overflow", "invalid_output", "possibly_truncated", "invalid_request"] as const)(
    "three %s failures leave the circuit available",
    (kind) => {
      const book = new CircuitBook(POLICY);
      for (let i = 0; i < 3; i += 1) book.recordFailure("local_box", T0 + i, kind);
      expect(book.availability("local_box", T0 + 3)).toBe("available");
      expect(book.snapshot("local_box").consecutiveFailures).toBe(0);
    },
  );

  it("a payload failure between two provider failures neither resets nor advances the count", () => {
    const book = new CircuitBook(POLICY);
    book.recordFailure("local_box", T0, "server_error");
    book.recordFailure("local_box", T0 + 1, "server_error");
    book.recordFailure("local_box", T0 + 2, "invalid_output");
    expect(book.snapshot("local_box").consecutiveFailures).toBe(2);
    expect(book.availability("local_box", T0 + 3)).toBe("available");
    book.recordFailure("local_box", T0 + 4, "server_error");
    expect(book.availability("local_box", T0 + 5)).toBe("circuit_open");
  });

  it.each(["connection", "timeout", "rate_limited", "server_error", "provider_denied"] as const)(
    "three %s failures still open the circuit",
    (kind) => {
      const book = new CircuitBook(POLICY);
      for (let i = 0; i < 3; i += 1) book.recordFailure("local_box", T0 + i, kind);
      expect(book.availability("local_box", T0 + 3)).toBe("circuit_open");
    },
  );

  it("a payload failure on the cooldown probe does not re-open the circuit", () => {
    const book = new CircuitBook(POLICY);
    for (let i = 0; i < 3; i += 1) book.recordFailure("local_box", T0, "server_error");
    expect(book.availability("local_box", T0 + 10_000)).toBe("available");
    book.recordFailure("local_box", T0 + 10_001, "context_overflow");
    expect(book.availability("local_box", T0 + 10_002)).toBe("available");
    // The probe is still unproven: the next provider fault re-opens at once.
    book.recordFailure("local_box", T0 + 10_003, "server_error");
    expect(book.availability("local_box", T0 + 10_004)).toBe("circuit_open");
  });
});
