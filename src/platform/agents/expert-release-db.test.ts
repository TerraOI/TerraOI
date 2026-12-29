import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTenantContext } from "@/contracts/tenant-context";
import type { ConfigSql } from "@/platform/gateway/health-config-db";

import {
  createExpertReleaseReaderFromSql,
  EXPERT_RELEASE_READ_FAILED,
  EXPERT_RELEASE_READ_TIMEOUT_MS,
  EXPERT_RELEASE_ROW_MALFORMED,
} from "./expert-release-db";
import type { ListedAuthorizedExpert } from "./list-authorized-experts";

/**
 * T-117 PR-3b: CONFIG_DB reader for `gateway_config.load_expert_release_v1` (FAQ-0021).
 * Fake `openSql` only; the SQL side is pinned by pgTAP 075. The fixture row's columns are pinned to
 * the migration's `returns table` list below, so a column change there fails here first.
 */

const MIGRATION = join(process.cwd(), "supabase/migrations/20261203120000_expert_release_read.sql");

const ORG_1 = "11111111-1111-4111-8111-111111111111";
const ORG_2 = "22222222-2222-4222-8222-222222222222";
const USER_1 = "00000000-0000-4000-8000-0000000000a1";
const MEM_1 = "31000000-0000-4000-8000-0000000000a1";
const COLL_UAV = "51000000-0000-4000-8000-000000000001";
const PROMPT_BODY = "SYNTHETIC_PROMPT_BODY_DO_NOT_LEAK";
const PROMPT_BODY_HASH = createHash("sha256").update(PROMPT_BODY, "utf8").digest("hex");
const CHAIN_SENTINEL = "chain-sentinel-provider";

function company1Context(permittedServiceKeys: string[] = ["uav-compliance"]) {
  return createTenantContext({
    organisationId: ORG_1,
    host: "company1.terraoi.app",
    userId: USER_1,
    membershipId: MEM_1,
    membershipStatus: "active",
    roles: ["member"],
    permittedServiceKeys,
    permittedProjectIds: [],
    policyRevision: 1,
    resolvedAt: "2026-11-20T12:00:00Z",
  });
}

const GRANT: ListedAuthorizedExpert = {
  expertKey: "uav-expert",
  expertVersion: "1.0.0",
  serviceKey: "uav-compliance",
  status: "published",
};

function loadedRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    organisation_id: ORG_1,
    service_key: "uav-compliance",
    expert_key: "uav-expert",
    version: "1.0.0",
    instruction_template_version: "1.0.0",
    retrieval_profile_version: "1.0.0",
    tool_keys: [],
    workflow_keys: [],
    answer_schema_version: "1.0.0",
    evaluation_set_version: "1.0.0",
    risk_class: "operational",
    prompt_template_id: "uav-expert-system",
    prompt_template_version: "1.0.0",
    model_chains: {
      route: ["local_box", "workers_ai", "deepseek", "openrouter"],
      condense: ["local_box", "workers_ai", "deepseek", "openrouter"],
      compose: ["local_box", "workers_ai", "claude", "deepseek", "openrouter"],
      verify: ["claude", "workers_ai", "deepseek", "openrouter"],
    },
    embedding_index_key: "corpus",
    limits: {
      retrievalPasses: 2,
      toolCalls: 0,
      evidenceChunks: 12,
      maxOutputTokens: 1200,
      stageDeadlineMs: 20000,
    },
    clarification_policy: "ask_once",
    refusal_templates: {
      no_evidence: "I could not find relevant UAV guidance in the documents you can access.",
      insufficient_support: "I found related material, but could not verify a reliable answer from it.",
      out_of_scope: "That question is outside what this UAV document expert answers.",
      unavailable: "This expert is temporarily unavailable. Please try again later.",
    },
    min_verifier_tier: "large",
    status: "published",
    collection_bindings: [COLL_UAV],
    vocabulary_override: { tone: "concise" },
    prompt_body: PROMPT_BODY,
    prompt_body_hash: PROMPT_BODY_HASH,
    ...overrides,
  };
}

type Call = { sql: string; values: unknown[] };

function recordingSql(rows: () => Promise<Record<string, unknown>[]>): {
  sql: ConfigSql;
  calls: Call[];
  opens: { count: number; ends: number };
} {
  const calls: Call[] = [];
  const opens = { count: 0, ends: 0 };
  const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce(
      (acc, part, index) => acc + part + (index < values.length ? `$${index + 1}` : ""),
      "",
    );
    const call = { sql: text.replace(/\s+/g, " ").trim(), values };
    calls.push(call);
    if (call.sql.includes("load_expert_release_v1")) return rows();
    return [];
  }) as ConfigSql;
  sql.end = async () => {
    opens.ends += 1;
  };
  return { sql, calls, opens };
}

function readerFor(rows: () => Promise<Record<string, unknown>[]>) {
  const rec = recordingSql(rows);
  const reader = createExpertReleaseReaderFromSql({
    openSql: () => {
      rec.opens.count += 1;
      return rec.sql;
    },
  });
  if (reader === null) throw new Error("reader should be bound");
  return { reader, ...rec };
}

async function thrownBy(run: () => Promise<unknown>): Promise<Error> {
  try {
    await run();
  } catch (error) {
    if (error instanceof Error) return error;
    throw new Error("non-Error thrown");
  }
  throw new Error("expected a throw");
}

function expectScrubbed(error: Error): void {
  const text = `${error.message} ${error.name} ${String(error.stack ?? "")}`;
  expect(text).not.toContain(PROMPT_BODY);
  expect(text).not.toContain(PROMPT_BODY_HASH);
  expect(text).not.toContain(CHAIN_SENTINEL);
  expect(text).not.toContain(COLL_UAV);
  expect(text).not.toContain("model_chains");
  expect(text).not.toMatch(/postgres(ql)?:\/\//i);
  expect((error as { cause?: unknown }).cause).toBeUndefined();
}

/** Column names and types of `load_expert_release_v1`'s `returns table (...)`, in declared order. */
function migrationColumns(): { name: string; type: string }[] {
  const text = readFileSync(MIGRATION, "utf8");
  const match = /load_expert_release_v1\([^)]*\)\s*returns table \(([\s\S]*?)\n\)/i.exec(text);
  if (!match?.[1]) throw new Error("returns table not found in the migration");
  return match[1]
    .split(",")
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .map((line) => {
      const [name, ...type] = line.split(/\s+/);
      return { name: name ?? "", type: type.join(" ") };
    });
}

describe("load_expert_release_v1 row shape (T-311 PR-4b)", () => {
  it("the fixture row has exactly the function's 24 columns, in order", () => {
    const columns = migrationColumns();
    expect(columns).toHaveLength(24);
    expect(Object.keys(loadedRow())).toEqual(columns.map((c) => c.name));
  });

  it("ends with the binding and prompt columns at the declared types", () => {
    expect(migrationColumns().slice(-4)).toEqual([
      { name: "collection_bindings", type: "uuid[]" },
      { name: "vocabulary_override", type: "jsonb" },
      { name: "prompt_body", type: "text" },
      { name: "prompt_body_hash", type: "text" },
    ]);
  });
});

describe("createExpertReleaseReaderFromSql (T-117 PR-3b, FAQ-0021)", () => {
  it("returns null when CONFIG_DB is not bound (fail closed, never an in-code fallback)", () => {
    expect(createExpertReleaseReaderFromSql({})).toBeNull();
    expect(createExpertReleaseReaderFromSql({ binding: null })).toBeNull();
  });

  it("sets toi_gateway_config inside a transaction, then calls only load_expert_release_v1", async () => {
    const { reader, calls, opens } = readerFor(async () => [loadedRow()]);
    const outcome = await reader(company1Context(), GRANT);
    expect(outcome.ok).toBe(true);

    expect(calls.map((c) => c.sql.split(" ")[0]?.toLowerCase())).toEqual([
      "begin",
      "set",
      "select",
      "commit",
    ]);
    expect(calls[1]?.sql).toMatch(/^set local role toi_gateway_config$/i);
    const loader = calls[2];
    expect(loader?.sql).toMatch(/^select \* from gateway_config\.load_expert_release_v1\( ?\$1::uuid, \$2, \$3 ?\)$/i);
    // A function call only: no table is named anywhere.
    for (const call of calls) {
      expect(call.sql).not.toMatch(/expert_definitions|prompt_templates|tenant_experts|tenant_services/i);
    }
    expect(loader?.values).toEqual([ORG_1, "uav-expert", "1.0.0"]);
    expect(opens).toEqual({ count: 1, ends: 1 });
  });

  it("resolves a published release through resolveAuthorizedExpert, with the prompt body kept apart", async () => {
    const { reader } = readerFor(async () => [loadedRow()]);
    const outcome = await reader(company1Context(), GRANT);
    if (!outcome.ok) throw new Error(`expected ok, got ${outcome.reason}`);
    expect(outcome.expert.definition.key).toBe("uav-expert");
    expect(outcome.expert.definition.version).toBe("1.0.0");
    expect(outcome.expert.serviceKey).toBe("uav-compliance");
    expect(outcome.expert.status).toBe("published");
    expect(outcome.expert.definition.collectionBindings).toEqual([COLL_UAV]);
    expect(outcome.expert.vocabularyOverride).toEqual({ tone: "concise" });
    expect(outcome.promptBody).toBe(PROMPT_BODY);
    expect(outcome.promptBodyHash).toBe(PROMPT_BODY_HASH);
    expect(JSON.stringify(outcome.expert)).not.toContain(PROMPT_BODY);
    expect(JSON.stringify(outcome.expert)).not.toContain(PROMPT_BODY_HASH);
    expect(Object.isFrozen(outcome)).toBe(true);
  });

  it("takes the org argument only from context.organisationId, even when other inputs carry another org", async () => {
    const { reader, calls } = readerFor(async () => [loadedRow()]);
    const forgedGrant = {
      ...GRANT,
      organisationId: ORG_2,
      organisation_id: ORG_2,
      p_organisation_id: ORG_2,
    } as ListedAuthorizedExpert;
    const outcome = await reader(company1Context(), forgedGrant);
    expect(outcome.ok).toBe(true);
    const loader = calls.find((c) => c.sql.includes("load_expert_release_v1"));
    expect(loader?.values[0]).toBe(ORG_1);
    expect(loader?.values).not.toContain(ORG_2);
  });

  it("raises when the stored organisation_id differs from the context (never serves another tenant's row)", async () => {
    const { reader } = readerFor(async () => [loadedRow({ organisation_id: ORG_2 })]);
    const error = await thrownBy(() => reader(company1Context(), GRANT));
    expect(error.message).toBe(EXPERT_RELEASE_ROW_MALFORMED);
    expectScrubbed(error);
  });

  it("refuses zero rows as a typed not_authorized value, never a fallback release", async () => {
    const { reader, opens } = readerFor(async () => []);
    const outcome = await reader(company1Context(), GRANT);
    expect(outcome).toEqual({ ok: false, reason: "not_authorized", expertKey: "uav-expert" });
    expect(opens).toEqual({ count: 1, ends: 1 });
  });

  it.each([
    ["missing prompt body", { prompt_body: undefined }],
    // The hash matches the empty body, so only the body's min(1) guard can reject this row.
    ["empty prompt body", { prompt_body: "", prompt_body_hash: createHash("sha256").update("", "utf8").digest("hex") }],
    ["missing prompt body hash", { prompt_body_hash: undefined }],
    ["uppercase prompt body hash", { prompt_body_hash: PROMPT_BODY_HASH.toUpperCase() }],
    ["short prompt body hash", { prompt_body_hash: PROMPT_BODY_HASH.slice(1) }],
    ["prompt body hash of another body", { prompt_body_hash: "0".repeat(64) }],
    ["prompt body changed under its hash", { prompt_body: `${PROMPT_BODY} ` }],
    ["collection_bindings not an array", { collection_bindings: COLL_UAV }],
    ["non-uuid collection binding", { collection_bindings: [`${COLL_UAV}x`] }],
    ["model_chains not an object", { model_chains: [CHAIN_SENTINEL] }],
    ["unknown provider in a chain", { model_chains: { route: [CHAIN_SENTINEL] } }],
    ["limits missing", { limits: undefined }],
    ["unknown risk class", { risk_class: "whatever" }],
    ["vocabulary override with an unknown key", { vocabulary_override: { body: PROMPT_BODY } }],
    ["a different expert key", { expert_key: "gpr-expert" }],
    ["a different version", { version: "2.0.0" }],
    ["a different service", { service_key: "gpr-survey" }],
    ["organisation_id missing", { organisation_id: undefined }],
  ])("raises a scrubbed failure for a malformed row (%s), never a partial release", async (_label, overrides) => {
    const { reader } = readerFor(async () => [loadedRow(overrides)]);
    const error = await thrownBy(() => reader(company1Context(), GRANT));
    expect(error.message).toBe(EXPERT_RELEASE_ROW_MALFORMED);
    expectScrubbed(error);
  });

  it("raises when the function returns more than one row", async () => {
    const { reader } = readerFor(async () => [loadedRow(), loadedRow()]);
    const error = await thrownBy(() => reader(company1Context(), GRANT));
    expect(error.message).toBe(EXPERT_RELEASE_ROW_MALFORMED);
    expectScrubbed(error);
  });

  it("scrubs driver errors: no connection string, prompt body, model chain or collection id in the message", async () => {
    const sentinel = "CONFIG_DB_CONN_FRAGMENT_DO_NOT_LEAK";
    const uriLike = ["postgres", "ql://toi_gateway_config:x@", "127.0.0.1/terraoi"].join("");
    const { reader, calls, opens } = readerFor(async () => {
      throw Object.assign(
        new Error(`${sentinel} ${uriLike} ${PROMPT_BODY} ${CHAIN_SENTINEL} ${COLL_UAV}`),
        { code: "XX000", detail: PROMPT_BODY },
      );
    });
    const error = await thrownBy(() => reader(company1Context(), GRANT));
    expect(error.message).toBe(EXPERT_RELEASE_READ_FAILED);
    expect(error.message).not.toContain(sentinel);
    expect((error as { detail?: unknown }).detail).toBeUndefined();
    expectScrubbed(error);
    expect(calls.some((c) => c.sql === "rollback")).toBe(true);
    expect(calls.some((c) => c.sql === "commit")).toBe(false);
    expect(opens.ends).toBe(1);
  });

  it("scrubs a failure to set the role and never calls the loader after it", async () => {
    const calls: string[] = [];
    const sql = Object.assign(
      async (strings: TemplateStringsArray) => {
        const text = strings.join("$").replace(/\s+/g, " ").trim();
        calls.push(text);
        if (/set local role/i.test(text)) throw new Error(`permission denied ${PROMPT_BODY}`);
        return [];
      },
      { end: async () => undefined },
    ) as ConfigSql;
    const reader = createExpertReleaseReaderFromSql({ openSql: () => sql })!;
    const error = await thrownBy(() => reader(company1Context(), GRANT));
    expect(error.message).toBe(EXPERT_RELEASE_READ_FAILED);
    expectScrubbed(error);
    expect(calls.some((c) => c.includes("load_expert_release_v1"))).toBe(false);
  });

  describe("refuses before opening CONFIG_DB", () => {
    it("a grant whose service is outside context.permittedServiceKeys", async () => {
      const { reader, opens } = readerFor(async () => [loadedRow()]);
      const outcome = await reader(company1Context(["gpr-survey"]), GRANT);
      expect(outcome).toEqual({ ok: false, reason: "not_authorized", expertKey: "uav-expert" });
      expect(opens.count).toBe(0);
    });

    it("a withdrawn grant (version_withdrawn from the grant row's status)", async () => {
      const { reader, opens } = readerFor(async () => [loadedRow()]);
      const outcome = await reader(company1Context(), { ...GRANT, status: "withdrawn" });
      expect(outcome).toEqual({
        ok: false,
        reason: "version_withdrawn",
        expertKey: "uav-expert",
        version: "1.0.0",
      });
      expect(opens.count).toBe(0);
    });

    it("a registered grant (version_not_published from the grant row's status)", async () => {
      const { reader, opens } = readerFor(async () => [loadedRow()]);
      const outcome = await reader(company1Context(), { ...GRANT, status: "registered" });
      expect(outcome).toEqual({
        ok: false,
        reason: "version_not_published",
        expertKey: "uav-expert",
        version: "1.0.0",
      });
      expect(opens.count).toBe(0);
    });

    it.each([
      ["an unknown status", { status: "draft" }],
      ["a malformed key", { expertKey: "UAV Expert" }],
      ["a malformed version", { expertVersion: "../1.0.0" }],
      ["a malformed service key", { serviceKey: "" }],
    ])("%s", async (_label, overrides) => {
      const { reader, opens } = readerFor(async () => [loadedRow()]);
      const outcome = await reader(company1Context(), { ...GRANT, ...overrides });
      expect(outcome.ok).toBe(false);
      if (!outcome.ok) expect(outcome.reason).toBe("not_authorized");
      expect(opens.count).toBe(0);
    });
  });

  // Follow-up to #357 N3: a failure to close the client must not replace the read's result.
  describe("a failure to close the client", () => {
    function closeFails(rec: ReturnType<typeof readerFor>): void {
      rec.sql.end = async () => {
        rec.opens.ends += 1;
        throw new Error("socket closed");
      };
    }

    it("still returns a release that was read and committed (no false refusal)", async () => {
      const rec = readerFor(async () => [loadedRow()]);
      closeFails(rec);
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const outcome = await rec.reader(company1Context(), GRANT);
        expect(outcome.ok).toBe(true);
        expect(rec.opens).toEqual({ count: 1, ends: 1 });
        expect(errors).toHaveBeenCalledTimes(1);
        // The close error's text is not logged (it can carry connection detail).
        expect(JSON.stringify(errors.mock.calls)).not.toContain("socket closed");
      } finally {
        errors.mockRestore();
      }
    });

    it("does not replace the loader's own error (its SQLSTATE survives the scrub)", async () => {
      const rec = readerFor(async () => {
        throw Object.assign(new Error(`relation missing ${PROMPT_BODY}`), { code: "42P01" });
      });
      closeFails(rec);
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      try {
        const error = await thrownBy(() => rec.reader(company1Context(), GRANT));
        expect(error.message).toBe(EXPERT_RELEASE_READ_FAILED);
        expect((error as { code?: unknown }).code).toBe("42P01");
        expectScrubbed(error);
        expect(JSON.stringify(errors.mock.calls)).not.toContain("socket closed");
      } finally {
        errors.mockRestore();
      }
    });
  });

  describe("a CONFIG_DB that connects and then never answers", () => {
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("fails the read at the limit and drops the connection without waiting for the query", async () => {
      const rec = readerFor(() => new Promise<never>(() => undefined));
      const end = vi.fn(async () => undefined);
      rec.sql.end = end;
      let outcome: unknown = "waiting";
      void rec.reader(company1Context(), GRANT).catch((error: unknown) => (outcome = error));
      await vi.advanceTimersByTimeAsync(EXPERT_RELEASE_READ_TIMEOUT_MS - 1);
      expect(outcome).toBe("waiting");
      await vi.advanceTimersByTimeAsync(1);
      expect(outcome).toEqual(new Error(EXPERT_RELEASE_READ_FAILED));
      expect(end.mock.calls).toEqual([[{ timeout: 0 }]]);
    });

    it("still uses a slow answer inside the limit, and leaves no timer behind", async () => {
      const slow = EXPERT_RELEASE_READ_TIMEOUT_MS - 1;
      const rec = readerFor(() => new Promise((resolve) => setTimeout(() => resolve([loadedRow()]), slow)));
      const read = rec.reader(company1Context(), GRANT);
      await vi.advanceTimersByTimeAsync(slow);
      expect((await read).ok).toBe(true);
      expect(rec.opens.ends).toBe(1);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
