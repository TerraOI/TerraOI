import { Answer } from "@/contracts/answer";

import type { CommitRunResultInput, RunAttemptAudit } from "./run-audit";
import type { RunAuditSql } from "./run-audit-sql";

/** Test-only fixtures for the run-audit stores (T-313, F22). Synthetic ids; no production import. */

export const ORG = "11111111-1111-4111-8111-111111111111";
export const OTHER_ORG = "22222222-2222-4222-8222-222222222222";
export const RUN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1";
export const CONVERSATION = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb1";

export const ANSWER_TEXT = "Synthetic grid four was surveyed twice.";
export const ANSWER = Answer.parse({
  status: "answered",
  runId: RUN,
  expertVersions: ["uav-expert@1"],
  corpusGenerations: [2],
  asOf: "2026-12-22T16:00:00.000Z",
  summary: ANSWER_TEXT,
  dataClass: "internal",
  claims: [
    {
      id: "claim-1",
      text: ANSWER_TEXT,
      type: "source_fact",
      authority: "company_procedure",
      verificationStatus: "supported",
      evidence: [
        {
          kind: "chunk",
          sourceVersionId: "71000000-0000-4000-8000-000000000001",
          chunkId: "81000000-0000-4000-8000-000000000001",
          span: { startChar: 0, endChar: ANSWER_TEXT.length },
          quotedText: ANSWER_TEXT,
        },
      ],
      limitations: [],
    },
  ],
  unknowns: [],
  conflicts: [],
  truncation: [],
});

export function attempt(overrides: Partial<RunAttemptAudit> = {}): RunAttemptAudit {
  return {
    attemptId: `${RUN}:1:compose`,
    providerKey: "local_box",
    chainPosition: 1,
    capabilityTier: "small",
    outcome: "answered",
    model: "open-weights-alpha",
    matrixRevision: "7",
    reservedUnits: { maxInputUnits: 40, maxOutputUnits: 60 },
    reconciled: "settled",
    recordedAt: "2026-12-22T16:00:00.000Z",
    ...overrides,
  };
}

export function commitInput(overrides: Partial<CommitRunResultInput> = {}): CommitRunResultInput {
  return {
    organisationId: ORG,
    runId: RUN,
    conversationId: CONVERSATION,
    expertKey: "uav-expert",
    expertVersions: ["uav-expert@1"],
    corpusGenerations: [2],
    policyRevision: 4,
    policyRevisionDelivered: 5,
    dataClass: "internal",
    answerStatus: "answered",
    answer: ANSWER,
    matrixRevision: "7",
    attempts: [attempt()],
    ...overrides,
  };
}

export type FakeCall = { sql: string; values: unknown[] };

type Row = Record<string, unknown>;

function sqlError(code: string, message: string): Error {
  return Object.assign(new Error(message), { code });
}

/**
 * A stand-in for `run_audit.*_v1` at the driver seam: it answers the SQL text and the bound values the
 * store sends, by the rules `20261223071000_run_audit_store.sql` and
 * `20261224160000_partial_budget_marker.sql` state. pgTAP 096 proves the real
 * functions; this proves the store maps them onto the port. `agent_runs` holds one run: RUN of ORG.
 */
export function createFakeRunAuditDb() {
  const calls: FakeCall[] = [];
  const attempts: Row[] = [];
  const commits: Row[] = [];
  const outcomes: Row[] = [];
  const state = { completed: false, opened: 0, closed: 0, failWith: null as unknown, failClose: false };

  const mine = (rows: Row[], org: unknown, run: unknown) =>
    rows.filter((row) => row.organisation_id === org && row.run_id === run);
  const requireRun = (org: unknown, run: unknown) => {
    if (org !== ORG || run !== RUN) throw sqlError("P0002", "no such chat run in this organisation");
  };

  function answer(call: FakeCall): Row[] {
    const v = call.values;
    if (["begin", "set local role toi_run_audit", "commit", "rollback"].includes(call.sql)) return [];
    const name = /run_audit\.([a-z_]+_v1)\(/.exec(call.sql)?.[1];
    const [org, run] = v;
    switch (name) {
      case "append_attempt_v1": {
        requireRun(org, run);
        const row: Row = {
          organisation_id: org,
          run_id: run,
          attempt_id: v[2],
          provider_key: v[3],
          chain_position: v[4],
          capability_tier: v[5],
          outcome: v[6],
          model: v[7],
          matrix_revision: v[8],
          // The driver returns bigint columns as text and timestamptz as Date.
          reserved_input_units: String(v[9]),
          reserved_output_units: String(v[10]),
          reconciled: v[11],
          recorded_at: new Date(v[12] as string),
        };
        const known = mine(attempts, org, run).find((existing) => existing.attempt_id === v[2]);
        if (known !== undefined) {
          const facts = (r: Row) => JSON.stringify({ ...r, recorded_at: null });
          if (facts(known) !== facts(row)) throw sqlError("23505", "attempt conflicts");
          return [{ append_attempt_v1: "" }];
        }
        if (mine(commits, org, run).length > 0) throw sqlError("55000", "run audit is closed");
        attempts.push(row);
        return [{ append_attempt_v1: "" }];
      }
      case "list_attempts_v1":
        return mine(attempts, org, run);
      case "is_committed_v1":
        return [{ committed: mine(commits, org, run).length > 0 }];
      case "commit_run_v1": {
        requireRun(org, run);
        const known = mine(commits, org, run)[0];
        if (known !== undefined) return [{ result: "already_committed", audit_id: null, committed_at: null }];
        if (state.completed) throw sqlError("55000", "the run is already completed");
        const ledger = mine(attempts, org, run);
        const wanted = v[14] as string[];
        if (
          (ledger.length === 0 && v[11] === null) ||
          wanted.some((id) => !ledger.some((row) => row.attempt_id === id))
        ) {
          return [{ result: "missing_attempts", audit_id: null, committed_at: null }];
        }
        const markerAllowed =
          v[11] === null ||
          v[8] === "refused" ||
          v[8] === "unavailable" ||
          (v[8] === "partial" && v[11] === "budget_exhausted" && ledger.length > 0);
        if (!markerAllowed) throw sqlError("23514", "run_audit_commits_marker_fits_status");
        const audit_id = "cccccccc-cccc-4ccc-8ccc-ccccccccccc1";
        const committed_at = new Date("2026-12-22T16:00:01.000Z");
        commits.push({ organisation_id: org, run_id: run, audit_id, committed_at });
        return [{ result: "committed", audit_id, committed_at }];
      }
      case "record_outcome_v1": {
        requireRun(org, run);
        if (mine(commits, org, run).length === 0) return [{ result: "not_committed", recorded_at: null }];
        const known = mine(outcomes, org, run)[0];
        if (known !== undefined) {
          return known.outcome === v[2]
            ? [{ result: "recorded", recorded_at: known.recorded_at }]
            : [{ result: "outcome_conflict", recorded_at: null }];
        }
        if (v[2] === "delivered" && !state.completed) return [{ result: "run_not_completed", recorded_at: null }];
        const recorded_at = new Date("2026-12-22T16:00:02.000Z");
        outcomes.push({ organisation_id: org, run_id: run, outcome: v[2], recorded_at });
        return [{ result: "recorded", recorded_at }];
      }
      default:
        throw sqlError("42883", `unexpected SQL: ${call.sql}`);
    }
  }

  const openSql = (): RunAuditSql => {
    state.opened += 1;
    const sql = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const text = strings.reduce((acc, part, i) => acc + part + (i < values.length ? `$${i + 1}` : ""), "");
      const call = { sql: text.replace(/\s+/g, " ").trim(), values };
      calls.push(call);
      if (state.failWith !== null) throw state.failWith;
      return answer(call);
    }) as RunAuditSql;
    sql.end = async () => {
      state.closed += 1;
      if (state.failClose) throw new Error("close failed: postgres://inner-host:5432/prod");
    };
    return sql;
  };

  return { openSql, calls, commits, outcomes, state };
}
