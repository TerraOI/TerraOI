import { z } from "zod";

import { EvalCase, EvalChunkEvidence } from "@/contracts/eval-case";
import type { TenantContext } from "@/contracts/tenant-context";

import {
  SAFE_TENANT_RPC_MESSAGE,
  withTenantRpc,
  type FetchImpl,
  type TenantRpcFailure,
} from "@/platform/tenancy/tenant-rpc";

export type { FetchImpl };

export interface ExportApprovedEvalCasesDeps {
  postgrestBaseUrl?: string;
  /**
   * The project's publishable key, sent as `apikey` (#366 ruling, FAQ-0027). Never a secret or
   * privileged key.
   */
  publishableKey: string | undefined;
  fetchImpl?: FetchImpl;
}

/**
 * One approved non-pilot row from `export_approved_eval_cases_v1` (#82 / #102).
 * Column fields are authoritative; `payload` holds the remaining EvalCase body keys.
 */
export interface ExportedEvalCase {
  id: string;
  caseKey: string;
  expertKey: string;
  origin: string;
  question: string;
  dataClass: string;
  approvedBy: string;
  approvedAt: string;
  payload: Readonly<Record<string, unknown>>;
}

export type ExportApprovedEvalCasesOutcome =
  | { ok: true; cases: ReadonlyArray<ExportedEvalCase> }
  | { ok: false; reason: TenantRpcFailure["kind"]; employeeMessage: string };

/**
 * Scoped export via `export_approved_eval_cases_v1`. Tenant comes only from `TenantContext`
 * through `withTenantRpc`. SQL already omits `origin = 'pilot'`; the in-memory mapper still refuses
 * pilot if a row ever appears (#102).
 */
export async function exportApprovedEvalCases(
  context: TenantContext,
  accessToken: string,
  deps: ExportApprovedEvalCasesDeps,
): Promise<ExportApprovedEvalCasesOutcome> {
  const outcome = await withTenantRpc(
    context,
    "export_approved_eval_cases_v1",
    {},
    accessToken,
    {
      postgrestBaseUrl: deps.postgrestBaseUrl,
      publishableKey: deps.publishableKey,
      fetchImpl: deps.fetchImpl,
    },
  );

  if (!outcome.ok) {
    return {
      ok: false,
      reason: outcome.kind,
      employeeMessage: SAFE_TENANT_RPC_MESSAGE[outcome.kind],
    };
  }

  const cases = parseExportedCases(outcome.data);
  if (cases === undefined) {
    return {
      ok: false,
      reason: "backend_failure",
      employeeMessage: SAFE_TENANT_RPC_MESSAGE.backend_failure,
    };
  }

  return { ok: true, cases };
}

/**
 * Pure in-memory map from an exported row to EvalCase-shaped JSON (no filesystem I/O).
 * Column fields overlay `payload`. Refuses `origin === "pilot"` even if SQL returned one (#102).
 * Evidence keeps only the contract's four keys, so a quote stored with it never comes through
 * (ADR-0018 §5). The result is not checked against the contract; `exportedCasesToEvalCases` does that.
 */
export function exportedCaseToEvalCaseJson(
  row: ExportedEvalCase,
): Record<string, unknown> | undefined {
  if (row.origin === "pilot") return undefined;
  return {
    ...row.payload,
    ...("expectedEvidence" in row.payload ? { expectedEvidence: locatorsOnly(row.payload.expectedEvidence) } : {}),
    caseId: row.caseKey,
    expertKey: row.expertKey,
    origin: row.origin,
    question: row.question,
    dataClass: row.dataClass,
    status: "approved",
    approvedBy: row.approvedBy,
    approvedAt: row.approvedAt,
  };
}

/** Anything that is not a list of objects is left for the contract to refuse. */
function locatorsOnly(evidence: unknown): unknown {
  if (!Array.isArray(evidence)) return evidence;
  return evidence.map((entry: unknown) =>
    typeof entry === "object" && entry !== null && !Array.isArray(entry)
      ? Object.fromEntries(Object.entries(entry).filter(([key]) => Object.hasOwn(EvalChunkEvidence.shape, key)))
      : entry,
  );
}

/** A row that is not a valid case: which one, and which fields. Never their content. */
export interface RefusedExport {
  caseKey: string;
  expertKey: string;
  fields: ReadonlyArray<string>;
}

/**
 * Every exported row as the case file it would be, or the reason it is not one. A row the contract refuses
 * is reported, never written and never dropped silently (ADR-0018 §5).
 */
export function exportedCasesToEvalCases(rows: ReadonlyArray<ExportedEvalCase>): {
  cases: EvalCase[];
  refused: RefusedExport[];
} {
  const cases: EvalCase[] = [];
  const refused: RefusedExport[] = [];
  for (const row of rows) {
    const { caseKey, expertKey } = row;
    const json = exportedCaseToEvalCaseJson(row);
    if (json === undefined) {
      refused.push({ caseKey, expertKey, fields: ["origin"] });
      continue;
    }
    const parsed = EvalCase.safeParse(json);
    if (parsed.success) {
      cases.push(parsed.data);
      continue;
    }
    // An unknown key is a drafter's own text, so it is counted as the field that holds it.
    const fields = parsed.error.issues.map((issue) => (issue.path.length > 0 ? String(issue.path[0]) : "unknown field"));
    refused.push({ caseKey, expertKey, fields: [...new Set(fields)].sort() });
  }
  return { cases, refused };
}

function parseExportedCases(data: unknown): ExportedEvalCase[] | undefined {
  if (!Array.isArray(data)) return undefined;
  const cases: ExportedEvalCase[] = [];
  for (const item of data) {
    const row = parseExportedCase(item);
    if (row === undefined) return undefined;
    cases.push(row);
  }
  return cases;
}

/** What a timestamptz looks like in PostgREST JSON: ISO 8601 with an offset, up to microseconds. */
const PostgrestTimestamp = z.iso.datetime({ offset: true });

/**
 * The same instant in the `Z` form `EvalCase.approvedAt` requires, or undefined when it is no valid
 * date. Microseconds are cut to milliseconds, the precision the committed-case cross-check compares at.
 */
function toUtcIso(value: unknown): string | undefined {
  const parsed = PostgrestTimestamp.safeParse(value);
  return parsed.success ? new Date(parsed.data).toISOString() : undefined;
}

function parseExportedCase(item: unknown): ExportedEvalCase | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const raw = item as Record<string, unknown>;
  const id = raw.id;
  const caseKey = raw.case_key;
  const expertKey = raw.expert_key;
  const origin = raw.origin;
  const question = raw.question;
  const dataClass = raw.data_class;
  const approvedBy = raw.approved_by;
  const approvedAt = toUtcIso(raw.approved_at);
  const payload = raw.payload;

  if (typeof id !== "string" || id.length === 0) return undefined;
  if (typeof caseKey !== "string" || caseKey.length === 0) return undefined;
  if (typeof expertKey !== "string" || expertKey.length === 0) return undefined;
  if (typeof origin !== "string" || origin.length === 0) return undefined;
  if (typeof question !== "string" || question.length === 0) return undefined;
  if (typeof dataClass !== "string" || dataClass.length === 0) return undefined;
  if (typeof approvedBy !== "string" || approvedBy.length === 0) return undefined;
  if (approvedAt === undefined) return undefined;
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return undefined;

  return {
    id,
    caseKey,
    expertKey,
    origin,
    question,
    dataClass,
    approvedBy,
    approvedAt,
    payload: payload as Record<string, unknown>,
  };
}
