import { z } from "zod";

import type { FormTemplate } from "@/contracts/form-template";
import { VersionTag } from "@/contracts/keys";
import type { TenantContext } from "@/contracts/tenant-context";
import { issueSessionCsrfToken, STALE_PAGE_MESSAGE, verifySessionCsrfToken } from "@/platform/identity/csrf";
import { readCappedBody } from "@/platform/identity/http-response";
import { readLiveSessionTokens, tenantFailureForTokenRejection, type TokenRefreshProvider } from "@/platform/identity/session";
import type { SessionStore, TokenCipher } from "@/platform/identity/session-store";
import { hasUsableSecret } from "@/platform/identity/signed-token";
import { parseHost, requestHost, type HostAdapterOptions } from "@/platform/tenancy/host";
import {
  resolveTenantContext,
  SAFE_FAILURE_MESSAGE,
  type HostRecord,
  type MembershipRecord,
  type TenantFailureReason,
} from "@/platform/tenancy/resolve-tenant-context";

import type { DraftRef, FormDraft, FormsRpcClient, FormsRpcFailure, FormsRpcFailureKind } from "./forms-rpc";
import {
  extractFormFields,
  MAX_SUBMISSION_JSON_CHARS,
  pickDeclaredFormValues,
  validateFormValues,
  type FormFieldSpec,
  type FormValues,
} from "./template-schema";

/**
 * Request boundary for `/forms`, `/forms/[templateId]` and `POST /forms/submit` (plan §7.6, §4.1).
 *
 * Tenant identity comes strictly from the routed host plus live membership verification via
 * `resolveTenantContext`. Client payloads use strict Zod schemas so any forged `organisationId`,
 * `p_organisation_id` or `userId` is rejected before touching any port.
 */

/**
 * A request body bigger than a form can need, checked before it is parsed. Derived from the limit on the
 * values so every form the platform accepts fits, whatever its script: a UTF-16 unit of the JSON is at most
 * 3 UTF-8 bytes (Chinese and Japanese are), and 1 KiB holds the token, the ids and the keys.
 */
export const MAX_FORM_BODY_BYTES = MAX_SUBMISSION_JSON_CHARS * 3 + 1024;

export interface FormsPorts {
  now(): number;
  signingSecret(): string | null;
  sessionStore(): SessionStore | null;
  tokenCipher(): TokenCipher | null;
  /** #529: refreshes the pair inside the ADR-0003 §5 skew. */
  tokenRefresher(): TokenRefreshProvider;
  findHost(host: string): Promise<HostRecord | null>;
  findMembership(organisationId: string, accessToken: string): Promise<MembershipRecord | null>;
  policyRevision(organisationId: string, accessToken: string): Promise<number>;
  formsRpc: FormsRpcClient;
}

export type FormsListView =
  | { kind: "ready"; host: string; templates: FormTemplate[]; drafts: FormDraft[] }
  | { kind: "redirect"; location: string }
  | { kind: "no_access"; message: string }
  | { kind: "not_found"; message: string }
  | { kind: "unavailable"; message: string };

export type FormDetailView =
  | {
      kind: "ready";
      host: string;
      template: FormTemplate;
      fields: FormFieldSpec[];
      csrfToken: string;
      supersedesSubmissionId?: string;
      /** A reopened draft (#220 N1): saving and submitting use this row at this revision (#677). */
      draft?: DraftRef;
      /** Values to prefill from a reopened draft or the submission being corrected (#220 N1, N2). */
      initialValues?: FormValues;
    }
  | { kind: "redirect"; location: string }
  | { kind: "no_access"; message: string }
  | { kind: "not_found"; message: string }
  | { kind: "unavailable"; message: string };

type AuthenticatedFormsContext =
  | { ok: true; host: string; context: TenantContext; accessToken: string }
  | { ok: false; kind: "redirect" | "no_access" | "not_found" | "unavailable"; message: string };

function mapTenantFailure(reason: TenantFailureReason): AuthenticatedFormsContext {
  switch (reason) {
    case "no_session":
      return { ok: false, kind: "redirect", message: SAFE_FAILURE_MESSAGE[reason] };
    case "not_a_member":
    case "membership_not_active":
    case "tenant_not_live":
      return { ok: false, kind: "no_access", message: SAFE_FAILURE_MESSAGE[reason] };
    case "backend_failure":
      return { ok: false, kind: "unavailable", message: SAFE_FAILURE_MESSAGE[reason] };
    case "missing_host":
    case "malformed_host":
    case "too_many_labels":
    case "preview_alias":
    case "ip_literal":
    case "unknown_host":
    case "reserved_host":
      return { ok: false, kind: "not_found", message: SAFE_FAILURE_MESSAGE[reason] };
    default: {
      const _exhaustive: never = reason;
      void _exhaustive;
      return { ok: false, kind: "not_found", message: SAFE_FAILURE_MESSAGE.unknown_host };
    }
  }
}

async function resolveAuthenticatedContext(input: {
  request: Request;
  hostOptions?: HostAdapterOptions;
  ports: FormsPorts;
}): Promise<AuthenticatedFormsContext> {
  const { ports } = input;
  const parsed = parseHost(requestHost({ url: input.request.url }, input.hostOptions));
  if (!parsed.ok) return mapTenantFailure(parsed.reason);
  if (parsed.class !== "tenant") return mapTenantFailure("reserved_host");

  const sessionStore = ports.sessionStore();
  const tokenCipher = ports.tokenCipher();
  if (sessionStore === null || tokenCipher === null) {
    return { ok: false, kind: "unavailable", message: SAFE_FAILURE_MESSAGE.backend_failure };
  }

  const tokens = await readLiveSessionTokens({
    cookieHeader: input.request.headers.get("cookie"),
    host: parsed.host,
    now: ports.now(),
    store: sessionStore,
    cipher: tokenCipher,
    provider: ports.tokenRefresher(),
  });

  const userId = tokens.ok ? tokens.userId : null;
  const accessToken = tokens.ok ? tokens.tokens.accessToken : null;

  // #641 rule 5: a fault is unavailable. A refusal falls through to the sign-in redirect below.
  if (!tokens.ok && tenantFailureForTokenRejection(tokens.reason) === "backend_failure") {
    return { ok: false, kind: "unavailable", message: SAFE_FAILURE_MESSAGE.backend_failure };
  }

  const resolution = await resolveTenantContext({
    request: { url: input.request.url },
    hostOptions: input.hostOptions,
    userId,
    store: {
      findHost: (host) => ports.findHost(host),
      findMembership: async (organisationId) => {
        if (accessToken === null) return null;
        return ports.findMembership(organisationId, accessToken);
      },
      policyRevision: async (organisationId) => {
        if (accessToken === null) throw new Error("missing access token");
        return ports.policyRevision(organisationId, accessToken);
      },
    },
  });

  if (!resolution.ok) return mapTenantFailure(resolution.reason);
  if (accessToken === null) {
    return { ok: false, kind: "redirect", message: SAFE_FAILURE_MESSAGE.no_session };
  }

  return { ok: true, host: parsed.host, context: resolution.context, accessToken };
}

export async function buildFormsListView(input: {
  request: Request;
  hostOptions?: HostAdapterOptions;
  ports: FormsPorts;
}): Promise<FormsListView> {
  const auth = await resolveAuthenticatedContext(input);
  if (!auth.ok) {
    if (auth.kind === "redirect") return { kind: "redirect", location: "/login" };
    return { kind: auth.kind, message: auth.message };
  }

  const listed = await input.ports.formsRpc.listTemplates({
    context: auth.context,
    accessToken: auth.accessToken,
  });
  if (!listed.ok) return readFailureView(listed);

  const drafts = await input.ports.formsRpc.listDrafts({ context: auth.context, accessToken: auth.accessToken });
  if (!drafts.ok) return readFailureView(drafts);

  // A draft on a template that is no longer listed (retired, or outside the caller's projects) cannot
  // be reopened, so it is not offered.
  const listedIds = new Set(listed.templates.map((t) => t.id));
  return {
    kind: "ready",
    host: auth.host,
    templates: listed.templates,
    drafts: drafts.drafts.filter((d) => listedIds.has(d.templateId)),
  };
}

function readFailureView(failure: FormsRpcFailure): { kind: "no_access" | "unavailable"; message: string } {
  return { kind: failure.kind === "tenancy" ? "no_access" : "unavailable", message: failure.message };
}

export async function buildFormDetailView(input: {
  request: Request;
  templateId: string;
  supersedesSubmissionId?: string;
  draftSubmissionId?: string;
  hostOptions?: HostAdapterOptions;
  ports: FormsPorts;
}): Promise<FormDetailView> {
  const auth = await resolveAuthenticatedContext(input);
  if (!auth.ok) {
    if (auth.kind === "redirect") return { kind: "redirect", location: "/login" };
    return { kind: auth.kind, message: auth.message };
  }

  if (!z.uuid().safeParse(input.templateId).success) {
    return { kind: "not_found", message: "That form is not available." };
  }

  const secret = input.ports.signingSecret();
  if (!hasUsableSecret(secret)) {
    return { kind: "unavailable", message: SAFE_FAILURE_MESSAGE.backend_failure };
  }

  const loaded = await input.ports.formsRpc.getTemplate({
    context: auth.context,
    accessToken: auth.accessToken,
    templateId: input.templateId,
  });
  if (!loaded.ok) {
    if (loaded.kind === "tenancy") {
      return { kind: "no_access", message: loaded.message };
    }
    if (loaded.kind === "validation") {
      return { kind: "not_found", message: "That form is not available." };
    }
    return { kind: "unavailable", message: loaded.message };
  }
  const template = loaded.template;
  if (template === null) {
    return { kind: "not_found", message: "That form is not available." };
  }
  if (template.status !== "published") {
    return {
      kind: "not_found",
      message: `Template version ${template.version} is no longer open for submissions.`,
    };
  }

  let fields: FormFieldSpec[];
  try {
    fields = extractFormFields(template);
  } catch {
    return { kind: "unavailable", message: SAFE_FAILURE_MESSAGE.backend_failure };
  }

  const csrfToken = await issueSessionCsrfToken({
    host: auth.host,
    secret,
    now: input.ports.now(),
    cookieHeader: input.request.headers.get("cookie"),
  });
  if (csrfToken === null) return { kind: "redirect", location: "/login" };
  const ready = { kind: "ready" as const, host: auth.host, template, fields, csrfToken };
  const rpcInput = { context: auth.context, accessToken: auth.accessToken };

  // #220 N1: reopen one of the caller's own drafts on this exact template version. The id must be in
  // the caller's own list (list_form_drafts_v1, author-only under RLS), so a colleague's or another
  // tenant's id gets the same answer as an unknown one. The draft's own correction link wins.
  const draftId = wellFormedUuid(input.draftSubmissionId);
  if (draftId !== undefined) {
    const drafts = await input.ports.formsRpc.listDrafts({ ...rpcInput, templateId: template.id });
    if (!drafts.ok) return readFailureView(drafts);
    const draft = drafts.drafts.find((d) => d.id === draftId && d.templateVersion === template.version);
    if (draft === undefined) return { kind: "not_found", message: "That draft is not available." };
    return {
      ...ready,
      draft: { submissionId: draft.id, revision: draft.revision },
      initialValues: pickDeclaredFormValues(fields, draft.values),
      ...(draft.supersedesSubmissionId === null ? {} : { supersedesSubmissionId: draft.supersedesSubmissionId }),
    };
  }

  // #220 N2: a correction starts from the values of the submission it supersedes, read under the
  // submitted-row RLS. Unknown, foreign, out-of-audience and other-template ids share one refusal.
  const supersedes = wellFormedUuid(input.supersedesSubmissionId);
  if (supersedes === undefined) return ready;
  const prior = await input.ports.formsRpc.getSubmittedValues({ ...rpcInput, submissionId: supersedes });
  if (!prior.ok) return readFailureView(prior);
  if (prior.submission === null || prior.submission.templateId !== template.id) {
    return { kind: "not_found", message: "That submission cannot be corrected here." };
  }
  return {
    ...ready,
    supersedesSubmissionId: supersedes,
    initialValues: pickDeclaredFormValues(fields, prior.submission.values),
  };
}

function wellFormedUuid(value: string | undefined): string | undefined {
  return value !== undefined && z.uuid().safeParse(value).success ? value : undefined;
}

const FormActionBodySchema = z.strictObject({
  action: z.enum(["draft", "submit"]),
  csrfToken: z.string().min(1).max(512),
  templateId: z.uuid(),
  templateVersion: VersionTag,
  values: z.record(z.string(), z.unknown()),
  /** The stored draft that the page has open, at the revision it opened or last saved (#677). */
  draft: z.strictObject({ submissionId: z.uuid(), revision: z.int().positive() }).optional(),
  supersedesSubmissionId: z.uuid().optional(),
});

/**
 * #640: the stored draft holds the same value as the post for every declared field. Form values are
 * flat primitives, so a field-by-field `Object.is` over both key sets is exact: a field only one
 * side holds compares a value with `undefined`. Posted values that fail validation never
 * match: the save-and-submit path then reports the field errors.
 */
function draftMatchesPost(
  template: FormTemplate,
  draft: FormDraft,
  posted: { templateVersion: string; values: Record<string, unknown> },
): boolean {
  const validated = validateFormValues(template, posted.templateVersion, posted.values);
  if (!validated.ok) return false;
  const stored = pickDeclaredFormValues(extractFormFields(template), draft.values);
  const keys = new Set([...Object.keys(validated.values), ...Object.keys(stored)]);
  for (const key of keys) {
    if (!Object.is(validated.values[key], stored[key])) return false;
  }
  return true;
}

function jsonReply(status: number, body: Record<string, unknown>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function originAllowed(request: Request, host: string): boolean {
  const origin = request.headers.get("origin");
  if (origin === null) return false;
  if (origin === `https://${host}`) return true;
  if (process.env.NODE_ENV === "development") {
    try {
      return origin === new URL(request.url).origin;
    } catch {
      return false;
    }
  }
  return false;
}

function statusForRpcFailure(kind: FormsRpcFailureKind): number {
  switch (kind) {
    case "validation":
      return 422;
    case "version_closed":
    case "draft_changed":
    case "rejected":
      return 409;
    case "tenancy":
      return 403;
    case "backend_failure":
    case "not_configured":
      return 503;
    default: {
      const _exhaustive: never = kind;
      void _exhaustive;
      return 503;
    }
  }
}

export async function handleFormAction(input: {
  request: Request;
  hostOptions?: HostAdapterOptions;
  ports: FormsPorts;
}): Promise<Response> {
  const { request, ports } = input;
  if (request.method !== "POST") {
    return jsonReply(405, { ok: false, code: "method_not_allowed", message: "Method not allowed." });
  }

  const auth = await resolveAuthenticatedContext(input);
  if (!auth.ok) {
    const status =
      auth.kind === "redirect"
        ? 401
        : auth.kind === "no_access"
          ? 403
          : auth.kind === "unavailable"
            ? 503
            : 404;
    return jsonReply(status, { ok: false, code: auth.kind, message: auth.message });
  }

  if (!originAllowed(request, auth.host)) {
    return jsonReply(403, { ok: false, code: "origin_mismatch", message: "This request did not come from this workspace." });
  }

  const contentType = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/json") {
    return jsonReply(415, { ok: false, code: "unsupported_media_type", message: "Send a JSON body." });
  }

  const secret = ports.signingSecret();
  if (!hasUsableSecret(secret)) {
    return jsonReply(503, { ok: false, code: "unavailable", message: SAFE_FAILURE_MESSAGE.backend_failure });
  }

  let rawBody: string | null;
  try {
    rawBody = await readCappedBody(request, MAX_FORM_BODY_BYTES);
  } catch {
    return jsonReply(400, { ok: false, code: "invalid_request", message: "The request body did not arrive in full." });
  }
  if (rawBody === null) {
    return jsonReply(413, { ok: false, code: "payload_too_large", message: "The submission is too large." });
  }

  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(rawBody);
  } catch {
    return jsonReply(400, { ok: false, code: "invalid_request", message: "The request body is not valid JSON." });
  }

  const body = FormActionBodySchema.safeParse(parsedJson);
  if (!body.success) {
    return jsonReply(400, { ok: false, code: "invalid_request", message: "The form submission request is invalid." });
  }

  const csrf = await verifySessionCsrfToken({
    token: body.data.csrfToken,
    host: auth.host,
    secret,
    now: ports.now(),
    cookieHeader: request.headers.get("cookie"),
  });
  if (!csrf.ok) {
    return jsonReply(403, { ok: false, code: "csrf_invalid", message: STALE_PAGE_MESSAGE });
  }

  const loaded = await ports.formsRpc.getTemplate({
    context: auth.context,
    accessToken: auth.accessToken,
    templateId: body.data.templateId,
  });
  if (!loaded.ok) {
    return jsonReply(statusForRpcFailure(loaded.kind), {
      ok: false,
      code: loaded.kind,
      message: loaded.message,
    });
  }
  const template = loaded.template;
  if (template === null) {
    return jsonReply(404, { ok: false, code: "not_found", message: "That form is not available." });
  }

  if (template.status !== "published" || template.version !== body.data.templateVersion) {
    return jsonReply(409, {
      ok: false,
      code: "version_closed",
      message: `Template version ${body.data.templateVersion} is no longer open for submissions.`,
    });
  }

  // A named draft must be one of the caller's own on this template, version and correction link, which
  // stay fixed (#677), so the record is never another form answered under this one's name (#640).
  // An id that is not in the list is refused, not saved as a new submission: a captured draft leaves
  // the list, so a retry after a lost response would otherwise capture the same form twice.
  const draft = body.data.draft;
  let stored: FormDraft | undefined;
  if (draft !== undefined) {
    const drafts = await ports.formsRpc.listDrafts({
      context: auth.context,
      accessToken: auth.accessToken,
      templateId: template.id,
    });
    if (!drafts.ok) {
      return jsonReply(statusForRpcFailure(drafts.kind), { ok: false, code: drafts.kind, message: drafts.message });
    }
    stored = drafts.drafts.find(
      (candidate) =>
        candidate.id === draft.submissionId &&
        candidate.templateVersion === body.data.templateVersion &&
        (candidate.supersedesSubmissionId ?? undefined) === body.data.supersedesSubmissionId,
    );
    if (stored === undefined) {
      return jsonReply(409, {
        ok: false,
        code: "draft_unavailable",
        message: "This draft was already submitted or is no longer available. Open the form again to start a new one.",
      });
    }
  }

  const toSave = {
    context: auth.context,
    accessToken: auth.accessToken,
    template,
    templateVersion: body.data.templateVersion,
    values: body.data.values,
    ...(draft === undefined ? {} : { draft }),
    ...(body.data.supersedesSubmissionId === undefined
      ? {}
      : { supersedesSubmissionId: body.data.supersedesSubmissionId }),
  };

  if (body.data.action === "draft") {
    const result = await ports.formsRpc.saveDraft(toSave);
    if (!result.ok) {
      return jsonReply(statusForRpcFailure(result.kind), {
        ok: false,
        code: result.kind,
        message: result.message,
        ...(result.fieldErrors === undefined ? {} : { fieldErrors: result.fieldErrors }),
      });
    }
    return jsonReply(201, {
      ok: true,
      state: "draft",
      submissionId: result.submissionId,
      revision: result.revision,
      templateId: template.id,
      templateVersion: template.version,
    });
  }

  // #640: the record is what was on screen. A draft that already holds the posted values is submitted
  // as it is; otherwise the posted values are saved first, over the named draft or as a new one.
  const result =
    draft !== undefined && stored !== undefined && draftMatchesPost(template, stored, body.data)
      ? await ports.formsRpc.submitDraft({ context: auth.context, accessToken: auth.accessToken, draft })
      : await ports.formsRpc.saveAndSubmit(toSave);

  if (!result.ok) {
    return jsonReply(statusForRpcFailure(result.kind), {
      ok: false,
      code: result.kind,
      message: result.message,
      ...(result.fieldErrors === undefined ? {} : { fieldErrors: result.fieldErrors }),
      ...(result.draft === undefined ? {} : { draft: result.draft }),
    });
  }

  return jsonReply(200, {
    ok: true,
    state: "submitted",
    submissionId: result.submissionId,
    templateId: template.id,
    templateVersion: template.version,
  });
}
