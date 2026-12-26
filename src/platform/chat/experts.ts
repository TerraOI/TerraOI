import type { ExpertDefinition as ExpertDefinitionValue } from "@/contracts/expert-definition";
import type { ExpertComposePolicy } from "@/platform/agents/compose";
import type { LoadExpertRelease, LoadExpertReleaseOutcome } from "@/platform/agents/expert-release-db";
import type { TenantContext } from "@/contracts/tenant-context";
import type { ServiceKey } from "@/contracts/keys";

import type { ChatRefusalKey, ExpertCatalog, ExpertGrant, RefusalNotice } from "./deps";
import { ExpertCatalogUnavailable } from "./expert-catalog";

/**
 * Which expert a chat request may use, and the policy a run is executed under.
 *
 * **Where the definition comes from.** An expert is a governed, versioned release (plan §5.2, F36).
 * Chat reads who may use which expert from `list_authorized_experts_v1` with the employee's own token
 * (`expert-catalog.ts`, T-117 PR-3a), and the definition and prompt of the granted release from
 * `gateway_config.load_expert_release_v1` through `src/platform/agents/expert-release-db.ts` and
 * `resolveAuthorizedExpert` (T-117 PR-3c, #297 D-3, FAQ-0021). There is no in-code definition: the
 * provisional one lives in `chat-fixtures.ts`, for tests only.
 *
 * **The privileged read comes last** (FAQ-0021 caller rules). CONFIG_DB is opened only after the
 * grant read and the `permittedServiceKeys` check both pass. The organisation it is asked for is
 * `context.organisationId`, and the key and version are the grant row's. Zero rows (not published,
 * withdrawn, switched off, another tenant) is the same refusal as no grant. A missing binding or a
 * failed read is `ExpertCatalogUnavailable`, a 503 before the stream opens, never a fallback. The
 * prompt body, model chains and collection ids stay inside the run: no refusal, frame, log or error
 * carries them.
 *
 * Three rules this module enforces, all of them from the non-negotiables rather than preference:
 *
 * - **The service grant comes from the context.** `context.permittedServiceKeys` is computed
 *   server-side by `resolveTenantContext`: from `current_access_v1`'s enabled `tenant_services` keys
 *   when the store binds `currentAccess` (T-102 D-4, FAQ-0022; `resolve-tenant-context.ts:37-62`,
 *   141-142), otherwise from the membership's fail-closed empty list (`resolve-tenant-context.ts:24-35`).
 *   The chat request path binds it (T-117 PR-3a). Either way an expert whose service is not in that
 *   list is refused before a question is stored, and a request cannot widen it.
 * - **A posted `projectId` is a filter, never a grant** (issue #16 N5): it must be a project the
 *   context already permits, and an expert whose grant narrows to other projects is refused.
 * - **A refusal says nothing about what exists.** The reason is one of two closed keys and the message
 *   is a fixed sentence, because the release is not read for a caller who is refused — never "that
 *   expert exists but you may not use it", which is a probe (plan §8.2, #13(2)).
 */

/** A published release as the PR-3b reader returns it: the definition, its service and its prompt. */
export type LoadedExpertRelease = Extract<LoadExpertReleaseOutcome, { ok: true }>;

/** The release's own prompt body (plan §6.1). It goes to the compose prompt and nowhere else. */
export function instructionFor(release: LoadedExpertRelease): string {
  return release.promptBody;
}

/** The slice `composeAnswer` reads (compose.ts:53-63); restated here by projection, never by cast. */
export function composePolicy(expert: ExpertDefinitionValue): ExpertComposePolicy {
  return {
    key: expert.key,
    version: expert.version,
    riskClass: expert.riskClass,
    modelChains: { compose: expert.modelChains.compose, verify: expert.modelChains.verify },
    minVerifierTier: expert.minVerifierTier,
    limits: {
      evidenceChunks: expert.limits.evidenceChunks,
      maxOutputTokens: expert.limits.maxOutputTokens,
      stageDeadlineMs: expert.limits.stageDeadlineMs,
    },
    refusalTemplates: expert.refusalTemplates,
    evaluationSetVersion: expert.evaluationSetVersion,
  };
}

/**
 * The published release behind one grant, or `null` when the registry serves none for it. The grant
 * is the caller's own row from the catalog, which lists only `published` pins (#297 D-5); the SQL
 * function checks publication, the tenant's entitlement and the expert switch again (FAQ-0021).
 */
export async function findExpert(
  context: TenantContext,
  grant: ExpertGrant,
  loadRelease: LoadExpertRelease | null,
): Promise<LoadedExpertRelease | null> {
  if (loadRelease === null) throw new ExpertCatalogUnavailable("not_configured");
  let outcome: LoadExpertReleaseOutcome;
  try {
    outcome = await loadRelease(context, {
      expertKey: grant.expertKey,
      expertVersion: grant.expertVersion,
      serviceKey: grant.serviceKey,
      status: "published",
    });
  } catch {
    // The reader's errors are fixed strings already; nothing from them is carried on.
    throw new ExpertCatalogUnavailable("backend_failure");
  }
  if (!outcome.ok) return null;
  // The pinned version is the only one served: a release for another key, version or service is a
  // broken read, not an answer (never a newer version for a pin on an older one).
  const { definition } = outcome.expert;
  if (
    outcome.expert.status !== "published" ||
    definition.key !== grant.expertKey ||
    definition.version !== grant.expertVersion ||
    outcome.expert.serviceKey !== grant.serviceKey
  ) {
    throw new ExpertCatalogUnavailable("backend_failure");
  }
  return outcome;
}

export type ExpertAccess =
  | {
      ok: true;
      expert: ExpertDefinitionValue;
      /** The release's prompt body. Never put it in a frame, a log or an error (FAQ-0021). */
      instruction: string;
      serviceKey: ServiceKey;
      projectId: string | null;
    }
  | { ok: false; key: Extract<ChatRefusalKey, "expert_not_permitted" | "out_of_scope">; notice: RefusalNotice };

export interface ExpertAccessInput {
  context: TenantContext;
  expertKey: string;
  /** The project the employee narrowed to, if any — a filter, checked against the context. */
  projectId: string | null | undefined;
  catalog: ExpertCatalog;
  /** The CONFIG_DB release reader, or `null` when CONFIG_DB is unbound (the turn is unavailable). */
  loadRelease: LoadExpertRelease | null;
}

const NOT_PERMITTED: Extract<ExpertAccess, { ok: false }> = {
  ok: false,
  key: "expert_not_permitted",
  notice: { key: "expert_not_permitted", message: "That assistant is not available to you." },
};

export const OUT_OF_SCOPE: Extract<ExpertAccess, { ok: false }> = {
  ok: false,
  key: "out_of_scope",
  notice: { key: "out_of_scope", message: "That question is outside what this assistant covers for you." },
};

/**
 * The pre-flight permission read. It refuses **before** anything is stored or dialled, so an
 * unpermitted expert costs no run row and no model call (plan §9.4 F08). It is defense in depth, not
 * the decision: the database re-checks the `chat.ask` area, ownership and the project audience on
 * every write (`chat_actor_may_ask`, `chat_conversation_owned`), and a caller that skipped this
 * function still gets a 42501 from Postgres.
 */
export async function resolveExpertAccess(input: ExpertAccessInput): Promise<ExpertAccess> {
  const grants = await input.catalog.grants(input.context);
  const grant = grants.find((row) => row.expertKey === input.expertKey);

  // One answer for "no such expert" and "not yours to use" (#13(2)): the difference would tell an
  // attacker which expert keys this deployment has.
  if (grant === undefined) return NOT_PERMITTED;

  // The service that licenses the expert has to be one the context permits (FAQ-0022). An empty list
  // means no expert may run — which is the direction the plan wants, not a bug to widen.
  const permitted: readonly string[] = input.context.permittedServiceKeys;
  if (!permitted.includes(grant.serviceKey)) return OUT_OF_SCOPE;

  if (input.projectId !== undefined && input.projectId !== null) {
    if (!input.context.permittedProjectIds.includes(input.projectId)) return OUT_OF_SCOPE;
    if (grant.projectIds.length > 0 && !grant.projectIds.includes(input.projectId)) return OUT_OF_SCOPE;
  }

  // Only now the privileged read, for a caller every check above has passed.
  const release = await findExpert(input.context, grant, input.loadRelease);
  if (release === null) return NOT_PERMITTED;

  return {
    ok: true,
    expert: release.expert.definition,
    instruction: instructionFor(release),
    serviceKey: grant.serviceKey,
    projectId: input.projectId ?? null,
  };
}
