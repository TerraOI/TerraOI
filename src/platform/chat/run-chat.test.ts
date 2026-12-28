import { createHash } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

import { ChatRequest, ProgressEvent, type ProgressEvent as ProgressEventValue } from "@/contracts/chat";
import type { EvidencePackEntry } from "@/platform/agents/compose";
import { createInMemoryRunAuditStore, type RunAuditStore } from "@/platform/audit/run-audit";
import { answered, failed, fakeAdapter } from "@/platform/gateway/gateway-fixtures";

import {
  CHUNK_ONE,
  CONVERSATION_ID,
  ORG_COMPANY1,
  PROJECT_SITE_A,
  RUN_ID,
  SOURCE_VERSION_PUBLIC,
  answeredFixture,
  composeCandidate,
  contextFor,
  gatewayBundle,
  packOf,
  progressTypes,
  RecordingStore,
  searchReturning,
  PROVISIONAL_VERSION,
  provisionalReleases,
} from "./chat-fixtures";
import type { ChatFrame } from "./envelope";
import type { PreDeliveryState, RetrievalOutcome } from "./deps";
import type { ChatRunDeps, ChatRunOutcome } from "./run-chat";
import { AUDIT_CALL_TIMEOUT_MS, prepareChat, runChat } from "./run-chat";
import { ServiceKey } from "@/contracts/keys";

/**
 * The turn, end to end. The packet's acceptance list for this file is four claims, and each is
 * asserted where it can actually fail:
 *
 * - retrieval empty → a persisted `refused` with zero claims and **zero provider calls**;
 * - the store refusing the write → the composed answer is never delivered, only a template sentence;
 * - the same `idempotencyKey` twice → the stored answer, with no retrieval and no reservation;
 * - every frame before the final one is one of the five `ProgressEvent` types, naming no provider.
 *
 * Routing, circuit and metering are the merged gateway implementation over recorded provider mocks
 * (`gateway-fixtures.ts`, the gateway packet's own idiom), so "no model was dialled" is a fact about
 * an adapter's call list rather than about a stub I wrote for the occasion.
 */

const KEY = "gpr-field-officer";
const QUESTION = "Was grid four surveyed twice?";
const CHUNK_TEXT = "Synthetic site note: grid four of the sample site was surveyed twice.";
/** The composed text, used as the thing that must **not** appear on the wire when delivery is refused. */
const COMPOSED_PHRASE = "second pass is required";

function request(overrides: Record<string, unknown> = {}): ChatRequest {
  return ChatRequest.parse({
    conversationId: CONVERSATION_ID,
    clientMessageId: "cm-0001",
    idempotencyKey: "idem-0001",
    expertKey: KEY,
    message: { text: QUESTION },
    ...overrides,
  });
}

function evidencePack(): EvidencePackEntry[] {
  return [packOf(CHUNK_ONE, SOURCE_VERSION_PUBLIC, CHUNK_TEXT, "internal")];
}

function candidateJson(): string {
  return composeCandidate(CHUNK_TEXT, CHUNK_ONE, SOURCE_VERSION_PUBLIC);
}

interface Harness {
  deps: ChatRunDeps;
  frames: ChatFrame[];
  store: RecordingStore;
  searches: unknown[];
  adapterCalls: () => number;
  reservations: () => number;
  rechecks: unknown[];
  audit: AuditSpy;
  run: (req?: ChatRequest) => Promise<ChatRunOutcome>;
}

/** What had already happened when an audit write was made: the order is the rule under test (D-9). */
interface AuditWrite {
  op: "append" | "commit" | "outcome";
  detail: string;
  storeCalls: string[];
  answerFrames: number;
}

interface AuditSpy {
  store: RunAuditStore;
  inner: ReturnType<typeof createInMemoryRunAuditStore>;
  writes: AuditWrite[];
  of: (op: AuditWrite["op"]) => AuditWrite[];
  ledger: (runId: string) => ReturnType<RunAuditStore["listAttempts"]>;
}

function auditSpy(store: RecordingStore, frames: ChatFrame[], options: { failCommit?: boolean } = {}): AuditSpy {
  const inner = createInMemoryRunAuditStore(options);
  const writes: AuditWrite[] = [];
  const note = (op: AuditWrite["op"], detail: string) =>
    writes.push({
      op,
      detail,
      storeCalls: store.calls.map((call) => call.name),
      answerFrames: frames.filter((frame) => frame.kind === "answer").length,
    });
  return {
    inner,
    writes,
    of: (op) => writes.filter((write) => write.op === op),
    ledger: (runId) => inner.listAttempts(ORG_COMPANY1, runId),
    store: {
      ...inner,
      appendAttempt: async (organisationId, runId, attempt) => {
        note("append", attempt.attemptId);
        return inner.appendAttempt(organisationId, runId, attempt);
      },
      commit: async (input) => {
        note("commit", input.answerStatus);
        return inner.commit(input);
      },
      recordOutcome: async (organisationId, runId, outcome) => {
        note("outcome", outcome);
        return inner.recordOutcome(organisationId, runId, outcome);
      },
    },
  };
}

function harness(
  options: {
    packs?: EvidencePackEntry[];
    store?: RecordingStore;
    scripts?: Parameters<typeof gatewayBundle>[0];
    withGrant?: boolean;
    recheck?: ChatRunDeps["recheck"];
    /** What the search seam reports about its own lane, when a test needs other than the default. */
    retrieval?: Partial<Pick<RetrievalOutcome, "mode" | "diagnostics">>;
    failAuditCommit?: boolean;
  } = {},
): Harness {
  const store = options.store ?? new RecordingStore();
  const hasPacks = (options.packs ?? []).length > 0;
  const search = searchReturning({
    packs: options.packs ?? [],
    corpusGenerations: hasPacks ? [1] : [],
    diagnostics: hasPacks ? "ok" : "no_accessible_evidence",
    mode: hasPacks ? "hybrid" : "lexical_only",
    ...options.retrieval,
  });
  const frames: ChatFrame[] = [];
  const audit = auditSpy(store, frames, { failCommit: options.failAuditCommit });
  const gateway = options.scripts === undefined ? null : gatewayBundle(options.scripts, audit.store);
  const rechecks: unknown[] = [];
  const deps: ChatRunDeps = {
    store,
    recheck:
      options.recheck ??
      (async (context) => {
        rechecks.push(context);
        // The run started under revision 1 (chat-fixtures `contextFor`) and nothing has changed.
        return { policyRevision: 1, tenantOn: true };
      }),
    search,
    gateway: gateway?.bundle ?? null,
    runAudit: audit.store,
    emit: (frame) => frames.push(frame),
    now: () => new Date("2026-11-13T09:00:00.000Z"),
    grants: async () => (options.withGrant === false ? [] : [{ expertKey: KEY, expertVersion: PROVISIONAL_VERSION, serviceKey: ServiceKey.parse("uav-compliance"), projectIds: [] }]),
    loadRelease: provisionalReleases().loadRelease,
  };
  return {
    deps,
    frames,
    store,
    searches: search.searches,
    adapterCalls: () => gateway?.adapterCalls() ?? 0,
    reservations: () => gateway?.meter.reserveCalls.length ?? 0,
    rechecks,
    audit,
    run: (req?: ChatRequest) => runChat({ context: contextFor(), request: req ?? request() }, deps),
  };
}

const digestOf = (answer: unknown) => createHash("sha256").update(JSON.stringify(answer)).digest("hex");

function answerFrame(frames: readonly ChatFrame[]): Extract<ChatFrame, { kind: "answer" }> {
  const last = frames.at(-1);
  if (last === undefined || last.kind !== "answer") throw new Error("expected a final answer frame");
  return last;
}

describe("retrieval empty", () => {
  it("refuses, persists the refusal, and dials no provider even though one is wired", async () => {
    const h = harness({
      packs: [],
      scripts: { local_box: fakeAdapter("local_box", [answered(candidateJson(), "open-weights-alpha")]) },
    });
    const outcome = await h.run();

    expect(outcome.kind).toBe("delivered");
    if (outcome.kind !== "delivered") return;
    expect(outcome.status).toBe("refused");
    expect(outcome.persisted).toBe(true);

    expect(h.store.calls.map((call) => call.name)).toEqual([
      "ensureConversation",
      "appendUserMessage",
      "startRun",
      "getRun",
      "loadConversation",
      "completeRun",
    ]);
    expect(h.store.completed).toHaveLength(1);
    expect(h.store.completed[0]?.status).toBe("refused");
    // Round-3 B8: the key is on the Answer that completeRun persists into answer_json.
    expect(h.store.completed[0]?.refusalKey).toBe("no_evidence");
    expect(h.store.completed[0]?.claims).toEqual([]);

    // The refusal text is the expert's own template: the surface invents no explanation (§9.3).
    expect(answerFrame(h.frames).answer.summary).toContain("Nothing in the documents you are allowed to read");
    expect(answerFrame(h.frames).answer.refusalKey).toBe("no_evidence");
    expect(h.adapterCalls()).toBe(0);
    expect(h.reservations()).toBe(0);
  });

  it("the search seam is dialled once, with the context and the service the grant names", async () => {
    const h = harness({ packs: [] });
    await h.run();
    expect(h.searches).toHaveLength(1);
    const input = h.searches[0] as {
      context: { organisationId: string };
      serviceKey: string;
      projectId: string | null;
      collectionIds: string[];
    };
    expect(input.context.organisationId).toBe(contextFor().organisationId);
    expect(input.serviceKey).toBe("uav-compliance");
    expect(input.projectId).toBeNull();
    // The definition's own bindings, and nothing made up when it has none (D-13; PR-3c supplies them).
    expect(input.collectionIds).toEqual([]);
  });

  it("a degraded or un-wired lane is labelled in the stream, not taken quietly (§8.1)", async () => {
    const h = harness({ packs: [] });
    await h.run();
    const searching = h.frames.filter(
      (frame): frame is { kind: "progress"; event: ProgressEventValue } => frame.kind === "progress" && frame.event.type === "searching",
    );
    expect(searching.some((frame) => frame.event.type === "searching" && frame.event.retrievalMode === "lexical_only")).toBe(true);
  });
});

describe("a search that did not run is not a corpus with nothing in it (ADR-0009 rule 2)", () => {
  const wired = () => ({ local_box: fakeAdapter("local_box", [answered(candidateJson(), "open-weights-alpha")]) });

  it.each(["backend_failure", "index_unavailable", "not_wired"] as const)(
    "%s persists unavailable/unavailable and dials no model, whatever came with it",
    async (diagnostics) => {
      for (const packs of [[], evidencePack()]) {
        const h = harness({ packs, scripts: wired(), retrieval: { diagnostics } });
        const outcome = await h.run();
        expect(outcome).toMatchObject({ kind: "delivered", status: "unavailable", persisted: true });
        expect(h.store.completed).toEqual([
          expect.objectContaining({ status: "unavailable", refusalKey: "unavailable", claims: [] }),
        ]);
        expect(answerFrame(h.frames).answer.refusalKey).toBe("unavailable");
        expect(h.adapterCalls()).toBe(0);
        expect(h.reservations()).toBe(0);
      }
    },
  );

  it.each(["no_accessible_evidence", "coverage_unknown"] as const)("%s ran and found nothing: refused/no_evidence", async (diagnostics) => {
    const h = harness({ packs: [], scripts: wired(), retrieval: { diagnostics } });
    await h.run();
    expect(h.store.completed).toEqual([expect.objectContaining({ status: "refused", refusalKey: "no_evidence" })]);
  });
});

describe("evidence exists but no gateway is bound", () => {
  it("answers `unavailable`, writes the run, and contacts no provider", async () => {
    const h = harness({ packs: evidencePack() });
    const outcome = await h.run();
    expect(outcome.kind).toBe("delivered");
    if (outcome.kind !== "delivered") return;
    expect(outcome.status).toBe("unavailable");
    expect(h.store.completed[0]?.status).toBe("unavailable");
    expect(h.adapterCalls()).toBe(0);
  });
});

describe("an answer built on the degraded lane says so (§8.1)", () => {
  const composing = () => ({ local_box: fakeAdapter("local_box", [answered(candidateJson(), "open-weights-alpha")]) });

  function retrievalModes(frames: readonly ChatFrame[]): unknown[] {
    return frames.flatMap((frame) =>
      frame.kind === "progress" && frame.event.type === "searching" && frame.event.retrievalMode !== undefined
        ? [frame.event.retrievalMode]
        : [],
    );
  }

  it("evidence found by lexical search alone is labelled before the answer is delivered", async () => {
    const h = harness({ packs: evidencePack(), scripts: composing(), retrieval: { mode: "lexical_only" } });
    const outcome = await h.run();

    // The turn still answers: the label states reduced quality, it does not withhold anything.
    expect(outcome).toMatchObject({ kind: "delivered", status: "partial", persisted: true });
    expect(retrievalModes(h.frames)).toEqual(["lexical_only"]);
    expect(h.frames.at(-1)?.kind).toBe("answer");
  });

  it("evidence found by the full hybrid lane carries no degraded label", async () => {
    const h = harness({ packs: evidencePack(), scripts: composing(), retrieval: { mode: "hybrid", diagnostics: "ok" } });
    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "delivered", status: "partial", persisted: true });
    expect(retrievalModes(h.frames)).toEqual([]);
  });
});

describe("the durable write is the delivery gate (F22)", () => {
  it("a run the database refuses never reaches the employee with its claims", async () => {
    const store = new RecordingStore();
    store.answers.completeRun = { ok: false, kind: "refused", detail: "chat_complete_run_v1:42501" };
    const h = harness({
      packs: evidencePack(),
      store,
      scripts: { local_box: fakeAdapter("local_box", [answered(candidateJson(), "open-weights-alpha")]) },
    });
    const outcome = await h.run();

    expect(outcome.kind).toBe("store_failure");
    if (outcome.kind !== "store_failure") return;
    expect(outcome.stage).toBe("complete");
    expect(outcome.failure).toBe("refused");

    // The provider really was dialled and really composed something: the guard is on the way out.
    expect(h.adapterCalls()).toBe(1);
    const frame = answerFrame(h.frames);
    expect(frame.persisted).toBe(false);
    expect(frame.answer.claims).toEqual([]);
    expect(frame.answer.status).toBe("unavailable");
    expect(JSON.stringify(h.frames)).not.toContain(COMPOSED_PHRASE);
  });

  it("a delivered answer carries the class the store wrote, not the one compose proposed (§6.2)", async () => {
    const store = new RecordingStore();
    store.answers.completeRun = {
      ok: true,
      value: {
        runId: RUN_ID,
        conversationId: CONVERSATION_ID,
        messageId: "4a020000-0000-4000-8000-000000000001",
        status: "answered",
        // The migration raises the class to the highest cited source; the frame follows the row.
        dataClass: "client_confidential",
        completedAt: "2026-11-13 09:00:00+00",
      },
    };
    const h = harness({ packs: [], store });
    await h.run();
    expect(answerFrame(h.frames).answer.dataClass).toBe("client_confidential");
    expect(store.completed[0]?.dataClass).toBe("internal");
  });
});

describe("the pre-delivery re-check (T-214 policyRevision, T-304 tenant switch)", () => {
  const composing = () => ({ local_box: fakeAdapter("local_box", [answered(candidateJson(), "open-weights-alpha")]) });

  function withheldRun(h: Harness, outcome: ChatRunOutcome) {
    expect(outcome.kind).toBe("delivered");
    if (outcome.kind !== "delivered") return;
    expect(outcome.persisted).toBe(false);
    // Never persisted as the delivered answer, and the composed text never reaches the wire.
    expect(h.store.completed).toHaveLength(0);
    const frame = answerFrame(h.frames);
    expect(frame.persisted).toBe(false);
    expect(frame.answer.claims).toEqual([]);
    expect(JSON.stringify(h.frames)).not.toContain(COMPOSED_PHRASE);
    return frame.answer;
  }

  it("unchanged revision and an active tenant: the answer is persisted and delivered", async () => {
    const h = harness({ packs: evidencePack(), scripts: composing() });
    const outcome = await h.run();

    expect(outcome.kind).toBe("delivered");
    expect(h.rechecks).toHaveLength(1);
    expect(h.store.completed).toHaveLength(1);
    const frame = answerFrame(h.frames);
    expect(frame.persisted).toBe(true);
    expect(frame.answer.status).toBe("partial");
  });

  it("a policyRevision bump mid-run withholds the answer as refused/no_evidence", async () => {
    const h = harness({
      packs: evidencePack(),
      scripts: composing(),
      recheck: async () => ({ policyRevision: 2, tenantOn: true }),
    });
    const answer = withheldRun(h, await h.run());
    expect(answer?.status).toBe("refused");
    expect(answer?.refusalKey).toBe("no_evidence");
  });

  it("a tenant switched off mid-run withholds the answer as unavailable", async () => {
    const h = harness({
      packs: evidencePack(),
      scripts: composing(),
      recheck: async () => ({ policyRevision: 1, tenantOn: false }),
    });
    const answer = withheldRun(h, await h.run());
    expect(answer?.status).toBe("unavailable");
    expect(answer?.refusalKey).toBe("unavailable");
  });

  it("a re-check that cannot be read fails closed and withholds", async () => {
    const h = harness({
      packs: evidencePack(),
      scripts: composing(),
      recheck: async () => {
        throw new Error("boom");
      },
    });
    const answer = withheldRun(h, await h.run());
    expect(answer?.status).toBe("unavailable");
  });

  it("a malformed re-check result fails closed", async () => {
    const h = harness({
      packs: evidencePack(),
      scripts: composing(),
      recheck: async () => ({ policyRevision: Number.NaN, tenantOn: true }) as PreDeliveryState,
    });
    withheldRun(h, await h.run());
  });
});

describe("the same question asked twice", () => {
  it("hands back the run that exists, delivers its stored answer, and dials nothing", async () => {
    const store = new RecordingStore();
    const stored = answeredFixture("4b000000-0000-4000-8000-000000000009");
    // `chat_start_run_v1` returns the **existing** run for a known idempotency key; the read that
    // follows is what makes the resume provable rather than assumed.
    store.answers.startRun = { ok: true, value: stored.runId };
    store.answers.getRun = {
      ok: true,
      value: {
        id: stored.runId,
        conversationId: CONVERSATION_ID,
        status: "answered",
        answerStatus: "answered",
        dataClass: stored.dataClass,
        policyRevision: 1,
        expertKey: KEY,
        expertVersions: stored.expertVersions,
        corpusGenerations: stored.corpusGenerations,
        asOf: "2026-11-13 09:00:00+00",
        withheld: false,
        answer: stored,
        startedAt: "2026-11-13 09:00:00+00",
        completedAt: "2026-11-13 09:00:00+00",
      },
    };

    const h = harness({
      packs: evidencePack(),
      store,
      scripts: { local_box: fakeAdapter("local_box", [answered(candidateJson(), "open-weights-alpha")]) },
    });
    const outcome = await h.run();

    expect(outcome.kind).toBe("delivered");
    if (outcome.kind !== "delivered") return;
    expect(outcome.runId).toBe(stored.runId);
    // One frame only: no progress theatre for a run that already finished.
    expect(h.frames).toHaveLength(1);
    const frame = answerFrame(h.frames);
    expect(frame.persisted).toBe(true);
    expect(frame.answer.summary).toBe(stored.summary);
    expect(h.searches).toHaveLength(0);
    expect(h.adapterCalls()).toBe(0);
  });

  it("a replay of a run still running is answered `unavailable` and executes nothing (#605)", async () => {
    const store = new RecordingStore();
    // Another id than the generated one: the run belongs to an earlier request, still in flight.
    store.answers.startRun = { ok: true, value: RUN_ID };
    const h = harness({
      packs: evidencePack(),
      store,
      scripts: { local_box: fakeAdapter("local_box", [answered(candidateJson(), "open-weights-alpha")]) },
    });
    const outcome = await h.run();

    expect(outcome).toEqual({
      kind: "delivered",
      runId: RUN_ID,
      status: "unavailable",
      persisted: false,
      audit: null,
    });
    expect(h.frames).toHaveLength(1);
    const frame = answerFrame(h.frames);
    expect(frame.persisted).toBe(false);
    expect(frame.answer.status).toBe("unavailable");
    expect(frame.answer.refusalKey).toBe("unavailable");
    expect(frame.answer.claims).toEqual([]);
    expect(h.searches).toHaveLength(0);
    expect(h.adapterCalls()).toBe(0);
    expect(h.reservations()).toBe(0);
    expect(h.rechecks).toHaveLength(0);
    expect(h.store.calls.map((call) => call.name)).not.toContain("completeRun");
  });

  it("a reload after a disconnect reads the run by id and never re-runs the question", async () => {
    // The same mechanism the client uses when it reopens `/chat`: the run id it already has.
    const store = new RecordingStore();
    const stored = answeredFixture(RUN_ID);
    store.answers.getRun = {
      ok: true,
      value: {
        id: RUN_ID,
        conversationId: CONVERSATION_ID,
        status: "answered",
        answerStatus: "answered",
        dataClass: stored.dataClass,
        policyRevision: 1,
        expertKey: KEY,
        expertVersions: stored.expertVersions,
        corpusGenerations: stored.corpusGenerations,
        asOf: "2026-11-13 09:00:00+00",
        withheld: false,
        answer: stored,
        startedAt: "2026-11-13 09:00:00+00",
        completedAt: "2026-11-13 09:00:00+00",
      },
    };
    const h = harness({ packs: evidencePack(), store, scripts: { local_box: fakeAdapter("local_box", [answered(candidateJson(), "open-weights-alpha")]) } });
    await h.run(request({ idempotencyKey: "idem-0001" }));
    expect(h.frames).toHaveLength(1);
    expect(h.adapterCalls()).toBe(0);
  });

  it("resume delivers the raised dataClass stored on the answer, never a lower declared class (B3 / §6.2)", async () => {
    // chat_complete_run_v1 jsonb_sets answer_json.dataClass to the computed class; resume must
    // re-emit that raised value, not whatever the caller originally declared.
    const store = new RecordingStore();
    const stored = answeredFixture(RUN_ID, "client_confidential");
    store.answers.getRun = {
      ok: true,
      value: {
        id: RUN_ID,
        conversationId: CONVERSATION_ID,
        status: "answered",
        answerStatus: "answered",
        dataClass: "client_confidential",
        policyRevision: 1,
        expertKey: KEY,
        expertVersions: stored.expertVersions,
        corpusGenerations: stored.corpusGenerations,
        asOf: "2026-11-13 09:00:00+00",
        withheld: false,
        answer: stored,
        startedAt: "2026-11-13 09:00:00+00",
        completedAt: "2026-11-13 09:00:00+00",
      },
    };
    const h = harness({ store });
    await h.run();
    const frame = answerFrame(h.frames);
    expect(frame.answer.dataClass).toBe("client_confidential");
    expect(frame.persisted).toBe(true);
    expect(h.searches).toHaveLength(0);
    expect(h.adapterCalls()).toBe(0);
  });

  it("a withheld resume emits refused/no_evidence and dials nothing (B2 / F24 / ADR-0009)", async () => {
    const store = new RecordingStore();
    store.answers.getRun = {
      ok: true,
      value: {
        id: RUN_ID,
        conversationId: CONVERSATION_ID,
        status: "answered",
        answerStatus: "answered",
        dataClass: "client_confidential",
        policyRevision: 1,
        expertKey: KEY,
        expertVersions: [`${KEY}@provisional-v0-unevaluated`],
        corpusGenerations: [1],
        asOf: "2026-11-13 09:00:00+00",
        withheld: true,
        answer: null,
        startedAt: "2026-11-13 09:00:00+00",
        completedAt: "2026-11-13 09:00:00+00",
      },
    };
    const h = harness({
      packs: evidencePack(),
      store,
      scripts: { local_box: fakeAdapter("local_box", [answered(candidateJson(), "open-weights-alpha")]) },
    });
    const outcome = await h.run();
    expect(outcome.kind).toBe("delivered");
    if (outcome.kind !== "delivered") return;
    expect(outcome.status).toBe("refused");
    const frame = answerFrame(h.frames);
    expect(frame.persisted).toBe(false);
    expect(frame.answer.status).toBe("refused");
    expect(frame.answer.refusalKey).toBe("no_evidence");
    expect(frame.answer.claims).toEqual([]);
    expect(frame.answer.summary).toContain("Nothing in the documents you are allowed to read");
    // Round-6 B13: withheld resume must not call completeRun (run already completed).
    expect(h.store.completed).toHaveLength(0);
    expect(JSON.stringify(h.frames)).not.toContain(COMPOSED_PHRASE);
    expect(h.searches).toHaveLength(0);
    expect(h.adapterCalls()).toBe(0);
  });
});

describe("the permission check runs before anything is written", () => {
  it("an expert the employee may not use costs no conversation, no run and no model call", async () => {
    const h = harness({
      packs: evidencePack(),
      withGrant: false,
      scripts: { local_box: fakeAdapter("local_box", [answered(candidateJson(), "open-weights-alpha")]) },
    });
    expect(await h.run()).toEqual({ kind: "not_permitted", key: "expert_not_permitted" });
    expect(h.store.calls).toEqual([]);
    expect(h.frames).toEqual([]);
    expect(h.adapterCalls()).toBe(0);
  });

  it("a store refusal at the conversation stage stops the turn before any frame exists (#459)", async () => {
    const store = new RecordingStore();
    store.answers.ensureConversation = { ok: false, kind: "membership", detail: "chat_ensure_conversation_v1:28000" };
    const h = harness({ store });
    // The pre-stream phase is what `http.ts` runs before it opens the SSE response, so this refusal
    // becomes a status code there rather than a 200 stream with nothing in it.
    const prepared = await prepareChat({ context: contextFor(), request: request() }, h.deps);
    expect(prepared.ok).toBe(false);
    if (prepared.ok) return;
    expect(prepared.outcome).toEqual({
      kind: "store_failure",
      stage: "conversation",
      failure: "membership",
      detail: "chat_ensure_conversation_v1:28000",
      runId: null,
    });
    expect(h.frames).toEqual([]);
    // Nothing after the refused step was dialled, so no half-state was written.
    expect(h.store.calls.map((call) => call.name)).toEqual(["ensureConversation"]);
  });

  it.each([
    ["appendUserMessage", "question", ["ensureConversation", "appendUserMessage"]],
    ["startRun", "run", ["ensureConversation", "appendUserMessage", "startRun"]],
    ["getRun", "resume", ["ensureConversation", "appendUserMessage", "startRun", "getRun"]],
  ] as const)("a %s refusal is a %s-stage failure before any frame exists", async (step, stage, calls) => {
    const store = new RecordingStore();
    store.answers[step] = { ok: false, kind: "refused", detail: "synthetic:42501" };
    const h = harness({ store });
    const prepared = await prepareChat({ context: contextFor(), request: request() }, h.deps);
    expect(prepared.ok).toBe(false);
    if (prepared.ok) return;
    expect(prepared.outcome).toMatchObject({ kind: "store_failure", stage, failure: "refused" });
    expect(h.frames).toEqual([]);
    expect(h.store.calls.map((call) => call.name)).toEqual(calls);
    // The composed turn reports the same stage, still without a frame.
    expect(await h.run()).toMatchObject({ kind: "store_failure", stage, failure: "refused" });
    expect(h.frames).toEqual([]);
  });
});

/** #680: the conversation's stored project decides what a follow-up searches. */
describe("a follow-up question in a project conversation", () => {
  const OTHER_PROJECT = "41000000-0000-4000-8000-000000000009";
  const OUT_OF_SCOPE = { kind: "not_permitted", key: "out_of_scope" };

  /** A conversation that already exists, with `stored` as its project. */
  function followUp(stored: string | null, options: { permitted?: string[]; grantProjects?: string[]; store?: RecordingStore } = {}) {
    const store = options.store ?? new RecordingStore();
    store.answers.ensureConversation = { ok: true, value: { id: CONVERSATION_ID, projectId: stored } };
    const h = harness({ store });
    const deps: ChatRunDeps = {
      ...h.deps,
      grants: async () => [
        { expertKey: KEY, expertVersion: PROVISIONAL_VERSION, serviceKey: ServiceKey.parse("uav-compliance"), projectIds: options.grantProjects ?? [] },
      ],
    };
    const context = contextFor({ permittedProjectIds: options.permitted ?? [PROJECT_SITE_A, OTHER_PROJECT] });
    const ask = (projectId?: string) => runChat({ context, request: request(projectId === undefined ? {} : { projectId }) }, deps);
    const searched = () => h.searches.map((input) => (input as { projectId: string | null }).projectId);
    return { h, store, ask, searched };
  }

  function expectNothingStored({ h, searched }: ReturnType<typeof followUp>) {
    expect(h.store.calls.filter((call) => call.name !== "ensureConversation")).toEqual([]);
    expect(searched()).toEqual([]);
    expect(h.frames).toEqual([]);
  }

  it.each([["no project", undefined], ["the same project", PROJECT_SITE_A]])("that names %s searches only the stored one", async (_label, named) => {
    const turn = followUp(PROJECT_SITE_A);
    expect(await turn.ask(named)).toMatchObject({ kind: "delivered", persisted: true });
    expect(turn.searched()).toEqual([PROJECT_SITE_A]);
  });

  it("that names another project the person may use is refused, and nothing is stored", async () => {
    const turn = followUp(PROJECT_SITE_A);
    expect(await turn.ask(OTHER_PROJECT)).toEqual(OUT_OF_SCOPE);
    expectNothingStored(turn);
  });

  it.each([["no project", undefined], ["the stored project", PROJECT_SITE_A]])(
    "from a person removed from the project, naming %s, is refused and never searches wider",
    async (_label, named) => {
      const turn = followUp(PROJECT_SITE_A, { permitted: [OTHER_PROJECT] });
      expect(await turn.ask(named)).toEqual(OUT_OF_SCOPE);
      expectNothingStored(turn);
    },
  );

  it("to an expert that is not allowed for the stored project is refused", async () => {
    const turn = followUp(PROJECT_SITE_A, { grantProjects: [OTHER_PROJECT] });
    expect(await turn.ask()).toEqual(OUT_OF_SCOPE);
    expectNothingStored(turn);
  });

  it("in a conversation without a project works as before, and cannot add one", async () => {
    const without = followUp(null);
    expect(await without.ask()).toMatchObject({ kind: "delivered", persisted: true });
    expect(without.searched()).toEqual([null]);

    const adding = followUp(null);
    expect(await adding.ask(PROJECT_SITE_A)).toEqual(OUT_OF_SCOPE);
    expectNothingStored(adding);
  });

  it("sent again with the same key replays the stored answer", async () => {
    const store = new RecordingStore();
    store.answers.startRun = { ok: true, value: RUN_ID };
    const run = await new RecordingStore().getRun(contextFor(), { runId: RUN_ID });
    if (!run.ok) throw new Error("the fixture run should read");
    const answer = answeredFixture(RUN_ID);
    store.answers.getRun = { ok: true, value: { ...run.value, status: "answered", answer } };
    const turn = followUp(PROJECT_SITE_A, { store });
    expect(await turn.ask()).toMatchObject({ kind: "delivered", runId: RUN_ID, persisted: true });
    expect(turn.h.frames).toEqual([{ kind: "answer", answer, persisted: true }]);
    expect(turn.searched()).toEqual([]);
  });

  it("a first question refused for its project opens no conversation", async () => {
    const turn = followUp(null, { permitted: [] });
    expect(await turn.ask(PROJECT_SITE_A)).toEqual(OUT_OF_SCOPE);
    expect(turn.store.calls).toEqual([]);
  });
});

describe("what crosses the wire before the answer", () => {
  it("only the five progress types, with exactly one answer frame last", async () => {
    const h = harness({ packs: [] });
    await h.run();
    const types = progressTypes(h.frames);
    const allowed = ["routing", "searching", "reading_records", "verifying", "tier_changed"];
    expect(types.at(-1)).toBe("answer");
    expect(types.filter((type) => type === "answer")).toHaveLength(1);
    for (const type of types.slice(0, -1)) expect(allowed).toContain(type);

    // Structurally: every non-final frame validates as a `ProgressEvent`, which cannot hold answer text.
    for (const frame of h.frames.slice(0, -1)) {
      if (frame.kind !== "progress") throw new Error("expected a progress frame");
      expect(ProgressEvent.safeParse(frame.event).success).toBe(true);
    }
  });

  it("the gateway's own chain events reach the stream as typed progress, naming no provider", async () => {
    const h = harness({
      packs: evidencePack(),
      scripts: {
        local_box: fakeAdapter("local_box", [failed("connection"), answered(candidateJson(), "open-weights-alpha")]),
        workers_ai: fakeAdapter("workers_ai", [answered(candidateJson(), "hosted-beta")]),
      },
    });
    const outcome = await h.run();
    expect(outcome.kind).toBe("delivered");

    const tierChanged = h.frames.filter(
      (frame): frame is { kind: "progress"; event: ProgressEventValue & { type: "tier_changed" } } =>
        frame.kind === "progress" && frame.event.type === "tier_changed",
    );
    expect(tierChanged.length).toBeGreaterThan(0);
    expect(tierChanged[0]?.event.reason).toBe("provider_unavailable");

    // Chain positions and a closed reason enum only: provider and model identity is tenant-admin detail
    // (contracts/chat.ts:59-78, §9.3), and it must not be reachable in a progress frame.
    const wire = JSON.stringify(h.frames.filter((frame) => frame.kind === "progress"));
    for (const name of ["local_box", "workers_ai", "claude", "open-weights-alpha", "hosted-beta"]) {
      expect(wire).not.toContain(name);
    }
  });
});

describe("a fault inside the pipeline delivers nothing that was in flight", () => {
  it("a rejected search becomes a persisted `unavailable`, never `no_evidence`, and dials no model (#605)", async () => {
    const h = harness({
      packs: evidencePack(),
      scripts: { local_box: fakeAdapter("local_box", [answered(candidateJson(), "open-weights-alpha")]) },
    });
    h.deps.search = {
      search: async () => {
        throw new Error("synthetic-search-fault");
      },
    };
    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "delivered", status: "unavailable", persisted: true });
    expect(h.store.completed).toHaveLength(1);
    expect(h.store.completed[0]?.status).toBe("unavailable");
    expect(h.store.completed[0]?.refusalKey).toBe("unavailable");
    expect(h.store.completed[0]?.corpusGenerations).toEqual([]);
    expect(h.rechecks).toHaveLength(1);
    expect(h.adapterCalls()).toBe(0);
    expect(answerFrame(h.frames).answer.status).toBe("unavailable");
    expect(JSON.stringify(h.frames)).not.toContain("synthetic-search-fault");
  });

  it("an unparseable candidate becomes a persisted `unavailable`, never a half-answer", async () => {
    const h = harness({
      packs: evidencePack(),
      scripts: { local_box: fakeAdapter("local_box", [answered("this is not the structured shape", "open-weights-alpha")]) },
    });
    const outcome = await h.run();
    expect(outcome.kind).toBe("delivered");
    if (outcome.kind !== "delivered") return;
    expect(outcome.status).toBe("unavailable");
    const frame = answerFrame(h.frames);
    expect(frame.answer.claims).toEqual([]);
    expect(JSON.stringify(h.frames)).not.toContain(COMPOSED_PHRASE);
  });

  it("a budget authority that is unavailable fails closed, with no provider contact", async () => {
    const gateway = gatewayBundle({ local_box: fakeAdapter("local_box", [answered(candidateJson(), "open-weights-alpha")]) });
    gateway.meter.reserveThrows = true;
    const h = harness({ packs: evidencePack() });
    const deps: ChatRunDeps = { ...h.deps, gateway: gateway.bundle };
    const outcome = await runChat({ context: contextFor(), request: request() }, deps);

    expect(outcome.kind === "delivered" || outcome.kind === "store_failure").toBe(true);
    expect(h.adapterCalls()).toBe(0);
    const wire = JSON.stringify(h.frames);
    expect(wire).not.toContain(COMPOSED_PHRASE);
  });
});

describe("the run audit: chat commits once, after verification and before the answer (T-117 PR-7, #297 D-9)", () => {
  const composing = () => ({ local_box: fakeAdapter("local_box", [answered(candidateJson(), "open-weights-alpha")]) });
  const claimsOnWire = (frames: readonly ChatFrame[]) =>
    frames.flatMap((frame) => (frame.kind === "answer" ? frame.answer.claims : []));

  it("a composed answer: every attempt is in the ledger once, then one commit, then the write, then the frame", async () => {
    // The first provider fails, so the run has a failed attempt as well as the one that answered.
    const h = harness({
      packs: evidencePack(),
      scripts: {
        local_box: fakeAdapter("local_box", [failed("server_error")]),
        workers_ai: fakeAdapter("workers_ai", [answered(candidateJson(), "hosted-beta")]),
      },
    });
    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "delivered", status: "partial", persisted: true });
    if (outcome.kind !== "delivered") return;
    const ledger = await h.audit.ledger(outcome.runId);
    expect(ledger.map((attempt) => [attempt.providerKey, attempt.outcome])).toEqual([
      ["local_box", "server_error"],
      ["workers_ai", "answered"],
    ]);
    expect(h.reservations()).toBe(2);

    const commits = h.audit.of("commit");
    expect(commits).toHaveLength(1);
    expect(commits[0]?.storeCalls).not.toContain("completeRun");
    expect(commits[0]?.answerFrames).toBe(0);
    // Every append came before the commit, which closes the ledger.
    expect(h.audit.writes.findIndex((write) => write.op === "commit")).toBe(h.audit.of("append").length);

    const committed = h.audit.inner.commits();
    expect(committed).toHaveLength(1);
    expect(committed[0]).toMatchObject({
      organisationId: ORG_COMPANY1,
      runId: outcome.runId,
      conversationId: CONVERSATION_ID,
      expertKey: KEY,
      answerStatus: "partial",
      policyRevision: 1,
      policyRevisionDelivered: 1,
      refusalMarker: null,
    });
    expect(committed[0]?.attempts).toHaveLength(2);
    // The answer that is stored is the one that was committed (#628), and the audit keeps its digest only.
    expect(committed[0]?.answerDigest).toBe(digestOf(h.store.completed[0]));
    expect(JSON.stringify(committed[0])).not.toContain(COMPOSED_PHRASE);

    // Exactly one `delivered` record, after the answer was stored.
    expect(h.audit.of("outcome").map((write) => write.detail)).toEqual(["delivered"]);
    expect(h.audit.of("outcome")[0]?.storeCalls).toContain("completeRun");
  });

  it("a failed audit commit delivers no claims, stores no answer and keeps the reservation; a resubmit gets nothing either", async () => {
    const h = harness({ packs: evidencePack(), scripts: composing(), failAuditCommit: true });
    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "audit_failure", reason: "persist_failed" });
    expect(h.adapterCalls()).toBe(1);
    expect(h.store.calls.map((call) => call.name)).not.toContain("completeRun");
    expect(h.store.completed).toEqual([]);
    const frame = answerFrame(h.frames);
    expect(frame.persisted).toBe(false);
    expect(frame.answer.status).toBe("unavailable");
    expect(claimsOnWire(h.frames)).toEqual([]);
    expect(JSON.stringify(h.frames)).not.toContain(COMPOSED_PHRASE);
    // Tried in case only the commit's reply was lost; the store refuses it, because nothing was committed.
    expect(h.audit.of("outcome").map((write) => write.detail)).toEqual(["withheld"]);
    // The model ran and was paid for: the reservation stays settled, never released.
    expect(h.reservations()).toBe(1);
    const meterEvents = (h.deps.gateway?.meter as unknown as { events: string[] }).events;
    expect(meterEvents.filter((event) => event.startsWith("reconcile:")).map((event) => event.split(":")[1])).toEqual(["settled"]);

    // The same idempotencyKey and conversationId again: the run exists, unfinished (#605).
    if (outcome.kind !== "audit_failure") return;
    h.store.answers.startRun = { ok: true, value: outcome.runId };
    h.frames.length = 0;
    const again = await h.run();
    expect(again).toMatchObject({ kind: "delivered", status: "unavailable", persisted: false });
    expect(claimsOnWire(h.frames)).toEqual([]);
    expect(JSON.stringify(h.frames)).not.toContain(COMPOSED_PHRASE);
    expect(h.store.completed).toEqual([]);
    expect(h.adapterCalls()).toBe(1);
  });

  it("the commit carries the facts of the run: skipped providers, verifier route, matrix revision, class and digest", async () => {
    const h = harness({
      packs: [packOf(CHUNK_ONE, SOURCE_VERSION_PUBLIC, CHUNK_TEXT, "client_confidential")],
      scripts: {
        local_box: fakeAdapter("local_box", [answered(candidateJson(), "open-weights-alpha")]),
        workers_ai: fakeAdapter("workers_ai", [answered(candidateJson(), "hosted-beta")]),
        claude: fakeAdapter("claude", [answered(candidateJson(), "hosted-gamma")]),
      },
    });
    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "delivered", status: "partial", persisted: true });
    if (outcome.kind !== "delivered" || outcome.audit === null) throw new Error("expected a composed run");
    // Workers AI is not cleared for this class, so there is a skip to record, and Claude could verify.
    expect(outcome.audit.composeSkipped).toContainEqual(expect.objectContaining({ providerKey: "workers_ai" }));
    expect(outcome.audit.verifierRoute?.eligible.map((entry) => entry.providerKey)).toEqual(["claude"]);
    expect(h.audit.inner.commits()).toEqual([
      expect.objectContaining({
        composeSkipped: outcome.audit.composeSkipped,
        verifierRoute: outcome.audit.verifierRoute,
        matrixRevision: "7",
        dataClass: "client_confidential",
        answerDigest: digestOf(h.store.completed[0]),
      }),
    ]);
    // The gateway appended the compose attempt before it returned the text, and chat stated it again.
    // The verifier's reply was no verdict, so only chat recorded that attempt.
    const attemptId = `${outcome.runId}:1:compose`;
    expect(h.audit.of("append").map((write) => write.detail)).toEqual([attemptId, attemptId, `${outcome.runId}:1:verify:pass2`]);
  });

  it("a commit whose reply is lost is followed by a withheld record, so the audit does not end at answered", async () => {
    const h = harness({ packs: evidencePack(), scripts: composing() });
    const commit = h.audit.store.commit;
    h.audit.store.commit = async (input) => {
      await commit(input);
      throw new Error("synthetic connection reset after the write");
    };
    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "audit_failure", reason: "persist_failed" });
    if (outcome.kind !== "audit_failure") return;
    expect(h.audit.inner.commits()).toHaveLength(1);
    expect(h.audit.of("outcome").map((write) => write.detail)).toEqual(["withheld"]);
    // Recorded, not only attempted: the store now refuses the opposite outcome.
    expect(await h.audit.inner.recordOutcome(ORG_COMPANY1, outcome.runId, "delivered")).toEqual({ ok: false, reason: "outcome_conflict" });
    expect(h.store.completed).toEqual([]);
    expect(claimsOnWire(h.frames)).toEqual([]);
  });

  it.each(["appendAttempt", "commit"] as const)("a hung %s ends the turn as a failed audit instead of holding the stream open", async (method) => {
    const h = harness({ packs: evidencePack(), scripts: composing() });
    h.deps.auditTimeoutMs = 20;
    h.audit.store[method] = () => new Promise<never>(() => undefined);
    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "audit_failure", reason: "persist_failed" });
    expect(answerFrame(h.frames).persisted).toBe(false);
    expect(h.store.completed).toEqual([]);
    expect(claimsOnWire(h.frames)).toEqual([]);
  });

  it("a hung outcome record does not hold back an answer that is already stored", async () => {
    const h = harness({ packs: evidencePack(), scripts: composing() });
    h.deps.auditTimeoutMs = 20;
    h.audit.store.recordOutcome = () => new Promise<never>(() => undefined);
    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "delivered", status: "partial", persisted: true });
    expect(answerFrame(h.frames).persisted).toBe(true);
  });

  it("an attempt that cannot be appended is a failed audit: no commit, no stored answer, no claims", async () => {
    const h = harness({
      packs: evidencePack(),
      scripts: { local_box: fakeAdapter("local_box", [failed("server_error")]) },
    });
    h.audit.store.appendAttempt = async () => {
      throw new Error("synthetic ledger outage");
    };
    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "audit_failure", reason: "persist_failed" });
    expect(h.audit.of("commit")).toEqual([]);
    expect(h.store.completed).toEqual([]);
    expect(claimsOnWire(h.frames)).toEqual([]);
  });

  it("a chain where every provider fails leaves one ledger row per spent reservation", async () => {
    const h = harness({
      packs: evidencePack(),
      scripts: {
        local_box: fakeAdapter("local_box", [failed("server_error")]),
        workers_ai: fakeAdapter("workers_ai", [failed("server_error", true)]),
        claude: fakeAdapter("claude", [failed("timeout", true)]),
      },
    });
    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "delivered", status: "unavailable", persisted: true });
    if (outcome.kind !== "delivered") return;
    const ledger = await h.audit.ledger(outcome.runId);
    expect(h.reservations()).toBe(3);
    const reserved = (h.deps.gateway?.meter as unknown as { reserveCalls: Array<{ attemptId: string }> }).reserveCalls;
    expect(ledger.map((attempt) => attempt.attemptId).sort()).toEqual(reserved.map((call) => call.attemptId).sort());
    expect(ledger.map((attempt) => attempt.reconciled)).toEqual(["released", "ambiguous", "ambiguous"]);
    expect(h.audit.inner.commits()).toEqual([expect.objectContaining({ answerStatus: "unavailable" })]);
  });

  it("a no-evidence refusal is committed with a refusal marker and no attempt", async () => {
    const h = harness({ packs: [], scripts: composing() });
    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "delivered", status: "refused", persisted: true });
    expect(h.adapterCalls()).toBe(0);
    expect(h.audit.of("commit")[0]?.storeCalls).not.toContain("completeRun");
    expect(h.audit.inner.commits()).toEqual([
      expect.objectContaining({ answerStatus: "refused", refusalMarker: "no_evidence", attempts: [], matrixRevision: null }),
    ]);
    expect(h.audit.of("outcome").map((write) => write.detail)).toEqual(["delivered"]);
  });

  it("a write the database refuses after the commit is recorded as withheld, and no claims are delivered", async () => {
    const store = new RecordingStore();
    store.answers.completeRun = { ok: false, kind: "refused", detail: "chat_complete_run_v1:42501" };
    const h = harness({ packs: evidencePack(), store, scripts: composing() });
    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "store_failure", stage: "complete" });
    expect(h.audit.inner.commits()).toHaveLength(1);
    expect(h.audit.of("outcome").map((write) => write.detail)).toEqual(["withheld"]);
    expect(claimsOnWire(h.frames)).toEqual([]);
    expect(JSON.stringify(h.frames)).not.toContain(COMPOSED_PHRASE);
  });

  it.each([
    ["a policy revision bump", { policyRevision: 2, tenantOn: true }, "refused", 2],
    ["a tenant switched off", { policyRevision: 1, tenantOn: false }, "unavailable", 1],
    ["an unreadable re-check", null, "unavailable", 1],
  ] as const)("a run withheld by the final access check (%s) is committed as permission_denied, then withheld (#810 E1)", async (_label, state, status, delivered) => {
    const h = harness({
      packs: evidencePack(),
      scripts: composing(),
      recheck: async () => {
        if (state === null) throw new Error("synthetic re-check outage");
        return state;
      },
    });
    await h.run();

    expect(h.audit.inner.commits()).toEqual([
      expect.objectContaining({ answerStatus: status, refusalMarker: "permission_denied", policyRevisionDelivered: delivered }),
    ]);
    expect(h.audit.of("commit")[0]?.answerFrames).toBe(0);
    expect(h.audit.of("outcome").map((write) => write.detail)).toEqual(["withheld"]);
    expect(h.audit.of("outcome")[0]?.answerFrames).toBe(0);
    expect(h.store.completed).toEqual([]);
    expect(claimsOnWire(h.frames)).toEqual([]);
  });

  it("a budget refusal is committed as budget_exhausted, and a ledger outage stays provider_unavailable (#810 E2)", async () => {
    const refused = harness({ packs: evidencePack() });
    const refusedGateway = gatewayBundle(composing(), refused.audit.store);
    refusedGateway.meter.reserveRefuses = true;
    await runChat({ context: contextFor(), request: request() }, { ...refused.deps, gateway: refusedGateway.bundle });
    expect(refusedGateway.adapterCalls()).toBe(0);
    expect(refused.audit.inner.commits()).toEqual([
      expect.objectContaining({ answerStatus: "unavailable", refusalMarker: "budget_exhausted" }),
    ]);

    const outage = harness({ packs: evidencePack() });
    const outageGateway = gatewayBundle(composing(), outage.audit.store);
    outageGateway.meter.reserveThrows = true;
    await runChat({ context: contextFor(), request: request() }, { ...outage.deps, gateway: outageGateway.bundle });
    expect(outage.audit.inner.commits()).toEqual([
      expect.objectContaining({ answerStatus: "unavailable", refusalMarker: "provider_unavailable" }),
    ]);
  });

  it("a run refused because no gateway is set up is committed too (#810 E3)", async () => {
    const h = harness({ packs: evidencePack() });
    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "delivered", status: "unavailable", persisted: true });
    expect(h.audit.of("commit")[0]?.storeCalls).not.toContain("completeRun");
    expect(h.audit.inner.commits()).toEqual([
      expect.objectContaining({ answerStatus: "unavailable", refusalMarker: "provider_unavailable", attempts: [] }),
    ]);
    expect(h.audit.of("outcome").map((write) => write.detail)).toEqual(["delivered"]);
  });

  it("with no audit store bound, a question nothing answers is stored as a claim-free `unavailable` (#628)", async () => {
    // The database stores nothing else without an audit commit, so `refused` would be lost there.
    const h = harness({ packs: [] });
    h.deps.runAudit = null;
    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "delivered", status: "unavailable", persisted: true });
    expect(h.store.completed).toEqual([expect.objectContaining({ status: "unavailable", refusalKey: "unavailable", claims: [] })]);
    expect(h.audit.writes).toEqual([]);
  });

  it("an audit call is given five seconds by default (#810 N5)", async () => {
    expect(AUDIT_CALL_TIMEOUT_MS).toBe(5_000);
    const h = harness({ packs: evidencePack(), scripts: composing() });
    const timers = vi.spyOn(globalThis, "setTimeout");
    try {
      await h.run();
      expect(timers.mock.calls.some((call) => call[1] === 5_000)).toBe(true);
    } finally {
      timers.mockRestore();
    }
  });

  it("no outcome is recorded when the reply to saving the answer is lost (#810 E4)", async () => {
    const store = new RecordingStore();
    store.answers.completeRun = { ok: false, kind: "backend", detail: "chat_complete_run_v1:08006" };
    const h = harness({ packs: evidencePack(), store, scripts: composing() });
    const outcome = await h.run();

    expect(outcome).toMatchObject({ kind: "store_failure", stage: "complete", failure: "backend" });
    expect(h.audit.inner.commits()).toHaveLength(1);
    expect(h.audit.of("outcome")).toEqual([]);
    expect(claimsOnWire(h.frames)).toEqual([]);
  });
});
