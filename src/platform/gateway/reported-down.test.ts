import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { CircuitBook } from "./circuit";
import type { ConfigSql } from "./health-config-db";
import { readProvidersReportedDown, REPORTED_DOWN_TIMEOUT_MS, withReportedDown } from "./reported-down";

/** #1036: what the minute check found reaches the chain, and a failed read changes nothing. */

const T0 = 1_730_000_000_000;

function database(answer: () => Promise<Record<string, unknown>[]>) {
  const statements: string[] = [];
  const end = vi.fn(async () => undefined);
  const sql = async (strings: TemplateStringsArray) => {
    const text = strings.join("?");
    statements.push(text);
    return text.includes("providers_reported_down_v1") ? answer() : [];
  };
  return { statements, end, openSql: () => Object.assign(sql, { end }) as unknown as ConfigSql };
}

let logged: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  logged.mockRestore();
  vi.useRealTimers();
});

describe("readProvidersReportedDown (#1036)", () => {
  it("asks as toi_gateway_config in a read-only transaction, and closes the client", async () => {
    const db = database(async () => [{ provider_key: "local_box" }]);
    expect([...(await readProvidersReportedDown(db))]).toEqual(["local_box"]);
    expect(db.statements[0]).toBe("begin read only");
    expect(db.statements[1]).toBe("set local role toi_gateway_config");
    expect(db.end).toHaveBeenCalledTimes(1);
    expect(logged).not.toHaveBeenCalled();
  });

  it.each([
    ["the database fails", async () => Promise.reject(new Error("connect failed for sentinel-secret"))],
    ["a row is not a provider", async () => [{ provider_key: "" }]],
  ])("reports none when %s, and logs no text of the error", async (_what, answer) => {
    const db = database(answer);
    expect((await readProvidersReportedDown(db)).size).toBe(0);
    expect(db.end).toHaveBeenCalledTimes(1);
    expect(logged.mock.calls).toEqual([["provider health read failed"]]);
  });

  it("does not make a question wait for a stalled database", async () => {
    vi.useFakeTimers();
    const answer = readProvidersReportedDown(database(() => new Promise(() => undefined)));
    await vi.advanceTimersByTimeAsync(REPORTED_DOWN_TIMEOUT_MS);
    expect((await answer).size).toBe(0);
  });

  it("reports none with no database", async () => {
    expect((await readProvidersReportedDown({ binding: null })).size).toBe(0);
  });
});

describe("withReportedDown (#1036)", () => {
  it("adds the check to the isolate's own circuits, and leaves the shared book alone", () => {
    const book = new CircuitBook({ openAfterFailures: 1, cooldownMs: 30_000 });
    const health = withReportedDown(book, new Set(["local_box", "claude"]));
    health.recordFailure("claude", T0, "timeout");
    expect(health.availability("local_box", T0)).toBe("reported_down");
    expect(health.availability("claude", T0)).toBe("circuit_open");
    expect(health.availability("workers_ai", T0)).toBe("available");
    expect(book.availability("local_box", T0)).toBe("available");
    expect(book.availability("claude", T0)).toBe("circuit_open");
    health.noteQuotaExhausted("workers_ai", T0);
    expect(book.quotaExhausted("workers_ai", T0) && health.quotaExhausted("workers_ai", T0)).toBe(true);
  });
});
