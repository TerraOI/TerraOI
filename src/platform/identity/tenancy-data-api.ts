import { z } from "zod";

import { ServiceKey } from "@/contracts/keys";
import type { AccessRecord, HostRecord, MembershipRecord } from "@/platform/tenancy/resolve-tenant-context";
import { isPrivilegedKey } from "@/platform/tenancy/publishable-key";
import { TENANT_ARGUMENT } from "@/platform/tenancy/tenant-rpc";

/**
 * Tenancy reads for the sign-in path (#37(b)): anon for host resolution, the **user's own access
 * token** for membership and policy revision. Every one of them is an RPC call — no direct table
 * endpoint anywhere — because AGENTS.md §4.2 and plan §4.3 put tenant access behind scoped RPCs, and
 * a PostgREST table select is not one (#171 review B2).
 *
 * Why these two reads are not `withTenantRpc` calls: that helper takes a `TenantContext`, and the
 * context is the *output* of this path — it needs `membershipId`, `membershipStatus: "active"` and
 * `policyRevision` before one can be built (`src/contracts/tenant-context.ts:13-31`). So the
 * bootstrap calls the same two functions the merged SQL now names, as the same role, and
 * `withTenantRpc` takes over downstream of the context (T-101c, FAQ-0011). The scope rule itself is
 * enforced where it belongs: inside `current_policy_revision_v1`, which opens with
 * `set_tenant_scope`. The membership read sets no scope by design, and that carve-out is recorded in
 * ADR-0003 §3b — `set_tenant_scope` raises 28000 for anyone who is not an active member, and the
 * invited claim in F05 has to see its own `invited` row before it can become one.
 *
 * The third user-token read, `current_access_v1` (T-102 D-4, FAQ-0022), has the policy read's shape:
 * it opens with `set_tenant_scope` and returns the enabled service keys, the caller's active-project
 * memberships and the policy revision from one statement. It runs only after the membership read
 * answered `active`.
 *
 * `entra_allowed_issuers_v1` (T-201, #185, ADR-0003 §3b) is the one user-token read keyed on the routed
 * host. It runs before any membership exists, so it cannot scope, and the database resolves the tenant
 * from the host itself. `entra_sign_in_available_v1` (#557, same section) is its yes/no companion for the
 * login page: asked before sign-in with the publishable key, like the host read.
 *
 * None of these reads carries a user id. The database takes it from `auth.uid()`, so this module cannot be
 * asked for someone else's membership — the direct table read it replaces did take a `user_id`
 * filter from the caller.
 *
 * No privileged key appears here: the anon/publishable key is the same one `identity/adapters.ts`
 * uses against Auth REST, and it is only ever a header, never the bearer.
 */

export type TenancyFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; signal?: AbortSignal },
) => Promise<{ ok: boolean; status: number; text: () => Promise<string> }>;

/**
 * How long one sign-in call to Supabase may take, body included: the same 10 s bound `withTenantRpc`
 * puts on every tenant RPC (`DEFAULT_TIMEOUT_MS` in `src/platform/tenancy/tenant-rpc.ts`, which that
 * module does not export). A stalled backend then ends as the backend failure it is, instead of holding
 * the sign-in request open.
 */
export const SIGNIN_CALL_TIMEOUT_MS = 10_000;

export type TenancyDataApiOptions = {
  supabaseUrl: string;
  anonKey: string;
  fetchImpl?: TenancyFetch;
  /** Overrides `SIGNIN_CALL_TIMEOUT_MS`; only tests shorten it. */
  timeoutMs?: number;
};

export type TenancyDataApi = {
  findHost(host: string): Promise<HostRecord | null>;
  /** The caller's own membership in `organisationId`, or null when they hold none there. */
  findMembership(organisationId: string, accessToken: string): Promise<MembershipRecord | null>;
  policyRevision(organisationId: string, accessToken: string): Promise<number>;
  /**
   * T-102 D-4 (FAQ-0022): enabled service keys, the caller's active-project memberships and the
   * policy revision, from one scoped read. Call it only after `findMembership` answered `active`.
   */
  currentAccess(organisationId: string, accessToken: string): Promise<AccessRecord>;
  /**
   * T-201 (#179 B5, #186 note): `redeem_invitation_v1` as the signed-in user. The database takes the
   * caller from `auth.uid()` and the provider-verified address from `auth.users`, so only the tenant
   * travels. Anything outside the closed answer set is a backend failure.
   */
  redeemInvitation(
    organisationId: string,
    accessToken: string,
    invitationToken: string | null,
  ): Promise<RedeemInvitationAnswer>;
  /** #878: the caller's own display name, or null. */
  ownDisplayName(organisationId: string, accessToken: string): Promise<string | null>;
  /** #878: saves it. The database takes the person from `auth.uid()` and decides what a name may be. */
  saveOwnDisplayName(organisationId: string, accessToken: string, displayName: string): Promise<SaveDisplayNameAnswer>;
  /**
   * T-201 (#185): the Entra tenant ids permitted for the tenant behind the routed `host`. `[]` means
   * none; anything that is not a list of strings is a backend failure, never "none".
   */
  allowedEntraIssuers(host: string, accessToken: string): Promise<string[]>;
  /**
   * T-201 (#557): whether the tenant behind the routed `host` permits any Entra issuer. An unknown host
   * and a tenant with none both answer `false`; anything that is not a boolean is a backend failure.
   */
  entraSignInAvailable(host: string): Promise<boolean>;
};

const RedeemInvitationAnswer = z.enum(["redeemed", "not_found", "email_mismatch"]);
export type RedeemInvitationAnswer = z.infer<typeof RedeemInvitationAnswer>;

const SaveDisplayNameAnswer = z.enum(["saved", "invalid"]);
export type SaveDisplayNameAnswer = z.infer<typeof SaveDisplayNameAnswer>;

export type TenancyReadFailureKind = "tenancy" | "backend_failure" | "not_configured";

/**
 * Employee-safe copy, in the shape of `SAFE_TENANT_RPC_MESSAGE` and `SAFE_FAILURE_MESSAGE`: no
 * table, schema, SQLSTATE, host or provider. A missing binding is deliberately the same sentence as
 * an outage, and the kinds stay separate for whoever reads the log.
 */
const SAFE_MESSAGE: Record<TenancyReadFailureKind, string> = {
  tenancy: "You do not have access to this workspace.",
  backend_failure: "The service is temporarily unavailable. Please try again.",
  not_configured: "The service is temporarily unavailable. Please try again.",
};

export class TenancyReadError extends Error {
  readonly kind: TenancyReadFailureKind;
  constructor(kind: TenancyReadFailureKind) {
    super(SAFE_MESSAGE[kind]);
    this.name = "TenancyReadError";
    this.kind = kind;
  }
}

export function isTenancyReadError(error: unknown): error is TenancyReadError {
  return error instanceof TenancyReadError;
}

/** "not allowed" and "no rows" stay different answers (tenant-rpc.ts:40-41, FAQ-0011). */
const TENANCY_SQLSTATES: readonly string[] = ["28000", "42501"];

const HostRow = z.object({
  organisation_id: z.uuid(),
  organisation_status: z.enum(["provisioning", "active", "suspended", "archived", "deleting"]),
});

const MembershipRow = z.object({
  membership_id: z.uuid(),
  organisation_id: z.uuid(),
  status: z.enum(["invited", "active", "suspended", "removed"]),
});

/** `current_access_v1` answers exactly one row or raises; a null list is malformed, never "none". */
const AccessRow = z.object({
  service_keys: z.array(ServiceKey),
  project_ids: z.array(z.uuid()),
  policy_revision: z.number().int().positive(),
});

function parseJson(text: string): unknown | undefined {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function refusalSqlstate(text: string): string | undefined {
  const code = (parseJson(text) as { code?: unknown } | undefined)?.code;
  if (typeof code !== "string") return undefined;
  for (const state of TENANCY_SQLSTATES) if (code === state) return state;
  return undefined;
}

function firstRow(payload: unknown): unknown | undefined {
  return Array.isArray(payload) && payload.length > 0 ? payload[0] : undefined;
}

export function createTenancyDataApi(options: TenancyDataApiOptions): TenancyDataApi {
  // PostgREST lives under `/rest/v1` of the project URL (R-5): `SUPABASE_URL` is the project root —
  // the same value Auth REST is reached under at `/auth/v1` — so the RPC base is derived, not assumed.
  const root = options.supabaseUrl.replace(/\/+$/, "");
  const base = root.length === 0 || root.endsWith("/rest/v1") ? root : `${root}/rest/v1`;
  const fetchImpl: TenancyFetch = options.fetchImpl ?? ((fetch as unknown) as TenancyFetch);
  // A privileged key is never a legal value for the binding (#385 ruling, FAQ-0027): every read
  // refuses it as `not_configured` before any request, exactly as for an unbound base.
  const privilegedKey = isPrivilegedKey(options.anonKey);
  const timeoutMs = options.timeoutMs ?? SIGNIN_CALL_TIMEOUT_MS;

  /** One POST to one named RPC. The tenant argument is assembled here and nowhere else. */
  async function dialRpc(
    name: string,
    args: Record<string, unknown>,
    bearer: string,
  ): Promise<string> {
    if (base.length === 0) throw new TenancyReadError("not_configured");
    if (privilegedKey) throw new TenancyReadError("not_configured");
    if (bearer.trim().length === 0) throw new TenancyReadError("not_configured");

    let response: Awaited<ReturnType<TenancyFetch>>;
    let text: string;
    try {
      response = await fetchImpl(`${base}/rpc/${name}`, {
        method: "POST",
        headers: {
          apikey: options.anonKey,
          authorization: `Bearer ${bearer}`,
          accept: "application/json",
          "content-type": "application/json",
        },
        // The body is exactly what the call site assembled: TENANT_ARGUMENT, the SQL function's own
        // parameter name (FAQ-0011 rule 1), or `p_host` for the reads keyed on the routed host.
        body: JSON.stringify(args),
        // One bound over the headers and the body: a read that stalls is a backend failure.
        signal: AbortSignal.timeout(timeoutMs),
      });
      text = await response.text();
    } catch {
      // A transport fact (a timeout included), never a fact about the database, and never its text.
      throw new TenancyReadError("backend_failure");
    }

    if (!response.ok) {
      throw new TenancyReadError(refusalSqlstate(text) !== undefined ? "tenancy" : "backend_failure");
    }
    return text;
  }

  return {
    async findHost(host: string): Promise<HostRecord | null> {
      const text = await dialRpc("resolve_tenant_host", { p_host: host }, options.anonKey);
      if (text.trim().length === 0) return null;
      const payload = parseJson(text);
      if (payload === undefined) throw new TenancyReadError("backend_failure");
      const parsed = HostRow.safeParse(firstRow(payload));
      // An unknown, reserved or inactive host answers with no row: the caller renders a generic
      // failure with no tenant detail (plan §4.1 step 3).
      if (!parsed.success) return null;
      return {
        organisationId: parsed.data.organisation_id,
        organisationStatus: parsed.data.organisation_status,
      };
    },

    async findMembership(organisationId: string, accessToken: string): Promise<MembershipRecord | null> {
      const text = await dialRpc("current_membership_v1", { [TENANT_ARGUMENT]: organisationId }, accessToken);
      if (text.trim().length === 0) return null;
      const payload = parseJson(text);
      if (payload === undefined) throw new TenancyReadError("backend_failure");

      const row = firstRow(payload);
      if (row === undefined) return null;
      const parsed = MembershipRow.safeParse(row);
      // A row this module cannot read is not a missing membership: guessing here would sign someone
      // in, or turn them away, on a shape assumption.
      if (!parsed.success) throw new TenancyReadError("backend_failure");

      return {
        membershipId: parsed.data.membership_id,
        status: parsed.data.status,
        // Fail-closed and deliberate. The service and project lists are not this read's to answer:
        // `currentAccess` (`current_access_v1`, T-102 D-4, FAQ-0022) fills them once the membership is
        // known to be active, and `resolveTenantContext` takes them from there. Roles stay empty and
        // are owed (FAQ-0022). Empty means "nothing granted by this read", never "everything".
        roles: [],
        permittedServiceKeys: [],
        permittedProjectIds: [],
      };
    },

    async policyRevision(organisationId: string, accessToken: string): Promise<number> {
      const text = await dialRpc("current_policy_revision_v1", { [TENANT_ARGUMENT]: organisationId }, accessToken);
      const value = parseJson(text.trim().length === 0 ? "null" : text);
      const parsed = z.number().int().positive().safeParse(value);
      // A scalar RPC answers with the bare value. Anything else — including an empty body — is
      // refused: `0` would be a plausible-looking revision, and a stale revision silently authorizes.
      if (!parsed.success) throw new TenancyReadError("backend_failure");
      return parsed.data;
    },

    async currentAccess(organisationId: string, accessToken: string): Promise<AccessRecord> {
      const text = await dialRpc("current_access_v1", { [TENANT_ARGUMENT]: organisationId }, accessToken);
      const payload = parseJson(text.trim().length === 0 ? "null" : text);
      // The function returns one row or raises 28000, so no row is not "no access": it is an answer this
      // module cannot read, and an empty list here would refuse (or, later, narrow) on a guess.
      const parsed = AccessRow.safeParse(firstRow(payload));
      if (!parsed.success) throw new TenancyReadError("backend_failure");
      return {
        permittedServiceKeys: parsed.data.service_keys,
        permittedProjectIds: parsed.data.project_ids,
        policyRevision: parsed.data.policy_revision,
      };
    },

    async redeemInvitation(
      organisationId: string,
      accessToken: string,
      invitationToken: string | null,
    ): Promise<RedeemInvitationAnswer> {
      const text = await dialRpc(
        "redeem_invitation_v1",
        { [TENANT_ARGUMENT]: organisationId, p_token: invitationToken },
        accessToken,
      );
      // A scalar `text` RPC answers with the bare JSON string. An empty body, a list or an unknown word
      // is not "not_found": guessing would turn an outage into a refusal, or worse.
      const parsed = RedeemInvitationAnswer.safeParse(parseJson(text.trim().length === 0 ? "null" : text));
      if (!parsed.success) throw new TenancyReadError("backend_failure");
      return parsed.data;
    },

    async ownDisplayName(organisationId: string, accessToken: string): Promise<string | null> {
      const text = await dialRpc("own_display_name_v1", { [TENANT_ARGUMENT]: organisationId }, accessToken);
      // "No name" is a JSON null. An empty body is not an answer.
      const parsed = z.string().min(1).nullable().safeParse(parseJson(text));
      if (!parsed.success) throw new TenancyReadError("backend_failure");
      return parsed.data;
    },

    async saveOwnDisplayName(
      organisationId: string,
      accessToken: string,
      displayName: string,
    ): Promise<SaveDisplayNameAnswer> {
      const text = await dialRpc(
        "set_own_display_name_v1",
        { [TENANT_ARGUMENT]: organisationId, p_display_name: displayName },
        accessToken,
      );
      const parsed = SaveDisplayNameAnswer.safeParse(parseJson(text));
      if (!parsed.success) throw new TenancyReadError("backend_failure");
      return parsed.data;
    },

    async allowedEntraIssuers(host: string, accessToken: string): Promise<string[]> {
      const text = await dialRpc("entra_allowed_issuers_v1", { p_host: host }, accessToken);
      // The function always answers an array, so anything else is a policy this module cannot read. An
      // empty list here would log "issuer not allowed" for what is really an outage.
      const parsed = z.array(z.string()).safeParse(parseJson(text.trim().length === 0 ? "null" : text));
      if (!parsed.success) throw new TenancyReadError("backend_failure");
      return parsed.data;
    },

    async entraSignInAvailable(host: string): Promise<boolean> {
      const text = await dialRpc("entra_sign_in_available_v1", { p_host: host }, options.anonKey);
      const parsed = z.boolean().safeParse(parseJson(text));
      if (!parsed.success) throw new TenancyReadError("backend_failure");
      return parsed.data;
    },
  };
}
