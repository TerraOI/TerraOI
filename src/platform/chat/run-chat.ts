import { Answer, type Answer as AnswerValue, type RefusalKey } from "@/contracts/answer";
import type { DataClass } from "@/contracts/data-class";
import type { ProviderKey } from "@/contracts/keys";
import type { ChatRequest, ProgressEvent } from "@/contracts/chat";
import type { TenantContext } from "@/contracts/tenant-context";
import { composeAnswer, type ComposeAudit, type EvidencePackEntry } from "@/platform/agents/compose";
import { withDefaultSemanticVerifier } from "@/platform/agents/compose-deps";
import {
  commitVerifiedRun,
  recordRunOutcome,
  type CommitRunResult,
  type RunAuditStore,
  type RunDeliveryOutcome,
  type RunRefusalMarker,
} from "@/platform/audit/run-audit";
import { toRunAttemptAudits, type GatewayRunAuditMeta } from "@/platform/gateway/call";

import type { ChatFrame } from "./envelope";
import type {
  ChatRefusalKey,
  CorpusSearch,
  ExpertGrant,
  RefusalNotice,
  GatewayBundle,
  PreDeliveryRecheck,
  RetrievalDiagnostics,
  RetrievalOutcome,
} from "./deps";
import { QUESTION_DATA_CLASS } from "./deps";
import type { LoadExpertRelease } from "@/platform/agents/expert-release-db";
import { OUT_OF_SCOPE, composePolicy, findExpert, resolveExpertAccess, type ExpertAccess } from "./experts";
import { CHAT_RPCS, type ChatStore, type StoreFailure, type StoredRun } from "./store";

/**
 * One chat turn, end to end: **authorize → persist → retrieve → compose → verify → persist →
 * deliver** (plan §9.1, and the order is the rule, not a preference).
 *
 * The two ordering facts the packet exists to prove are visible here:
 *
 * - **Nothing factual is delivered before it is persisted and re-authorized** (F22, §9.3, TOI-ADR-07).
 *   The only frame emitted before `chat_complete_run_v1` returns is a `ProgressEvent`; the answer
 *   frame carries `persisted: true` only when that write succeeded, and `stream.ts` refuses to encode
 *   claims in a frame that does not. The gateway's own `onProgress` is forwarded here, so even a
 *   provider-side chain change reaches the employee as a typed event and never as text
 *   (`contracts/chat.ts:69-78`: chain positions, closed reason enum, no provider names).
 * - **Retrieval runs at the ceiling the tenant grants** (T-114's job, this packet's seam): the packs
 *   this function hands the model are the ones the search port says this caller may read, and the
 *   database independently refuses any cited `source_version_id` it cannot re-authorize
 *   (`chat_complete_run_v1`, pgTAP 035 tests 43-48). A model that invents a citation cannot make it
 *   durable.
 *
 * Refusal statuses are persisted as answers, not swallowed: a `refused` run is an audited fact
 * (plan §9.4, T-214's later outcome table). And where the *store* refuses, this function stops:
 * an answer we are not allowed to write is not an answer we are allowed to say.
 *
 * `audit` (which provider, which chain position, what binding rejected) is returned to the caller for
 * logging and is never part of any frame — §9.3 and §8.2 keep infrastructure names out of an
 * employee-visible stream, and `Answer` cannot represent them anyway.
 */

export interface ChatRunDeps {
  store: ChatStore;
  search: CorpusSearch;
  gateway: GatewayBundle | null;
  /**
   * The run-audit store when no gateway is bound, so a run refused for want of a gateway is still
   * committed (#810 E3). A bound gateway's own store is used instead, so attempts and commit share it.
   */
  runAudit?: RunAuditStore | null;
  /** Emission is push-based so a progress frame reaches the client while the run is still working. */
  emit: (frame: ChatFrame) => void;
  /** Injectable so a test and the audit agree on when something happened. */
  now?: () => Date;
  /** The catalog read (T-102c's `expert_grants` when it exists). */
  grants: (context: TenantContext) => Promise<readonly ExpertGrant[]>;
  /**
   * The published-release read over CONFIG_DB (#297 D-3); `null` when unbound, and the turn is
   * unavailable. It is read again before an answer with claims is delivered (#811).
   */
  loadRelease: LoadExpertRelease | null;
  /** Read just before the answer is persisted as delivered: policy revision and tenant switch (T-214, T-304). */
  recheck: PreDeliveryRecheck;
  /** The one limit on every read made before delivery; `RECHECK_TIMEOUT_MS` unless a test says otherwise. */
  recheckTimeoutMs?: number;
  /** How long one run-audit call may take; `AUDIT_CALL_TIMEOUT_MS` unless a test says otherwise. */
  auditTimeoutMs?: number;
}

/** A run-audit call that has not answered by then has failed: a hung store must not hold the stream open. */
export const AUDIT_CALL_TIMEOUT_MS = 5_000;

/** The reads before delivery start together, and one that has not answered by then has failed (#811). */
export const RECHECK_TIMEOUT_MS = 5_000;

export type ChatRunOutcome =
  /** A frame was delivered; `persisted` says the durable write behind it succeeded. */
  | {
      kind: "delivered";
      runId: string;
      status: AnswerValue["status"];
      persisted: boolean;
      audit: ComposeAudit | null;
      /** Set when the run could not reach a model, so `audit` is `null`. For logs only. */
      notComposed?: NotComposedReason;
    }
  /** The run stopped at a database answer, before or without an answer frame. */
  | { kind: "store_failure"; stage: ChatStoreStage; failure: StoreFailure; detail: string; runId: string | null }
  /**
   * The run audit could not be written, so nothing was stored or delivered but a claim-free template
   * (#297 D-9). The run stays unfinished, and a replay of it executes nothing (#605).
   * `compose_failed`: compose threw, so its attempts are not known and the ledger may lack a row.
   */
  | { kind: "audit_failure"; reason: Exclude<CommitRunResult, { ok: true }>["reason"] | "compose_failed"; runId: string }
  /** The employee may not use this expert, or narrowed to a project they may not use. */
  | { kind: "not_permitted"; key: Extract<ChatRefusalKey, "expert_not_permitted" | "out_of_scope"> };

/** Why a run stopped before any model call. A search that failed is named first: it alone stops the run. */
export type NotComposedReason = "search_failed" | "gateway_unavailable";

export type ChatStoreStage = "conversation" | "question" | "run" | "resume" | "complete";

function iso(now: () => Date): string {
  return now().toISOString();
}

/**
 * An answer frame whose text is one of the expert's own templates. It carries no claims, so it says
 * nothing factual about the corpus, which is what makes it deliverable even on the paths where the
 * durable write failed (`stream.ts`'s gate).
 */
function templateAnswer(
  expertKey: string,
  expertVersion: string,
  runId: string,
  status: "refused" | "unavailable",
  refusalKey: RefusalKey,
  summary: string,
  dataClass: DataClass,
  corpusGenerations: number[],
  asOf: string,
): AnswerValue {
  return Answer.parse({
    status,
    // ADR-0009 / #151: persisted with the answer row via completeRun's answer_json (Round-3 B8).
    refusalKey,
    runId,
    expertVersions: [`${expertKey}@${expertVersion}`],
    corpusGenerations,
    asOf,
    summary,
    dataClass,
    claims: [],
    // An empty list would mean "we checked and there is nothing unknown" (contracts/answer.ts:130),
    // which is a claim about coverage this path cannot make.
    unknowns:
      status === "refused"
        ? ["Nothing in the corpus this caller may read answers this question."]
        : ["The assistant could not produce an answer for this question right now."],
    conflicts: [],
    truncation: [],
  });
}

function progress(
  type: ProgressEvent["type"],
  _context: TenantContext,
  runId: string,
  conversationId: string,
  emittedAt: string,
  extra: Record<string, unknown> = {},
): ChatFrame {
  // Built here, never parsed from anything the client or the model said, and every field that could
  // name a provider or a record is absent from `extra` by construction at the call sites below.
  return { kind: "progress", event: { type, runId, conversationId, emittedAt, ...extra } as ProgressEvent };
}

/** `work`, or a rejection once `timeoutMs` has passed. The work itself is not cancelled. */
export async function within<T>(work: Promise<T>, timeoutMs: number, timedOut: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(timedOut)), timeoutMs);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The providers that answered a compose or verify call of the run, each once. One that was tried and
 * failed gave the answer nothing. A composer whose claims the verifier then dropped did answer.
 */
function answeredProviders(audit: ComposeAudit | null): ProviderKey[] {
  const attempts = audit === null ? [] : [...audit.composeAttempts, ...audit.verifyAttempts];
  return [...new Set(attempts.filter((a) => a.outcome === "answered").map((a) => a.providerKey))];
}

/**
 * Whether the expert and every provider behind an answer with claims are still switched on (T-304 box
 * 6, #811). Rejects when either cannot be read, a missing port included. Both ports ask the database on
 * each call and keep nothing. The release is read at the run's own version, so a newer one published
 * mid-run changes nothing.
 */
async function sourcesStillOn(
  context: TenantContext,
  prepared: Pick<PreparedChat, "expert" | "serviceKey">,
  audit: ComposeAudit | null,
  deps: Pick<ChatRunDeps, "gateway" | "loadRelease">,
): Promise<boolean> {
  const { expert, serviceKey } = prepared;
  const providers = answeredProviders(audit);
  if (deps.gateway === null || providers.length === 0) throw new Error("claims with no provider behind them");
  const [release, switches] = await Promise.all([
    findExpert(context, { expertKey: expert.key, expertVersion: expert.version, serviceKey, projectIds: [] }, deps.loadRelease),
    deps.gateway.providerSwitches.states(providers),
  ]);
  return release !== null && providers.every((key) => switches.get(key) === "on");
}

/**
 * Why the pre-delivery re-check withholds the answer, or `null` when nothing changed. `sources` is
 * `null` for an answer with no claims, which rests on no expert or provider. Both reads run at the same
 * time, inside one limit.
 */
async function withholdReason(
  context: TenantContext,
  recheck: PreDeliveryRecheck,
  sources: (() => Promise<boolean>) | null,
  timeoutMs: number,
): Promise<{ reason: "policy_changed" | "tenant_off" | "source_off" | "unreadable"; deliveredRevision: number } | null> {
  const read = <T>(start: () => Promise<T>) =>
    within((async () => start())(), timeoutMs, "pre-delivery read timed out").catch(() => null);
  const [state, sourcesOn] = await Promise.all([read(() => recheck(context)), sources === null ? true : read(sources)]);
  if (state === null) return { reason: "unreadable", deliveredRevision: context.policyRevision };
  if (!Number.isInteger(state.policyRevision) || typeof state.tenantOn !== "boolean") {
    return { reason: "unreadable", deliveredRevision: context.policyRevision };
  }
  if (state.policyRevision !== context.policyRevision) {
    // The audit commit needs a positive revision; a non-positive one is recorded as the run's own.
    const deliveredRevision = state.policyRevision > 0 ? state.policyRevision : context.policyRevision;
    return { reason: "policy_changed", deliveredRevision };
  }
  if (!state.tenantOn) return { reason: "tenant_off", deliveredRevision: state.policyRevision };
  if (sourcesOn !== true) {
    return { reason: sourcesOn === null ? "unreadable" : "source_off", deliveredRevision: state.policyRevision };
  }
  return null;
}

/**
 * The marker a run that made no model call is committed with (#297 D-9). It is also given when a
 * `no_evidence` or `unavailable` run did make calls; both stores accept that, and only need it for none.
 * A `partial` run carries one only when budget refused one of its calls (#922).
 */
function refusalMarkerFor(answer: AnswerValue, budgetRefused: boolean): RunRefusalMarker | null {
  if (answer.status === "answered") return null;
  if (budgetRefused) return "budget_exhausted";
  if (answer.status === "partial") return null;
  if (answer.refusalKey === "no_evidence") return "no_evidence";
  if (answer.refusalKey === "unavailable") return "provider_unavailable";
  return null;
}

/**
 * `store` with a time limit on every call, for chat and for the gateway alike. A call past the limit
 * rejects, which each caller already treats as a failed write. The call itself is not cancelled, so a
 * late write can still land.
 */
function boundedAudit(store: RunAuditStore, timeoutMs: number): RunAuditStore {
  const bounded = <T>(work: Promise<T>) => within(work, timeoutMs, "run audit call timed out");
  return {
    appendAttempt: (...args) => bounded(store.appendAttempt(...args)),
    listAttempts: (...args) => bounded(store.listAttempts(...args)),
    commit: (...args) => bounded(store.commit(...args)),
    isCommitted: (...args) => bounded(store.isCommitted(...args)),
    recordOutcome: (...args) => bounded(store.recordOutcome(...args)),
  };
}

/** The search did not run to an end, so it says nothing about the corpus (ADR-0009 rule 2). */
const SEARCH_FAILED: readonly RetrievalDiagnostics[] = ["backend_failure", "index_unavailable", "not_wired"];

export type ChatInput = { context: TenantContext; request: ChatRequest };

/** Everything the pre-stream phase established, which the streaming phase runs from. */
export interface PreparedChat {
  expert: Extract<ExpertAccess, { ok: true }>["expert"];
  policy: ReturnType<typeof composePolicy>;
  /** The release's prompt body, for the compose prompt only. */
  instruction: string;
  serviceKey: Extract<ExpertAccess, { ok: true }>["serviceKey"];
  projectId: string | null;
  conversationId: string;
  userMessageId: string;
  run: string;
  existing: StoredRun;
  /** The run was created by an earlier request with the same idempotency key. */
  replayed: boolean;
}

export type ChatPreparation =
  | { ok: true; prepared: PreparedChat }
  | { ok: false; outcome: Extract<ChatRunOutcome, { kind: "store_failure" }> }
  | { ok: false; outcome: Extract<ChatRunOutcome, { kind: "not_permitted" }>; notice: RefusalNotice };

/**
 * Steps 1-4, the part of a turn that runs **before the first frame** and emits nothing (#459). The
 * HTTP handler runs it before it opens the SSE response, so a refusal here is a status code rather
 * than a 200 stream that ends with nothing in it.
 */
export async function prepareChat(
  input: ChatInput,
  deps: Pick<ChatRunDeps, "store" | "grants" | "loadRelease">,
): Promise<ChatPreparation> {
  const { context, request } = input;
  const questionDataClass: DataClass = QUESTION_DATA_CLASS;

  // 1. Authorize the expert and the narrowing, before a row is written or a token is spent (F08).
  const accessFor = (projectId: string | null) =>
    resolveExpertAccess({
      context,
      expertKey: request.expertKey,
      projectId,
      catalog: { grants: deps.grants },
      loadRelease: deps.loadRelease,
    });
  const namedProjectId = request.projectId ?? null;
  let access: ExpertAccess = await accessFor(namedProjectId);
  if (!access.ok) return notPermitted(access);

  // 2. The conversation row. A new id is the caller's, and the RPC pins it to this tenant and this
  //    user on insert, so a replayed id from another employee is refused rather than adopted.
  const conversation = await deps.store.ensureConversation(context, {
    conversationId: request.conversationId,
    expertKey: access.expert.key,
    projectId: namedProjectId,
  });
  if (!conversation.ok) {
    return storeFailure("conversation", conversation, null);
  }
  const { id: conversationId, projectId: storedProjectId } = conversation.value;

  // 2b. The project the conversation started with decides, not the request (#680). A new conversation is
  //     stored with the project just checked, so the two differ only for one that existed already. Naming
  //     another project is refused, and so is adding one to a conversation that has none. A follow-up that
  //     names none is checked again with the stored one, so it never searches wider than that project.
  if (storedProjectId !== namedProjectId) {
    access = namedProjectId === null ? await accessFor(storedProjectId) : OUT_OF_SCOPE;
    if (!access.ok) return notPermitted(access);
  }
  const { expert, instruction, serviceKey, projectId } = access;
  const policy = composePolicy(expert);

  // 3. The question becomes server state first: history comes from the database, never from the
  //    transcript the browser posts (F17), and the retry path needs a row to be idempotent against.
  const question = await deps.store.appendUserMessage(context, {
    conversationId,
    clientMessageId: request.clientMessageId,
    bodyText: request.message.text,
    dataClass: questionDataClass,
  });
  if (!question.ok) {
    return storeFailure("question", question, null);
  }
  const userMessageId = question.value;

  // 4. Start (or find) the run. The id is generated here, but `unique (organisation_id,
  //    idempotency_key)` means a duplicate submit hands back the **existing** run id. A different id
  //    is therefore a replay, which `streamChat` answers without executing (#605).
  const runId = crypto.randomUUID();
  const started = await deps.store.startRun(context, {
    runId,
    conversationId,
    idempotencyKey: request.idempotencyKey,
    expertKey: expert.key,
    userMessageId,
    dataClass: questionDataClass,
  });
  if (!started.ok) {
    return storeFailure("run", started, runId);
  }
  const run = started.value;

  const existing = await deps.store.getRun(context, { runId: run });
  if (!existing.ok) {
    return storeFailure("resume", existing, run);
  }
  return {
    ok: true,
    prepared: {
      expert,
      policy,
      instruction,
      serviceKey,
      projectId,
      conversationId,
      userMessageId,
      run,
      existing: existing.value,
      replayed: run !== runId,
    },
  };
}

function notPermitted(access: Extract<ExpertAccess, { ok: false }>): ChatPreparation {
  return { ok: false, outcome: { kind: "not_permitted", key: access.key }, notice: access.notice };
}

function storeFailure(
  stage: Exclude<ChatStoreStage, "complete">,
  result: { kind: StoreFailure; detail: string },
  runId: string | null,
): ChatPreparation {
  return { ok: false, outcome: { kind: "store_failure", stage, failure: result.kind, detail: result.detail, runId } };
}

/** One chat turn: the pre-stream phase, then (only if it succeeded) the streaming phase. */
export async function runChat(input: ChatInput, deps: ChatRunDeps): Promise<ChatRunOutcome> {
  const preparation = await prepareChat(input, deps);
  if (!preparation.ok) return preparation.outcome;
  return streamChat(input, preparation.prepared, deps);
}

/**
 * Steps 5-7, from a prepared turn. Every frame of the turn is emitted here; the only store call left
 * is `completeRun`, whose failure ends in a claim-free `unavailable` template frame (#459).
 */
export async function streamChat(input: ChatInput, prepared: PreparedChat, deps: ChatRunDeps): Promise<ChatRunOutcome> {
  const { context, request } = input;
  const now = deps.now ?? (() => new Date());
  const questionDataClass: DataClass = QUESTION_DATA_CLASS;
  const { expert, policy, instruction, serviceKey, projectId, conversationId, run, existing, replayed } = prepared;

  if (existing.withheld) {
    // Round-1 B2 / F24: a cited source is no longer readable — do not re-emit quotes from storage.
    // ADR-0009 / #218: withheld resume is refused + no_evidence (nothing the employee may read supports
    // an answer). Never unavailable — a retry cannot change it.
    const withheld = templateAnswer(
      expert.key,
      expert.version,
      run,
      "refused",
      "no_evidence",
      policy.refusalTemplates.no_evidence,
      existing.dataClass,
      existing.corpusGenerations,
      iso(now),
    );
    // Round-6 B13: a withheld resume is always already completed (evidence rows exist only after
    // completeRun), so chat_complete_run_v1 would raise 42501. Emit the claim-free template on each
    // read; do not call completeRun. N13 is withdrawn.
    deps.emit({ kind: "answer", answer: withheld, persisted: false });
    return { kind: "delivered", runId: run, status: "refused", persisted: false, audit: null };
  }
  if (existing.answer !== null) {
    // Duplicate submit or a reload after a disconnect: the stored answer is the answer. Zero retrieval
    // and zero model calls, which `run-chat.test.ts` asserts on the adapter's own call list (§9.2).
    deps.emit({ kind: "answer", answer: existing.answer, persisted: true });
    return { kind: "delivered", runId: run, status: existing.answer.status, persisted: true, audit: null };
  }
  if (replayed) {
    // Only the request that created the run executes it (#605). There is no "still working" frame: a
    // stream that ends without an answer frame reads as a lost connection in the panel.
    const unfinished = templateAnswer(
      expert.key,
      expert.version,
      run,
      "unavailable",
      "unavailable",
      policy.refusalTemplates.unavailable,
      existing.dataClass,
      existing.corpusGenerations,
      iso(now),
    );
    deps.emit({ kind: "answer", answer: unfinished, persisted: false });
    return { kind: "delivered", runId: run, status: "unavailable", persisted: false, audit: null };
  }

  // 5. Progress, and only progress. The employee picked this expert, so the routing suggestion the
  //    contract allows is reported at certainty rather than guessed (F29, contracts/chat.ts:50-56).
  deps.emit(progress("routing", context, run, conversationId, iso(now), { expertKey: expert.key, confidence: 1 }));
  deps.emit(progress("searching", context, run, conversationId, iso(now)));

  // 6. Retrieval through T-114's seam, narrowed to the expert's service and collections (D-13). A
  //    search that did not run ends `unavailable`, never as a corpus that cannot answer (ADR-0009).
  let retrieval: RetrievalOutcome | null;
  try {
    retrieval = await deps.search.search({
      context,
      question: request.message.text,
      serviceKey,
      projectId,
      collectionIds: expert.collectionBindings,
    });
  } catch {
    // A search that failed says nothing about the corpus, so it must not end as `no_evidence` (#605).
    // The error is not logged or emitted.
    retrieval = null;
  }
  const searchFailed = retrieval === null || SEARCH_FAILED.includes(retrieval.diagnostics);
  const packs: readonly EvidencePackEntry[] = retrieval?.packs ?? [];
  const corpusGenerations = retrieval?.corpusGenerations ?? [];
  // The lexical-only lane is labelled whether or not it found evidence: an answer composed from it
  // is of reduced search quality, and the protocol states that rather than hiding it.
  if (retrieval !== null && (retrieval.mode === "lexical_only" || (packs.length === 0 && retrieval.diagnostics !== "ok"))) {
    deps.emit(progress("searching", context, run, conversationId, iso(now), { retrievalMode: "lexical_only" }));
  }

  let answer: AnswerValue;
  let audit: ComposeAudit | null = null;
  let notComposed: NotComposedReason | undefined;
  // #297 D-9: the run audit lives on the gateway bundle. With no bundle, the independent store still
  // commits the run (#810 E3). With neither, only a claim-free `unavailable` can be stored (#628).
  const auditStore = deps.gateway === null ? (deps.runAudit ?? null) : deps.gateway.runAudit;
  const runAudit: RunAuditStore | null =
    auditStore === null ? null : boundedAudit(auditStore, deps.auditTimeoutMs ?? AUDIT_CALL_TIMEOUT_MS);
  // Set when the ledger may lack a row for this run: then nothing may be committed or stored (7b).
  let ledgerFault: "compose_failed" | "persist_failed" | null = null;
  const expertVersions = [`${expert.key}@${expert.version}`];
  const runAuditMeta: GatewayRunAuditMeta = {
    expertKey: expert.key,
    expertVersions,
    corpusGenerations,
    policyRevision: context.policyRevision,
    policyRevisionDelivered: context.policyRevision,
  };

  if (!searchFailed && packs.length === 0 && runAudit !== null) {
    // No evidence: no model is dialled at all. `composeAnswer` makes exactly this choice
    // (compose.ts:247-258) and uses the expert's own `no_evidence` template; the text is therefore
    // the expert's in both cases, and this branch exists so an unwired gateway is never needed to
    // say "nothing here answers this".
    answer = templateAnswer(
      expert.key,
      expert.version,
      run,
      "refused",
      "no_evidence",
      policy.refusalTemplates.no_evidence,
      questionDataClass,
      corpusGenerations,
      iso(now),
    );
  } else if (searchFailed || deps.gateway === null) {
    // The search failed, or no gateway is bound: evidence exists, or no audit store is bound either and
    // the database would refuse a `refused` answer with no commit (#628). Calling a provider from here is
    // forbidden outright (AGENTS.md §4.3), so the honest answer is that the assistant is unavailable
    // — with whatever retrieval facts there are kept in the run row.
    notComposed = searchFailed ? "search_failed" : "gateway_unavailable";
    answer = templateAnswer(
      expert.key,
      expert.version,
      run,
      "unavailable",
      "unavailable",
      policy.refusalTemplates.unavailable,
      questionDataClass,
      corpusGenerations,
      iso(now),
    );
  } else {
    try {
      const { stageDeadlineMs, maxOutputTokens } = policy.limits;
      const composed = await composeAnswer(
        {
          context,
          runId: run,
          conversationId,
          question: request.message.text,
          questionDataClass,
          evidence: packs,
          expert: policy,
          corpusGenerations,
          instruction,
          tenantPolicy: deps.gateway.tenantPolicy,
          asOf: iso(now),
          runAuditMeta,
        },
        // A bound gateway always comes with pass 2 (#458 ruling): without it, an answer that obeys an
        // instruction planted in a document could be delivered.
        withDefaultSemanticVerifier(
          {
            config: deps.gateway.config,
            adapters: deps.gateway.adapters,
            health: deps.gateway.health,
            meter: deps.gateway.meter,
            providerSwitches: deps.gateway.providerSwitches,
            // Every call of the run appends its attempts here; the one commit is made below.
            runAudit: runAudit ?? undefined,
            // The gateway's chain events become the employee's `tier_changed` frames; the gateway
            // already excludes provider and model identity from them (contracts/chat.ts:59-78).
            onProgress: (event: ProgressEvent) => deps.emit({ kind: "progress", event }),
          },
          {
            context,
            runId: run,
            conversationId,
            verifyChain: policy.modelChains.verify,
            minVerifierTier: policy.minVerifierTier,
            maxOutputUnits: maxOutputTokens,
            callTimeoutMs: stageDeadlineMs,
            // Half the stage while another verifier can still be tried, as compose does (#635).
            failoverTimeoutMs: Math.max(1, Math.floor(stageDeadlineMs / 2)),
            stageDeadlineMs,
            runAuditMeta,
          },
        ),
      );
      answer = composed.answer;
      audit = composed.audit;
    } catch {
      // A throw out of the pipeline is a fault in our own code or in the meter, never a licence to
      // deliver whatever was in flight: the composed candidate stays undelivered (F22). Its attempts
      // are lost with it, and one may have spent a reservation, so the run ends as a failed audit (7b)
      // rather than being committed over a ledger that may lack a row (#810 B2).
      ledgerFault = "compose_failed";
      answer = templateAnswer(
        expert.key,
        expert.version,
        run,
        "unavailable",
        "unavailable",
        policy.refusalTemplates.unavailable,
        questionDataClass,
        corpusGenerations,
        iso(now),
      );
    }
  }

  // 6a. Failed and ambiguous attempts go in the ledger too, so every spent reservation has a row
  //     (#297 D-9). The gateway appends only for a call that answered; the store is idempotent on
  //     `attemptId`, so the rows it already wrote are not written twice.
  if (runAudit !== null && audit !== null && audit.matrixRevision !== null) {
    try {
      const attempts = [...audit.composeAttempts, ...audit.verifyAttempts];
      for (const row of toRunAttemptAudits(attempts, audit.matrixRevision, iso(now))) {
        await runAudit.appendAttempt(context.organisationId, run, row);
      }
    } catch {
      ledgerFault = "persist_failed";
    }
  }

  // 7a. Re-check before delivery (plan §9.4, T-214 / T-304). The run was authorized under
  //     `context.policyRevision`; a bump (membership or project access removed mid-run) or a tenant
  //     switched off means the composed answer must not be persisted as delivered or shown. An answer
  //     with claims also needs its expert and every provider that answered to be still on (#811). A
  //     read we cannot complete in time is treated as a change: fail closed. The run stays `running`
  //     for the sweep, as on the `completeRun` refusal below.
  const commitAudit = (committed: AnswerValue, refusalMarker: RunRefusalMarker | null, policyRevisionDelivered: number) =>
    runAudit === null
      ? Promise.resolve({ ok: true } as const)
      : ledgerFault !== null
        ? Promise.resolve({ ok: false, reason: ledgerFault } as const)
        : commitVerifiedRun(runAudit, {
            organisationId: context.organisationId,
            runId: run,
            conversationId,
            expertKey: expert.key,
            expertVersions,
            corpusGenerations,
            policyRevision: context.policyRevision,
            policyRevisionDelivered,
            dataClass: committed.dataClass,
            answerStatus: committed.status,
            answer: committed,
            matrixRevision: audit === null || audit.matrixRevision === null ? null : String(audit.matrixRevision),
            refusalMarker,
            composeSkipped: audit?.composeSkipped ?? null,
            verifierRoute: audit?.verifierRoute ?? null,
          });
  // The audit commit and the answer write are separate, so what the employee got is recorded after
  // the write (D-9). A record that cannot be written changes nothing the employee sees: the answer is
  // already stored, and a resume would deliver it.
  const recordOutcome = async (outcome: RunDeliveryOutcome): Promise<void> => {
    if (runAudit !== null) await recordRunOutcome(runAudit, context.organisationId, run, outcome);
  };

  const withheldBy = await withholdReason(
    context,
    deps.recheck,
    answer.claims.length === 0 ? null : () => sourcesStillOn(context, prepared, audit, deps),
    deps.recheckTimeoutMs ?? RECHECK_TIMEOUT_MS,
  );
  if (withheldBy !== null) {
    const bumped = withheldBy.reason === "policy_changed";
    const withheld = templateAnswer(
      expert.key,
      expert.version,
      run,
      bumped ? "refused" : "unavailable",
      bumped ? "no_evidence" : "unavailable",
      bumped ? policy.refusalTemplates.no_evidence : policy.refusalTemplates.unavailable,
      answer.dataClass,
      corpusGenerations,
      iso(now),
    );
    // #810 E1: the withheld run is committed with `permission_denied`, then recorded as withheld.
    if (runAudit !== null) {
      const commit = await commitAudit(withheld, "permission_denied", withheldBy.deliveredRevision);
      if (commit.ok || (ledgerFault === null && commit.reason === "persist_failed")) {
        await recordOutcome("withheld");
      }
    }
    deps.emit({ kind: "answer", answer: withheld, persisted: false });
    return { kind: "delivered", runId: run, status: withheld.status, persisted: false, audit, notComposed };
  }

  // 7. Persist, and only then deliver. `chat_complete_run_v1` is the re-authorization gate: it
  //    re-reads every cited source in this tenant, refuses a citation it cannot make readable
  //    (42501), and recomputes the data class as the highest among the sources it actually saw
  //    (pgTAP 035 tests 14-48). A refusal there is a withheld answer, not a delivered one.
  deps.emit(progress("verifying", context, run, conversationId, iso(now)));

  // 7b. The one audit commit of the run, with the verified status and the answer, before it is
  //     stored (#297 D-9, plan §9.3). `completeRun` must get this same `answer`, unchanged: the database
  //     compares the two (#628). If it fails, nothing is stored: a stored answer would be
  //     re-delivered on resume with no audit behind it. The run stays `running` for the sweep.
  if (runAudit !== null) {
    // The re-check above just read the same revision the run started under.
    const commit = await commitAudit(answer, refusalMarkerFor(answer, audit?.budgetRefused === true), context.policyRevision);
    if (!commit.ok) {
      // The commit may have been written and only its reply lost, which would leave the audit saying
      // `answered` with no outcome. When it was not written, the store refuses this as `not_committed`.
      if (ledgerFault === null && commit.reason === "persist_failed") {
        await recordRunOutcome(runAudit, context.organisationId, run, "withheld");
      }
      const unaudited = templateAnswer(
        expert.key,
        expert.version,
        run,
        "unavailable",
        "unavailable",
        policy.refusalTemplates.unavailable,
        answer.dataClass,
        corpusGenerations,
        iso(now),
      );
      deps.emit({ kind: "answer", answer: unaudited, persisted: false });
      return { kind: "audit_failure", reason: commit.reason, runId: run };
    }
  }
  const completed = await deps.store.completeRun(context, { runId: run, answer });
  if (!completed.ok) {
    // #810 E4: a lost reply may hide a write that landed, so no outcome is recorded for it.
    if (completed.kind !== "backend") await recordOutcome("withheld");
    // Withheld. The composed text never reaches the employee; what is emitted is a claim-free
    // template answer, and the run stays `running` in the database for a later sweep (T-214).
    const withheld = templateAnswer(
      expert.key,
      expert.version,
      run,
      "unavailable",
      "unavailable",
      policy.refusalTemplates.unavailable,
      answer.dataClass,
      corpusGenerations,
      iso(now),
    );
    deps.emit({ kind: "answer", answer: withheld, persisted: false });
    return { kind: "store_failure", stage: "complete", failure: completed.kind, detail: completed.detail, runId: run };
  }

  // The delivered copy carries the class the **database** stored, so what the employee sees and what
  // the audit row says cannot disagree (§6.2, plan §9.1: the class is stored, not recomputed at read).
  const delivered: AnswerValue = { ...answer, dataClass: completed.value.dataClass };
  await recordOutcome("delivered");
  deps.emit({ kind: "answer", answer: delivered, persisted: true });
  return { kind: "delivered", runId: run, status: delivered.status, persisted: true, audit, notComposed };
}

/** The RPC names this function may dial — exported so the test can assert the set, not a guess. */
export const CHAT_RUN_RPCS: readonly string[] = Object.values(CHAT_RPCS);
