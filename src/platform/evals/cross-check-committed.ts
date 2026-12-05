import type { EvalCase } from "@/contracts/eval-case";

import { exportedCaseToEvalCaseJson, type ExportedEvalCase } from "./export-approved-cases";

/**
 * One way a committed approved file under `evals/<expertKey>/` disagrees with the approved rows
 * that `export_approved_eval_cases_v1` returns (#82: "the nightly run cross-checks committed cases").
 */
export type CommittedCaseMismatch =
  /** The file has no approved row with the same expertKey and caseKey: a hand-moved or stale file. */
  | { kind: "no_approved_row"; expertKey: string; caseKey: string }
  | { kind: "approved_by_differs"; expertKey: string; caseKey: string; committed: string; exported: string }
  /** Compared as instants: Postgres returns `+00:00`, files use `Z`. */
  | { kind: "approved_at_differs"; expertKey: string; caseKey: string; committed: string; exported: string }
  /** Top-level keys (other than approvedBy/approvedAt) whose values differ from the exported row. */
  | { kind: "payload_drift"; expertKey: string; caseKey: string; keys: string[] }
  /** A committed `origin = 'pilot'` file is never valid, whatever the database says (#102). */
  | { kind: "pilot_origin"; expertKey: string; caseKey: string };

export interface CommittedCaseRef {
  expertKey: string;
  caseKey: string;
}

export interface CrossCheckResult {
  /** Failures: any entry here means the committed set cannot be trusted. */
  mismatches: CommittedCaseMismatch[];
  /** Approved, exportable rows with no committed file yet. Informational, not a failure. */
  notYetCommitted: CommittedCaseRef[];
}

/** Compared separately (approvedAt as an instant), so excluded from the payload comparison. */
const SEPARATELY_COMPARED = new Set(["approvedBy", "approvedAt"]);

/**
 * Pure cross-check of committed approved cases against exported approved rows (#82).
 *
 * `committed` is expected from `loadApprovedEvalCases`, which already throws on a folder/expertKey
 * or file-stem/caseId mismatch and on a non-approved file, so those checks are not repeated here.
 * Rows match on expertKey + caseKey. Output is ordered by expertKey, then caseKey (code-unit
 * order), so two runs over the same inputs report the same list.
 */
export function crossCheckCommittedCases(
  committed: readonly EvalCase[],
  exported: readonly ExportedEvalCase[],
): CrossCheckResult {
  const rowsByKey = new Map<string, ExportedEvalCase>();
  for (const row of exported) rowsByKey.set(refKey(row.expertKey, row.caseKey), row);

  const committedKeys = new Set<string>();
  const mismatches: CommittedCaseMismatch[] = [];

  for (const file of sortRefs(committed.map((c) => ({ ref: { expertKey: c.expertKey, caseKey: c.caseId }, c })))) {
    const { expertKey, caseKey } = file.ref;
    const key = refKey(expertKey, caseKey);
    committedKeys.add(key);

    if (file.c.origin === "pilot") {
      mismatches.push({ kind: "pilot_origin", expertKey, caseKey });
      continue;
    }

    const row = rowsByKey.get(key);
    const expected = row === undefined ? undefined : exportedCaseToEvalCaseJson(row);
    if (row === undefined || expected === undefined) {
      mismatches.push({ kind: "no_approved_row", expertKey, caseKey });
      continue;
    }

    const committedBy = file.c.approvedBy ?? "";
    if (committedBy !== row.approvedBy) {
      mismatches.push({ kind: "approved_by_differs", expertKey, caseKey, committed: committedBy, exported: row.approvedBy });
    }

    const committedAt = file.c.approvedAt ?? "";
    if (!sameInstant(committedAt, row.approvedAt)) {
      mismatches.push({ kind: "approved_at_differs", expertKey, caseKey, committed: committedAt, exported: row.approvedAt });
    }

    const keys = driftedKeys(file.c as unknown as Record<string, unknown>, expected);
    if (keys.length > 0) mismatches.push({ kind: "payload_drift", expertKey, caseKey, keys });
  }

  const notYetCommitted = sortRefs(
    exported
      .filter((row) => row.origin !== "pilot" && !committedKeys.has(refKey(row.expertKey, row.caseKey)))
      .map((row) => ({ ref: { expertKey: row.expertKey, caseKey: row.caseKey } })),
  ).map(({ ref }) => ref);

  return { mismatches, notYetCommitted };
}

function refKey(expertKey: string, caseKey: string): string {
  return JSON.stringify([expertKey, caseKey]);
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortRefs<T extends { ref: CommittedCaseRef }>(items: T[]): T[] {
  return [...items].sort(
    (a, b) => compare(a.ref.expertKey, b.ref.expertKey) || compare(a.ref.caseKey, b.ref.caseKey),
  );
}

function sameInstant(a: string, b: string): boolean {
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  return !Number.isNaN(ta) && !Number.isNaN(tb) && ta === tb;
}

function driftedKeys(committed: Record<string, unknown>, expected: Record<string, unknown>): string[] {
  const keys = new Set([...Object.keys(committed), ...Object.keys(expected)]);
  return [...keys]
    .filter((k) => !SEPARATELY_COMPARED.has(k) && !deepEqual(committed[k], expected[k]))
    .sort(compare);
}

/** JSON-value equality; object key order is ignored and an `undefined` value equals an absent key. */
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => deepEqual(item, b[i]));
  }
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const ra = a as Record<string, unknown>;
  const rb = b as Record<string, unknown>;
  const keys = new Set([...Object.keys(ra), ...Object.keys(rb)]);
  for (const k of keys) {
    if (!deepEqual(ra[k], rb[k])) return false;
  }
  return true;
}
