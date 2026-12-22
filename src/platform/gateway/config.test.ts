import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { ClearanceMatrix, PLATFORM_DEFAULT_CLEARANCE } from "@/contracts/provider-route";

import { M1_ENDPOINTS, PROVIDER_ROWS, testConfiguration } from "./gateway-fixtures";
import { effectiveClearance, parseGatewayConfiguration } from "./config";

/**
 * The reviewed configuration the gateway runs on (plan §6.1, §12.4). It is parsed fail-closed, and
 * the part the supervisor cares about: this shape **cannot carry a clearance claim**, so it can
 * only ever narrow the injected baseline (issue #16 N4, lead condition on #31).
 */

const VALID = {
  providers: PROVIDER_ROWS,
  endpoints: M1_ENDPOINTS,
  clearance: PLATFORM_DEFAULT_CLEARANCE,
  matrixRevision: 7,
  circuit: { openAfterFailures: 2, cooldownMs: 30_000 },
};

describe("gateway configuration parsing (fail closed)", () => {
  it("accepts a reviewed baseline and keeps the matrix revision for the audit (F40)", () => {
    const config = parseGatewayConfiguration(VALID);
    expect(config.matrixRevision).toBe(7);
    expect(config.clearance.restricted).toEqual(["local_box"]);
    expect(config.circuit).toEqual({ openAfterFailures: 2, cooldownMs: 30_000, checkIntervalMs: 30_000 });
  });

  it("an endpoint cannot carry a data class, so it cannot widen clearance", () => {
    expect(() =>
      parseGatewayConfiguration({
        ...VALID,
        endpoints: [{ ...M1_ENDPOINTS[0], maxClearedClass: "restricted" }],
      }),
    ).toThrow();
    expect(() =>
      parseGatewayConfiguration({
        ...VALID,
        endpoints: [{ ...M1_ENDPOINTS[2], clearedFor: ["restricted", "client_confidential"] }],
      }),
    ).toThrow();
  });

  it("an endpoint for a provider with no model_providers row is rejected", () => {
    expect(() =>
      parseGatewayConfiguration({
        ...VALID,
        endpoints: [...M1_ENDPOINTS, { providerKey: "someone_elses_proxy", model: "who-knows" }],
      }),
    ).toThrow();
  });

  it("a duplicate provider row is rejected rather than resolved by last-write-wins", () => {
    expect(() =>
      parseGatewayConfiguration({
        ...VALID,
        providers: [...PROVIDER_ROWS, { ...PROVIDER_ROWS[0], maxClearedClass: "restricted" }],
      }),
    ).toThrow();
  });

  it("a clearance matrix with a missing or unknown class is rejected", () => {
    const missing = { ...PLATFORM_DEFAULT_CLEARANCE };
    delete (missing as Record<string, unknown>).restricted;
    expect(() => parseGatewayConfiguration({ ...VALID, clearance: missing })).toThrow();
    expect(() =>
      parseGatewayConfiguration({
        ...VALID,
        clearance: { ...PLATFORM_DEFAULT_CLEARANCE, secret: ["local_box"] },
      }),
    ).toThrow();
  });

  it("no unknown knob is accepted at the top level", () => {
    expect(() => parseGatewayConfiguration({ ...VALID, allowAnyProviderWhenBusy: true })).toThrow();
    expect(() => parseGatewayConfiguration({ ...VALID, providers: [] })).toThrow();
  });

  it("effectiveClearance intersects the tenant policy with the baseline and never widens it", () => {
    const config = testConfiguration();
    const narrowed = effectiveClearance(config, { public: ["local_box", "claude"] });
    expect(narrowed.public).toEqual(["local_box", "claude"]);
    const widened = effectiveClearance(config, {
      restricted: ["local_box", "claude", "workers_ai", "deepseek", "openrouter"],
    });
    expect(widened.restricted).toEqual(["local_box"]);
    // An omitted class keeps the platform default; it is never treated as "anything goes".
    expect(effectiveClearance(config, undefined).client_confidential).toEqual(["local_box", "claude"]);
  });
});

/**
 * T-116 PR-4a: the row `gateway_config.load_gateway_configuration_v1()` returns goes to
 * `parseGatewayConfiguration` unmapped. The JSON is read from the pgTAP file that asserts the
 * function returns exactly it, and the column names from the migration, so neither side can drift.
 */
describe("gateway_config reads (T-116 PR-4a row shape)", () => {
  const migration = readFileSync(
    join(process.cwd(), "supabase/migrations/20261223021000_gateway_config_reads.sql"),
    "utf8",
  );
  const pgTap = readFileSync(
    join(process.cwd(), "supabase/tests/database/046_provider_configuration.test.sql"),
    "utf8",
  );

  function returnedColumns(functionName: string): string[] {
    const start = migration.indexOf(`create or replace function gateway_config.${functionName}(`);
    const table = /returns table \(([^)]*)\)/.exec(migration.slice(start))?.[1];
    if (start < 0 || !table) throw new Error(`${functionName}: returns table not found`);
    return table.split(",").map((column) => (column.trim().split(/\s+/)[0] ?? "").replaceAll('"', ""));
  }

  function pgTapJson(tag: string): unknown {
    const parts = pgTap.split(`$${tag}$`);
    // One mention in the comment that names the blocks, then the opening and closing tags.
    if (parts.length !== 4) throw new Error(`expected one $${tag}$ block in 046`);
    return JSON.parse(parts[2] ?? "");
  }

  function loadedRow(): Record<string, unknown> {
    return {
      providers: pgTapJson("providers"),
      endpoints: pgTapJson("endpoints"),
      clearance: pgTapJson("clearance"),
      matrixRevision: 9,
      circuit: {},
    };
  }

  it("a row of exactly the returned shape is accepted, and nothing in it is dropped", () => {
    const row = loadedRow();
    expect(Object.keys(row)).toEqual(returnedColumns("load_gateway_configuration_v1"));

    const config = parseGatewayConfiguration(row);
    expect(config).toMatchObject(row);
    expect(config.providers).toHaveLength(5);
    expect(config.clearance).toEqual(PLATFORM_DEFAULT_CLEARANCE);
  });

  it("a row missing any one column is refused, never parsed as a partial configuration", () => {
    for (const column of returnedColumns("load_gateway_configuration_v1")) {
      const row = loadedRow();
      delete row[column];
      expect(() => parseGatewayConfiguration(row), column).toThrow();
    }
  });

  it("a recorded tenant policy narrows, and the policy returned for no rows clears no provider", () => {
    expect(returnedColumns("load_tenant_provider_policy_v1")).toEqual([
      "organisation_id",
      "policy_recorded",
      "policy",
    ]);
    const config = parseGatewayConfiguration(loadedRow());

    const recorded = ClearanceMatrix.partial().parse(pgTapJson("policy"));
    expect(effectiveClearance(config, recorded)).toMatchObject({
      internal: ["workers_ai"],
      client_confidential: ["claude"],
    });

    const absent = ClearanceMatrix.parse(pgTapJson("deny_all"));
    expect(effectiveClearance(config, absent)).toEqual({
      public: [],
      internal: [],
      client_confidential: [],
      restricted: [],
    });
  });
});
