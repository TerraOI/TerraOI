import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_TASK_CHAIN_ORDER, PLATFORM_DEFAULT_CLEARANCE, TaskClass } from "@/contracts/provider-route";

import { effectiveClearance } from "./config";
import { createGatewayConfigurationRepository } from "./config-repository";
import { syntheticContext, testConfiguration } from "./gateway-fixtures";
import type { ConfigSql } from "./health-config-db";

/**
 * T-116 / T-117 PR-5a: the gateway configuration repository over CONFIG_DB.
 *
 * Tests inject `openSql`, so no database is needed. The row shapes are the ones
 * `20261223031000_gateway_config_reads.sql` returns; `config.test.ts` pins them to the migration.
 * Acceptance (T-116): a seeded configuration loads into the parsed type the gateway already
 * consumes, and a malformed or missing row, an unbound binding or a failed read gives **no**
 * configuration, never a default chain (AGENTS.md §4.3, #297 D-8).
 */

const OTHER_ORG = "3c2b1a09-7f6e-4d5c-8b4a-9e8d7c6b5a02";

type Call = { sql: string; values: unknown[] };
type Rows = Record<string, unknown>[];

function recordingSql(handler: (call: Call) => Promise<Rows>) {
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
  return { sql, calls, ended: () => ended, statements: () => calls.map((call) => call.sql) };
}

type RoutePosition = { taskClass: string; providerKey: string; routePosition: number };

/** The `provider_routes` rows in the order `DEFAULT_TASK_CHAIN_ORDER` gives each task (#803). */
function agreeingRoutePositions(): RoutePosition[] {
  const config = testConfiguration();
  return TaskClass.options.flatMap((taskClass) =>
    config.providers
      .filter((provider) => provider.taskClasses.includes(taskClass))
      .map((provider) => provider.providerKey)
      .sort((a, b) => orderIndex(taskClass, a) - orderIndex(taskClass, b))
      .map((providerKey, index) => ({ taskClass, providerKey, routePosition: index + 1 })),
  );
}

function orderIndex(taskClass: TaskClass, providerKey: string): number {
  const index = (DEFAULT_TASK_CHAIN_ORDER[taskClass] as readonly string[]).indexOf(providerKey);
  return index === -1 ? DEFAULT_TASK_CHAIN_ORDER[taskClass].length : index;
}

/** The one row `load_gateway_configuration_v2()` returns: the configuration keys and the route positions. */
function configurationRow(): Record<string, unknown> {
  const config = testConfiguration();
  return {
    providers: config.providers,
    endpoints: config.endpoints,
    clearance: config.clearance,
    matrixRevision: config.matrixRevision,
    circuit: config.circuit,
    routePositions: agreeingRoutePositions(),
  };
}

/** The one row `load_tenant_provider_policy_v1(org)` returns for a tenant with a recorded policy. */
function policyRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    organisation_id: syntheticContext().organisationId,
    policy_recorded: true,
    policy: { internal: ["workers_ai"], client_confidential: ["claude"] },
    ...overrides,
  };
}

function answering(answers: { configuration?: Rows | Error; policy?: Rows | Error; role?: Error }) {
  return async (call: Call): Promise<Rows> => {
    const pick = (answer: Rows | Error | undefined, fallback: Rows) => {
      if (answer instanceof Error) throw answer;
      return answer ?? fallback;
    };
    if (call.sql.includes("set local role")) return pick(answers.role, []);
    if (call.sql.includes("load_gateway_configuration_v2")) return pick(answers.configuration, [configurationRow()]);
    if (call.sql.includes("load_tenant_provider_policy_v1")) return pick(answers.policy, [policyRow()]);
    return [];
  };
}

let logged: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  logged.mockRestore();
});

function logText(): string {
  return JSON.stringify(logged.mock.calls);
}

describe("createGatewayConfigurationRepository — positive (T-116 box 1)", () => {
  it("loads the seeded rows into the parsed type the gateway already consumes", async () => {
    const { sql } = recordingSql(answering({}));
    const loaded = await createGatewayConfigurationRepository({ openSql: () => sql }).load(syntheticContext());

    expect(loaded).not.toBeNull();
    // The same value the existing gateway tests build by hand, so they hold against a loaded one.
    expect(loaded?.config).toEqual(testConfiguration());
    expect(loaded?.tenantPolicy).toEqual({ internal: ["workers_ai"], client_confidential: ["claude"] });
    expect(logged).not.toHaveBeenCalled();
  });

  it("an empty circuit column, which is what the function returns today, takes the reviewed defaults", async () => {
    const { sql } = recordingSql(answering({ configuration: [{ ...configurationRow(), circuit: {} }] }));
    const loaded = await createGatewayConfigurationRepository({ openSql: () => sql }).load(syntheticContext());
    expect(loaded?.config.circuit).toEqual({ openAfterFailures: 3, cooldownMs: 60_000, checkIntervalMs: 30_000 });
  });

  it("the loaded tenant policy narrows the loaded baseline and never widens it", async () => {
    const { sql } = recordingSql(
      answering({ policy: [policyRow({ policy: { restricted: ["local_box", "claude"], internal: ["workers_ai"] } })] }),
    );
    const loaded = await createGatewayConfigurationRepository({ openSql: () => sql }).load(syntheticContext());
    if (loaded === null) throw new Error("expected a configuration");

    const effective = effectiveClearance(loaded.config, loaded.tenantPolicy);
    expect(effective.internal).toEqual(["workers_ai"]);
    // Claude is not cleared for restricted content by the platform, so the tenant cannot add it.
    expect(effective.restricted).toEqual(PLATFORM_DEFAULT_CLEARANCE.restricted);
  });

  it("reads through the two functions only, as toi_gateway_config, in one read-only transaction", async () => {
    const { sql, statements, ended } = recordingSql(answering({}));
    await createGatewayConfigurationRepository({ openSql: () => sql }).load(syntheticContext());

    const run = statements();
    expect(run[0]).toBe("begin read only");
    expect(run[1]).toBe("set local role toi_gateway_config");
    expect(run.filter((text) => text.includes("gateway_config.load_gateway_configuration_v2()"))).toHaveLength(1);
    expect(run.some((text) => text.includes("load_gateway_configuration_v1()"))).toBe(false);
    expect(run.filter((text) => text.includes("gateway_config.load_tenant_provider_policy_v1("))).toHaveLength(1);
    expect(run.at(-1)).toBe("commit");
    expect(run).toHaveLength(5);
    // Function calls only: no table of the provider configuration is named.
    expect(run.join(" ")).not.toMatch(/model_providers|provider_routes|tenant_provider_policy\b|provider_health/);
    expect(ended()).toBe(1);
  });

  it("opens one short-lived client per load, so no request shares another's connection (D-12)", async () => {
    let opened = 0;
    const repository = createGatewayConfigurationRepository({
      openSql: () => {
        opened += 1;
        return recordingSql(answering({})).sql;
      },
    });
    await repository.load(syntheticContext());
    await repository.load(syntheticContext());
    expect(opened).toBe(2);
  });

  it("a close failure does not replace a configuration that was read and committed", async () => {
    const { sql } = recordingSql(answering({}));
    sql.end = async () => {
      throw new Error("close failed");
    };
    const loaded = await createGatewayConfigurationRepository({ openSql: () => sql }).load(syntheticContext());
    expect(loaded?.config).toEqual(testConfiguration());
  });
});

describe("createGatewayConfigurationRepository — route_position agrees with DEFAULT_TASK_CHAIN_ORDER (#803)", () => {
  const load = (routePositions: unknown) => {
    const { sql } = recordingSql(answering({ configuration: [{ ...configurationRow(), routePositions }] }));
    return createGatewayConfigurationRepository({ openSql: () => sql }).load(syntheticContext());
  };

  it("a table in the code's order loads", async () => {
    expect(await load(agreeingRoutePositions())).not.toBeNull();
  });

  it("gaps between positions that keep the order still load", async () => {
    const gapped = agreeingRoutePositions().map((row) => ({ ...row, routePosition: row.routePosition * 10 }));
    expect(await load(gapped)).not.toBeNull();
  });

  it.each(TaskClass.options)("a %s chain in a different order yields no configuration", async (taskClass) => {
    const rows = agreeingRoutePositions();
    const members = rows.filter(
      (row) => row.taskClass === taskClass && (DEFAULT_TASK_CHAIN_ORDER[taskClass] as readonly string[]).includes(row.providerKey),
    );
    const [first, second] = members;
    if (first === undefined || second === undefined) throw new Error("fixture chain is too short");
    const swapped = rows.map((row) =>
      row === first
        ? { ...row, routePosition: second.routePosition }
        : row === second
          ? { ...row, routePosition: first.routePosition }
          : row,
    );
    expect(await load(swapped)).toBeNull();
    expect(logged).toHaveBeenCalledWith("gateway configuration unavailable", { reason: "route_order_disagrees" });
  });

  it.each<[string, () => unknown]>([
    ["no route positions", () => undefined],
    ["route positions that are not a list", () => ({})],
    ["a route position that is not a positive integer", () => agreeingRoutePositions().map((row, i) => (i === 0 ? { ...row, routePosition: 0 } : row))],
    ["a repeated route position in one task", () => agreeingRoutePositions().map((row, i) => (i === 1 ? { ...row, routePosition: 1 } : row))],
    ["an unknown task class", () => [...agreeingRoutePositions(), { taskClass: "embed", providerKey: "local_box", routePosition: 9 }]],
    ["an enabled provider's route left out", () => agreeingRoutePositions().slice(1)],
    ["a route for an enabled provider the configuration does not list for that task", () => [
      ...agreeingRoutePositions(),
      { taskClass: "verify", providerKey: "deepseek", routePosition: 9 },
    ]],
  ])("%s yields no configuration", async (_label, rows) => {
    expect(await load(rows())).toBeNull();
  });
});

describe("createGatewayConfigurationRepository — tenant only from TenantContext (AGENTS.md §4.1)", () => {
  it("the policy read's organisation is the context's, for each caller", async () => {
    for (const organisationId of [syntheticContext().organisationId, OTHER_ORG]) {
      const { sql, calls } = recordingSql(answering({ policy: [policyRow({ organisation_id: organisationId })] }));
      const loaded = await createGatewayConfigurationRepository({ openSql: () => sql }).load(
        syntheticContext({ organisationId }),
      );
      expect(loaded).not.toBeNull();
      expect(calls.find((call) => call.sql.includes("load_tenant_provider_policy_v1"))?.values).toEqual([organisationId]);
      // The platform read takes no argument at all.
      expect(calls.find((call) => call.sql.includes("load_gateway_configuration_v2"))?.values).toEqual([]);
    }
  });

  it("negative (other tenant): a policy row stored for another organisation gives no configuration", async () => {
    const { sql } = recordingSql(answering({ policy: [policyRow({ organisation_id: OTHER_ORG })] }));
    const loaded = await createGatewayConfigurationRepository({ openSql: () => sql }).load(syntheticContext());
    expect(loaded).toBeNull();
  });
});

describe("createGatewayConfigurationRepository — fails closed (T-116 box 5, #297 D-8)", () => {
  it("CONFIG_DB unbound: no configuration, and nothing is opened", async () => {
    expect(await createGatewayConfigurationRepository({}).load(syntheticContext())).toBeNull();
    expect(await createGatewayConfigurationRepository({ binding: null }).load(syntheticContext())).toBeNull();
  });

  it("a client that cannot be opened gives no configuration", async () => {
    const repository = createGatewayConfigurationRepository({
      openSql: () => {
        throw new Error("no socket");
      },
    });
    expect(await repository.load(syntheticContext())).toBeNull();
  });

  it("a role that cannot be assumed gives no configuration, and neither function is called", async () => {
    const { sql, statements, ended } = recordingSql(answering({ role: new Error("permission denied") }));
    expect(await createGatewayConfigurationRepository({ openSql: () => sql }).load(syntheticContext())).toBeNull();
    expect(statements().some((text) => text.includes("gateway_config."))).toBe(false);
    expect(statements().at(-1)).toBe("rollback");
    expect(ended()).toBe(1);
  });

  it("a failed configuration read gives no configuration, rolls back and closes the client", async () => {
    const raised = Object.assign(new Error("gateway configuration: no enabled provider"), { code: "55000" });
    const { sql, statements, ended } = recordingSql(answering({ configuration: raised }));
    expect(await createGatewayConfigurationRepository({ openSql: () => sql }).load(syntheticContext())).toBeNull();
    expect(statements().at(-1)).toBe("rollback");
    expect(ended()).toBe(1);
  });

  it("a failed tenant-policy read gives no configuration, although the platform rows were readable", async () => {
    const raised = Object.assign(new Error("tenant provider policy: no active organisation"), { code: "P0002" });
    const { sql, ended } = recordingSql(answering({ policy: raised }));
    expect(await createGatewayConfigurationRepository({ openSql: () => sql }).load(syntheticContext())).toBeNull();
    expect(ended()).toBe(1);
  });

  it.each<[string, () => Rows]>([
    ["no row", () => []],
    ["two rows", () => [configurationRow(), configurationRow()]],
    ["a row without providers", () => [{ ...configurationRow(), providers: undefined }]],
    ["an empty provider list", () => [{ ...configurationRow(), providers: [] }]],
    ["a row without a clearance matrix", () => [{ ...configurationRow(), clearance: null }]],
    ["a clearance matrix missing a data class", () => [{ ...configurationRow(), clearance: { public: [], internal: [], restricted: [] } }]],
    ["a malformed provider key in the clearance matrix", () => [{ ...configurationRow(), clearance: { ...testConfiguration().clearance, public: ["Not A Key"] } }]],
    ["an endpoint for a provider with no row", () => [{ ...configurationRow(), providers: testConfiguration().providers.slice(0, 1) }]],
    ["a matrix revision that is not a number", () => [{ ...configurationRow(), matrixRevision: "9" }]],
    ["a column the function does not declare", () => [{ ...configurationRow(), chain: ["claude"] }]],
  ])("malformed configuration (%s) gives no configuration", async (_label, rows) => {
    const { sql } = recordingSql(answering({ configuration: rows() }));
    expect(await createGatewayConfigurationRepository({ openSql: () => sql }).load(syntheticContext())).toBeNull();
  });

  it.each<[string, () => Rows]>([
    ["no row", () => []],
    ["two rows", () => [policyRow(), policyRow()]],
    ["no policy recorded for the tenant (deny-all placeholder)", () => [policyRow({ policy_recorded: false, policy: { public: [], internal: [], client_confidential: [], restricted: [] } })]],
    ["a recorded flag that is not a boolean", () => [policyRow({ policy_recorded: "true" })]],
    ["a missing recorded flag", () => [policyRow({ policy_recorded: undefined })]],
    ["a null policy", () => [policyRow({ policy: null })]],
    ["a recorded policy with no data class", () => [policyRow({ policy: {} })]],
    ["an unknown data class", () => [policyRow({ policy: { secret: ["claude"] } })]],
    ["a malformed provider key", () => [policyRow({ policy: { internal: ["Not A Key"] } })]],
    ["a provider list that is not a list", () => [policyRow({ policy: { internal: "claude" } })]],
    ["a missing organisation", () => [policyRow({ organisation_id: null })]],
  ])("tenant policy: %s gives no configuration, never the platform baseline alone", async (_label, rows) => {
    const { sql } = recordingSql(answering({ policy: rows() }));
    expect(await createGatewayConfigurationRepository({ openSql: () => sql }).load(syntheticContext())).toBeNull();
  });
});

describe("createGatewayConfigurationRepository — scrubbed failures (AGENTS.md §4.6)", () => {
  // Assembled at runtime so the secrets scan (TruffleHog) does not read it as a credential.
  const secret = ["postgres", "ql://synthetic-user:synthetic-pass@", "config-db.invalid/db"].join("");

  function expectScrubbed(text: string): void {
    expect(text).not.toMatch(/postgres(ql)?:\/\//i);
    expect(text).not.toContain("synthetic-pass");
    expect(text).not.toContain("synthetic-user");
    expect(text).not.toContain("config-db.invalid");
    // Provider and model text from a row or a raised message never travels either.
    expect(text).not.toMatch(/claude|deepseek|openrouter|workers_ai|local_box|vendor-model/i);
  }

  it.each<[string, Parameters<typeof answering>[0]]>([
    ["a driver error carrying the connection string", { configuration: new Error(`connect failed for ${secret}`) }],
    ["a raised message naming a provider", { configuration: Object.assign(new Error("gateway configuration: provider without a model: claude"), { code: "55000" }) }],
    ["a policy read error carrying the connection string", { policy: new Error(`terminated: ${secret}`) }],
    ["a malformed row that names a provider and a model", { configuration: [{ ...configurationRow(), endpoints: [{ providerKey: "claude", model: "", note: "vendor-model" }] }] }],
    ["a malformed policy that names a provider", { policy: [policyRow({ policy: { internal: ["claude", "Vendor-Model"] } })] }],
  ])("%s: nothing is thrown, and the one log line carries a fixed reason only", async (_label, answers) => {
    const { sql } = recordingSql(answering(answers));
    const repository = createGatewayConfigurationRepository({ openSql: () => sql, binding: { connectionString: secret } });

    const outcome = await repository.load(syntheticContext()).then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    );

    expect(outcome).toEqual({ value: null });
    expect(logged).toHaveBeenCalledTimes(1);
    expectScrubbed(logText());
    expect(logText()).not.toContain(syntheticContext().organisationId);
  });

  it("names why there is no configuration from a closed list, with the SQLSTATE when there is one", async () => {
    const reasonFor = async (answers: Parameters<typeof answering>[0] | null): Promise<unknown> => {
      logged.mockClear();
      const repository =
        answers === null
          ? createGatewayConfigurationRepository({})
          : createGatewayConfigurationRepository({ openSql: () => recordingSql(answering(answers)).sql });
      expect(await repository.load(syntheticContext())).toBeNull();
      expect(logged).toHaveBeenCalledTimes(1);
      return logged.mock.calls[0]?.[1];
    };

    expect(await reasonFor(null)).toEqual({ reason: "config_db_unbound" });
    expect(await reasonFor({ configuration: Object.assign(new Error("x"), { code: "55000" }) })).toEqual({
      reason: "read_failed",
      sqlState: "55000",
    });
    expect(await reasonFor({ policy: new Error("x") })).toEqual({ reason: "read_failed" });
    expect(await reasonFor({ configuration: [] })).toEqual({ reason: "configuration_malformed" });
    expect(await reasonFor({ policy: [] })).toEqual({ reason: "tenant_policy_malformed" });
    expect(await reasonFor({ policy: [policyRow({ policy_recorded: false, policy: { public: [], internal: [], client_confidential: [], restricted: [] } })] })).toEqual({
      reason: "tenant_policy_not_recorded",
    });
    // A code that is not a SQLSTATE (it could be any driver text) is not passed on.
    expect(await reasonFor({ configuration: Object.assign(new Error("x"), { code: `ECONN ${secret}` }) })).toEqual({
      reason: "read_failed",
    });
  });

  it("a close failure is logged without its text", async () => {
    const { sql } = recordingSql(answering({}));
    sql.end = async () => {
      throw new Error(`close failed for ${secret}`);
    };
    await createGatewayConfigurationRepository({ openSql: () => sql }).load(syntheticContext());
    expectScrubbed(logText());
  });
});
