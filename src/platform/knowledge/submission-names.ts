import { z } from "zod";

import type { TenantContext } from "@/contracts/tenant-context";
import { withTenantRpc } from "@/platform/tenancy/tenant-rpc";

import { SubmissionListScope } from "./submission-list";
import {
  mapTenantRpcFailure,
  SAFE_SUBMISSION_RPC_MESSAGE,
  type SubmissionRpcDeps,
  type SubmissionRpcFailure,
} from "./submission-rpc";

/**
 * Typed client for `knowledge_submission_names_v1` (#824, ADR-0021). The server decides which names;
 * this file only checks the shape. An unreadable cited source carries no title.
 * `p_organisation_id` comes only from `TenantContext`.
 */

const MAX_ROWS = 100;

const SourceKind = z.enum(["upload", "note", "form_submission", "connector"]);
export type CitedSourceKind = z.infer<typeof SourceKind>;

const CitedSource = z.discriminatedUnion("readable", [
  z.strictObject({
    source_version_id: z.uuid(),
    readable: z.literal(true),
    source_title: z.string().min(1).max(200).nullable(),
    source_kind: SourceKind,
    version_number: z.number().int().positive(),
  }),
  z.strictObject({
    source_version_id: z.uuid(),
    readable: z.literal(false),
    source_title: z.null(),
    source_kind: z.null(),
    version_number: z.null(),
  }),
]);

const Row = z
  .strictObject({
    submission_id: z.uuid(),
    author_name: z.string().min(1).max(120).nullable(),
    project_name: z.string().min(1).max(200).nullable(),
    cited_sources: z.array(CitedSource),
  })
  .refine(
    (row) => new Set(row.cited_sources.map((c) => c.source_version_id)).size === row.cited_sources.length,
  );
type Row = z.infer<typeof Row>;

const Rows = z
  .array(Row)
  .max(MAX_ROWS)
  .refine((rows) => new Set(rows.map((r) => r.submission_id)).size === rows.length);

export type CitedSourceName =
  | {
      sourceVersionId: string;
      readable: true;
      /** Null when the readable source has no stored title. */
      sourceTitle: string | null;
      sourceKind: CitedSourceKind;
      versionNumber: number;
    }
  | {
      sourceVersionId: string;
      readable: false;
      sourceTitle: null;
      sourceKind: null;
      versionNumber: null;
    };

export interface KnowledgeSubmissionNames {
  submissionId: string;
  /** Set in the `review` scope only, and only when the author has a display name the caller may see. */
  authorName: string | null;
  /** `null` = tenant-wide, or a project the caller may not read. */
  projectName: string | null;
  citedSources: CitedSourceName[];
}

export type SubmissionNamesOutcome =
  | { ok: true; names: KnowledgeSubmissionNames[] }
  | SubmissionRpcFailure;

export interface ListSubmissionNamesInput {
  context: TenantContext;
  accessToken: string;
  scope: SubmissionListScope;
}

function citedName(cited: Row["cited_sources"][number]): CitedSourceName {
  switch (cited.readable) {
    case true:
      return {
        sourceVersionId: cited.source_version_id,
        readable: true,
        sourceTitle: cited.source_title,
        sourceKind: cited.source_kind,
        versionNumber: cited.version_number,
      };
    case false:
      return {
        sourceVersionId: cited.source_version_id,
        readable: false,
        sourceTitle: null,
        sourceKind: null,
        versionNumber: null,
      };
    default: {
      const unreachable: never = cited;
      return unreachable;
    }
  }
}

/** Fails closed: one malformed row fails the whole read. */
export async function listKnowledgeSubmissionNames(
  input: ListSubmissionNamesInput,
  deps: SubmissionRpcDeps,
): Promise<SubmissionNamesOutcome> {
  const scope = SubmissionListScope.safeParse(input.scope);
  if (!scope.success) {
    return { ok: false, kind: "validation", message: SAFE_SUBMISSION_RPC_MESSAGE.validation };
  }
  const outcome = await withTenantRpc(
    input.context,
    "knowledge_submission_names_v1",
    { p_scope: scope.data },
    input.accessToken,
    deps.fetchImpl === undefined
      ? { postgrestBaseUrl: deps.postgrestBaseUrl, publishableKey: deps.publishableKey }
      : { postgrestBaseUrl: deps.postgrestBaseUrl, publishableKey: deps.publishableKey, fetchImpl: deps.fetchImpl },
  );
  if (!outcome.ok) {
    if (outcome.kind === "backend_failure") {
      return { ok: false, kind: "backend_failure", message: SAFE_SUBMISSION_RPC_MESSAGE.backend_failure };
    }
    return mapTenantRpcFailure(outcome);
  }

  const parsed = Rows.safeParse(outcome.data);
  if (
    !parsed.success ||
    (scope.data === "own" && parsed.data.some((r) => r.author_name !== null))
  ) {
    return { ok: false, kind: "backend_failure", message: SAFE_SUBMISSION_RPC_MESSAGE.backend_failure };
  }
  return {
    ok: true,
    names: parsed.data.map((r) => ({
      submissionId: r.submission_id,
      authorName: r.author_name,
      projectName: r.project_name,
      citedSources: r.cited_sources.map(citedName),
    })),
  };
}
