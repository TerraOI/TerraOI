import type { ProgressEvent, TierChangeReason } from "@/contracts/chat";
import type { DataClass } from "@/contracts/data-class";
import {
  DEFAULT_TASK_CHAIN_ORDER,
  type CapabilityTier,
  type ClearanceMatrix,
  type TaskClass,
} from "@/contracts/provider-route";
import type { ProviderKey } from "@/contracts/keys";
import type { TenantContext } from "@/contracts/tenant-context";

import {
  type AttemptOutcome,
  type RunAttemptAudit,
  type RunAuditStore,
} from "@/platform/audit/run-audit";
import { isBudgetRefusal } from "@/platform/budgets/meter";
import {
  isFreeTierProvider,
  planFreeTierAttempt,
  type FreeAllowanceBook,
} from "@/platform/budgets/free-allowance";

import type {
  AdapterCallOutcome,
  ModelMessage,
  ProviderAdapter,
  ProviderFailureKind,
} from "./adapters";
import type { GatewayConfiguration } from "./config";
import type { HealthWriter } from "./circuit";
import { estimateInputUnits } from "./input-estimate";
import { hasRepeatedKey } from "./json-keys";
import type { ProviderSwitchReader, ProviderSwitchState } from "./provider-switch";
import {
  selectModelRoute,
  type HealthReader,
  type RouteDecision,
  type RouteRequest,
} from "./route";

/**
 * F20 = F31 + F38 (plan §11 table, §12.4 chain walking, §12.3 reservations). Given a task class and
 * a classified payload: ask the route for the eligible chain, call the first provider that answers,
 * advance on the listed failures, and meter **every** attempt — including the free tiers.
 *
 * What this function never does: relax a clearance rule to find a provider, reorder a chain, retry
 * the same provider, or let a provider's own error text escape. The `attempts` and `skipped` lists
 * it returns are run-audit content (F40): they name providers, so they must never be rendered to an
 * employee. Employee-visible output is `UNAVAILABLE_MESSAGE` and the closed-enum `ProgressEvent`
 * below (§9.3, issue #16 N5).
 */

/** Employee-visible. Names no provider, model, tenant or reason an employee could probe with (§9.3). */
export const UNAVAILABLE_MESSAGE =
  "The assistant could not answer this question right now. Please try again shortly.";

/** How long one budget-ledger call may take. A ledger that hangs must not hold the employee's stream open. */
export const LEDGER_TIMEOUT_MS = 5_000;

export interface MeterPort {
  /** F19 reservation before the call. Throwing means the authority is unavailable → fail closed. */
  reserve(input: {
    organisationId: string;
    runId: string;
    attemptId: string;
    task: TaskClass;
    providerKey: ProviderKey;
    maxInputUnits: number;
    maxOutputUnits: number;
  }): Promise<{ reservationId: string }>;
  /** After the call: settled, released (nothing was spent) or ambiguous (may already be spent). */
  reconcile(input: {
    attemptId: string;
    reservationId: string;
    outcome: "settled" | "released" | "ambiguous";
    usedInputUnits?: number;
    usedOutputUnits?: number;
  }): Promise<void>;
}

export interface OutputSchema<T> {
  parse(data: unknown): T;
}

/**
 * Expert / policy stamps of the run a call belongs to. Required whenever `GatewayDeps.runAudit` is
 * set: a call that cannot say which run it serves is refused `misconfigured_call` before routing.
 *
 * The gateway never commits a run result (#616 ruling part 2). Each call only appends its attempts;
 * chat makes the one commit, after verification (#297 D-9). There is deliberately no setting here
 * that could make a call record `answered` before the verifier's verdict.
 */
export interface GatewayRunAuditMeta {
  expertKey: string;
  expertVersions: readonly string[];
  corpusGenerations: readonly number[];
  policyRevision: number;
  policyRevisionDelivered: number;
}

interface GatewayCallInputBase<T> {
  /** AGENTS.md §4.1: the only source of the organisation. There is deliberately no `organisationId`. */
  context: TenantContext;
  runId: string;
  conversationId?: string;
  /** Highest class among the payload's dependencies, computed with `maxDataClass` by the caller. */
  dataClass: DataClass;
  messages: readonly ModelMessage[];
  maxOutputUnits: number;
  callTimeoutMs: number;
  /**
   * A shorter limit for an attempt that is not the last one possible, so a hung provider leaves time
   * for the next (issue #635). The last provider that can be tried keeps `callTimeoutMs`.
   * It is a fixed limit: with half the stage, two hung providers still use all of it.
   */
  failoverTimeoutMs?: number;
  stageDeadlineMs: number;
  /** The tenant's recorded narrowing, resolved server-side — never from a request (§12.4). */
  tenantPolicy?: Partial<ClearanceMatrix>;
  chain?: readonly ProviderKey[];
  minTier?: CapabilityTier;
  outputSchema?: OutputSchema<T>;
  nowMs?: number;
  /** F22 metadata; required when `deps.runAudit` is bound (T-313 PR-6). */
  runAuditMeta?: GatewayRunAuditMeta;
}

/** A model call that is not a verification has no composer to name (§12.4 rule (e)). */
export interface ModelCallInput<T> extends GatewayCallInputBase<T> {
  task: "route" | "condense" | "compose";
  composedWith?: never;
  /**
   * Optional for these tasks: names a second call of the same task in one run (the compose retry,
   * §12.1). Chain positions restart at 1 for whatever chain a call is given, so without a tag a
   * retry's first attempt would share the first call's attempt id and its reservation (§12.3).
   */
  passTag?: string;
}

/**
 * A verification must say who composed the answer and at which tier it must be verified: making
 * those required here is what stops rule (d)/(e) from depending on a caller remembering an optional
 * argument. The route layer repeats the check for arguments that arrive unvalidated.
 */
export interface VerifierCallInput<T> extends GatewayCallInputBase<T> {
  task: "verify";
  composedWith: { providerKey: ProviderKey; model: string };
  minTier: CapabilityTier;
  /**
   * Which verification this is — a claim index or pass id. **Required**: two verifies at one chain
   * position are two calls, and an id they share lets one reservation satisfy, or double-book, the
   * other (§12.3). A caller that cannot name its pass has not decided what it is metering, so the
   * gateway refuses the call rather than inventing `single`.
   */
  passTag: string;
}

export type GatewayCallInput<T> = ModelCallInput<T> | VerifierCallInput<T>;

export interface GatewayDeps {
  config: GatewayConfiguration;
  adapters: {
    get(providerKey: ProviderKey): ProviderAdapter | undefined;
    has(providerKey: ProviderKey): boolean;
  };
  health: HealthReader & HealthWriter;
  meter: MeterPort;
  /**
   * #297 D-14 (plan §17.1): the provider kill switch, read on **every** call before routing. Required,
   * so no composition can dial a provider without asking it; production passes
   * `createProviderSwitchReader` over `CONFIG_DB`. A reader that throws refuses the call.
   */
  providerSwitches: ProviderSwitchReader;
  /**
   * Optional F19 free-tier unit book (T-313). When set, a free provider whose conservative max
   * would exhaust the allowance is skipped, and marked quota-exhausted for a window unless only
   * calls in flight cause the shortfall (#533), so the next paid tier is reserved before it is
   * called — never discovered by a 429 (§12.3).
   */
  freeAllowances?: FreeAllowanceBook;
  /**
   * Optional F22 audit store (T-313). When set, a successful call appends its attempts to the ledger
   * **before** it returns: a persist failure yields `audit_persist_failed` and no text is returned
   * (§9.3, §12.3). The run itself is committed by chat, never here (#616 ruling part 2).
   */
  runAudit?: RunAuditStore;
  onProgress?: (event: ProgressEvent) => void;
  /** Injectable clock, so the audit trail and the tests agree on when something happened. */
  clock?: () => number;
}

export interface AttemptRecord {
  attemptId: string;
  providerKey: ProviderKey;
  chainPosition: number;
  capabilityTier: CapabilityTier;
  outcome: "answered" | ProviderFailureKind;
  reservedUnits: { maxInputUnits: number; maxOutputUnits: number };
  reconciled: "settled" | "released" | "ambiguous" | null;
  model: string | null;
  statusCode?: number;
  /**
   * F40, issue #87: true only when the provider gave a finish signal (`"stop"` or `"length"`). False
   * for `"unknown"` and for an attempt that returned no answer, so the record never implies an answer
   * was complete when the provider did not say so.
   */
  truncationReported: boolean;
}

export type GatewayUnavailableReason =
  | "no_eligible_provider"
  | "all_attempts_failed"
  | "deadline"
  | "budget_authority_unavailable"
  /** The budget ledger answered no for this tenant (#810 E2). Nothing is called. */
  | "budget_refused"
  /**
   * F22: the provider answered but the audit write failed. The reservation is retained; nothing
   * unaudited is returned to the caller for delivery (§12.3).
   */
  | "audit_persist_failed"
  /**
   * The call itself was not buildable — a verify without its pass tag, or an adapter that refused the
   * request it was handed. Nothing was asked of any provider and nothing is billable; it is reported
   * apart from `all_attempts_failed` so a wiring bug never looks like an outage (§12.4).
   */
  | "misconfigured_call"
  /**
   * #297 D-14: the provider kill switches could not be read, so no provider may be called. Nothing
   * was routed, reserved or sent; an unreadable switch is never treated as `on` (plan §17.1).
   */
  | "provider_switch_unreadable";

export type GatewayCallResult<T> =
  | {
      ok: true;
      providerKey: ProviderKey;
      model: string;
      chainPosition: number;
      capabilityTier: CapabilityTier;
      text: string;
      parsed: T | undefined;
      usage: { inputUnits: number; outputUnits: number } | null;
      attempts: AttemptRecord[];
      skipped: RouteDecision["skipped"];
      matrixRevision: number;
    }
  | {
      ok: false;
      status: "unavailable";
      reason: GatewayUnavailableReason;
      attempts: AttemptRecord[];
      skipped: RouteDecision["skipped"];
      matrixRevision: number;
    };

/** Closed mapping: provider failure → the employee-visible reason code (§9.3, issue #16 N5). */
// `invalid_request` is deliberately absent: a request this gateway built wrong never becomes a tier
// change, because the chain does not walk past it. Excluding it from the map's keys makes the
// compiler prove that every lookup site has handled it first.
const FAILURE_TO_PROGRESS_REASON: Record<
  Exclude<ProviderFailureKind, "invalid_request">,
  TierChangeReason
> = {
  connection: "provider_unavailable",
  timeout: "provider_unavailable",
  server_error: "provider_unavailable",
  provider_denied: "provider_unavailable",
  rate_limited: "quota_exhausted",
  context_overflow: "output_rejected",
  invalid_output: "output_rejected",
  possibly_truncated: "output_rejected",
};

/**
 * JSON the model was asked to produce, tolerating a code fence around it. A reply that repeats a key
 * is no reply: `JSON.parse` alone would pick one of two contradicting values (issue #634).
 */
function extractStructured(text: string): unknown {
  const trimmed = text.trim();
  const fenced = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(trimmed);
  try {
    const body = fenced?.[1] ?? trimmed;
    const value: unknown = JSON.parse(body);
    return hasRepeatedKey(body) ? undefined : value;
  } catch {
    return undefined;
  }
}

function attemptIdOf(
  runId: string,
  chainPosition: number,
  task: string,
  passTag: string,
): string {
  // A (run, chain position) pair is not a call. One position can hold a compose **and** a per-claim
  // verify, and their reservations must not satisfy or double-book each other (§12.3), so the id names
  // the call. A replay of the same call still deduplicates while its reservation is open (a closed
  // one is to be refused, #605), which is the property the pair alone appeared to provide. There is
  // no fallback tag: a verify that cannot say which pass it is gets refused before anything is
  // reserved (see `callModelGateway`).
  const role =
    task === "verify"
      ? `verify:${passTag}`
      : passTag.length > 0
        ? `${task}:${passTag}`
        : task;
  return `${runId}:${chainPosition}:${role}`;
}

function parseWith<T>(
  schema: OutputSchema<T> | undefined,
  text: string,
): T | undefined {
  if (schema === undefined) return undefined;
  try {
    return schema.parse(extractStructured(text));
  } catch {
    return undefined;
  }
}

function toAttemptOutcome(outcome: AttemptRecord["outcome"]): AttemptOutcome {
  switch (outcome) {
    case "answered":
      return "answered";
    case "connection":
      return "connection";
    case "timeout":
      return "timeout";
    case "rate_limited":
      return "rate_limited";
    case "server_error":
      return "server_error";
    case "invalid_output":
      return "invalid_output";
    // The closest existing audit outcome: `AttemptOutcome` lives in run-audit.ts (T-313), which
    // carries the new kind and `truncationReported` in a follow-up (issue #87).
    case "possibly_truncated":
      return "invalid_output";
    case "context_overflow":
      return "context_overflow";
    case "provider_denied":
      return "provider_unavailable";
    case "invalid_request":
      return "invalid_request";
    default: {
      const _exhaustive: never = outcome;
      return _exhaustive;
    }
  }
}

/**
 * The audit rows for a call's attempts. Exported for chat, which records the attempts of calls that
 * failed before its one commit (#297 D-9): the gateway appends only on its success path.
 */
export function toRunAttemptAudits(
  attempts: readonly AttemptRecord[],
  matrixRevision: number,
  recordedAt: string,
): RunAttemptAudit[] {
  return attempts.map((attempt) => ({
    attemptId: attempt.attemptId,
    providerKey: attempt.providerKey,
    chainPosition: attempt.chainPosition,
    capabilityTier: attempt.capabilityTier,
    outcome: toAttemptOutcome(attempt.outcome),
    model: attempt.model,
    matrixRevision: String(matrixRevision),
    reservedUnits: attempt.reservedUnits,
    reconciled: attempt.reconciled,
    recordedAt,
  }));
}

/**
 * `work`, or a rejection once `timeoutMs` has passed. The race stays subscribed to `work`, so its
 * rejection after a timeout is handled, never an unhandled one. `work` itself is not cancelled.
 */
async function settleWithin<T>(work: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), Math.max(0, timeoutMs));
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

export async function callModelGateway<T>(
  input: GatewayCallInput<T>,
  deps: GatewayDeps,
): Promise<GatewayCallResult<T>> {
  const clock = deps.clock ?? Date.now;
  const startedAtMs = clock();
  const deadlineAtMs = startedAtMs + input.stageDeadlineMs;

  // A verify call that cannot say which pass it is would hand every claim in the run the same
  // metering key, so one claim's reservation satisfies another's (§12.3). The type requires the tag;
  // this is the runtime half, because an input can be replayed from a queue payload an older caller
  // built. Nothing is routed, reserved or called.
  if (
    input.task === "verify" &&
    (typeof input.passTag !== "string" || input.passTag.trim().length === 0)
  ) {
    return {
      ok: false,
      status: "unavailable",
      reason: "misconfigured_call",
      attempts: [],
      skipped: [],
      matrixRevision: deps.config.matrixRevision,
    };
  }

  // Supervisor round 1 on #261: a bound audit store with no expert/policy stamps is refused here,
  // before routing — not after a provider has answered and spent its reservation.
  if (deps.runAudit !== undefined && input.runAuditMeta === undefined) {
    return {
      ok: false,
      status: "unavailable",
      reason: "misconfigured_call",
      attempts: [],
      skipped: [],
      matrixRevision: deps.config.matrixRevision,
    };
  }

  const common = {
    dataClass: input.dataClass,
    tenantPolicy: input.tenantPolicy,
    chain: input.chain,
    minTier: input.minTier,
    nowMs: input.nowMs ?? startedAtMs,
  };
  const routeRequest: RouteRequest =
    input.task === "verify"
      ? {
          ...common,
          task: "verify",
          composedWith: input.composedWith,
          minTier: input.minTier,
        }
      : { ...common, task: input.task };

  // #297 D-14: read the switches for exactly this call's chain, now, so a flip lands on the next call.
  let switches: ReadonlyMap<ProviderKey, ProviderSwitchState>;
  try {
    // Plan §8.3: the stage deadline bounds this read too; a stalled database refuses, like a failed read.
    switches = await settleWithin(
      deps.providerSwitches.states(input.chain ?? [...DEFAULT_TASK_CHAIN_ORDER[input.task]]),
      deadlineAtMs - clock(),
    );
  } catch {
    return {
      ok: false,
      status: "unavailable",
      reason: "provider_switch_unreadable",
      attempts: [],
      skipped: [],
      matrixRevision: deps.config.matrixRevision,
    };
  }

  const decision = selectModelRoute(routeRequest, {
    config: deps.config,
    health: deps.health,
    adapters: deps.adapters,
    switches,
  });

  const attempts: AttemptRecord[] = [];
  const fail = (reason: GatewayUnavailableReason): GatewayCallResult<T> => ({
    ok: false,
    status: "unavailable",
    reason,
    attempts,
    skipped: decision.skipped,
    matrixRevision: decision.matrixRevision,
  });

  if (decision.eligible.length === 0) return fail("no_eligible_provider");

  const maxInputUnits = estimateInputUnits(input.messages.map((message) => message.text));
  let previousPosition: number | undefined;
  let advanceReason: TierChangeReason | undefined;

  const emitAdvance = (toPosition: number, reason: TierChangeReason): void => {
    // Chain positions only: a progress stream is employee-visible (§9.3).
    if (deps.onProgress === undefined || input.conversationId === undefined)
      return;
    if (previousPosition === undefined || previousPosition === toPosition)
      return;
    deps.onProgress({
      type: "tier_changed",
      runId: input.runId,
      conversationId: input.conversationId,
      emittedAt: new Date(clock()).toISOString(),
      fromTier: previousPosition,
      toTier: toPosition,
      reason,
    });
  };

  for (const entry of decision.eligible) {
    // Plan §8.3: a stage deadline bounds the whole walk, not just one call.
    if (clock() >= deadlineAtMs) {
      if (advanceReason !== undefined)
        emitAdvance(entry.chainPosition, "deadline");
      return fail("deadline");
    }
    if (advanceReason !== undefined)
      emitAdvance(entry.chainPosition, advanceReason);

    const adapter = deps.adapters.get(entry.providerKey);
    if (adapter === undefined) {
      // No adapter, so nothing was sent and nothing was reserved: skip without an attempt record.
      previousPosition = entry.chainPosition;
      advanceReason = "provider_unavailable";
      continue;
    }

    const maxUnits = maxInputUnits + input.maxOutputUnits;
    // Units held in the free-tier book for this attempt; every exit below closes the hold once.
    let finishFree: (usedUnits: number | null) => void = () => undefined;
    if (
      deps.freeAllowances !== undefined &&
      isFreeTierProvider(entry.providerKey)
    ) {
      const afterCurrent = decision.eligible
        .filter((e) => e.chainPosition > entry.chainPosition)
        .map((e) => e.providerKey);
      const freePlan = planFreeTierAttempt({
        book: deps.freeAllowances,
        providerKey: entry.providerKey,
        maxUnits,
        eligibleChainAfterCurrent: afterCurrent,
        setQuotaExhausted: (providerKey) => {
          deps.health.noteQuotaExhausted(providerKey, clock());
        },
      });
      if (freePlan.skipFreeProvider) {
        // Predicted exhaustion: do not call or reserve the free tier; walk on so the next paid
        // attempt is reserved before its network call (§12.3).
        previousPosition = entry.chainPosition;
        advanceReason = "quota_exhausted";
        continue;
      }
      const book = deps.freeAllowances;
      const freeKey = entry.providerKey;
      const held = freePlan.heldUnits;
      finishFree = (usedUnits) => {
        book.finish(freeKey, held, usedUnits);
        finishFree = () => undefined;
      };
    }

    // The tag is only meaningful for a verify; a non-verify call is already named by its task.
    const attemptId = attemptIdOf(
      input.runId,
      entry.chainPosition,
      input.task,
      input.passTag ?? "",
    );
    let reservationId: string;
    let gaveUp = false;
    try {
      // §12.3: reserve before the call, per chain attempt.
      const asked = deps.meter.reserve({
        organisationId: input.context.organisationId,
        runId: input.runId,
        attemptId,
        task: input.task,
        providerKey: entry.providerKey,
        maxInputUnits,
        maxOutputUnits: input.maxOutputUnits,
      });
      // Best effort for an answer that comes too late: nothing was sent for it. If the Worker ends
      // first, the ledger settles the row as stale (#605).
      asked.then((late) => (gaveUp ? giveBack(deps, attemptId, late.reservationId) : undefined)).catch(() => undefined);
      const reservation = await settleWithin(asked, Math.min(LEDGER_TIMEOUT_MS, deadlineAtMs - clock()));
      reservationId = reservation.reservationId;
    } catch (error) {
      gaveUp = true;
      // §12.3: "Fail closed if reservation authority is unavailable." Nothing is called. A ledger
      // refusal is kept apart from an outage so the run audit can record it (#810 E2).
      finishFree(0);
      return fail(isBudgetRefusal(error) ? "budget_refused" : "budget_authority_unavailable");
    }

    // The ledger used up the stage. A call with no time left would only blame a healthy provider, for
    // every tenant, and leave the units booked.
    if (clock() >= deadlineAtMs) {
      finishFree(0);
      return fail((await giveBack(deps, attemptId, reservationId)) ? "deadline" : "budget_authority_unavailable");
    }

    const laterProviderRemains = decision.eligible.some(
      (later) =>
        later.chainPosition > entry.chainPosition &&
        deps.adapters.has(later.providerKey) &&
        // A free provider without the allowance for this call is skipped by the walk above.
        (deps.freeAllowances === undefined ||
          !isFreeTierProvider(later.providerKey) ||
          deps.freeAllowances.predict(later.providerKey, maxUnits, []).status ===
            "within_allowance"),
    );
    const attemptTimeoutMs =
      laterProviderRemains && input.failoverTimeoutMs !== undefined
        ? Math.min(input.callTimeoutMs, input.failoverTimeoutMs)
        : input.callTimeoutMs;
    const remainingMs = Math.max(1, deadlineAtMs - clock());
    let outcome: AdapterCallOutcome;
    try {
      outcome = await adapter.complete({
        attemptId,
        // Rule (e) is only real if the selected model is the one the provider is asked for: the
        // route layer resolved it (the evaluated verifier model for a `verify` task), and the
        // adapter is forbidden from substituting its endpoint default.
        model: entry.model,
        task: input.task,
        dataClass: input.dataClass,
        messages: input.messages,
        maxOutputUnits: input.maxOutputUnits,
        timeoutMs: Math.min(attemptTimeoutMs, remainingMs),
      });
    } catch {
      // The request may have reached the provider. The error is dropped: it can carry provider text.
      outcome = { ok: false, kind: "connection", possiblyBilled: true };
    }

    const attempt: AttemptRecord = {
      attemptId,
      providerKey: entry.providerKey,
      chainPosition: entry.chainPosition,
      capabilityTier: entry.capabilityTier,
      outcome: "answered",
      reservedUnits: { maxInputUnits, maxOutputUnits: input.maxOutputUnits },
      reconciled: null,
      model: outcome.ok ? outcome.model : null,
      ...(outcome.ok ? {} : { statusCode: outcome.statusCode }),
      truncationReported: outcome.ok && outcome.finishReason !== "unknown",
    };
    attempts.push(attempt);

    if (outcome.ok) {
      // Issue #87: a provider that gives no finish signal may have been cut off. At or past the
      // requested cap that is handled exactly as "length"; under it, a parse failure is reported as
      // possibly truncated rather than as malformed output.
      const unknownFinish = outcome.finishReason === "unknown";
      const truncated =
        outcome.finishReason === "length" ||
        (unknownFinish &&
          outcome.usage !== undefined &&
          outcome.usage.outputUnits >= input.maxOutputUnits);
      const parsed = truncated
        ? undefined
        : parseWith(input.outputSchema, outcome.text);
      if (
        truncated ||
        (parsed === undefined && input.outputSchema !== undefined)
      ) {
        // The model ran and the answer is unusable: that work is billed, and it is the schema's
        // job to fail rather than deliver prose (plan §12.1, F38 "invalid structured output").
        attempt.outcome = truncated
          ? "context_overflow"
          : unknownFinish
            ? "possibly_truncated"
            : "invalid_output";
        const metered = await reconcile(deps, attempt, reservationId, outcome, "ambiguous");
        // The model ran: the free units it burned count, and without usage the whole hold does.
        finishFree(
          outcome.usage === undefined
            ? null
            : outcome.usage.inputUnits + outcome.usage.outputUnits,
        );
        deps.health.recordFailure(entry.providerKey, clock(), attempt.outcome);
        if (!metered) return fail("budget_authority_unavailable");
        previousPosition = entry.chainPosition;
        advanceReason = FAILURE_TO_PROGRESS_REASON[attempt.outcome];
        continue;
      }
      const metered = await reconcile(deps, attempt, reservationId, outcome, "settled");
      // Missing usage keeps the whole hold as used rather than metering the call as free of units.
      finishFree(
        outcome.usage === undefined
          ? null
          : outcome.usage.inputUnits + outcome.usage.outputUnits,
      );
      deps.health.recordSuccess(entry.providerKey, clock());
      if (!metered) return fail("budget_authority_unavailable");

      // F22: record the attempts before returning anything the chat layer could deliver (§9.3 / §12.3).
      if (deps.runAudit !== undefined) {
        const meta = input.runAuditMeta;
        if (meta === undefined) {
          return fail("misconfigured_call");
        }
        const recordedAt = new Date(clock()).toISOString();
        const audits = toRunAttemptAudits(
          attempts,
          decision.matrixRevision,
          recordedAt,
        );
        // Append only, whatever the call: the run is committed once, by chat (#616 ruling part 2).
        try {
          for (const audit of audits) {
            await deps.runAudit.appendAttempt(
              input.context.organisationId,
              input.runId,
              audit,
            );
          }
        } catch {
          return fail("audit_persist_failed");
        }
      }

      return {
        ok: true,
        providerKey: entry.providerKey,
        model: outcome.model,
        chainPosition: entry.chainPosition,
        capabilityTier: entry.capabilityTier,
        text: outcome.text,
        parsed,
        usage: outcome.usage ?? null,
        attempts,
        skipped: decision.skipped,
        matrixRevision: decision.matrixRevision,
      };
    }

    const kind = outcome.kind;
    attempt.outcome = kind;
    if (kind === "invalid_request") {
      // Nothing left this process, so the reservation is released rather than held as ambiguous, and
      // the provider is not scored — the fault is in a request this gateway built. The walk stops
      // instead of failing over: the next provider would be handed the same broken request, and three
      // such calls would open a circuit that is not unhealthy (§12.4).
      const metered = await reconcile(deps, attempt, reservationId, outcome, "released");
      finishFree(0);
      return fail(metered ? "misconfigured_call" : "budget_authority_unavailable");
    }
    // §12.3: an ambiguous attempt keeps its liability; a clean failure releases the reservation.
    const metered = await reconcile(
      deps,
      attempt,
      reservationId,
      outcome,
      outcome.possiblyBilled ? "ambiguous" : "released",
    );
    finishFree(outcome.possiblyBilled ? null : 0);
    deps.health.recordFailure(entry.providerKey, clock(), kind);
    if (kind === "rate_limited")
      deps.health.noteQuotaExhausted(entry.providerKey, clock(), outcome.quotaHoldMs);
    if (!metered) return fail("budget_authority_unavailable");
    previousPosition = entry.chainPosition;
    advanceReason = FAILURE_TO_PROGRESS_REASON[kind];
  }

  return fail("all_attempts_failed");
}

/**
 * False when the budget authority rejected the reconcile: the caller closes its own books as usual
 * and then stops the walk, because nothing more may be spent or delivered unmetered (§12.3).
 */
async function reconcile(
  deps: GatewayDeps,
  attempt: AttemptRecord,
  reservationId: string,
  outcome: AdapterCallOutcome,
  whenUnknown: "settled" | "released" | "ambiguous",
): Promise<boolean> {
  const usage = outcome.ok ? outcome.usage : undefined;
  const outcomeKind = usage === undefined ? whenUnknown : "settled";
  const reservedInputUnits = attempt.reservedUnits.maxInputUnits;
  if (usage !== undefined && usage.inputUnits > reservedInputUnits) {
    // #637: the estimate was too low for this text. Numbers and names only, never the text.
    console.error("gateway input estimate too low", {
      providerKey: attempt.providerKey,
      model: attempt.model,
      reservedInputUnits,
      reportedInputUnits: usage.inputUnits,
    });
  }
  const closed = await closeReservation(deps, {
    attemptId: attempt.attemptId,
    reservationId,
    outcome: outcomeKind,
    ...(usage === undefined
      ? {}
      : {
          usedInputUnits: usage.inputUnits,
          usedOutputUnits: usage.outputUnits,
        }),
  });
  if (closed) attempt.reconciled = outcomeKind;
  return closed;
}

/** Releases a reservation for which nothing was sent. */
function giveBack(deps: GatewayDeps, attemptId: string, reservationId: string): Promise<boolean> {
  return closeReservation(deps, { attemptId, reservationId, outcome: "released" });
}

/** False when the ledger refused, failed or did not answer in time. The deadline does not shorten this. */
async function closeReservation(deps: GatewayDeps, close: Parameters<MeterPort["reconcile"]>[0]): Promise<boolean> {
  try {
    await settleWithin(deps.meter.reconcile(close), LEDGER_TIMEOUT_MS);
    return true;
  } catch {
    return false;
  }
}
