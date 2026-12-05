import { describe, expect, it, vi } from "vitest";

import {
  createHealthObservationSinkFromConfigDb,
  createRecordProviderHealthExecFromSql,
  type ConfigSql,
} from "./health-config-db";
import { observationToRecordArgs } from "./health-persist";
import type { HealthObservation } from "./health";

/**
 * T-314 PR-5: CONFIG_DB → createPersistingHealthObservationSink (#134 / F37).
 */

const SAMPLE: HealthObservation = {
  providerKey: "local_box",
  checkedAtMs: 1_730_000_015_000,
  status: "down",
  latencyMs: 42,
  circuitOpen: true,
  observedBy: "scheduled",
};

type Call = { sql: string; values: unknown[] };

function recordingSql(handler: (call: Call) => Promise<Record<string, unknown>[]>): {
  sql: ConfigSql;
  calls: Call[];
} {
  const calls: Call[] = [];
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce(
      (acc, part, index) => acc + part + (index < values.length ? `$${index + 1}` : ""),
      "",
    );
    const call = { sql: text.replace(/\s+/g, " ").trim(), values };
    calls.push(call);
    return handler(call);
  }) as ConfigSql;
  sql.end = async () => undefined;
  return { sql, calls };
}

describe("createRecordProviderHealthExecFromSql — CONFIG_DB Hyperdrive carrier", () => {
  it("returns null when CONFIG_DB is not bound (fail closed, not an in-memory substitute)", () => {
    expect(createRecordProviderHealthExecFromSql({})).toBeNull();
    expect(createRecordProviderHealthExecFromSql({ binding: null })).toBeNull();
  });

  it("calls record_provider_health_v1 once per record with bound parameters and sets toi_gateway_config", async () => {
    const { sql, calls } = recordingSql(async () => []);
    const exec = createRecordProviderHealthExecFromSql({ openSql: () => sql });
    expect(exec).not.toBeNull();

    const args = observationToRecordArgs(SAMPLE);
    await exec!(args);

    expect(calls.length).toBeGreaterThanOrEqual(3);
    const writer = calls.find((c) => c.sql.includes("record_provider_health_v1"));
    expect(writer).toBeDefined();
    expect(writer?.sql).not.toContain("local_box");
    expect(writer?.values[0]).toBe("local_box");
    expect(writer?.values[1]).toBe("down");
    expect(writer?.values[2]).toBe(42);
    expect(writer?.values[3]).toBe(true);
    expect(writer?.values[4]).toBe("scheduled");
    expect(writer?.values[5]).toBe(args.checkedAt);
    expect(writer?.values[6]).toBeNull();

    expect(calls.some((c) => /set local role toi_gateway_config/i.test(c.sql))).toBe(true);
    expect(calls.some((c) => c.sql === "begin")).toBe(true);
    expect(calls.some((c) => c.sql === "commit")).toBe(true);
  });

  it("refuses a blank provider key before opening SQL", async () => {
    const { sql, calls } = recordingSql(async () => []);
    const exec = createRecordProviderHealthExecFromSql({ openSql: () => sql })!;

    await expect(
      exec({
        ...observationToRecordArgs(SAMPLE),
        providerKey: "   ",
      }),
    ).rejects.toThrow(/providerKey is required/);
    expect(calls).toHaveLength(0);
  });

  it("never puts CONFIG_DB connection strings in thrown error messages", async () => {
    // Plain sentinel + URI assembled at runtime so the source file never contains a DSN literal
    // (secrets CI / TruffleHog). Scrubber must still strip both shapes.
    const sentinel = "CONFIG_DB_CONN_FRAGMENT_DO_NOT_LEAK";
    const uriLike = ["postgres", "ql://toi_gateway_config:x@", "127.0.0.1/terraoi"].join("");
    const sql = Object.assign(
      async () => {
        throw new Error(`connect ECONNREFUSED ${sentinel} ${uriLike}`);
      },
      { end: async () => undefined },
    ) as ConfigSql;

    const exec = createRecordProviderHealthExecFromSql({
      binding: { connectionString: sentinel },
      openSql: () => sql,
    })!;

    let thrown: unknown;
    try {
      await exec(observationToRecordArgs(SAMPLE));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    const message = String((thrown as Error).message);
    expect(message).not.toContain(sentinel);
    expect(message).not.toMatch(/postgres(ql)?:\/\//i);
    expect(message).toBe("provider health: CONFIG_DB write failed");
  });

  // Follow-up to #357 N3: a failure to close the client must not replace the write's result.
  describe("a failure to close the client", () => {
    function closeFails(sql: ConfigSql): void {
      sql.end = async () => {
        throw new Error("socket closed");
      };
    }

    it("does not turn a committed record_provider_health_v1 into a failure", async () => {
      const { sql, calls } = recordingSql(async () => []);
      closeFails(sql);
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const exec = createRecordProviderHealthExecFromSql({ openSql: () => sql })!;
        await expect(exec(observationToRecordArgs(SAMPLE))).resolves.toBeUndefined();
        expect(calls.some((c) => c.sql === "commit")).toBe(true);
        expect(errors).toHaveBeenCalledTimes(1);
        // The close error's text is not logged (it can carry connection detail).
        expect(JSON.stringify(errors.mock.calls)).not.toContain("socket closed");
      } finally {
        errors.mockRestore();
      }
    });

    it("does not replace a record_provider_health_v1 error", async () => {
      const { sql, calls } = recordingSql(async (call) => {
        if (call.sql.includes("record_provider_health_v1")) {
          throw new Error("record_provider_health_v1: unknown provider");
        }
        return [];
      });
      closeFails(sql);
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const exec = createRecordProviderHealthExecFromSql({ openSql: () => sql })!;
        await expect(exec(observationToRecordArgs(SAMPLE))).rejects.toThrow(
          "record_provider_health_v1: unknown provider",
        );
        expect(calls.some((c) => c.sql === "rollback")).toBe(true);
        expect(JSON.stringify(errors.mock.calls)).not.toContain("socket closed");
      } finally {
        errors.mockRestore();
      }
    });
  });
});

describe("createHealthObservationSinkFromConfigDb", () => {
  it("returns null when unbound (fail closed)", () => {
    expect(createHealthObservationSinkFromConfigDb({})).toBeNull();
    expect(createHealthObservationSinkFromConfigDb({ binding: null })).toBeNull();
  });

  it("composes CONFIG_DB exec into a persisting observation sink", async () => {
    const { sql, calls } = recordingSql(async () => []);
    const sink = createHealthObservationSinkFromConfigDb({ openSql: () => sql });
    expect(sink).not.toBeNull();

    await sink!.record(SAMPLE);
    expect(calls.some((c) => c.sql.includes("record_provider_health_v1"))).toBe(true);
    expect(calls.filter((c) => c.sql.includes("record_provider_health_v1"))).toHaveLength(1);
  });
});