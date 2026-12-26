import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { EXPERT_RELEASE_READ_FAILED, EXPERT_RELEASE_ROW_MALFORMED } from "@/platform/agents/expert-release-db";
import { contextFor, ORG_COMPANY1, ORG_COMPANY2, provisionalExpert, releaseRowFor } from "@/platform/chat/chat-fixtures";
import type { ConfigSql } from "@/platform/gateway/health-config-db";

import { createEvalReleaseReader, EVAL_RELEASE_OPEN_FAILED } from "./eval-release";

/**
 * T-312 (#548): the two halves of the eval release read. The data API and CONFIG_DB are scripted here;
 * pgTAP 179 proves which user, release and ticket the SQL accepts.
 */

const EXPERT = "gpr-field-officer";
const VERSION = "2.0.0";
const TOKEN = "synthetic-eval-user-token-shape-only";
const TICKET = "7c000000-0000-4000-8000-000000000001";
const BODY = "SYNTHETIC_UNPUBLISHED_PROMPT";

function row(overrides: Record<string, unknown> = {}) {
  const fixture = provisionalExpert(EXPERT);
  if (fixture === null) throw new Error("the provisional expert is missing");
  return releaseRowFor({ ...fixture, version: VERSION }, ORG_COMPANY1, { prompt_body: BODY, status: "registered", ...overrides });
}

interface Setup {
  reply?: () => Response;
  rows?: () => Record<string, unknown>[];
  permittedServiceKeys?: string[];
}

function setup({ reply = () => Response.json(TICKET), rows = () => [row()], permittedServiceKeys }: Setup = {}) {
  const requests: { url: string; authorization: string | null; body: unknown }[] = [];
  const statements: { sql: string; values: unknown[] }[] = [];
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?").trim();
    statements.push({ sql: text, values });
    return text.startsWith("select") ? rows() : [];
  }) as ConfigSql;
  sql.end = async () => {};
  const read = createEvalReleaseReader(
    {
      postgrestBaseUrl: "https://data-api.test/rest/v1",
      publishableKey: "synthetic-publishable-key",
      fetchImpl: async (url, init) => {
        requests.push({
          url: String(url),
          authorization: new Headers(init?.headers).get("authorization"),
          body: JSON.parse(String(init?.body)),
        });
        return reply();
      },
    },
    { openSql: () => sql },
  );
  if (read === null) throw new Error("the reader should be bound");
  const context = { ...contextFor(), ...(permittedServiceKeys === undefined ? {} : { permittedServiceKeys }) } as ReturnType<typeof contextFor>;
  return { load: () => read(context, TOKEN, { expertKey: EXPERT, expertVersion: VERSION }), requests, statements };
}

const refusal = (code: string) => () => Response.json({ code, message: `synthetic ${BODY}`, details: null }, { status: 403 });

describe("the eval release read (#548)", () => {
  it("opens the named release as the user, and loads it with the ticket alone", async () => {
    const { load, requests, statements } = setup();
    expect(await load()).toMatchObject({
      ok: true,
      expert: { key: EXPERT, version: VERSION },
      instruction: BODY,
      serviceKey: "uav-compliance",
      projectId: null,
    });
    expect(requests).toEqual([
      {
        url: "https://data-api.test/rest/v1/rpc/open_eval_expert_release_v1",
        authorization: `Bearer ${TOKEN}`,
        body: { p_organisation_id: ORG_COMPANY1, p_expert_key: EXPERT, p_expert_version: VERSION },
      },
    ]);
    expect(statements).toEqual([
      { sql: "begin", values: [] },
      { sql: "set local role toi_gateway_config", values: [] },
      { sql: "select * from gateway_config.load_eval_expert_release_v1(?::uuid)", values: [TICKET] },
      { sql: "commit", values: [] },
    ]);
  });

  it.each(["28000", "42501"])("is refused with no reason when the database answers %s, and CONFIG_DB is not opened", async (code) => {
    const { load, statements } = setup({ reply: refusal(code) });
    expect(await load()).toBeNull();
    expect(statements).toEqual([]);
  });

  it("is refused when the ticket opens nothing", async () => {
    expect(await setup({ rows: () => [] }).load()).toBeNull();
  });

  it("is refused when the user's context does not permit the expert's service", async () => {
    expect(await setup({ permittedServiceKeys: ["another-service"] }).load()).toBeNull();
  });

  it.each<[string, Setup, string]>([
    ["the data API is down", { reply: () => Response.json({}, { status: 503 }) }, EVAL_RELEASE_OPEN_FAILED],
    ["the ticket is not an id", { reply: () => Response.json(BODY) }, EVAL_RELEASE_OPEN_FAILED],
    ["CONFIG_DB fails", { rows: () => { throw new Error(BODY); } }, EXPERT_RELEASE_READ_FAILED],
    ["the row is another tenant's", { rows: () => [row({ organisation_id: ORG_COMPANY2 })] }, EXPERT_RELEASE_ROW_MALFORMED],
    ["the row is another version", { rows: () => [row({ version: "3.0.0" })] }, EXPERT_RELEASE_ROW_MALFORMED],
    ["the row is not an unpublished release", { rows: () => [row({ status: "withdrawn" })] }, EXPERT_RELEASE_ROW_MALFORMED],
    ["the prompt does not match its hash", { rows: () => [row({ prompt_body_hash: "0".repeat(64) })] }, EXPERT_RELEASE_ROW_MALFORMED],
    ["the definition is malformed", { rows: () => [row({ limits: { [BODY]: 1 } })] }, EXPERT_RELEASE_ROW_MALFORMED],
  ])("throws a fixed message when %s", async (_label, options, message) => {
    const error: unknown = await setup(options).load().catch((thrown: unknown) => thrown);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(message);
    expect(String((error as Error).stack)).not.toContain(BODY);
  });

  it("does not exist without CONFIG_DB", () => {
    expect(createEvalReleaseReader({ postgrestBaseUrl: undefined, publishableKey: undefined }, { binding: null })).toBeNull();
  });
});

describe("chat cannot reach the eval read", () => {
  const files = ["src", "workers"].flatMap((root) =>
    readdirSync(root, { recursive: true, encoding: "utf8" })
      .map((name) => join(root, name).replaceAll("\\", "/"))
      .filter((name) => /\.tsx?$/.test(name) && !name.includes("node_modules")),
  );
  const naming = files.filter((name) => /eval_expert_release_v1|eval-release"|EvalRelease/.test(readFileSync(name, "utf8")));

  it("only the eval code names it", () => {
    // `expert-release-db.ts` names the SQL function in a comment about the columns the two reads share.
    const allowed = ["src/contracts/database.types.ts", "src/platform/agents/expert-release-db.ts"];
    expect(naming).toContain("src/platform/evals/eval-release.ts");
    expect(naming.filter((name) => !name.startsWith("src/platform/evals/") && !allowed.includes(name))).toEqual([]);
  });
});
