import postgres from "postgres";
import { z } from "zod";

import { ExpertKey, ServiceKey, VersionTag } from "@/contracts/keys";
import type { TenantContext } from "@/contracts/tenant-context";
import type { ConfigDbDeps, ConfigSql } from "@/platform/gateway/health-config-db";

import type { ListedAuthorizedExpert } from "./list-authorized-experts";
import {
  resolveAuthorizedExpert,
  type ExpertDefinitionRow,
  type ResolvedTenantExpert,
  type ResolveExpertOutcome,
  type TenantExpertBinding,
} from "./registry";

/**
 * T-117 PR-3b: CONFIG_DB reader for `gateway_config.load_expert_release_v1` (FAQ-0021, D-3).
 *
 * Follows `health-config-db.ts`: one short-lived client per read (`prepare: false`), `SET LOCAL ROLE
 * toi_gateway_config` inside a transaction, then a function call only — never a table read.
 *
 * Inputs: the organisation comes only from `TenantContext.organisationId`; the key and version come
 * only from the user-token `list_authorized_experts_v1` grant row. The grant's service must be in
 * `context.permittedServiceKeys` (FAQ-0022) and its status must be `published` before CONFIG_DB is
 * opened; `version_withdrawn` / `version_not_published` come from the grant status (FAQ-0021).
 *
 * Row shape: the 24 columns of T-311 PR-4b's function (`20261203120000_expert_release_read.sql`):
 * `ExpertDefinitionRow` plus `collection_bindings`, `vocabulary_override`, `prompt_body` and
 * `prompt_body_hash`. The hash is re-checked here as the SHA-256 of the body (the same rule the
 * `prompt_templates` guard trigger enforces) and returned beside the body, so the composer can record
 * which prompt it used by hash without ever carrying the body into a frame, log or run record.
 *
 * Outputs: zero rows is a typed refusal (`not_authorized`), never an in-code fallback. A malformed
 * row, a body whose hash does not match, more than one row, or a row for another org, key, version
 * or service raises
 * `EXPERT_RELEASE_ROW_MALFORMED`; a driver error raises `EXPERT_RELEASE_READ_FAILED`. Both messages
 * are fixed strings, so a prompt body, model chain, collection id or connection string never reaches
 * an error. This module never logs. Returns `null` when CONFIG_DB is unbound (fail closed).
 */

/** How long one read may take. A chat turn waits for it before its stream opens. */
export const EXPERT_RELEASE_READ_TIMEOUT_MS = 5_000;

export const EXPERT_RELEASE_READ_FAILED = "expert release: CONFIG_DB read failed";
export const EXPERT_RELEASE_ROW_MALFORMED = "expert release: CONFIG_DB returned a malformed release";

export type LoadExpertReleaseOutcome =
  | {
      readonly ok: true;
      readonly expert: ResolvedTenantExpert;
      /** The published prompt body. Never put it in a frame, a log or an error (FAQ-0021). */
      readonly promptBody: string;
      /**
       * Lower-case hex SHA-256 of `promptBody`, verified against the body on read. Safe to record as
       * the prompt's identity; never log it next to the body.
       */
      readonly promptBodyHash: string;
    }
  | Extract<ResolveExpertOutcome, { ok: false }>;

export type LoadExpertRelease = (
  context: TenantContext,
  grant: ListedAuthorizedExpert,
) => Promise<LoadExpertReleaseOutcome>;

/**
 * One row of `load_expert_release_v1`: `ExpertDefinitionRow` plus the binding and prompt columns.
 * The release read for eval runs (#548) returns the same columns.
 */
const LoadedReleaseRow = z.object({
  organisation_id: z.uuid(),
  service_key: z.string(),
  expert_key: z.string(),
  version: z.string(),
  instruction_template_version: z.string(),
  retrieval_profile_version: z.string(),
  tool_keys: z.array(z.string()),
  workflow_keys: z.array(z.string()),
  answer_schema_version: z.string(),
  evaluation_set_version: z.string(),
  risk_class: z.string(),
  prompt_template_id: z.string(),
  prompt_template_version: z.string(),
  model_chains: z.unknown(),
  embedding_index_key: z.string(),
  limits: z.unknown(),
  clarification_policy: z.string(),
  refusal_templates: z.unknown(),
  min_verifier_tier: z.string(),
  status: z.string(),
  collection_bindings: z.array(z.uuid()),
  vocabulary_override: z.unknown(),
  prompt_body: z.string().min(1),
  prompt_body_hash: z.string().regex(/^[0-9a-f]{64}$/),
});

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function openFromBinding(connectionString: string): ConfigSql {
  return postgres(connectionString, { prepare: false, max: 1 }) as unknown as ConfigSql;
}

/** Fixed-message error: no driver message, detail, cause or row content is carried over. */
function scrubbed(message: string, error?: unknown): Error {
  const sanitized = new Error(message);
  const code = (error as { code?: unknown } | undefined)?.code;
  if (typeof code === "string" && /^[0-9A-Z]{5}$/.test(code)) {
    Object.assign(sanitized, { code });
  }
  return sanitized;
}

function malformed(): never {
  throw new Error(EXPERT_RELEASE_ROW_MALFORMED);
}

function refuseGrant(
  context: TenantContext,
  grant: ListedAuthorizedExpert,
): Extract<ResolveExpertOutcome, { ok: false }> | null {
  const key = ExpertKey.safeParse(grant.expertKey);
  const expertKey = key.success ? key.data : String(grant.expertKey);
  const version = VersionTag.safeParse(grant.expertVersion);
  const service = ServiceKey.safeParse(grant.serviceKey);
  if (!key.success || !version.success || !service.success) {
    return { ok: false, reason: "not_authorized", expertKey };
  }
  // FAQ-0022: the context is the only tenancy source; the grant's service is checked against it.
  if (!context.permittedServiceKeys.includes(service.data)) {
    return { ok: false, reason: "not_authorized", expertKey };
  }
  switch (grant.status) {
    case "published":
      return null;
    case "withdrawn":
      return { ok: false, reason: "version_withdrawn", expertKey, version: version.data };
    case "registered":
      return { ok: false, reason: "version_not_published", expertKey, version: version.data };
    default:
      return { ok: false, reason: "not_authorized", expertKey };
  }
}

/** The one release row, checked against what was asked for, or `null` for zero rows. */
export async function checkReleaseRow(
  asked: { organisationId: string; expertKey: string; expertVersion: string },
  rows: readonly Record<string, unknown>[],
): Promise<z.infer<typeof LoadedReleaseRow> | null> {
  if (rows.length === 0) return null;
  if (rows.length !== 1) malformed();

  const parsed = LoadedReleaseRow.safeParse(rows[0]);
  if (!parsed.success) malformed();
  const row = parsed.data;
  // The function returns the STORED organisation; it must be the caller's, and the release must be
  // exactly the one asked for. Anything else is a broken invariant, not a refusal.
  if (
    row.organisation_id !== asked.organisationId ||
    row.expert_key !== asked.expertKey ||
    row.version !== asked.expertVersion
  ) {
    malformed();
  }
  // Integrity: the hash must identify exactly this body before either is handed on.
  if ((await sha256Hex(row.prompt_body)) !== row.prompt_body_hash) malformed();
  return row;
}

async function toOutcome(
  context: TenantContext,
  grant: ListedAuthorizedExpert,
  rows: readonly Record<string, unknown>[],
): Promise<LoadExpertReleaseOutcome> {
  const { expertKey, expertVersion } = grant;
  const row = await checkReleaseRow({ organisationId: context.organisationId, expertKey, expertVersion }, rows);
  if (row === null) return { ok: false, reason: "not_authorized", expertKey };
  if (row.service_key !== grant.serviceKey) malformed();

  const definition: ExpertDefinitionRow = {
    expert_key: row.expert_key,
    version: row.version,
    service_key: row.service_key,
    instruction_template_version: row.instruction_template_version,
    retrieval_profile_version: row.retrieval_profile_version,
    tool_keys: row.tool_keys,
    workflow_keys: row.workflow_keys,
    answer_schema_version: row.answer_schema_version,
    evaluation_set_version: row.evaluation_set_version,
    risk_class: row.risk_class,
    prompt_template_id: row.prompt_template_id,
    prompt_template_version: row.prompt_template_version,
    model_chains: row.model_chains,
    embedding_index_key: row.embedding_index_key,
    limits: row.limits,
    clarification_policy: row.clarification_policy,
    refusal_templates: row.refusal_templates,
    min_verifier_tier: row.min_verifier_tier,
    status: row.status,
  };
  const binding: TenantExpertBinding = {
    organisationId: row.organisation_id,
    serviceKey: row.service_key,
    expertKey: row.expert_key,
    expertVersion: row.version,
    enabled: true,
    collectionBindings: row.collection_bindings,
    vocabularyOverride: row.vocabulary_override,
  };

  let resolved: ResolveExpertOutcome;
  try {
    resolved = resolveAuthorizedExpert({
      context,
      expertKey: grant.expertKey,
      bindings: [binding],
      definitions: [definition],
    });
  } catch {
    // ZodError text can quote row content; replace it with the fixed message.
    malformed();
  }
  if (!resolved.ok) return resolved;
  return Object.freeze({
    ok: true as const,
    expert: resolved.expert,
    promptBody: row.prompt_body,
    promptBodyHash: row.prompt_body_hash,
  });
}

type Rows = Record<string, unknown>[];

/**
 * Runs one function call as `toi_gateway_config` in a short transaction on its own client, and
 * replaces any failure with `EXPERT_RELEASE_READ_FAILED`. `null` when CONFIG_DB is unbound.
 */
export function createReleaseCall(deps: ConfigDbDeps): ((call: (sql: ConfigSql) => Promise<Rows>) => Promise<Rows>) | null {
  const connectionString = deps.binding?.connectionString;
  const open: (() => ConfigSql) | null =
    deps.openSql ?? (connectionString ? () => openFromBinding(connectionString) : null);
  if (open === null) return null;
  const openSql = open;

  async function withSql<T>(run: (sql: ConfigSql) => Promise<T>): Promise<T> {
    const sql = openSql();
    let closeSeconds = 5;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        // The query will not answer, so closing must not wait for it. This also ends the transaction.
        closeSeconds = 0;
        reject(new Error("timed out"));
      }, EXPERT_RELEASE_READ_TIMEOUT_MS);
    });
    try {
      return await Promise.race([run(sql), late]);
    } finally {
      clearTimeout(timer);
      // A close failure must not replace the result: a release that was read and committed would
      // otherwise surface as a false refusal. The error text is not logged (it can carry
      // connection detail).
      try {
        await sql.end({ timeout: closeSeconds });
      } catch {
        console.error("expert release client close failed", { step: "end" });
      }
    }
  }

  return async (call) => {
    try {
      return await withSql(async (sql) => {
        await sql`begin`;
        try {
          await sql`set local role toi_gateway_config`;
          const result = await call(sql);
          await sql`commit`;
          return result;
        } catch (inner) {
          try {
            await sql`rollback`;
          } catch {
            // best-effort; connection is closed in withSql finally
          }
          throw inner;
        }
      });
    } catch (error) {
      throw scrubbed(EXPERT_RELEASE_READ_FAILED, error);
    }
  };
}

/**
 * Builds the CONFIG_DB release reader. Returns `null` when unbound — callers refuse the turn
 * (FAQ-0021), never substitute in-code definitions.
 */
export function createExpertReleaseReaderFromSql(deps: ConfigDbDeps): LoadExpertRelease | null {
  const callFunction = createReleaseCall(deps);
  if (callFunction === null) return null;

  return async (context, grant) => {
    const refused = refuseGrant(context, grant);
    if (refused !== null) return refused;

    const rows = await callFunction(
      (sql) => sql`
        select * from gateway_config.load_expert_release_v1(
          ${context.organisationId}::uuid,
          ${grant.expertKey},
          ${grant.expertVersion}
        )
      `,
    );
    try {
      return await toOutcome(context, grant, rows);
    } catch (error) {
      throw scrubbed(EXPERT_RELEASE_ROW_MALFORMED, error);
    }
  };
}
