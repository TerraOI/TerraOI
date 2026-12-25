import type { Answer } from "@/contracts/answer";
import type { CapabilityTier } from "@/contracts/provider-route";
import type { ProviderKey } from "@/contracts/keys";
import type { DataClass } from "@/contracts/data-class";
import type { RouteDecision } from "@/platform/gateway/route";

/**
 * T-313 PR-5: F22 / F40 run-audit writer (plan §9.3, §12.3, §17.1).
 *
 * Append-only attempt ledger + final commit. Delivery is the caller's job: this module only records.
 * The durable store is `run-audit-sql.ts` over `20261223071000_run_audit_store.sql`; the in-memory one
 * here is for tests. Both answer to one behaviour suite (`run-audit-store.test.ts`).
 *
 * Employee-visible surfaces must never receive these records (§9.3): they name providers and models.
 */

export type AttemptOutcome =
  | "answered"
  | "connection"
  | "timeout"
  | "rate_limited"
  | "server_error"
  | "invalid_output"
  | "context_overflow"
  | "provider_unavailable"
  /** A provider refused the request as malformed: our fault, not an outage (#636). */
  | "invalid_request"
  | "skipped_quota"
  | "skipped_circuit"
  | "skipped_clearance";

export interface RunAttemptAudit {
  attemptId: string;
  providerKey: ProviderKey;
  chainPosition: number;
  capabilityTier: CapabilityTier;
  outcome: AttemptOutcome;
  model: string | null;
  matrixRevision: string;
  reservedUnits: { maxInputUnits: number; maxOutputUnits: number };
  reconciled: "settled" | "released" | "ambiguous" | null;
  recordedAt: string;
}

/**
 * Why a run that made no model call ended (#297 D-9). The closed set `agent_runs.refusal_reason`
 * already uses, never free text.
 */
export type RunRefusalMarker =
  | "no_evidence"
  | "permission_denied"
  | "budget_exhausted"
  | "gate_dropped"
  | "provider_unavailable";

/** What the employee got after the completion attempt: the answer, or something else in its place. */
export type RunDeliveryOutcome = "delivered" | "withheld";

export interface CommitRunResultInput {
  organisationId: string;
  runId: string;
  conversationId: string | null;
  expertKey: string;
  expertVersions: readonly string[];
  corpusGenerations: readonly number[];
  /**
   * The revision the run started under. The durable store records the stored run's own stamp instead
   * (`agent_runs.policy_revision`), so the caller cannot restate it (#98).
   */
  policyRevision: number;
  policyRevisionDelivered: number;
  dataClass: DataClass;
  answerStatus: "answered" | "partial" | "refused" | "unavailable";
  /**
   * The final answer, exactly as `chat_complete_run_v1` will receive it: that function refuses any other
   * (#628). A store keeps its SHA-256 and never the answer, and nothing here logs it.
   */
  answer: Answer;
  /** Null only for a run that never reached routing, so read no matrix. */
  matrixRevision: string | null;
  /** Every attempt named here must already be in the ledger when `RunAuditStore.commit` runs. */
  attempts: readonly RunAttemptAudit[];
  /**
   * Required when the run made no attempt. Only a `refused` or `unavailable` run may carry one, with one
   * exception: `budget_exhausted` on a `partial` run that has at least one attempt (#922).
   */
  refusalMarker?: RunRefusalMarker | null;
  /** F40: the compose providers skipped, and the verifier route. Absent means not recorded. */
  composeSkipped?: RouteDecision["skipped"] | null;
  verifierRoute?: RouteDecision | null;
}

/** The commit-only input: the attempts are already in the ledger, so none are passed. */
export type CommitVerifiedRunInput = Omit<CommitRunResultInput, "attempts">;

export type CommitRunResult =
  | { ok: true; auditId: string; committedAt: string }
  | { ok: false; reason: "already_committed" | "missing_attempts" | "persist_failed" };

export type RecordOutcomeResult =
  | { ok: true; recordedAt: string }
  | { ok: false; reason: "not_committed" | "run_not_completed" | "outcome_conflict" | "persist_failed" };

export type RunAuditErrorCode =
  | "invalid_input"
  | "attempt_conflict"
  | "run_closed"
  | "run_not_found"
  | "unavailable";

/** Fixed messages only: a driver's text can carry a connection string or a row. */
export class RunAuditError extends Error {
  constructor(
    readonly code: RunAuditErrorCode,
    detail?: string,
  ) {
    super(`run audit: ${code}${detail === undefined ? "" : ` (${detail})`}`);
    this.name = "RunAuditError";
  }
}

/**
 * `appendAttempt` is idempotent on `attemptId`. A replay that states different facts throws
 * `attempt_conflict`, and a new attempt after the commit throws `run_closed`. `recordedAt` is the
 * writer's clock, not a fact about the attempt: the first one stays and a replay may differ.
 *
 * `recordOutcome` follows the completion attempt, once per run, after the commit.
 */
export interface RunAuditStore {
  appendAttempt(
    organisationId: string,
    runId: string,
    attempt: RunAttemptAudit,
  ): Promise<void>;
  listAttempts(organisationId: string, runId: string): Promise<readonly RunAttemptAudit[]>;
  commit(input: CommitRunResultInput): Promise<CommitRunResult>;
  isCommitted(organisationId: string, runId: string): Promise<boolean>;
  recordOutcome(
    organisationId: string,
    runId: string,
    outcome: RunDeliveryOutcome,
  ): Promise<RecordOutcomeResult>;
}

function refuseUnless(condition: boolean, detail: string): void {
  if (!condition) throw new RunAuditError("invalid_input", detail);
}

/**
 * An identifier, never content: no whitespace, no query string, no URL. This keeps prompt text,
 * document text and signed URLs out of the audit's few open text fields.
 */
function isAuditTag(value: unknown, max: number): boolean {
  return (
    typeof value === "string" &&
    value.length <= max &&
    /^[^\s?]+$/.test(value) &&
    !value.includes("://")
  );
}

const isCount = (value: number) => Number.isSafeInteger(value) && value >= 0;
const isPositive = (value: number) => Number.isSafeInteger(value) && value > 0;

/** The rules both stores apply before writing; the SQL functions check them again. */
export function assertAttemptRecordable(attempt: RunAttemptAudit): void {
  refuseUnless(isAuditTag(attempt.attemptId, 128), "attemptId");
  refuseUnless(attempt.model === null || isAuditTag(attempt.model, 128), "model");
  refuseUnless(isAuditTag(attempt.matrixRevision, 64), "matrixRevision");
  refuseUnless(isCount(attempt.chainPosition), "chainPosition");
  refuseUnless(isCount(attempt.reservedUnits.maxInputUnits), "maxInputUnits");
  refuseUnless(isCount(attempt.reservedUnits.maxOutputUnits), "maxOutputUnits");
  refuseUnless(!Number.isNaN(Date.parse(attempt.recordedAt)), "recordedAt");
}

export function assertCommitRecordable(input: CommitRunResultInput): void {
  refuseUnless(typeof input.answer === "object" && input.answer !== null, "answer");
  refuseUnless(input.matrixRevision === null || isAuditTag(input.matrixRevision, 64), "matrixRevision");
  refuseUnless(
    input.expertVersions.length >= 1 &&
      input.expertVersions.length <= 32 &&
      input.expertVersions.every((version) => isAuditTag(version, 160)),
    "expertVersions",
  );
  refuseUnless(
    input.corpusGenerations.length <= 32 && input.corpusGenerations.every(isPositive),
    "corpusGenerations",
  );
  refuseUnless(isPositive(input.policyRevision), "policyRevision");
  refuseUnless(isPositive(input.policyRevisionDelivered), "policyRevisionDelivered");
  refuseUnless(
    (input.refusalMarker ?? null) === null ||
      input.answerStatus === "refused" ||
      input.answerStatus === "unavailable" ||
      (input.answerStatus === "partial" && input.refusalMarker === "budget_exhausted"),
    "refusalMarker",
  );
  for (const attempt of input.attempts) assertAttemptRecordable(attempt);
}

/**
 * F22: persist the audit (and the digest of the caller's final answer) **before** any delivery.
 * Returns the commit result; the caller must not stream factual content unless `ok: true`.
 */
export async function commitRunResult(
  store: RunAuditStore,
  input: CommitRunResultInput,
): Promise<CommitRunResult> {
  if (input.attempts.length === 0 && (input.refusalMarker ?? null) === null) {
    return { ok: false, reason: "missing_attempts" };
  }
  if (await store.isCommitted(input.organisationId, input.runId)) {
    return { ok: false, reason: "already_committed" };
  }
  try {
    for (const attempt of input.attempts) {
      await store.appendAttempt(input.organisationId, input.runId, attempt);
    }
  } catch {
    // A partial attempt ledger is not committed; the caller gets the typed refusal, not an exception.
    return { ok: false, reason: "persist_failed" };
  }
  return store.commit(input);
}

/**
 * The one commit chat makes for a run (#297 D-9): after verification, before `chat_complete_run_v1`,
 * with the verified status and answer. The attempts, failed and ambiguous ones included, were
 * appended before this. Never throws: anything but `ok: true` means nothing may be delivered.
 */
export async function commitVerifiedRun(
  store: RunAuditStore,
  input: CommitVerifiedRunInput,
): Promise<CommitRunResult> {
  try {
    return await store.commit({ ...input, attempts: [] });
  } catch {
    return { ok: false, reason: "persist_failed" };
  }
}

/**
 * Records what the employee got, after the completion attempt (#297 D-9). Never throws. The audit
 * commit and the answer write are separate, so without this the audit could say `answered` when the
 * employee saw `unavailable`.
 *
 * A commit with no outcome can mean two things (#810 N4). If the reply to saving the answer was lost,
 * the run row may be completed. If the commit landed only after chat's time limit, chat never tried to
 * save the answer, so the run row is still `running`. The run row tells the two apart.
 */
export async function recordRunOutcome(
  store: RunAuditStore,
  organisationId: string,
  runId: string,
  outcome: RunDeliveryOutcome,
): Promise<RecordOutcomeResult> {
  try {
    return await store.recordOutcome(organisationId, runId, outcome);
  } catch {
    return { ok: false, reason: "persist_failed" };
  }
}

/** Every fact of an attempt except `recordedAt` (see `RunAuditStore`). */
function attemptFacts(attempt: RunAttemptAudit): string {
  return JSON.stringify([
    attempt.providerKey,
    attempt.chainPosition,
    attempt.capabilityTier,
    attempt.outcome,
    attempt.model,
    attempt.matrixRevision,
    attempt.reservedUnits.maxInputUnits,
    attempt.reservedUnits.maxOutputUnits,
    attempt.reconciled,
  ]);
}

/** What the in-memory store keeps of a commit: the digest in place of the answer, as the database does. */
export type InMemoryCommit = Omit<CommitRunResultInput, "answer"> & {
  answerDigest: string;
  auditId: string;
  committedAt: string;
};

async function digestOf(answer: Answer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(answer)));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * In-memory append-only audit store for unit tests and Worker-isolate admission proofs. Never bound
 * in production: that is `createRunAuditStoreFromSql`. It holds no `agent_runs` row, so it cannot
 * check that a run exists, that a first commit precedes completion, or that a delivered answer was
 * stored; the SQL store does.
 */
export function createInMemoryRunAuditStore(options: {
  failCommit?: boolean;
} = {}): RunAuditStore & {
  commits: () => ReadonlyArray<InMemoryCommit>;
} {
  const attempts = new Map<string, RunAttemptAudit[]>();
  const commits: InMemoryCommit[] = [];
  const outcomes = new Map<string, { outcome: RunDeliveryOutcome; recordedAt: string }>();
  let nextId = 1;

  const keyOf = (organisationId: string, runId: string) => `${organisationId}:${runId}`;

  const committed = (organisationId: string, runId: string) =>
    commits.some((row) => row.organisationId === organisationId && row.runId === runId);

  return {
    commits: () => commits,
    async appendAttempt(organisationId, runId, attempt) {
      assertAttemptRecordable(attempt);
      const key = keyOf(organisationId, runId);
      const list = attempts.get(key) ?? [];
      const known = list.find((row) => row.attemptId === attempt.attemptId);
      if (known !== undefined) {
        if (attemptFacts(known) !== attemptFacts(attempt)) throw new RunAuditError("attempt_conflict");
        return; // idempotent on attemptId
      }
      if (committed(organisationId, runId)) throw new RunAuditError("run_closed");
      list.push(attempt);
      attempts.set(key, list);
    },
    async listAttempts(organisationId, runId) {
      return attempts.get(keyOf(organisationId, runId)) ?? [];
    },
    async isCommitted(organisationId, runId) {
      return committed(organisationId, runId);
    },
    async commit(input) {
      if (options.failCommit) {
        return { ok: false, reason: "persist_failed" };
      }
      assertCommitRecordable(input);
      const { answer, ...facts } = input;
      const answerDigest = await digestOf(answer);
      if (committed(input.organisationId, input.runId)) {
        return { ok: false, reason: "already_committed" };
      }
      const ledger = attempts.get(keyOf(input.organisationId, input.runId)) ?? [];
      if (
        (ledger.length === 0 && (input.refusalMarker ?? null) === null) ||
        input.attempts.some((named) => !ledger.some((row) => row.attemptId === named.attemptId))
      ) {
        return { ok: false, reason: "missing_attempts" };
      }
      // Only the ledger knows this: chat commits without naming its attempts.
      refuseUnless(input.answerStatus !== "partial" || ledger.length > 0, "refusalMarker");
      const auditId = `audit-${nextId++}`;
      const committedAt = new Date().toISOString();
      commits.push({ ...facts, answerDigest, attempts: [...ledger], auditId, committedAt });
      return { ok: true, auditId, committedAt };
    },
    async recordOutcome(organisationId, runId, outcome) {
      if (!committed(organisationId, runId)) return { ok: false, reason: "not_committed" };
      const key = keyOf(organisationId, runId);
      const known = outcomes.get(key);
      if (known !== undefined) {
        return known.outcome === outcome
          ? { ok: true, recordedAt: known.recordedAt }
          : { ok: false, reason: "outcome_conflict" };
      }
      const recordedAt = new Date().toISOString();
      outcomes.set(key, { outcome, recordedAt });
      return { ok: true, recordedAt };
    },
  };
}
