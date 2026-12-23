import { inspect } from "node:util";

import { describe, expect, it, vi } from "vitest";

import { createLocalBoxAdapter, type FetchImpl } from "./adapters";
import { callModelGateway } from "./call";
import type { ProviderKey } from "@/contracts/keys";

import { CircuitBook, type HealthProbe } from "./circuit";
import {
  CONVERSATION_ID,
  FULL_COMPOSE_CHAIN,
  RUN_ID,
  answered,
  failed,
  fakeAdapter,
  fakeProbe,
  recordingMeter,
  registryOf,
  syntheticContext,
  testConfiguration,
  allProvidersOn,
} from "./gateway-fixtures";
import {
  InMemoryHealthObservationSink,
  isHealthCheckDue,
  readHealthSnapshot,
  runScheduledHealthChecks,
} from "./health";
import { selectModelRoute } from "./route";

/**
 * T-314 PR-2: F37 scheduled + passive health (plan §12.4 (b), §17.1).
 * Offline within one check interval; circuits open on repeated failures and close only after a
 * successful health check; no tenant knob re-opens a platform-taken-out provider.
 */

const T0 = 1_730_000_000_000;
const INTERVAL = 15_000;

describe("F37 scheduled health (plan §17.1: offline within one check interval)", () => {
  it("a box that stops answering is skipped within one check interval, with zero adapter calls", async () => {
    const book = new CircuitBook({
      openAfterFailures: 3,
      cooldownMs: 60_000,
      checkIntervalMs: INTERVAL,
    });
    const sink = new InMemoryHealthObservationSink();
    const probe = fakeProbe("local_box", { healthy: true });

    await runScheduledHealthChecks({
      providerKeys: ["local_box"],
      probes: registryOf(probe),
      book,
      nowMs: T0,
      sink,
    });
    expect(book.availability("local_box", T0 + 1)).toBe("available");
    expect(probe.healthChecks).toBe(1);

    // The box drops; the next due scheduled pass marks it offline without waiting for a call timeout.
    probe.healthy = false;
    expect(isHealthCheckDue(book, "local_box", T0 + INTERVAL, INTERVAL)).toBe(
      true,
    );
    await runScheduledHealthChecks({
      providerKeys: ["local_box"],
      probes: registryOf(probe),
      book,
      nowMs: T0 + INTERVAL,
      sink,
    });
    expect(probe.healthChecks).toBe(2);
    expect(book.availability("local_box", T0 + INTERVAL + 1)).toBe("unhealthy");

    const adapter = fakeAdapter("local_box", [
      answered("should-not-run", "open-weights-alpha"),
    ]);
    const result = await callModelGateway(
      {
        context: syntheticContext(),
        runId: RUN_ID,
        conversationId: CONVERSATION_ID,
        task: "compose",
        dataClass: "public",
        chain: ["local_box"],
        messages: [{ role: "user", text: "Q?" }],
        maxOutputUnits: 50,
        callTimeoutMs: 30_000,
        stageDeadlineMs: 60_000,
        nowMs: T0 + INTERVAL + 2,
      },
      {
        config: testConfiguration({
          openAfterFailures: 3,
          cooldownMs: 60_000,
          checkIntervalMs: INTERVAL,
        }),
        adapters: registryOf(adapter),
        health: book,
        meter: recordingMeter(),
        providerSwitches: allProvidersOn(),
        clock: () => T0 + INTERVAL + 2,
      },
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("no_eligible_provider");
    expect(result.skipped).toContainEqual({
      providerKey: "local_box",
      reason: "unhealthy",
    });
    expect(adapter.calls).toHaveLength(0);
    expect(
      sink.observations.some(
        (row) =>
          row.providerKey === "local_box" && row.observedBy === "scheduled",
      ),
    ).toBe(true);
  });

  it("a health endpoint that fails authentication reads as offline", async () => {
    const book = new CircuitBook({
      openAfterFailures: 3,
      cooldownMs: 60_000,
      checkIntervalMs: INTERVAL,
    });
    const probe = fakeProbe("local_box", { healthy: false });
    await runScheduledHealthChecks({
      providerKeys: ["local_box"],
      probes: registryOf(probe),
      book,
      nowMs: T0,
    });
    expect(book.availability("local_box", T0 + 1)).toBe("unhealthy");
    const snap = readHealthSnapshot(book, "local_box", T0 + 1);
    expect(snap.status).toBe("down");
    // Snapshot is audit-only: it may name a provider key, but never an employee-facing sentence.
    expect(JSON.stringify(snap)).not.toMatch(
      /DeepSeek|OpenRouter|Claude|Workers AI|please try|unavailable to you/i,
    );
  });

  it("a provider with no health probe is unknown, never reported healthy, and still routable", async () => {
    const book = new CircuitBook({
      openAfterFailures: 3,
      cooldownMs: 60_000,
      checkIntervalMs: INTERVAL,
    });
    await runScheduledHealthChecks({
      providerKeys: ["claude"],
      probes: registryOf(fakeProbe("workers_ai", { healthy: true })), // claude absent on purpose
      book,
      nowMs: T0,
    });
    // Claude has no health() by design; a scheduled pass must not take it out of every chain.
    expect(book.availability("claude", T0 + 1)).toBe("available");
    expect(readHealthSnapshot(book, "claude", T0 + 1).status).toBe("unknown");
  });

  it("a probe that throws reads as down and does not stop the pass", async () => {
    const book = new CircuitBook({
      openAfterFailures: 3,
      cooldownMs: 60_000,
      checkIntervalMs: INTERVAL,
    });
    const sink = new InMemoryHealthObservationSink();
    const results = await runScheduledHealthChecks({
      providerKeys: ["local_box", "workers_ai"],
      probes: new Map<ProviderKey, HealthProbe>([
        [
          "local_box" as const,
          {
            health: async (): Promise<boolean> => {
              throw new Error("tunnel reset");
            },
          },
        ],
        ["workers_ai" as const, fakeProbe("workers_ai", { healthy: true })],
      ]),
      book,
      nowMs: T0,
      sink,
    });
    expect(results.get("local_box")).toBe(false);
    expect(results.get("workers_ai")).toBe(true);
    expect(book.availability("local_box", T0 + 1)).toBe("unhealthy");
    expect(sink.observations.map((o) => o.status)).toEqual(["down", "healthy"]);
  });
});

describe("F37 health log carries no secret (packet T-314 failure box: no secret appears in a health log)", () => {
  /**
   * Console arguments as the console would print them. `inspect` at full depth renders an Error's
   * message, stack and cause even when it is nested in an object or array (`{ providerKey, error }`),
   * which JSON.stringify drops as `{}`.
   */
  function consoleText(args: readonly unknown[]): string {
    return args
      .map((arg) => (typeof arg === "string" ? arg : inspect(arg, { depth: Infinity })))
      .join(" ");
  }

  it("a probe error or 401 carrying a token never reaches the result, the sink or the console", async () => {
    // Assembled at runtime so the source never holds a token-shaped literal (secrets CI), mirroring
    // health-config-db.test.ts.
    const token = ["SYNTH", "SECRET", "TOKEN", "health", "probe"].join("-");
    const methods = ["log", "info", "warn", "error", "debug"] as const;
    const spies = methods.map((method) =>
      vi.spyOn(console, method).mockImplementation(() => undefined),
    );
    try {
      // local_box-style probe: the real adapter, whose Access secret is the token, and a tunnel that
      // fails authentication with the token echoed back in the 401 body and header.
      const localBoxRequests: RequestInit[] = [];
      const unauthorized: FetchImpl = async (_url, init) => {
        localBoxRequests.push(init ?? {});
        return Response.json(
          { error: `invalid Access token: Bearer ${token}` },
          { status: 401, headers: { "www-authenticate": `Bearer ${token}` } },
        );
      };
      const localBox = createLocalBoxAdapter({
        endpoint: { providerKey: "local_box", model: "open-weights-alpha" },
        baseUrl: "https://box-tunnel.example.internal",
        secrets: () => ({ tokenId: "synthetic-id", tokenSecret: token }),
        fetchImpl: unauthorized,
      });
      const thrown = new Error(`401 Unauthorized: Bearer ${token}`, {
        cause: new Error(`Authorization: Bearer ${token}`),
      });

      const book = new CircuitBook({
        openAfterFailures: 3,
        cooldownMs: 60_000,
        checkIntervalMs: INTERVAL,
      });
      const sink = new InMemoryHealthObservationSink();
      const results = await runScheduledHealthChecks({
        providerKeys: ["local_box", "workers_ai"],
        probes: new Map<ProviderKey, HealthProbe>([
          ["local_box" as const, localBox],
          [
            "workers_ai" as const,
            {
              health: async (): Promise<boolean> => {
                throw thrown;
              },
            },
          ],
        ]),
        book,
        nowMs: T0,
        sink,
      });

      // The probe really ran with the token, so its absence below is not an artefact of no call.
      expect(localBoxRequests).toHaveLength(1);
      expect(new Headers(localBoxRequests[0]?.headers).get("CF-Access-Client-Secret")).toBe(token);

      // A health endpoint that fails authentication reads as offline, as does a probe that throws.
      expect(results.get("local_box")).toBe(false);
      expect(results.get("workers_ai")).toBe(false);
      expect(sink.observations.map((o) => [o.providerKey, o.status])).toEqual([
        ["local_box", "down"],
        ["workers_ai", "down"],
      ]);

      expect(JSON.stringify([...results])).not.toContain(token);
      for (const observation of sink.observations) {
        expect(JSON.stringify(observation)).not.toContain(token);
      }
      for (const providerKey of ["local_box", "workers_ai"] as const) {
        expect(
          JSON.stringify(readHealthSnapshot(book, providerKey, T0 + 1)),
        ).not.toContain(token);
      }
      for (const spy of spies) {
        for (const call of spy.mock.calls) {
          expect(consoleText(call)).not.toContain(token);
        }
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("F37 circuit open/close (plan §12.4 (b))", () => {
  it("opens after repeated passive failures and closes only after cooldown and a successful health check", async () => {
    const book = new CircuitBook({
      openAfterFailures: 2,
      cooldownMs: 10_000,
      checkIntervalMs: INTERVAL,
    });
    const up = fakeProbe("workers_ai", { healthy: true });

    book.recordFailure("workers_ai", T0, "server_error");
    book.recordFailure("workers_ai", T0 + 1, "server_error");
    expect(book.availability("workers_ai", T0 + 2)).toBe("circuit_open");

    // Cooldown alone is half-open: one more failure re-opens; a successful scheduled check clears it.
    // Opened at T0+1 with cooldown 10_000 → half-open at T0+1+10_000.
    expect(book.availability("workers_ai", T0 + 1 + 10_000)).toBe("available");
    book.recordFailure("workers_ai", T0 + 1 + 10_001, "server_error");
    expect(book.availability("workers_ai", T0 + 1 + 10_002)).toBe(
      "circuit_open",
    );

    await runScheduledHealthChecks({
      providerKeys: ["workers_ai"],
      probes: registryOf(up),
      book,
      nowMs: T0 + 1 + 10_003,
    });
    expect(book.availability("workers_ai", T0 + 1 + 10_004)).toBe("available");
  });

  it("a failing scheduled pass after the cooldown keeps a passively opened circuit open, and says so", async () => {
    const COOLDOWN = 60_000;
    const book = new CircuitBook({
      openAfterFailures: 3,
      cooldownMs: COOLDOWN,
      checkIntervalMs: INTERVAL,
    });
    const sink = new InMemoryHealthObservationSink();
    const probe = fakeProbe("local_box", { healthy: false });

    book.recordFailure("local_box", T0, "server_error");
    book.recordFailure("local_box", T0, "server_error");
    book.recordFailure("local_box", T0, "server_error");
    expect(book.snapshot("local_box").state).toBe("open");

    // The pass lands exactly when the cooldown has elapsed; the provider is still down.
    await runScheduledHealthChecks({
      providerKeys: ["local_box"],
      probes: registryOf(probe),
      book,
      nowMs: T0 + COOLDOWN,
      sink,
    });
    expect(probe.healthChecks).toBe(1);
    expect(sink.observations).toHaveLength(1);
    expect(sink.observations[0]).toMatchObject({
      providerKey: "local_box",
      status: "down",
      circuitOpen: true,
      observedBy: "scheduled",
    });

    // The next user call must skip the dead provider, not be sent to it as a "probe".
    expect(book.availability("local_box", T0 + COOLDOWN + 1)).not.toBe(
      "available",
    );
    const snap = readHealthSnapshot(book, "local_box", T0 + COOLDOWN + 1);
    expect(snap.circuitOpen).toBe(true);
    expect(snap.status).toBe("down");
    const decision = selectModelRoute(
      {
        task: "compose",
        dataClass: "public",
        chain: ["local_box", "workers_ai"],
        nowMs: T0 + COOLDOWN + 2,
      },
      {
        config: testConfiguration({
          openAfterFailures: 3,
          cooldownMs: COOLDOWN,
          checkIntervalMs: INTERVAL,
        }),
        health: book,
        adapters: registryOf(
          fakeAdapter("local_box", [failed("connection")]),
          fakeAdapter("workers_ai", [answered("ok", "hosted-beta")]),
        ),
      },
    );
    expect(decision.eligible.map((e) => e.providerKey)).toEqual(["workers_ai"]);
  });

  it("a later successful scheduled probe makes that provider available again", async () => {
    const COOLDOWN = 60_000;
    const book = new CircuitBook({
      openAfterFailures: 3,
      cooldownMs: COOLDOWN,
      checkIntervalMs: INTERVAL,
    });
    const sink = new InMemoryHealthObservationSink();
    const probe = fakeProbe("local_box", { healthy: false });

    book.recordFailure("local_box", T0, "server_error");
    book.recordFailure("local_box", T0, "server_error");
    book.recordFailure("local_box", T0, "server_error");
    await runScheduledHealthChecks({
      providerKeys: ["local_box"],
      probes: registryOf(probe),
      book,
      nowMs: T0 + COOLDOWN,
      sink,
    });
    expect(book.availability("local_box", T0 + COOLDOWN + 1)).not.toBe(
      "available",
    );

    probe.healthy = true;
    await runScheduledHealthChecks({
      providerKeys: ["local_box"],
      probes: registryOf(probe),
      book,
      nowMs: T0 + COOLDOWN + INTERVAL,
      sink,
    });
    expect(book.availability("local_box", T0 + COOLDOWN + INTERVAL + 1)).toBe(
      "available",
    );
    expect(sink.observations.map((o) => [o.status, o.circuitOpen])).toEqual([
      ["down", true],
      ["healthy", false],
    ]);
    expect(
      readHealthSnapshot(book, "local_box", T0 + COOLDOWN + INTERVAL + 1)
        .circuitOpen,
    ).toBe(false);
  });

  it("an open circuit skips that provider for every tenant; no tenant setting re-opens it", () => {
    const book = new CircuitBook({
      openAfterFailures: 1,
      cooldownMs: 60_000,
      checkIntervalMs: INTERVAL,
    });
    book.recordFailure("local_box", T0, "server_error");

    const company1 = selectModelRoute(
      {
        task: "compose",
        dataClass: "public",
        chain: ["local_box", "workers_ai"],
        nowMs: T0 + 1,
      },
      {
        config: testConfiguration({
          openAfterFailures: 1,
          cooldownMs: 60_000,
          checkIntervalMs: INTERVAL,
        }),
        health: book,
        adapters: registryOf(
          fakeAdapter("local_box", [failed("connection")]),
          fakeAdapter("workers_ai", [answered("ok", "hosted-beta")]),
        ),
      },
    );
    const company2 = selectModelRoute(
      {
        task: "compose",
        dataClass: "public",
        chain: ["local_box", "workers_ai"],
        nowMs: T0 + 1,
        // A tenant policy that "approves" the box still cannot reopen a platform-open circuit.
        tenantPolicy: {
          public: [
            "local_box",
            "workers_ai",
            "claude",
            "deepseek",
            "openrouter",
          ],
        },
      },
      {
        config: testConfiguration({
          openAfterFailures: 1,
          cooldownMs: 60_000,
          checkIntervalMs: INTERVAL,
        }),
        health: book,
        adapters: registryOf(
          fakeAdapter("local_box", [failed("connection")]),
          fakeAdapter("workers_ai", [answered("ok", "hosted-beta")]),
        ),
      },
    );

    expect(company1.skipped).toContainEqual({
      providerKey: "local_box",
      reason: "circuit_open",
    });
    expect(company2.skipped).toContainEqual({
      providerKey: "local_box",
      reason: "circuit_open",
    });
    expect(company1.eligible.map((e) => e.providerKey)).toEqual(["workers_ai"]);
    expect(company2.eligible.map((e) => e.providerKey)).toEqual(["workers_ai"]);
  });

  it("an expert chain that lists the open-circuit provider first still skips it", () => {
    const config = testConfiguration({
      openAfterFailures: 1,
      cooldownMs: 60_000,
      checkIntervalMs: INTERVAL,
    });
    const book = new CircuitBook({
      openAfterFailures: 1,
      cooldownMs: 60_000,
      checkIntervalMs: INTERVAL,
    });
    book.recordFailure("local_box", T0, "server_error");
    const adapters = registryOf(
      fakeAdapter("local_box", [failed("connection")]),
      fakeAdapter("workers_ai", [answered("ok", "hosted-beta")]),
    );

    const decision = selectModelRoute(
      {
        task: "compose",
        dataClass: "public",
        // The expert pins the box as its first (and preferred) provider.
        chain: ["local_box", "workers_ai"],
        nowMs: T0 + 1,
      },
      { config, health: book, adapters },
    );
    expect(decision.skipped).toContainEqual({
      providerKey: "local_box",
      reason: "circuit_open",
    });
    expect(decision.eligible.map((e) => e.providerKey)).toEqual(["workers_ai"]);

    // An expert chain of only the open provider yields nothing, not a forced pick.
    const only = selectModelRoute(
      {
        task: "compose",
        dataClass: "public",
        chain: ["local_box"],
        nowMs: T0 + 1,
      },
      { config, health: book, adapters },
    );
    expect(only.eligible).toEqual([]);
    expect(only.skipped).toContainEqual({
      providerKey: "local_box",
      reason: "circuit_open",
    });
  });

  it("passive error-rate opens the circuit from call failures without a scheduled probe", () => {
    const book = new CircuitBook({
      openAfterFailures: 2,
      cooldownMs: 30_000,
      checkIntervalMs: INTERVAL,
    });
    book.recordFailure("deepseek", T0, "server_error");
    expect(book.availability("deepseek", T0 + 1)).toBe("available");
    book.recordFailure("deepseek", T0 + 2, "server_error");
    expect(book.availability("deepseek", T0 + 3)).toBe("circuit_open");
    const snap = readHealthSnapshot(book, "deepseek", T0 + 3);
    expect(snap.circuitOpen).toBe(true);
    expect(snap.observedBy).toBe("passive");
  });
});

describe("F37 does not relax clearance while unhealthy", () => {
  it("client_confidential never gains DeepSeek/OpenRouter when the box is down", () => {
    const book = new CircuitBook({
      openAfterFailures: 1,
      cooldownMs: 60_000,
      checkIntervalMs: INTERVAL,
    });
    book.noteScheduledProbe("local_box", false, T0);

    const decision = selectModelRoute(
      {
        task: "compose",
        dataClass: "client_confidential",
        chain: FULL_COMPOSE_CHAIN,
        nowMs: T0 + 1,
      },
      {
        config: testConfiguration({
          openAfterFailures: 1,
          cooldownMs: 60_000,
          checkIntervalMs: INTERVAL,
        }),
        health: book,
        adapters: registryOf(
          fakeAdapter("local_box", [answered("no", "open-weights-alpha")]),
          fakeAdapter("claude", [answered("yes", "hosted-gamma")]),
          fakeAdapter("deepseek", [answered("leak", "hosted-delta")]),
          fakeAdapter("openrouter", [answered("leak", "hosted-epsilon")]),
        ),
      },
    );

    expect(decision.skipped).toContainEqual({
      providerKey: "local_box",
      reason: "unhealthy",
    });
    expect(decision.eligible.map((e) => e.providerKey)).toEqual(["claude"]);
    expect(decision.eligible.map((e) => e.providerKey)).not.toContain(
      "deepseek",
    );
    expect(decision.eligible.map((e) => e.providerKey)).not.toContain(
      "openrouter",
    );
  });
});
