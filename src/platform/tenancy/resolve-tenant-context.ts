import { createTenantContext, type TenantContext } from "@/contracts/tenant-context";

import {
  parseHost,
  requestHost,
  type HostAdapterOptions,
  type HostRejectReason,
  type TrustedRequest,
} from "./host";

/**
 * F01 + F02, second half: host → tenant → membership → one frozen `TenantContext`.
 *
 * The store is a port so this module is testable without a database; the Postgres/Supabase
 * adapter arrives with T-102 (the session packet), and the SQL side of both lookups is already
 * enforced by RLS and `resolve_tenant_host` in
 * `supabase/migrations/20261105060000_tenancy_core.sql`.
 */
export interface HostRecord {
  organisationId: string;
  organisationStatus: "provisioning" | "active" | "suspended" | "archived" | "deleting";
}

export interface MembershipRecord {
  membershipId: string;
  status: "invited" | "active" | "suspended" | "removed";
  roles: string[];
  /**
   * Computed server-side. Used only by a store without `currentAccess`, where empty is the
   * fail-closed value, not a TODO to widen. With `currentAccess` (T-102 D-4, FAQ-0022) the context's
   * lists come from that read instead.
   */
  permittedServiceKeys: string[];
  permittedProjectIds: string[];
}

/**
 * What `current_access_v1` answers (T-102 D-4, FAQ-0022): the organisation's enabled service keys,
 * the caller's memberships in active projects, and the policy revision, all from one statement. The
 * revision is read with the lists so the pre-delivery recheck catches a revocation that lands between
 * this read and delivery.
 */
export interface AccessRecord {
  permittedServiceKeys: string[];
  permittedProjectIds: string[];
  policyRevision: number;
}

export interface TenancyStore {
  findHost(host: string): Promise<HostRecord | null>;
  findMembership(organisationId: string, userId: string): Promise<MembershipRecord | null>;
  policyRevision(organisationId: string): Promise<number>;
  /**
   * The D-4 scoped read. When a store provides it, it is called only after the membership is
   * `active`, its lists become the context's, and its revision is the one stamped; `policyRevision`
   * is not read. A throw or a malformed answer is `backend_failure`, never an empty list.
   *
   * Optional only because the stores built outside this packet's lanes (chat, forms, tenant admin,
   * knowledge) are wired by their owners: a store without it keeps today's fail-closed result, the
   * membership's own lists (empty) and `policyRevision()`. It never widens anything.
   */
  currentAccess?(organisationId: string): Promise<AccessRecord>;
}

export type TenantFailureReason =
  | HostRejectReason
  | "unknown_host"
  | "reserved_host"
  | "tenant_not_live"
  | "no_session"
  | "not_a_member"
  | "membership_not_active"
  | "backend_failure";

export type TenantResolution =
  | { ok: true; context: TenantContext }
  | { ok: false; reason: TenantFailureReason };

/**
 * Employee-visible text. It never names a tenant, a host or a provider, and the reason codes are
 * coarse enough that the page cannot be used to probe which companies exist (plan §4.1 step 3,
 * §8.2 "employee-facing messages must not disclose inaccessible records").
 */
export const SAFE_FAILURE_MESSAGE: Record<TenantFailureReason, string> = {
  missing_host: "This address is not recognized.",
  malformed_host: "This address is not recognized.",
  too_many_labels: "This address is not recognized.",
  preview_alias: "This address is not recognized.",
  ip_literal: "This address is not recognized.",
  unknown_host: "This address is not recognized.",
  reserved_host: "That workspace is not available at this address.",
  tenant_not_live: "This workspace is not available right now.",
  no_session: "Please sign in to continue.",
  not_a_member: "You do not have access to this workspace.",
  membership_not_active: "Your access to this workspace has ended.",
  backend_failure: "The service is temporarily unavailable. Please try again.",
};

export interface ResolveTenantContextInput {
  /**
   * The adapter's request. Only its routed URL is read: there is deliberately no `headers` path
   * into tenancy, so a cross-host replay (F02) has nothing to spoof here.
   */
  request: TrustedRequest;
  /** Development-only, environment-bound host for `next dev` (plan §4.1 step 1). */
  hostOptions?: HostAdapterOptions;
  userId: string | null;
  store: TenancyStore;
}

/**
 * Order is the plan's, not a preference: §4.1 runs the registry lookup (step 2), then the generic
 * failure for reserved/unknown/suspended hosts (step 3), and only then session and membership
 * (step 4). A signed-out visitor on an unregistered address must get the generic unknown-address
 * page, never a sign-in prompt — that prompt would also confirm nothing about the tenant, but the
 * sign-in page needs a host record for branding, so an unknown host has to be caught before it.
 */
export async function resolveTenantContext(
  input: ResolveTenantContextInput,
): Promise<TenantResolution> {
  const parsed = parseHost(requestHost(input.request, input.hostOptions));
  if (!parsed.ok) return { ok: false, reason: parsed.reason };
  if (parsed.class !== "tenant") return { ok: false, reason: "reserved_host" };

  try {
    const hostRecord = await input.store.findHost(parsed.host);
    if (hostRecord === null) return { ok: false, reason: "unknown_host" };
    if (hostRecord.organisationStatus !== "active") return { ok: false, reason: "tenant_not_live" };

    // Tenant state first, session second: `no_session` is only ever shown for a live tenant.
    if (input.userId === null) return { ok: false, reason: "no_session" };

    const membership = await input.store.findMembership(hostRecord.organisationId, input.userId);
    if (membership === null) return { ok: false, reason: "not_a_member" };
    if (membership.status !== "active") return { ok: false, reason: "membership_not_active" };

    // D-4 (FAQ-0022): only now, with an active membership, is the access read made. Its lists and its
    // revision come from one statement; `createTenantContext` parses them, so a malformed answer
    // throws into the catch below rather than becoming an empty list.
    const access: AccessRecord =
      input.store.currentAccess !== undefined
        ? await input.store.currentAccess(hostRecord.organisationId)
        : {
            permittedServiceKeys: membership.permittedServiceKeys,
            permittedProjectIds: membership.permittedProjectIds,
            policyRevision: await input.store.policyRevision(hostRecord.organisationId),
          };
    const context = createTenantContext({
      organisationId: hostRecord.organisationId,
      host: parsed.host,
      userId: input.userId,
      membershipId: membership.membershipId,
      membershipStatus: "active",
      roles: membership.roles,
      permittedServiceKeys: access.permittedServiceKeys,
      permittedProjectIds: access.permittedProjectIds,
      policyRevision: access.policyRevision,
      resolvedAt: new Date().toISOString(),
    });
    return { ok: true, context };
  } catch {
    // A database or adapter failure is not a licence to serve an unscoped page.
    return { ok: false, reason: "backend_failure" };
  }
}
