import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

import type { ProviderKey } from "@/contracts/keys";

import { callModelGateway, type GatewayDeps, type ModelCallInput } from "./call";
import { CircuitBook } from "./circuit";
import {
  allProvidersOn,
  answered,
  CONVERSATION_ID,
  fakeAdapter,
  FULL_COMPOSE_CHAIN,
  recordingMeter,
  registryOf,
  RUN_ID,
  syntheticContext,
  testConfiguration,
} from "./gateway-fixtures";
import type { ConfigSql } from "./health-config-db";
import { createProviderSwitchReader, type ProviderSwitchReader, type ProviderSwitchState } from "./provider-switch";
import { selectModelRoute } from "./route";

/**
 * #297 D-14, ruled by the owner on 2026-12-20: the provider kill switch (plan §17.1, #74) is read on
 * **every** gateway call, and a switched-off provider is dropped from the chain like an open circuit.
 * If the switch cannot be read, the call is refused: an outage of the settings store must never let
 * a switched-off provider through.
 */

const T0 = 1_730_000_000_000;
const echo = z.object({ answer: z.string() });

type Call = { sql: string; values: unknown[] };

function recordingSql(handler: (call: Call) => Promise<Record<string, unknown>[]>) {
  const calls: Call[] = [];
  let ended = 0;
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce((acc, part, i) => acc + part + (i < values.length ? `$${i + 1}` : ""), "");
    const call = { sql: text.replace(/\s+/g, " ").trim(), values };
    calls.push(call);
    return handler(call);
  }) as ConfigSql;
  sql.end = async () => {
    ended += 1;
  };
  return { sql, calls, ended: () => ended };
}

function statesFrom(rows: Record<string, string>) {
  return async (call: Call) =>
    call.sql.includes("provider_switch_state_v1")
      ? Object.entries(rows).map(([provider_key, state]) => ({ provider_key, state }))
      : [];
}

describe("createProviderSwitchReader — CONFIG_DB (#297 D-14)", () => {
  it("reads every asked provider through provider_switch_state_v1 as toi_gateway_config, in one round trip", async () => {
    const { sql, calls, ended } = recordingSql(statesFrom({ local_box: "on", claude: "off" }));
    const reader = createProviderSwitchReader({ openSql: () => sql });
    const states = await reader.states(["local_box", "claude"]);
    expect([...states.entries()]).toEqual([
      ["local_box", "on"],
      ["claude", "off"],
    ]);
    const statements = calls.map((call) => call.sql);
    expect(statements[0]).toBe("begin read only");
    expect(statements[1]).toBe("set local role toi_gateway_config");
    expect(statements.filter((text) => text.includes("provider_switch_state_v1"))).toHaveLength(1);
    expect(calls.find((call) => call.sql.includes("provider_switch_state_v1"))?.values).toEqual([["local_box", "claude"]]);
    expect(statements.at(-1)).toBe("commit");
    expect(ended()).toBe(1);
  });

  it("with CONFIG_DB unbound the reader exists and refuses, so the call is refused (fail closed)", async () => {
    await expect(createProviderSwitchReader({}).states(["local_box"])).rejects.toThrow();
    await expect(createProviderSwitchReader({ binding: null }).states(["local_box"])).rejects.toThrow();
  });

  it.each([
    ["a state outside on/off", { local_box: "paused" }],
    ["a provider missing from the answer", {}],
    ["a provider that was not asked for", { local_box: "on", openrouter: "on" }],
  ])("refuses %s rather than guessing", async (_label, rows) => {
    const { sql } = recordingSql(statesFrom(rows));
    await expect(createProviderSwitchReader({ openSql: () => sql }).states(["local_box"])).rejects.toThrow();
  });

  it("a database error is refused with no connection detail, and the client is still closed", async () => {
    // Assembled at runtime so the secrets scan (TruffleHog) does not read it as a credential.
    const secret = ["postgres", "ql://synthetic-user:synthetic-pass@", "config-db.invalid/db"].join("");
    const { sql, ended } = recordingSql(async (call) => {
      if (call.sql.includes("provider_switch_state_v1")) throw new Error(`connect failed for ${secret}`);
      return [];
    });
    const reader = createProviderSwitchReader({ openSql: () => sql, binding: { connectionString: secret } });
    const error = await reader.states(["local_box"]).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    expect(String((error as Error).message)).not.toContain("synthetic-pass");
    expect(ended()).toBe(1);
  });

  it("refuses a malformed provider key before any query", async () => {
    const { sql, calls } = recordingSql(statesFrom({}));
    await expect(createProviderSwitchReader({ openSql: () => sql }).states(["Not A Key" as ProviderKey])).rejects.toThrow();
    expect(calls).toHaveLength(0);
  });
});

describe("selectModelRoute — a switched-off provider is skipped (#297 D-14)", () => {
  const deps = (switches: ReadonlyMap<ProviderKey, ProviderSwitchState>) => ({
    config: testConfiguration(),
    health: new CircuitBook({ openAfterFailures: 2, cooldownMs: 30_000 }),
    adapters: { has: () => true },
    switches,
  });

  it("drops an off provider with reason switched_off and keeps the rest in cost order", () => {
    const switches = new Map<ProviderKey, ProviderSwitchState>([
      ["local_box", "off"],
      ["workers_ai", "on"],
      ["claude", "on"],
      ["deepseek", "on"],
      ["openrouter", "on"],
    ]);
    const decision = selectModelRoute({ task: "compose", dataClass: "public", chain: FULL_COMPOSE_CHAIN, nowMs: T0 }, deps(switches));
    expect(decision.eligible.map((entry) => entry.providerKey)).toEqual(["workers_ai", "claude", "deepseek", "openrouter"]);
    expect(decision.skipped).toContainEqual({ providerKey: "local_box", reason: "switched_off" });
  });

  it("a provider the switch map does not mention is treated as off", () => {
    const switches = new Map<ProviderKey, ProviderSwitchState>([["local_box", "on"]]);
    const decision = selectModelRoute({ task: "compose", dataClass: "public", chain: FULL_COMPOSE_CHAIN, nowMs: T0 }, deps(switches));
    expect(decision.eligible.map((entry) => entry.providerKey)).toEqual(["local_box"]);
    expect(decision.skipped.filter((skip) => skip.reason === "switched_off").map((skip) => skip.providerKey)).toEqual([
      "workers_ai",
      "claude",
      "deepseek",
      "openrouter",
    ]);
  });
});

describe("callModelGateway reads the switch on every call (#297 D-14)", () => {
  function input(): ModelCallInput<{ answer: string }> {
    return {
      context: syntheticContext(),
      runId: RUN_ID,
      conversationId: CONVERSATION_ID,
      task: "compose",
      dataClass: "public",
      messages: [{ role: "user", text: "What is the site procedure?" }],
      maxOutputUnits: 600,
      callTimeoutMs: 5_000,
      stageDeadlineMs: 30_000,
      chain: FULL_COMPOSE_CHAIN,
      outputSchema: echo,
      nowMs: T0,
    };
  }

  function harness(providerSwitches: ProviderSwitchReader) {
    const ok = answered(JSON.stringify({ answer: "Step 1." }), "synthetic-model");
    const adapters = (["local_box", "workers_ai", "claude", "deepseek", "openrouter"] as const).map((key) => fakeAdapter(key, [ok]));
    const meter = recordingMeter();
    const deps: GatewayDeps = {
      config: testConfiguration({ openAfterFailures: 2, cooldownMs: 30_000 }),
      adapters: registryOf(...adapters),
      health: new CircuitBook({ openAfterFailures: 2, cooldownMs: 30_000 }),
      meter,
      providerSwitches,
    };
    const callsTo = (key: ProviderKey) => adapters.find((adapter) => adapter.providerKey === key)?.calls.length ?? -1;
    return { deps, meter, callsTo };
  }

  it("a switched-off provider gets zero requests; the next tier answers and the skip is audited", async () => {
    const h = harness(allProvidersOn({ local_box: "off" }));
    const result = await callModelGateway(input(), h.deps);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.providerKey).toBe("workers_ai");
    expect(h.callsTo("local_box")).toBe(0);
    expect(result.skipped).toContainEqual({ providerKey: "local_box", reason: "switched_off" });
  });

  it("asks for exactly the chain's providers, once per call", async () => {
    const asked: ProviderKey[][] = [];
    const base = allProvidersOn();
    const h = harness({
      states: async (keys) => {
        asked.push([...keys]);
        return base.states(keys);
      },
    });
    await callModelGateway(input(), h.deps);
    await callModelGateway(input(), h.deps);
    expect(asked).toEqual([FULL_COMPOSE_CHAIN, FULL_COMPOSE_CHAIN]);
  });

  it("a flip between two calls takes effect on the next call, with no rebuild", async () => {
    const states: Record<string, ProviderSwitchState> = {};
    const h = harness({ states: async (keys) => allProvidersOn(states).states(keys) });
    const before = await callModelGateway(input(), h.deps);
    states.local_box = "off";
    const after = await callModelGateway(input(), h.deps);
    expect(before.ok && before.providerKey).toBe("local_box");
    expect(after.ok && after.providerKey).toBe("workers_ai");
    expect(h.callsTo("local_box")).toBe(1);
  });

  it("an unreadable switch refuses the call before anything is reserved or sent", async () => {
    const h = harness({
      states: async () => {
        throw new Error("CONFIG_DB unreachable");
      },
    });
    const result = await callModelGateway(input(), h.deps);
    expect(result).toMatchObject({ ok: false, status: "unavailable", reason: "provider_switch_unreadable", attempts: [] });
    for (const key of FULL_COMPOSE_CHAIN) expect(h.callsTo(key)).toBe(0);
    expect(h.meter.reserveCalls).toEqual([]);
  });

  describe("the stage deadline bounds the switch read", () => {
    const REFUSED = { ok: false, status: "unavailable", reason: "provider_switch_unreadable", attempts: [], skipped: [] };
    type States = Awaited<ReturnType<ProviderSwitchReader["states"]>>;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: T0 });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    /** Starts a call without awaiting it, so a call that hangs fails an assertion, not the runner. */
    function start(h: ReturnType<typeof harness>) {
      const seen: { result?: Awaited<ReturnType<typeof callModelGateway>> } = {};
      void callModelGateway(input(), h.deps).then((result) => {
        seen.result = result;
      });
      return seen;
    }

    function expectNothingSpent(h: ReturnType<typeof harness>) {
      for (const key of FULL_COMPOSE_CHAIN) expect(h.callsTo(key)).toBe(0);
      expect(h.meter.reserveCalls).toEqual([]);
    }

    it("a read that never settles refuses the call at the deadline, with nothing reserved or sent", async () => {
      const h = harness({ states: () => new Promise(() => undefined) });
      const seen = start(h);
      await vi.advanceTimersByTimeAsync(29_999);
      expect(seen.result).toBeUndefined();
      await vi.advanceTimersByTimeAsync(1);
      expect(seen.result).toMatchObject(REFUSED);
      expectNothingSpent(h);
      expect(vi.getTimerCount()).toBe(0);
    });

    it("measures the time left on the injected clock", async () => {
      const h = harness({ states: () => new Promise(() => undefined) });
      const readings = [T0, T0 + 29_000];
      h.deps.clock = () => readings.shift() ?? T0 + 30_000;
      const seen = start(h);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(seen.result).toMatchObject(REFUSED);
    });

    it("a read that rejects after the deadline is not an unhandled rejection", async () => {
      const unhandled: unknown[] = [];
      const note = (reason: unknown) => unhandled.push(reason);
      process.on("unhandledRejection", note);
      try {
        let rejectRead: (reason: Error) => void = () => undefined;
        const h = harness({
          states: () =>
            new Promise((_resolve, reject) => {
              rejectRead = reject;
            }),
        });
        const seen = start(h);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(seen.result).toMatchObject(REFUSED);
        rejectRead(new Error("CONFIG_DB closed late"));
        // Node reports an unhandled rejection after the microtasks drain, so wait a real turn.
        await new Promise((resolve) => setImmediate(resolve));
        expect(unhandled).toEqual([]);
        expectNothingSpent(h);
      } finally {
        process.off("unhandledRejection", note);
      }
    });

    it("a slow read inside the deadline still answers and leaves no timer", async () => {
      const h = harness({
        states: (keys) =>
          new Promise<States>((resolve) => {
            setTimeout(() => resolve(new Map(keys.map((key) => [key, "on" as const]))), 20_000);
          }),
      });
      const seen = start(h);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(seen.result).toMatchObject({ ok: true, providerKey: "local_box" });
      expect(vi.getTimerCount()).toBe(0);
    });

    it("a read that fails in time leaves no timer", async () => {
      const h = harness({ states: () => Promise.reject(new Error("CONFIG_DB unreachable")) });
      const seen = start(h);
      await vi.advanceTimersByTimeAsync(0);
      expect(seen.result).toMatchObject(REFUSED);
      expect(vi.getTimerCount()).toBe(0);
    });
  });

  it("every provider switched off is no_eligible_provider, with each skip recorded", async () => {
    const off = Object.fromEntries(FULL_COMPOSE_CHAIN.map((key) => [key, "off" as const]));
    const h = harness(allProvidersOn(off));
    const result = await callModelGateway(input(), h.deps);
    expect(result).toMatchObject({ ok: false, reason: "no_eligible_provider" });
    if (result.ok) return;
    expect(result.skipped.map((skip) => skip.reason)).toEqual(FULL_COMPOSE_CHAIN.map(() => "switched_off"));
  });
});
