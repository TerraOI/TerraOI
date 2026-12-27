import { z } from "zod";

import type { FormTemplate } from "@/contracts/form-template";
import { VersionTag } from "@/contracts/keys";
import type { TenantContext } from "@/contracts/tenant-context";
import {
  withTenantRpc,
  type BackendFailureReason,
  type FetchImpl,
  type TenantRpcFailure,
} from "@/platform/tenancy/tenant-rpc";

import { mapFormTemplateRow, validateFormValues } from "./template-schema";

/**
 * Typed client for the T-301 scoped RPCs (`list_form_templates_v1`, `get_form_template_v1`,
 * `save_form_draft_v1`, `update_form_draft_v1`, `submit_form_v2`, and the #220 N1/N2 reads
 * `list_form_drafts_v2` and `get_form_submission_values_v1`).
 *
 * Every call goes through `withTenantRpc` (FAQ-0011, plan §4.3): `p_organisation_id` comes only
 * from `TenantContext`, never from client arguments, and the bearer token is the signed-in user's
 * own Supabase access token (ADR-0003 §7). PostgREST error bodies never reach employee responses.
 */

export interface FormsRpcDeps {
  postgrestBaseUrl?: string;
  /**
   * The project's publishable key, sent as `apikey` by `withTenantRpc` (#366 ruling, FAQ-0027).
   * Never a secret or privileged key.
   */
  publishableKey: string | undefined;
  fetchImpl?: FetchImpl;
}

export interface ListFormTemplatesInput {
  context: TenantContext;
  accessToken: string;
}

export interface GetFormTemplateInput {
  context: TenantContext;
  accessToken: string;
  templateId: string;
}

/** A stored draft as the author had it open (#677). SQL refuses any other revision. */
export interface DraftRef {
  submissionId: string;
  revision: number;
}

export interface SaveFormDraftInput {
  context: TenantContext;
  accessToken: string;
  template: FormTemplate;
  templateVersion: string;
  values: Record<string, unknown>;
  /** Save over this draft. Omit to store a new one. */
  draft?: DraftRef;
  /** For a new draft only: a stored draft keeps its own link. */
  supersedesSubmissionId?: string;
}

export interface SubmitFormInput {
  context: TenantContext;
  accessToken: string;
  draft: DraftRef;
}

export interface ListFormDraftsInput {
  context: TenantContext;
  accessToken: string;
  /** Omit to list the caller's drafts on every template (`p_template_id` null). */
  templateId?: string;
}

export interface GetSubmittedValuesInput {
  context: TenantContext;
  accessToken: string;
  submissionId: string;
}

/** One of the caller's own drafts, from `list_form_drafts_v2` (#220 N1). */
export interface FormDraft {
  id: string;
  templateId: string;
  templateVersion: string;
  revision: number;
  values: Record<string, unknown>;
  supersedesSubmissionId: string | null;
  updatedAt: string;
}

/** A readable submitted row's pinned template and values, from `get_form_submission_values_v1` (#220 N2). */
export interface SubmittedFormValues {
  id: string;
  templateId: string;
  templateVersion: string;
  values: Record<string, unknown>;
}

export type FormsRpcFailureKind =
  | "validation"
  | "version_closed"
  | "draft_changed"
  | "tenancy"
  | "rejected"
  | "backend_failure"
  | "not_configured";

export interface FormsRpcFailure {
  ok: false;
  kind: FormsRpcFailureKind;
  message: string;
  fieldErrors?: Record<string, string>;
  /** Set when the submit failed after its draft was saved. */
  draft?: DraftRef;
}

export type FormsRpcOutcome = { ok: true; submissionId: string } | FormsRpcFailure;
export type SaveDraftOutcome = ({ ok: true } & DraftRef) | FormsRpcFailure;
export type ListFormTemplatesOutcome = { ok: true; templates: FormTemplate[] } | FormsRpcFailure;
export type GetFormTemplateOutcome = { ok: true; template: FormTemplate | null } | FormsRpcFailure;
export type ListFormDraftsOutcome = { ok: true; drafts: FormDraft[] } | FormsRpcFailure;
export type GetSubmittedValuesOutcome = { ok: true; submission: SubmittedFormValues | null } | FormsRpcFailure;

export interface FormsRpcClient {
  listTemplates(input: ListFormTemplatesInput): Promise<ListFormTemplatesOutcome>;
  getTemplate(input: GetFormTemplateInput): Promise<GetFormTemplateOutcome>;
  saveDraft(input: SaveFormDraftInput): Promise<SaveDraftOutcome>;
  submitDraft(input: SubmitFormInput): Promise<FormsRpcOutcome>;
  saveAndSubmit(input: SaveFormDraftInput): Promise<FormsRpcOutcome>;
  listDrafts(input: ListFormDraftsInput): Promise<ListFormDraftsOutcome>;
  getSubmittedValues(input: GetSubmittedValuesInput): Promise<GetSubmittedValuesOutcome>;
}

/** Fixed employee-safe messages: name no tenant, SQLSTATE, table, host or untrusted value. */
export const SAFE_FORMS_RPC_MESSAGE: Record<FormsRpcFailureKind, string> = {
  validation: "Check the highlighted fields and try again.",
  version_closed: "This template version is no longer open for submissions.",
  draft_changed: "This draft was changed somewhere else. Open it again to see the latest version.",
  tenancy: "You do not have permission to perform this action in this workspace.",
  rejected: "The submission could not be accepted. It may already have been submitted or the template version may have closed.",
  backend_failure: "The service is temporarily unavailable. Please try again.",
  not_configured: "The service is temporarily unavailable. Please try again.",
};

function mapBackendFailure(reason: BackendFailureReason): FormsRpcFailure {
  switch (reason) {
    case "rejected":
      return { ok: false, kind: "rejected", message: SAFE_FORMS_RPC_MESSAGE.rejected };
    case "transport":
    case "timeout":
    case "server_error":
    case "invalid_response":
      return { ok: false, kind: "backend_failure", message: SAFE_FORMS_RPC_MESSAGE.backend_failure };
    default: {
      const _exhaustive: never = reason;
      void _exhaustive;
      return { ok: false, kind: "backend_failure", message: SAFE_FORMS_RPC_MESSAGE.backend_failure };
    }
  }
}

function mapTenantRpcFailure(failure: TenantRpcFailure): FormsRpcFailure {
  switch (failure.kind) {
    case "tenancy":
      return { ok: false, kind: "tenancy", message: SAFE_FORMS_RPC_MESSAGE.tenancy };
    case "not_configured":
      return { ok: false, kind: "not_configured", message: SAFE_FORMS_RPC_MESSAGE.not_configured };
    case "backend_failure":
      if (failure.detail === "stale_draft") {
        return { ok: false, kind: "draft_changed", message: SAFE_FORMS_RPC_MESSAGE.draft_changed };
      }
      return mapBackendFailure(failure.reason);
    default: {
      const _exhaustive: never = failure;
      void _exhaustive;
      return { ok: false, kind: "backend_failure", message: SAFE_FORMS_RPC_MESSAGE.backend_failure };
    }
  }
}

function parseUuidReturn(data: unknown): FormsRpcOutcome {
  const parsed = z.uuid().safeParse(data);
  if (!parsed.success) {
    return { ok: false, kind: "backend_failure", message: SAFE_FORMS_RPC_MESSAGE.backend_failure };
  }
  return { ok: true, submissionId: parsed.data };
}

const DraftRowSchema = z.object({
  id: z.uuid(),
  template_id: z.uuid(),
  template_version: VersionTag,
  revision: z.int().positive(),
  values_json: z.record(z.string(), z.unknown()),
  supersedes_submission_id: z.uuid().nullable(),
  updated_at: z.iso.datetime({ offset: true }),
});

const SubmittedValuesRowSchema = z.object({
  id: z.uuid(),
  template_id: z.uuid(),
  template_version: VersionTag,
  values_json: z.record(z.string(), z.unknown()),
});

const BACKEND_FAILURE: FormsRpcFailure = {
  ok: false,
  kind: "backend_failure",
  message: SAFE_FORMS_RPC_MESSAGE.backend_failure,
};

function parseTemplateRows(data: unknown): FormTemplate[] | null {
  if (!Array.isArray(data)) return null;
  try {
    return data.map((row) => mapFormTemplateRow(row));
  } catch {
    return null;
  }
}

/**
 * The list keeps what it can: one template the contract refuses must not hide every other form. Null
 * when nothing in a non-empty list parses, because that is a shape drift, not a workspace with no forms.
 */
function parseTemplateList(data: unknown, host: string): FormTemplate[] | null {
  if (!Array.isArray(data)) return null;
  const templates: FormTemplate[] = [];
  for (const row of data) {
    try {
      templates.push(mapFormTemplateRow(row));
    } catch {
      // The id only, and only when it is one: the row and the parse error can carry template content.
      const known = z.object({ id: z.uuid() }).safeParse(row);
      console.error("form template refused", {
        host,
        step: "list_form_templates",
        ...(known.success ? { templateId: known.data.id } : {}),
      });
    }
  }
  return data.length > 0 && templates.length === 0 ? null : templates;
}

export function createFormsRpcClient(deps: FormsRpcDeps): FormsRpcClient {
  const config = {
    postgrestBaseUrl: deps.postgrestBaseUrl,
    publishableKey: deps.publishableKey,
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  };

  async function listTemplates(input: ListFormTemplatesInput): Promise<ListFormTemplatesOutcome> {
    const outcome = await withTenantRpc(
      input.context,
      "list_form_templates_v1",
      {},
      input.accessToken,
      config,
    );
    if (!outcome.ok) return mapTenantRpcFailure(outcome);

    const templates = parseTemplateList(outcome.data, input.context.host);
    if (templates === null) {
      return { ok: false, kind: "backend_failure", message: SAFE_FORMS_RPC_MESSAGE.backend_failure };
    }
    return { ok: true, templates };
  }

  async function getTemplate(input: GetFormTemplateInput): Promise<GetFormTemplateOutcome> {
    if (!z.uuid().safeParse(input.templateId).success) {
      return { ok: false, kind: "validation", message: "That form is not available." };
    }

    const outcome = await withTenantRpc(
      input.context,
      "get_form_template_v1",
      { p_template_id: input.templateId },
      input.accessToken,
      config,
    );
    if (!outcome.ok) return mapTenantRpcFailure(outcome);

    const templates = parseTemplateRows(outcome.data);
    if (templates === null || templates.length > 1) {
      return { ok: false, kind: "backend_failure", message: SAFE_FORMS_RPC_MESSAGE.backend_failure };
    }
    return { ok: true, template: templates[0] ?? null };
  }

  async function saveDraft(input: SaveFormDraftInput): Promise<SaveDraftOutcome> {
    const validated = validateFormValues(input.template, input.templateVersion, input.values);
    if (!validated.ok) {
      if (validated.code === "version_closed") {
        return { ok: false, kind: "version_closed", message: validated.message };
      }
      return {
        ok: false,
        kind: "validation",
        message: validated.message,
        fieldErrors: validated.fieldErrors,
      };
    }

    if (input.draft !== undefined) {
      if (!z.uuid().safeParse(input.draft.submissionId).success) {
        return { ok: false, kind: "validation", message: "The draft submission identifier is invalid." };
      }
      const updated = await withTenantRpc(
        input.context,
        "update_form_draft_v1",
        { p_submission_id: input.draft.submissionId, p_revision: input.draft.revision, p_values: validated.values },
        input.accessToken,
        config,
      );
      if (!updated.ok) return mapTenantRpcFailure(updated);
      const revision = z.int().positive().safeParse(updated.data);
      if (!revision.success) return BACKEND_FAILURE;
      return { ok: true, submissionId: input.draft.submissionId, revision: revision.data };
    }

    if (
      input.supersedesSubmissionId !== undefined &&
      !z.uuid().safeParse(input.supersedesSubmissionId).success
    ) {
      return { ok: false, kind: "validation", message: "The referenced submission identifier is invalid." };
    }

    const outcome = await withTenantRpc(
      input.context,
      "save_form_draft_v1",
      {
        p_template_id: input.template.id,
        p_template_version: input.templateVersion,
        p_values: validated.values,
        p_supersedes_submission_id: input.supersedesSubmissionId ?? null,
      },
      input.accessToken,
      config,
    );

    if (!outcome.ok) return mapTenantRpcFailure(outcome);
    const created = parseUuidReturn(outcome.data);
    // A new row starts at the column's default, revision 1.
    return created.ok ? { ...created, revision: 1 } : created;
  }

  async function submitDraft(input: SubmitFormInput): Promise<FormsRpcOutcome> {
    if (!z.uuid().safeParse(input.draft.submissionId).success) {
      return { ok: false, kind: "validation", message: "The draft submission identifier is invalid." };
    }

    const outcome = await withTenantRpc(
      input.context,
      "submit_form_v2",
      { p_submission_id: input.draft.submissionId, p_revision: input.draft.revision },
      input.accessToken,
      config,
    );

    if (!outcome.ok) return mapTenantRpcFailure(outcome);
    return parseUuidReturn(outcome.data);
  }

  async function saveAndSubmit(input: SaveFormDraftInput): Promise<FormsRpcOutcome> {
    const saved = await saveDraft(input);
    if (!saved.ok) return saved;
    const draft: DraftRef = { submissionId: saved.submissionId, revision: saved.revision };

    const submitted = await submitDraft({
      context: input.context,
      accessToken: input.accessToken,
      draft,
    });
    return submitted.ok ? submitted : { ...submitted, draft };
  }

  async function listDrafts(input: ListFormDraftsInput): Promise<ListFormDraftsOutcome> {
    if (input.templateId !== undefined && !z.uuid().safeParse(input.templateId).success) {
      return { ok: false, kind: "validation", message: "That form is not available." };
    }

    const outcome = await withTenantRpc(
      input.context,
      "list_form_drafts_v2",
      { p_template_id: input.templateId ?? null },
      input.accessToken,
      config,
    );
    if (!outcome.ok) return mapTenantRpcFailure(outcome);

    const rows = z.array(DraftRowSchema).safeParse(outcome.data);
    if (!rows.success) return BACKEND_FAILURE;
    return {
      ok: true,
      drafts: rows.data.map((row) => ({
        id: row.id,
        templateId: row.template_id,
        templateVersion: row.template_version,
        revision: row.revision,
        values: row.values_json,
        supersedesSubmissionId: row.supersedes_submission_id,
        updatedAt: new Date(row.updated_at).toISOString(),
      })),
    };
  }

  async function getSubmittedValues(input: GetSubmittedValuesInput): Promise<GetSubmittedValuesOutcome> {
    if (!z.uuid().safeParse(input.submissionId).success) {
      return { ok: false, kind: "validation", message: "The referenced submission identifier is invalid." };
    }

    const outcome = await withTenantRpc(
      input.context,
      "get_form_submission_values_v1",
      { p_submission_id: input.submissionId },
      input.accessToken,
      config,
    );
    if (!outcome.ok) return mapTenantRpcFailure(outcome);

    const rows = z.array(SubmittedValuesRowSchema).max(1).safeParse(outcome.data);
    if (!rows.success) return BACKEND_FAILURE;
    const row = rows.data[0];
    return {
      ok: true,
      submission:
        row === undefined
          ? null
          : { id: row.id, templateId: row.template_id, templateVersion: row.template_version, values: row.values_json },
    };
  }

  return { listTemplates, getTemplate, saveDraft, submitDraft, saveAndSubmit, listDrafts, getSubmittedValues };
}
