import { describe, expect, it, vi } from "vitest";

import { createBoundMeterPortFromBudgetLedger } from "./meter";
import {
  createBudgetLedgerExecFromSql,
  createMeterPortFromBudgetDb,
  createProductionMeterPort,
  type BudgetSql,
} from "./ledger-sql";

const ORG = "11111111-1111-4111-8111-111111111111";
const RUN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
const RES = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";

type Call = { sql: string; values: unknown[] };

function recordingSql(handler: (call: Call) => Promise<Record<string, unknown>[]>): {
  sql: BudgetSql;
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
  }) as BudgetSql;
  sql.end = async () => undefined;
  return { sql, calls };
}

describe("createBudgetLedgerExecFromSql — BUDGET_DB Hyperdrive carrier", () => {
  it("returns null when BUDGET_DB is not bound (fail closed, not an infinite free allowance)", () => {
    expect(createBudgetLedgerExecFromSql({})).toBeNull();
    expect(createBudgetLedgerExecFromSql({ binding: null })).toBeNull();
  });

  it("reserve calls reserve_v1 with bound parameters and never concatenates ids into SQL text", async () => {
    const { sql, calls } = recordingSql(async () => [{ id: RES }]);
    const exec = createBudgetLedgerExecFromSql({ openSql: () => sql });
    expect(exec).not.toBeNull();

    const id = await exec!.reserve({
      organisationId: ORG,
      runId: RUN,
      attemptId: "compose:1",
      userId: null,
      task: "compose",
      providerKey: "local_box",
      maxInputUnits: 40,
      maxOutputUnits: 60,
    });

    expect(id).toBe(RES);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("budget_ledger.reserve_v1");
    expect(calls[0]?.sql).not.toContain(ORG);
    expect(calls[0]?.sql).not.toContain("compose:1");
    expect(calls[0]?.values[0]).toBe(ORG);
    expect(calls[0]?.values[1]).toBe(RUN);
    expect(calls[0]?.values[2]).toBe("compose:1");
    expect(calls[0]?.values[3]).toBeNull();
    expect(calls[0]?.values[4]).toBe("compose");
    expect(calls[0]?.values[5]).toBe("local_box");
    expect(calls[0]?.values[6]).toBe(40);
    expect(calls[0]?.values[7]).toBe(60);
  });

  it("reconcile calls reconcile_v1 and does not SELECT budget tables", async () => {
    const { sql, calls } = recordingSql(async () => []);
    const exec = createBudgetLedgerExecFromSql({ openSql: () => sql })!;

    await exec.reconcile({
      organisationId: ORG,
      attemptId: "compose:1",
      reservationId: RES,
      outcome: "ambiguous",
      usedUnits: null,
    });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.sql).toContain("budget_ledger.reconcile_v1");
    expect(calls[0]?.sql).not.toMatch(/from\s+public\.budget_/i);
    expect(calls[0]?.values[3]).toBe("ambiguous");
  });

  it("refuses a malformed organisation id before opening SQL", async () => {
    const { sql, calls } = recordingSql(async () => [{ id: RES }]);
    const exec = createBudgetLedgerExecFromSql({ openSql: () => sql })!;

    await expect(
      exec.reserve({
        organisationId: "not-a-uuid",
        runId: RUN,
        attemptId: "a1",
        userId: null,
        task: "compose",
        providerKey: "claude",
        maxInputUnits: 1,
        maxOutputUnits: 1,
      }),
    ).rejects.toThrow(/organisationId must be a uuid/);
    expect(calls).toHaveLength(0);
  });

  it("refuses fractional reserve units with its own message before opening SQL (no rounding)", async () => {
    const { sql, calls } = recordingSql(async () => [{ id: RES }]);
    const exec = createBudgetLedgerExecFromSql({ openSql: () => sql })!;
    const base = {
      organisationId: ORG,
      runId: RUN,
      attemptId: "compose:frac",
      userId: null,
      task: "compose" as const,
      providerKey: "local_box",
      maxInputUnits: 10,
      maxOutputUnits: 10,
    };

    await expect(exec.reserve({ ...base, maxInputUnits: 12.5 })).rejects.toThrow(
      /maxInputUnits must be a non-negative integer/,
    );
    await expect(exec.reserve({ ...base, maxOutputUnits: 0.1 })).rejects.toThrow(
      /maxOutputUnits must be a non-negative integer/,
    );
    expect(calls).toHaveLength(0);
  });

  it("refuses fractional usedUnits on reconcile with its own message before opening SQL (no rounding)", async () => {
    const { sql, calls } = recordingSql(async () => []);
    const exec = createBudgetLedgerExecFromSql({ openSql: () => sql })!;

    await expect(
      exec.reconcile({
        organisationId: ORG,
        attemptId: "compose:frac",
        reservationId: RES,
        outcome: "settled",
        usedUnits: 12.5,
      }),
    ).rejects.toThrow(/usedUnits must be null or a non-negative integer/);
    expect(calls).toHaveLength(0);
  });

  it("refuses negative and above-2^53 reserve units before opening SQL", async () => {
    const { sql, calls } = recordingSql(async () => [{ id: RES }]);
    const exec = createBudgetLedgerExecFromSql({ openSql: () => sql })!;
    const base = {
      organisationId: ORG,
      runId: RUN,
      attemptId: "compose:range",
      userId: null,
      task: "compose" as const,
      providerKey: "local_box",
      maxInputUnits: 10,
      maxOutputUnits: 10,
    };

    await expect(exec.reserve({ ...base, maxInputUnits: -1 })).rejects.toThrow(
      /maxInputUnits must be a non-negative integer/,
    );
    await expect(exec.reserve({ ...base, maxOutputUnits: -1 })).rejects.toThrow(
      /maxOutputUnits must be a non-negative integer/,
    );
    // 2**53 is an integer but not a safe one: it cannot be told apart from 2**53 + 1.
    await expect(exec.reserve({ ...base, maxInputUnits: 2 ** 53 })).rejects.toThrow(
      /maxInputUnits must be a non-negative integer/,
    );
    await expect(exec.reserve({ ...base, maxOutputUnits: 2 ** 53 })).rejects.toThrow(
      /maxOutputUnits must be a non-negative integer/,
    );
    expect(calls).toHaveLength(0);
  });

  it("refuses negative and above-2^53 usedUnits on reconcile before opening SQL", async () => {
    const { sql, calls } = recordingSql(async () => []);
    const exec = createBudgetLedgerExecFromSql({ openSql: () => sql })!;
    const base = {
      organisationId: ORG,
      attemptId: "compose:range",
      reservationId: RES,
      outcome: "settled" as const,
      usedUnits: 0,
    };

    await expect(exec.reconcile({ ...base, usedUnits: -1 })).rejects.toThrow(
      /usedUnits must be null or a non-negative integer/,
    );
    await expect(exec.reconcile({ ...base, usedUnits: 2 ** 53 })).rejects.toThrow(
      /usedUnits must be null or a non-negative integer/,
    );
    expect(calls).toHaveLength(0);
  });

  it("accepts zero reserve units on either side (reserve_v1 refuses only a zero total)", async () => {
    const { sql, calls } = recordingSql(async () => [{ id: RES }]);
    const exec = createBudgetLedgerExecFromSql({ openSql: () => sql })!;
    const base = {
      organisationId: ORG,
      runId: RUN,
      attemptId: "compose:zero",
      userId: null,
      task: "compose" as const,
      providerKey: "local_box",
      maxInputUnits: 10,
      maxOutputUnits: 10,
    };

    await expect(exec.reserve({ ...base, maxInputUnits: 0 })).resolves.toBe(RES);
    await expect(exec.reserve({ ...base, maxOutputUnits: 0 })).resolves.toBe(RES);
    expect(calls).toHaveLength(2);
    expect(calls[0]?.values[6]).toBe(0);
    expect(calls[1]?.values[7]).toBe(0);
  });

  it("accepts zero usedUnits on reconcile and passes it through as 0, not null", async () => {
    const { sql, calls } = recordingSql(async () => []);
    const exec = createBudgetLedgerExecFromSql({ openSql: () => sql })!;

    await expect(
      exec.reconcile({
        organisationId: ORG,
        attemptId: "compose:zero",
        reservationId: RES,
        outcome: "settled",
        usedUnits: 0,
      }),
    ).resolves.toBeUndefined();
    expect(calls).toHaveLength(1);
    expect(calls[0]?.values[4]).toBe(0);
  });

  it("returns the reservation id when closing the client fails after reserve_v1 committed", async () => {
    const { sql, calls } = recordingSql(async () => [{ id: RES }]);
    sql.end = async () => {
      throw new Error("socket closed");
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const exec = createBudgetLedgerExecFromSql({ openSql: () => sql })!;
      const id = await exec.reserve({
        organisationId: ORG,
        runId: RUN,
        attemptId: "compose:end",
        userId: null,
        task: "compose",
        providerKey: "local_box",
        maxInputUnits: 1,
        maxOutputUnits: 1,
      });
      expect(id).toBe(RES);
      expect(calls).toHaveLength(1);
      expect(errors).toHaveBeenCalledTimes(1);
      // The close error's text is not logged (it can carry connection detail).
      expect(JSON.stringify(errors.mock.calls)).not.toContain("socket closed");
    } finally {
      errors.mockRestore();
    }
  });

  it("reconcile resolves when closing the client fails after reconcile_v1 ran", async () => {
    const { sql } = recordingSql(async () => []);
    sql.end = async () => {
      throw new Error("socket closed");
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const exec = createBudgetLedgerExecFromSql({ openSql: () => sql })!;
      await expect(
        exec.reconcile({
          organisationId: ORG,
          attemptId: "compose:end",
          reservationId: RES,
          outcome: "released",
          usedUnits: null,
        }),
      ).resolves.toBeUndefined();
      expect(errors).toHaveBeenCalledTimes(1);
    } finally {
      errors.mockRestore();
    }
  });

  it("a ledger error is not replaced by a failure to close the client", async () => {
    const { sql } = recordingSql(async () => {
      throw new Error("reserve_v1: ceiling exceeded");
    });
    sql.end = async () => {
      throw new Error("socket closed");
    };
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const exec = createBudgetLedgerExecFromSql({ openSql: () => sql })!;
      await expect(
        exec.reserve({
          organisationId: ORG,
          runId: RUN,
          attemptId: "compose:end",
          userId: null,
          task: "compose",
          providerKey: "local_box",
          maxInputUnits: 1,
          maxOutputUnits: 1,
        }),
      ).rejects.toThrow(/ceiling exceeded/);
    } finally {
      errors.mockRestore();
    }
  });

  it("createMeterPortFromBudgetDb returns null when unbound (fail closed, no infinite free meter)", () => {
    expect(createMeterPortFromBudgetDb({})).toBeNull();
    expect(createMeterPortFromBudgetDb({ binding: null })).toBeNull();
  });

  it("createMeterPortFromBudgetDb composes SQL exec into a MeterPort", async () => {
    const { sql, calls } = recordingSql(async (call) => {
      if (call.sql.includes("reserve_v1")) return [{ id: RES }];
      return [];
    });
    const meter = createMeterPortFromBudgetDb({ openSql: () => sql });
    expect(meter).not.toBeNull();

    const { reservationId } = await meter!.reserve({
      organisationId: ORG,
      runId: RUN,
      attemptId: "compose:factory:1",
      task: "compose",
      providerKey: "local_box",
      maxInputUnits: 5,
      maxOutputUnits: 5,
    });
    expect(reservationId).toBe(RES);
    await meter!.reconcile({
      attemptId: "compose:factory:1",
      reservationId,
      outcome: "released",
    });
    expect(calls.map((c) => c.sql)).toEqual([
      expect.stringContaining("reserve_v1"),
      expect.stringContaining("reconcile_v1"),
    ]);
  });

  it("createBoundMeterPortFromBudgetLedger works over the SQL exec", async () => {
    const { sql, calls } = recordingSql(async (call) => {
      if (call.sql.includes("reserve_v1")) return [{ id: RES }];
      return [];
    });
    const exec = createBudgetLedgerExecFromSql({ openSql: () => sql })!;
    const meter = createBoundMeterPortFromBudgetLedger(exec);

    const { reservationId } = await meter.reserve({
      organisationId: ORG,
      runId: RUN,
      attemptId: "compose:pass:1",
      task: "compose",
      providerKey: "workers_ai",
      maxInputUnits: 10,
      maxOutputUnits: 10,
    });
    expect(reservationId).toBe(RES);

    await meter.reconcile({
      attemptId: "compose:pass:1",
      reservationId,
      outcome: "settled",
      usedInputUnits: 8,
      usedOutputUnits: 4,
    });

    expect(calls.map((c) => c.sql)).toEqual([
      expect.stringContaining("reserve_v1"),
      expect.stringContaining("reconcile_v1"),
    ]);
    expect(calls[1]?.values[4]).toBe(12);
  });
});

describe("createProductionMeterPort — env → MeterPort seam (T-313 PR-10)", () => {
  it("returns null when BUDGET_DB is unbound or null (fail closed)", () => {
    expect(createProductionMeterPort({})).toBeNull();
    expect(createProductionMeterPort({ BUDGET_DB: null })).toBeNull();
    expect(createProductionMeterPort({ BUDGET_DB: undefined })).toBeNull();
  });

  it("wires a bound BUDGET_DB into a MeterPort that can reserve", async () => {
    const { sql, calls } = recordingSql(async (call) => {
      if (call.sql.includes("reserve_v1")) return [{ id: RES }];
      return [];
    });
    const meter = createProductionMeterPort(
      { BUDGET_DB: { connectionString: "unused-when-openSql-injected" } },
      { openSql: () => sql },
    );
    expect(meter).not.toBeNull();

    const { reservationId } = await meter!.reserve({
      organisationId: ORG,
      runId: RUN,
      attemptId: "compose:prod:1",
      task: "compose",
      providerKey: "local_box",
      maxInputUnits: 5,
      maxOutputUnits: 5,
    });
    expect(reservationId).toBe(RES);
    expect(calls.some((c) => c.sql.includes("reserve_v1"))).toBe(true);
  });
});
