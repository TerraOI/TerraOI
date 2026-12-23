import { ExpertKey, ServiceKey } from "@/contracts/keys";
import { listAuthorizedExperts, type FetchImpl } from "@/platform/agents/list-authorized-experts";
import { ExpertDefinitionStatus } from "@/platform/agents/registry";

import type { ExpertCatalog, ExpertGrant } from "./deps";

/**
 * The registry-backed `ExpertCatalog` (T-117 PR-3a): which experts this employee may use, read from
 * `list_authorized_experts_v1` with the employee's own token.
 *
 * - **Only `published` releases are grants** (#297 D-5). The RPC returns the tenant's pinned version
 *   and its status, so a pin on a withdrawn version is no grant, and no other version is looked for.
 * - **An unreadable list is never an empty one.** A refused scope (a member who is no longer active)
 *   is a real answer, zero grants. A failed, unconfigured or malformed read throws
 *   `ExpertCatalogUnavailable`, so that an outage is not reported as "not available to you".
 * - **Nothing is cached.** Chat reads twice per turn so that a grant removed in between is noticed.
 *
 * A grant is not yet permission: `resolveExpertAccess` still checks the grant's service against
 * `context.permittedServiceKeys` (FAQ-0022). A caller that only lists grants, such as the `/chat`
 * picker (PR-8), must make the same check.
 */

export type ExpertCatalogFailure = "backend_failure" | "not_configured";

/** The grants could not be read. The message is fixed: it names no RPC, SQLSTATE, tenant or expert. */
export class ExpertCatalogUnavailable extends Error {
  readonly kind: ExpertCatalogFailure;
  constructor(kind: ExpertCatalogFailure) {
    super("the expert catalog could not be read");
    this.name = "ExpertCatalogUnavailable";
    this.kind = kind;
  }
}

export interface ChatExpertCatalogConfig {
  postgrestBaseUrl: string | undefined;
  /** Sent as `apikey` beside the employee's token (FAQ-0027). Never a privileged key. */
  publishableKey: string | undefined;
  fetchImpl?: FetchImpl;
}

/** Bound to one caller's token, like `createChatStore`; build one per request. */
export function createChatExpertCatalog(
  credentials: { accessToken: string | null },
  config: ChatExpertCatalogConfig,
): ExpertCatalog {
  return {
    async grants(context) {
      if (credentials.accessToken === null) throw new ExpertCatalogUnavailable("not_configured");
      const listed = await listAuthorizedExperts(context, credentials.accessToken, config);
      if (!listed.ok) {
        if (listed.reason === "tenancy") return [];
        throw new ExpertCatalogUnavailable(listed.reason);
      }

      const grants: ExpertGrant[] = [];
      for (const row of listed.experts) {
        const expertKey = ExpertKey.safeParse(row.expertKey);
        const serviceKey = ServiceKey.safeParse(row.serviceKey);
        if (!expertKey.success || !serviceKey.success || !ExpertDefinitionStatus.safeParse(row.status).success) {
          throw new ExpertCatalogUnavailable("backend_failure");
        }
        if (row.status !== "published") continue;
        // The registry entitles a tenant, not a project, so a grant narrows to no project.
        grants.push({ expertKey: expertKey.data, expertVersion: row.expertVersion, serviceKey: serviceKey.data, projectIds: [] });
      }
      return grants;
    },
  };
}
