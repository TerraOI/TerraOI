import postgres from "postgres";
import { z } from "zod";

import { ProviderKey } from "@/contracts/keys";
import { CapabilityTier } from "@/contracts/provider-route";
import type { RouteDecision } from "@/platform/gateway/route";

import {
  assertAttemptRecordable,
  assertCommitRecordable,
  RunAuditError,
  type AttemptOutcome,
  type CommitRunResult,
  type RecordOutcomeResult,
  type RunAttemptAudit,
  type RunAuditErrorCode,
  type RunAuditStore,
} from "./run-audit";

/**
 * T-313 (F22, #297 D-9): the durable `RunAuditStore` over `20261223071000_run_audit_store.sql`.
 *
 * `commit` sends the final answer; the database stores only its SHA-256 (#628).
 *
 * Calls `run_audit.*_v1` functions only, never a table, and never with an employee's token. The
 * caller supplies the `RUN_AUDIT_DB` binding, whose login is `IN ROLE toi_run_audit` (#831, #134: one
 * role per server path). Each call assumes `toi_run_audit` inside its own transaction.
 *
 * One short-lived client per operation, `prepare: false`, as in `budgets/ledger-sql.ts`. Every failure
 * fails closed: `commit` and `recordOutcome` return `persist_failed`, the rest throw `RunAuditError`.
 * Only the step and the SQLSTATE are logged, because driver text can carry a connection string.
 */

export type RunAuditDbBinding = { connectionString: string };

/** Narrow surface used by tests: a tagged-template caller that returns rows. */
export type RunAuditSql = {
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<Record<string, unknown>[]>;
  end(options?: { timeout?: number }): Promise<void>;
};

export type RunAuditDbDeps = {
  /** Injected in tests; production builds one from the binding. */
  openSql?: () => RunAuditSql;
  binding?: RunAuditDbBinding | null;
};

function openFromBinding(binding: RunAuditDbBinding): RunAuditSql {
  return postgres(binding.connectionString, { prepare: false, max: 1 }) as unknown as RunAuditSql;
}

/** The SQLSTATEs the functions raise on purpose; any other failure is `unavailable`. */
const SQLSTATE_TO_CODE: Readonly<Record<string, RunAuditErrorCode>> = {
  "23505": "attempt_conflict",
  "55000": "run_closed",
  P0002: "run_not_found",
  "22023": "invalid_input",
};

function assertIds(organisationId: string, runId: string): void {
  if (!z.uuid().safeParse(organisationId).success) throw new RunAuditError("invalid_input", "organisationId");
  if (!z.uuid().safeParse(runId).success) throw new RunAuditError("invalid_input", "runId");
}

const ATTEMPT_OUTCOMES = [
  "answered",
  "connection",
  "timeout",
  "rate_limited",
  "server_error",
  "invalid_output",
  "context_overflow",
  "provider_unavailable",
  "invalid_request",
  "skipped_quota",
  "skipped_circuit",
  "skipped_clearance",
] as const satisfies readonly AttemptOutcome[];

/** `timestamptz` arrives as a Date or text, `bigint` as text, depending on the driver's parsers. */
const Instant = z.union([z.date(), z.string().min(1)]).transform((value, ctx) => {
  const date = new Date(value);
  if (!Number.isNaN(date.getTime())) return date.toISOString();
  ctx.addIssue({ code: "custom", message: "not a time" });
  return z.NEVER;
});
const Units = z.union([z.number(), z.string().regex(/^\d+$/)]).transform(Number).pipe(z.number().int().min(0));

const AttemptRow = z.object({
  attempt_id: z.string().min(1),
  provider_key: ProviderKey,
  chain_position: z.number().int().min(0),
  capability_tier: CapabilityTier,
  outcome: z.enum(ATTEMPT_OUTCOMES),
  model: z.string().nullable(),
  matrix_revision: z.string(),
  reserved_input_units: Units,
  reserved_output_units: Units,
  reconciled: z.enum(["settled", "released", "ambiguous"]).nullable(),
  recorded_at: Instant,
});

const CommitRow = z.union([
  z.object({ result: z.literal("committed"), audit_id: z.uuid(), committed_at: Instant }),
  z.object({ result: z.enum(["already_committed", "missing_attempts"]) }),
]);

const OutcomeRow = z.union([
  z.object({ result: z.literal("recorded"), recorded_at: Instant }),
  z.object({ result: z.enum(["not_committed", "run_not_completed", "outcome_conflict"]) }),
]);

const CommittedRow = z.object({ committed: z.boolean() });

/** Closed keys only: whatever else a caller hung on the decision never reaches the audit. */
const skippedFacts = (skipped: RouteDecision["skipped"]) =>
  skipped.map(({ providerKey, reason }) => ({ providerKey, reason }));

function routeFacts(route: RouteDecision) {
  return {
    eligible: route.eligible.map(({ providerKey, chainPosition, capabilityTier, costRank, model }) => ({
      providerKey,
      chainPosition,
      capabilityTier,
      costRank,
      model,
    })),
    skipped: skippedFacts(route.skipped),
    matrixRevision: route.matrixRevision,
    task: route.task,
    dataClass: route.dataClass,
  };
}

const jsonOrNull = (value: unknown) => (value === null || value === undefined ? null : JSON.stringify(value));

/** Returns `null` when unbound. The caller must refuse the run, never fall back to memory (D-9). */
export function createRunAuditStoreFromSql(deps: RunAuditDbDeps): RunAuditStore | null {
  const open: (() => RunAuditSql) | null =
    deps.openSql ?? (deps.binding ? () => openFromBinding(deps.binding as RunAuditDbBinding) : null);
  if (open === null) return null;
  const openSql = open;

  async function call(
    step: string,
    run: (sql: RunAuditSql) => Promise<Record<string, unknown>[]>,
  ): Promise<Record<string, unknown>[]> {
    let sql: RunAuditSql | null = null;
    try {
      sql = openSql();
      await sql`begin`;
      try {
        await sql`set local role toi_run_audit`;
        const rows = await run(sql);
        await sql`commit`;
        return rows;
      } catch (inner) {
        try {
          await sql`rollback`;
        } catch {
          // best-effort; the client is closed below
        }
        throw inner;
      }
    } catch (error) {
      const raw = (error as { code?: unknown } | null)?.code;
      const code = typeof raw === "string" && /^[0-9A-Z]{5}$/.test(raw) ? raw : "unknown";
      console.error("run audit call failed", { step, code });
      throw new RunAuditError(SQLSTATE_TO_CODE[code] ?? "unavailable");
    } finally {
      // A close failure must not replace the result: the write may already be committed.
      try {
        await sql?.end({ timeout: 5 });
      } catch {
        console.error("run audit client close failed", { step });
      }
    }
  }

  function parseRow<T>(schema: z.ZodType<T>, rows: Record<string, unknown>[]): T {
    const parsed = schema.safeParse(rows.length === 1 ? rows[0] : undefined);
    if (!parsed.success) throw new RunAuditError("unavailable");
    return parsed.data;
  }

  return {
    async appendAttempt(organisationId, runId, attempt) {
      assertIds(organisationId, runId);
      assertAttemptRecordable(attempt);
      await call(
        "append_attempt",
        (sql) => sql`
          select run_audit.append_attempt_v1(
            ${organisationId}::uuid,
            ${runId}::uuid,
            ${attempt.attemptId},
            ${attempt.providerKey},
            ${attempt.chainPosition}::integer,
            ${attempt.capabilityTier},
            ${attempt.outcome},
            ${attempt.model},
            ${attempt.matrixRevision},
            ${attempt.reservedUnits.maxInputUnits}::bigint,
            ${attempt.reservedUnits.maxOutputUnits}::bigint,
            ${attempt.reconciled},
            ${attempt.recordedAt}::timestamptz
          )
        `,
      );
    },

    async listAttempts(organisationId, runId) {
      assertIds(organisationId, runId);
      const rows = await call(
        "list_attempts",
        (sql) => sql`
          select attempt_id, provider_key, chain_position, capability_tier, outcome, model,
                 matrix_revision, reserved_input_units, reserved_output_units, reconciled, recorded_at
            from run_audit.list_attempts_v1(${organisationId}::uuid, ${runId}::uuid)
        `,
      );
      const parsed = z.array(AttemptRow).safeParse(rows);
      if (!parsed.success) throw new RunAuditError("unavailable");
      return parsed.data.map(
        (row): RunAttemptAudit => ({
          attemptId: row.attempt_id,
          providerKey: row.provider_key,
          chainPosition: row.chain_position,
          capabilityTier: row.capability_tier,
          outcome: row.outcome,
          model: row.model,
          matrixRevision: row.matrix_revision,
          reservedUnits: { maxInputUnits: row.reserved_input_units, maxOutputUnits: row.reserved_output_units },
          reconciled: row.reconciled,
          recordedAt: row.recorded_at,
        }),
      );
    },

    async isCommitted(organisationId, runId) {
      assertIds(organisationId, runId);
      const rows = await call(
        "is_committed",
        (sql) => sql`
          select run_audit.is_committed_v1(${organisationId}::uuid, ${runId}::uuid) as committed
        `,
      );
      return parseRow(CommittedRow, rows).committed;
    },

    async commit(input): Promise<CommitRunResult> {
      assertIds(input.organisationId, input.runId);
      assertCommitRecordable(input);
      try {
        const rows = await call(
          "commit_run",
          (sql) => sql`
            select result, audit_id, committed_at from run_audit.commit_run_v1(
              ${input.organisationId}::uuid,
              ${input.runId}::uuid,
              ${input.conversationId}::uuid,
              ${input.expertKey},
              ${[...input.expertVersions]}::text[],
              ${[...input.corpusGenerations]}::integer[],
              ${input.policyRevisionDelivered}::bigint,
              ${input.dataClass},
              ${input.answerStatus},
              ${JSON.stringify(input.answer)}::text::jsonb,
              ${input.matrixRevision},
              ${input.refusalMarker ?? null},
              ${jsonOrNull(input.composeSkipped && skippedFacts(input.composeSkipped))}::text::jsonb,
              ${jsonOrNull(input.verifierRoute && routeFacts(input.verifierRoute))}::text::jsonb,
              ${input.attempts.map((attempt) => attempt.attemptId)}::text[]
            )
          `,
        );
        const row = parseRow(CommitRow, rows);
        return row.result === "committed"
          ? { ok: true, auditId: row.audit_id, committedAt: row.committed_at }
          : { ok: false, reason: row.result };
      } catch {
        return { ok: false, reason: "persist_failed" };
      }
    },

    async recordOutcome(organisationId, runId, outcome): Promise<RecordOutcomeResult> {
      assertIds(organisationId, runId);
      try {
        const rows = await call(
          "record_outcome",
          (sql) => sql`
            select result, recorded_at from run_audit.record_outcome_v1(
              ${organisationId}::uuid, ${runId}::uuid, ${outcome}
            )
          `,
        );
        const row = parseRow(OutcomeRow, rows);
        return row.result === "recorded"
          ? { ok: true, recordedAt: row.recorded_at }
          : { ok: false, reason: row.result };
      } catch {
        return { ok: false, reason: "persist_failed" };
      }
    },
  };
}
