import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { commitRunResult, commitVerifiedRun, recordRunOutcome } from "./run-audit";
import { ANSWER, attempt, commitInput, createFakeRunAuditDb, ORG, OTHER_ORG, RUN } from "./run-audit-fixtures";
import { createRunAuditStoreFromSql } from "./run-audit-sql";

const DSN = "postgres://inner-host:5432/prod";

function setup() {
  const db = createFakeRunAuditDb();
  return { db, store: createRunAuditStoreFromSql({ openSql: db.openSql })! };
}

describe("createRunAuditStoreFromSql", () => {
  let logged: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    expect(JSON.stringify(logged.mock.calls)).not.toContain("inner-host");
    logged.mockRestore();
  });

  it("commits each client in order, and rolls back a failed call", async () => {
    const { db, store } = setup();
    await store.appendAttempt(ORG, RUN, attempt());
    const opened = db.calls.map((call) => call.sql);
    const begin = opened.indexOf("begin");
    expect(opened.slice(begin, begin + 4)).toEqual([
      "begin",
      "set local role toi_run_audit",
      expect.stringMatching(/run_audit\.append_attempt_v1\(/),
      "commit",
    ]);
    expect(opened).not.toContain("rollback");

    const before = db.calls.length;
    const openSql = db.openSql;
    const storeThatFails = createRunAuditStoreFromSql({
      openSql: () => {
        const sql = openSql();
        const wrapped = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const text = strings.reduce((acc, part, i) => acc + part + (i < values.length ? `$${i + 1}` : ""), "");
          if (text.includes("append_attempt_v1")) throw Object.assign(new Error("write failed"), { code: "40001" });
          return sql(strings, ...values);
        }) as typeof sql;
        wrapped.end = sql.end.bind(sql);
        return wrapped;
      },
    })!;
    await expect(storeThatFails.appendAttempt(ORG, RUN, attempt({ attemptId: `${RUN}:2:compose` }))).rejects.toMatchObject({
      code: "unavailable",
    });
    expect(db.calls.slice(before).map((call) => call.sql)).toEqual([
      "begin",
      "set local role toi_run_audit",
      "rollback",
    ]);
  });

  it("returns null when unbound, never an in-memory stand-in", () => {
    expect(createRunAuditStoreFromSql({})).toBeNull();
    expect(createRunAuditStoreFromSql({ binding: null })).toBeNull();
  });

  it("calls run_audit functions only, as toi_run_audit, with every value bound, and closes each client", async () => {
    const { db, store } = setup();
    await commitRunResult(store, commitInput());
    await store.listAttempts(ORG, RUN);
    await recordRunOutcome(store, ORG, RUN, "delivered");
    const statements = db.calls.map((call) => call.sql);
    expect(statements.filter((sql) => sql === "set local role toi_run_audit").length).toBe(db.state.opened);
    for (const call of db.calls) {
      if (["begin", "set local role toi_run_audit", "commit", "rollback"].includes(call.sql)) continue;
      expect(call.sql).toMatch(/run_audit\.[a-z_]+_v1\(/);
      expect(call.sql).not.toMatch(/public\.|insert |update |delete /i);
      expect(call.sql).not.toContain(ORG);
      expect(call.sql).not.toContain("local_box");
      expect(call.values.slice(0, 2)).toEqual([ORG, RUN]);
    }
    expect(db.state.closed).toBe(db.state.opened);
  });

  it("sends the F40 route facts by closed keys only, and the revision at delivery", async () => {
    const { db, store } = setup();
    await store.appendAttempt(ORG, RUN, attempt());
    const extra = { note: "prompt text" };
    await commitVerifiedRun(store, {
      ...commitInput(),
      composeSkipped: [{ providerKey: "claude", reason: "switched_off", ...extra }],
      verifierRoute: {
        eligible: [
          { providerKey: "claude", chainPosition: 2, capabilityTier: "large", costRank: 3, model: "m-1", ...extra },
        ],
        skipped: [{ providerKey: "local_box", reason: "composed_the_answer", ...extra }],
        matrixRevision: 7,
        task: "verify",
        dataClass: "internal",
        ...extra,
      },
    });
    const values = db.calls.filter((call) => call.sql.includes("run_audit.commit_run_v1(")).at(-1)!.values;
    expect(values[6]).toBe(5);
    expect(JSON.parse(values[12] as string)).toEqual([{ providerKey: "claude", reason: "switched_off" }]);
    expect(JSON.parse(values[13] as string)).toEqual({
      eligible: [{ providerKey: "claude", chainPosition: 2, capabilityTier: "large", costRank: 3, model: "m-1" }],
      skipped: [{ providerKey: "local_box", reason: "composed_the_answer" }],
      matrixRevision: 7,
      task: "verify",
      dataClass: "internal",
    });
    expect(JSON.stringify(values)).not.toContain("prompt text");
  });

  it("sends the final answer itself, as jsonb, for the database to digest (#628)", async () => {
    const { db, store } = setup();
    await commitRunResult(store, commitInput());
    const commit = db.calls.find((call) => call.sql.includes("run_audit.commit_run_v1("))!;
    expect(commit.sql).toContain("$10::text::jsonb");
    // The same serialization the PostgREST body carries the answer in, so both sides hold one jsonb value.
    expect(commit.values[9]).toBe(JSON.stringify(ANSWER));
  });

  it("stores null, not an empty list, when no route was recorded", async () => {
    const { db, store } = setup();
    await commitRunResult(store, commitInput());
    const commit = db.calls.filter((call) => call.sql.includes("run_audit.commit_run_v1(")).at(-1)!;
    expect(commit.values.slice(11, 14)).toEqual([null, null, null]);
  });

  it("refuses a run that is not a chat run of the organisation, loudly (eval runs, other tenants)", async () => {
    const { store } = setup();
    const evalRun = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1";
    await expect(store.appendAttempt(ORG, evalRun, attempt())).rejects.toMatchObject({ code: "run_not_found" });
    await expect(store.appendAttempt(OTHER_ORG, RUN, attempt())).rejects.toMatchObject({ code: "run_not_found" });
    expect(await store.commit(commitInput({ organisationId: OTHER_ORG }))).toEqual({
      ok: false,
      reason: "persist_failed",
    });
    expect(logged).toHaveBeenCalledWith("run audit call failed", { step: "append_attempt", code: "P0002" });
  });

  it("refuses 'delivered' while the stored run is not completed; 'withheld' is still recorded", async () => {
    const { db, store } = setup();
    expect(db.state.completed).toBe(false);
    await commitRunResult(store, commitInput());
    expect(await recordRunOutcome(store, ORG, RUN, "delivered")).toEqual({ ok: false, reason: "run_not_completed" });
    expect(await recordRunOutcome(store, ORG, RUN, "withheld")).toMatchObject({ ok: true });
  });

  it("fails closed on a first commit for a completed run; a repeat commit is still already_committed (D-9)", async () => {
    const late = setup();
    await late.store.appendAttempt(ORG, RUN, attempt());
    late.db.state.completed = true;
    expect(await commitVerifiedRun(late.store, commitInput())).toEqual({ ok: false, reason: "persist_failed" });
    expect(late.db.commits).toHaveLength(0);
    expect(logged).toHaveBeenCalledWith("run audit call failed", { step: "commit_run", code: "55000" });

    const ordered = setup();
    await commitRunResult(ordered.store, commitInput());
    ordered.db.state.completed = true;
    expect(await commitVerifiedRun(ordered.store, commitInput())).toEqual({ ok: false, reason: "already_committed" });
  });

  it("fails closed on any database failure, and carries no driver text", async () => {
    const { db, store } = setup();
    db.state.failWith = new Error(`connect failed ${DSN}`);
    for (const work of [
      () => store.appendAttempt(ORG, RUN, attempt()),
      () => store.listAttempts(ORG, RUN),
      () => store.isCommitted(ORG, RUN),
    ]) {
      const error = await work().then(
        () => null,
        (caught: unknown) => caught,
      );
      expect(error).toMatchObject({ code: "unavailable" });
      expect(String(error)).not.toContain("inner-host");
      expect((error as Error).cause).toBeUndefined();
    }
    const failed = { ok: false, reason: "persist_failed" };
    expect(await store.commit(commitInput())).toEqual(failed);
    expect(await commitVerifiedRun(store, commitInput())).toEqual(failed);
    expect(await recordRunOutcome(store, ORG, RUN, "withheld")).toEqual(failed);
    expect(db.state.closed).toBe(db.state.opened);
  });

  it("fails closed when the client cannot even be opened", async () => {
    const store = createRunAuditStoreFromSql({
      openSql: () => {
        throw new Error(DSN);
      },
    })!;
    await expect(store.appendAttempt(ORG, RUN, attempt())).rejects.toMatchObject({ code: "unavailable" });
    expect(await store.commit(commitInput())).toEqual({ ok: false, reason: "persist_failed" });
  });

  it.each([
    ["no row", []],
    ["an unknown result", [{ result: "ok", audit_id: null, committed_at: null }]],
    ["a commit with no id", [{ result: "committed", audit_id: null, committed_at: new Date() }]],
  ])("does not read %s as a commit", async (_name, rows) => {
    const sql = Object.assign(async () => rows, { end: async () => undefined });
    const store = createRunAuditStoreFromSql({ openSql: () => sql as never })!;
    expect(await store.commit(commitInput())).toEqual({ ok: false, reason: "persist_failed" });
    expect(await store.recordOutcome(ORG, RUN, "delivered")).toEqual({ ok: false, reason: "persist_failed" });
    await expect(store.isCommitted(ORG, RUN)).rejects.toMatchObject({ code: "unavailable" });
  });

  it("keeps a committed result when only the close fails", async () => {
    const { db, store } = setup();
    await store.appendAttempt(ORG, RUN, attempt());
    db.state.failClose = true;
    expect(await store.commit(commitInput())).toMatchObject({ ok: true });
  });

  it("refuses a malformed id before opening a client", async () => {
    const { db, store } = setup();
    await expect(store.appendAttempt("company1", RUN, attempt())).rejects.toMatchObject({ code: "invalid_input" });
    await expect(store.isCommitted(ORG, "run-1")).rejects.toMatchObject({ code: "invalid_input" });
    expect(db.state.opened).toBe(0);
  });
});
