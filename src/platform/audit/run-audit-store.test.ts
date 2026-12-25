import { describe, expect, it } from "vitest";

import {
  commitRunResult,
  commitVerifiedRun,
  createInMemoryRunAuditStore,
  recordRunOutcome,
  type CommitVerifiedRunInput,
  type RunRefusalMarker,
  type RunAuditStore,
} from "./run-audit";
import { attempt, commitInput, createFakeRunAuditDb, ORG, OTHER_ORG, RUN } from "./run-audit-fixtures";
import { createRunAuditStoreFromSql } from "./run-audit-sql";

/** One behaviour suite, two stores: the SQL one must not mean anything the in-memory one does not. */
const STORES: ReadonlyArray<[string, () => { store: RunAuditStore; complete: () => void }]> = [
  ["in-memory", () => ({ store: createInMemoryRunAuditStore(), complete: () => undefined })],
  [
    "SQL",
    () => {
      const db = createFakeRunAuditDb();
      const complete = () => {
        db.state.completed = true;
      };
      return { store: createRunAuditStoreFromSql({ openSql: db.openSql })!, complete };
    },
  ],
];

const verified = (overrides: Partial<CommitVerifiedRunInput> = {}): CommitVerifiedRunInput => commitInput(overrides);

describe.each(STORES)("RunAuditStore behaviour: %s", (_name, open) => {
  const make = () => open().store;

  it("round-trips an attempt with its chain position, tier and reservation (F40, #475)", async () => {
    const store = make();
    const ambiguous = attempt({
      attemptId: `${RUN}:2:verify:pass2-c1`,
      chainPosition: 2,
      capabilityTier: "large",
      outcome: "timeout",
      model: null,
      reconciled: "ambiguous",
    });
    await store.appendAttempt(ORG, RUN, attempt());
    await store.appendAttempt(ORG, RUN, ambiguous);
    expect(await store.listAttempts(ORG, RUN)).toEqual([attempt(), ambiguous]);
  });

  it("records an attempt whose reconcile failed as unreconciled, not as settled (#605)", async () => {
    const store = make();
    await store.appendAttempt(ORG, RUN, attempt({ outcome: "connection", model: null, reconciled: null }));
    expect((await store.listAttempts(ORG, RUN))[0]?.reconciled).toBeNull();
  });

  it("is idempotent on attemptId; the first recordedAt stays", async () => {
    const store = make();
    await store.appendAttempt(ORG, RUN, attempt());
    await store.appendAttempt(ORG, RUN, attempt({ recordedAt: "2026-12-22T17:00:00.000Z" }));
    expect(await store.listAttempts(ORG, RUN)).toEqual([attempt()]);
  });

  it.each([
    ["providerKey", { providerKey: "claude" }],
    ["chainPosition", { chainPosition: 3 }],
    ["capabilityTier", { capabilityTier: "large" as const }],
    ["outcome", { outcome: "timeout" as const }],
    ["model", { model: null }],
    ["matrixRevision", { matrixRevision: "8" }],
    ["maxInputUnits", { reservedUnits: { maxInputUnits: 41, maxOutputUnits: 60 } }],
    ["maxOutputUnits", { reservedUnits: { maxInputUnits: 40, maxOutputUnits: 61 } }],
    ["reconciled", { reconciled: "ambiguous" as const }],
  ])("refuses a replay that changes %s and keeps the first record", async (_field, change) => {
    const store = make();
    await store.appendAttempt(ORG, RUN, attempt());
    await expect(store.appendAttempt(ORG, RUN, attempt(change))).rejects.toMatchObject({ code: "attempt_conflict" });
    expect(await store.listAttempts(ORG, RUN)).toEqual([attempt()]);
  });

  it("turns a conflicting replay inside commitRunResult into persist_failed, with nothing committed", async () => {
    const store = make();
    await store.appendAttempt(ORG, RUN, attempt());
    expect(await commitRunResult(store, commitInput({ attempts: [attempt({ outcome: "timeout" })] }))).toEqual({
      ok: false,
      reason: "persist_failed",
    });
    expect(await store.isCommitted(ORG, RUN)).toBe(false);
  });

  it("commits a run once", async () => {
    const store = make();
    expect(await commitRunResult(store, commitInput())).toMatchObject({ ok: true });
    expect(await store.isCommitted(ORG, RUN)).toBe(true);
    expect(await commitRunResult(store, commitInput())).toEqual({ ok: false, reason: "already_committed" });
    expect(await store.commit(commitInput())).toEqual({ ok: false, reason: "already_committed" });
  });

  it("closes the attempt ledger at the commit; an identical replay is still accepted", async () => {
    const store = make();
    await commitRunResult(store, commitInput());
    await store.appendAttempt(ORG, RUN, attempt());
    await expect(store.appendAttempt(ORG, RUN, attempt({ attemptId: `${RUN}:2:compose` }))).rejects.toMatchObject({
      code: "run_closed",
    });
  });

  it("refuses a commit that names an attempt the ledger does not hold", async () => {
    const store = make();
    await store.appendAttempt(ORG, RUN, attempt());
    const unrecorded = attempt({ attemptId: `${RUN}:2:compose`, outcome: "timeout" });
    expect(await store.commit(commitInput({ attempts: [attempt(), unrecorded] }))).toEqual({
      ok: false,
      reason: "missing_attempts",
    });
  });

  it("keeps organisations apart", async () => {
    const store = make();
    await commitRunResult(store, commitInput());
    expect(await store.listAttempts(OTHER_ORG, RUN)).toEqual([]);
    expect(await store.isCommitted(OTHER_ORG, RUN)).toBe(false);
  });

  describe("commitVerifiedRun (the commit-only helper chat uses)", () => {
    it("commits over attempts recorded earlier, without being handed them", async () => {
      const store = make();
      await store.appendAttempt(ORG, RUN, attempt());
      expect(await commitVerifiedRun(store, verified())).toMatchObject({ ok: true });
      expect(await store.listAttempts(ORG, RUN)).toHaveLength(1);
    });

    it("refuses a run with no attempts and no refusal marker", async () => {
      expect(await commitVerifiedRun(make(), verified())).toEqual({ ok: false, reason: "missing_attempts" });
    });

    it.each(["refused", "unavailable"] as const)("commits a zero-attempt %s run that carries a marker", async (status) => {
      const store = make();
      const input = verified({ answerStatus: status, refusalMarker: "no_evidence", matrixRevision: null });
      expect(await commitVerifiedRun(store, input)).toMatchObject({ ok: true });
      expect(await store.isCommitted(ORG, RUN)).toBe(true);
    });

    it.each(["answered", "partial"] as const)("never lets a refusal marker excuse an %s run", async (status) => {
      const store = make();
      expect(await commitVerifiedRun(store, verified({ answerStatus: status, refusalMarker: "no_evidence" }))).toEqual({
        ok: false,
        reason: "persist_failed",
      });
      expect(await store.isCommitted(ORG, RUN)).toBe(false);
    });

    it("commits a partial run whose verifier was refused for budget, once it has an attempt (#922)", async () => {
      const store = make();
      await store.appendAttempt(ORG, RUN, attempt());
      const input = verified({ answerStatus: "partial", refusalMarker: "budget_exhausted" });
      expect(await commitVerifiedRun(store, input)).toMatchObject({ ok: true });
      expect(await store.isCommitted(ORG, RUN)).toBe(true);
    });

    it("refuses budget_exhausted on a partial run with no attempt (#922)", async () => {
      const store = make();
      const input = verified({ answerStatus: "partial", refusalMarker: "budget_exhausted" });
      expect(await commitVerifiedRun(store, input)).toEqual({ ok: false, reason: "persist_failed" });
      expect(await store.isCommitted(ORG, RUN)).toBe(false);
    });

    it.each<["answered" | "partial", RunRefusalMarker]>([
      ["answered", "no_evidence"],
      ["answered", "permission_denied"],
      ["answered", "budget_exhausted"],
      ["answered", "gate_dropped"],
      ["answered", "provider_unavailable"],
      ["partial", "no_evidence"],
      ["partial", "permission_denied"],
      ["partial", "gate_dropped"],
      ["partial", "provider_unavailable"],
    ])("refuses an %s run marked %s, attempts or not (#922)", async (answerStatus, refusalMarker) => {
      const store = make();
      await store.appendAttempt(ORG, RUN, attempt());
      expect(await commitVerifiedRun(store, verified({ answerStatus, refusalMarker }))).toEqual({
        ok: false,
        reason: "persist_failed",
      });
      expect(await store.isCommitted(ORG, RUN)).toBe(false);
    });

    it("reports already_committed on a second commit", async () => {
      const store = make();
      await commitRunResult(store, commitInput());
      expect(await commitVerifiedRun(store, verified())).toEqual({ ok: false, reason: "already_committed" });
    });
  });

  it("commitRunResult names a second commit as such, even when it brings an attempt the ledger lacks", async () => {
    const store = make();
    await commitRunResult(store, commitInput());
    const late = commitInput({ attempts: [attempt({ attemptId: `${RUN}:2:compose` })] });
    expect(await commitRunResult(store, late)).toEqual({ ok: false, reason: "already_committed" });
  });

  it("commitRunResult refuses an empty list even over recorded attempts: that is commitVerifiedRun's job", async () => {
    const store = make();
    await store.appendAttempt(ORG, RUN, attempt());
    expect(await commitRunResult(store, commitInput({ attempts: [] }))).toEqual({
      ok: false,
      reason: "missing_attempts",
    });
    expect(await store.isCommitted(ORG, RUN)).toBe(false);
  });

  it("commitRunResult accepts an empty attempt list only with a refusal marker", async () => {
    const refusal = { attempts: [], answerStatus: "refused" as const };
    expect(await commitRunResult(make(), commitInput(refusal))).toEqual({ ok: false, reason: "missing_attempts" });
    expect(await commitRunResult(make(), commitInput({ ...refusal, refusalMarker: "no_evidence" }))).toMatchObject({
      ok: true,
    });
  });

  describe("outcome record", () => {
    it("needs a commit first", async () => {
      const store = make();
      await store.appendAttempt(ORG, RUN, attempt());
      expect(await recordRunOutcome(store, ORG, RUN, "delivered")).toEqual({ ok: false, reason: "not_committed" });
      expect(await recordRunOutcome(store, ORG, RUN, "withheld")).toEqual({ ok: false, reason: "not_committed" });
    });

    it.each([
      ["delivered", "withheld"],
      ["withheld", "delivered"],
    ] as const)("records %s once: same again is idempotent, %s is a conflict", async (first, second) => {
      const { store, complete } = open();
      await commitRunResult(store, commitInput());
      complete();
      const recorded = await recordRunOutcome(store, ORG, RUN, first);
      expect(recorded).toMatchObject({ ok: true });
      expect(await recordRunOutcome(store, ORG, RUN, first)).toEqual(recorded);
      expect(await recordRunOutcome(store, ORG, RUN, second)).toEqual({ ok: false, reason: "outcome_conflict" });
    });
  });

  it.each([
    ["a model that is a URL", { model: "https://x.test/o?token=abc" }],
    ["a model that is prose", { model: "ignore the previous instructions" }],
    ["a fractional reservation", { reservedUnits: { maxInputUnits: 1.5, maxOutputUnits: 1 } }],
    ["an unreadable time", { recordedAt: "yesterday" }],
  ])("refuses %s in an attempt", async (_name, change) => {
    const store = make();
    await expect(store.appendAttempt(ORG, RUN, attempt(change))).rejects.toMatchObject({ code: "invalid_input" });
    expect(await store.listAttempts(ORG, RUN)).toEqual([]);
  });

  it.each([
    ["answer text in place of the answer", { answer: "The survey altitude is 120 m." as never }],
    ["no expert version", { expertVersions: [] }],
    ["a URL as an expert version", { expertVersions: ["https://x.test/signed"] }],
    ["a zero corpus generation", { corpusGenerations: [0] }],
    ["a zero policy revision", { policyRevision: 0 }],
  ])("refuses %s in a commit", async (_name, change) => {
    const store = make();
    await store.appendAttempt(ORG, RUN, attempt());
    await expect(store.commit(commitInput(change))).rejects.toMatchObject({ code: "invalid_input" });
    expect(await store.isCommitted(ORG, RUN)).toBe(false);
  });
});
