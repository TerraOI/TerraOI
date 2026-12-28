import { z } from "zod";

import type { TenantContext } from "@/contracts/tenant-context";
import { canonicalEmail } from "@/platform/identity/email";
import {
  withTenantRpc,
  type BackendFailureReason,
  type FetchImpl,
  type TenantRpcFailure,
} from "@/platform/tenancy/tenant-rpc";

/**
 * Typed client for the T-202 tenant-admin RPCs (FAQ-0011, plan §4.2 / §15.0).
 *
 * Every call goes through `withTenantRpc`: `p_organisation_id` comes only from `TenantContext`.
 * No page may pass an organisation id (#163). PostgREST bodies never reach employee copy.
 */

const UUID = z.uuid();
const PROJECT_KEY = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const PROJECT_NAME = z.string().trim().min(1).max(200);
const PROJECT_VISIBILITY = z.enum(["organisation", "project"]);
const COLLECTION_KEY = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/);
const COLLECTION_NAME = z.string().trim().min(1).max(200);
const DATA_CLASS = z.enum(["public", "internal", "client_confidential"]);
const COLLECTION_SERVICE = z.string().trim().min(1).max(64);
/** `list_invitations_v1` returns pending rows only; any other status means the shape moved. */
const INVITATION_ROWS = z.array(
  z.object({
    id: UUID,
    email: z.string().min(1),
    role_id: UUID,
    status: z.literal("pending"),
    expires_at: z.iso.datetime({ offset: true }),
    created_at: z.iso.datetime({ offset: true }),
  }),
);

const PROJECT_ROWS = z.array(
  z.object({ id: UUID, key: z.string().min(1), name: z.string().min(1), visibility: PROJECT_VISIBILITY }),
);
const PERSON_ROW = z.object({ user_id: UUID, display_name: z.string().nullable(), email: z.string().nullable() });
const PROJECT_MEMBER_ROWS = z.array(
  PERSON_ROW.extend({ membership_status: z.enum(["invited", "active", "suspended", "removed"]) }),
);

/**
 * `23514` is a plain check_violation. Only the revoke RPC raises it to mean "this would remove the
 * last admin" (#202 / FAQ-0014); for every other RPC it is an ordinary refused value.
 */
const LAST_ADMIN_RPCS: ReadonlySet<string> = new Set(["revoke_membership_role_v1"]);

/** RPCs whose `22023` means a refused argument rather than an inactive member target. */
const ARGUMENT_22023_RPCS: ReadonlySet<string> = new Set(["update_collection_v1"]);

/**
 * `23505` copy for the RPCs whose unique keys all start with `organisation_id`, so the sentence can
 * only be about this workspace. Every other RPC keeps the generic `constraint` copy: those take an
 * address, a person or a role, and "already in use" there could confirm that one exists (#13(2)).
 */
const ALREADY_IN_USE_MESSAGE: ReadonlyMap<string, string> = new Map([
  ["create_project_v1", "That key is already in use in this workspace."],
  ["create_collection_v1", "That key or name is already in use in this workspace."],
  ["update_collection_v1", "That name is already in use in this workspace."],
]);

export interface AdminRpcDeps {
  postgrestBaseUrl?: string;
  /**
   * The project's publishable key, sent as `apikey` (#366 ruling, FAQ-0027). Never a secret or
   * privileged key; an empty or missing value is refused by `withTenantRpc` with no request.
   */
  publishableKey: string | undefined;
  fetchImpl?: FetchImpl;
}

export type AdminRpcFailureKind =
  | "validation"
  | "target_inactive"
  | "tenancy"
  | "constraint"
  | "last_admin"
  | "rejected"
  | "backend_failure"
  | "not_configured";

export interface AdminRpcFailure {
  ok: false;
  kind: AdminRpcFailureKind;
  message: string;
}

export type AdminVoidOutcome = { ok: true } | AdminRpcFailure;
export type AdminCreateOutcome = { ok: true; id: string } | AdminRpcFailure;

/** A pending invitation. `expiresAt` may already have passed: nothing moves the row's status (M1). */
export interface PendingInvitation {
  id: string;
  email: string;
  roleId: string;
  /** ISO 8601, UTC. */
  expiresAt: string;
  createdAt: string;
}
export type ListInvitationsOutcome = { ok: true; invitations: PendingInvitation[] } | AdminRpcFailure;

/** An active project, as an admin sees it: also one they are not in (#559). */
export type AdminProject = z.infer<typeof PROJECT_ROWS>[number];
/** Name and email, for a holder of `projects.admin` only (#559). */
export interface AdminPerson {
  userId: string;
  displayName: string | null;
  email: string | null;
}
/** `status` is of their membership of the organisation. Only an active one can use the project. */
export type ProjectMember = AdminPerson & { status: "invited" | "active" | "suspended" | "removed" };
export type ListProjectsOutcome = { ok: true; projects: AdminProject[] } | AdminRpcFailure;
export type ListProjectMembersOutcome = { ok: true; members: ProjectMember[] } | AdminRpcFailure;
export type ListActiveMembersOutcome = { ok: true; people: AdminPerson[] } | AdminRpcFailure;

/** Fixed employee-safe messages: no SQLSTATE, table, host or tenant name. */
export const SAFE_ADMIN_RPC_MESSAGE: Record<AdminRpcFailureKind, string> = {
  validation: "Check the fields and try again.",
  target_inactive: "That person is not an active member of this workspace.",
  tenancy: "You do not have permission to perform this action in this workspace.",
  constraint: "That change could not be applied. The target may not exist in this workspace.",
  last_admin: "This workspace must keep at least one active admin.",
  rejected: "The change could not be applied. It may already have been made.",
  backend_failure: "The service is temporarily unavailable. Please try again.",
  not_configured: "The service is temporarily unavailable. Please try again.",
};

function mapBackendFailure(
  rpc: string,
  reason: BackendFailureReason,
  sqlstate: string | undefined,
): AdminRpcFailure {
  if (sqlstate === "23514") {
    return LAST_ADMIN_RPCS.has(rpc)
      ? { ok: false, kind: "last_admin", message: SAFE_ADMIN_RPC_MESSAGE.last_admin }
      : { ok: false, kind: "validation", message: SAFE_ADMIN_RPC_MESSAGE.validation };
  }
  if (sqlstate === "22023" && ARGUMENT_22023_RPCS.has(rpc)) {
    return { ok: false, kind: "validation", message: SAFE_ADMIN_RPC_MESSAGE.validation };
  }
  if (sqlstate === "22023") {
    // The merged RPCs raise 22023 for a suspended or removed target and for bad arguments; the
    // client has already validated the arguments, so the target is what is left.
    return { ok: false, kind: "target_inactive", message: SAFE_ADMIN_RPC_MESSAGE.target_inactive };
  }
  if (sqlstate === "23505") {
    const message = ALREADY_IN_USE_MESSAGE.get(rpc) ?? SAFE_ADMIN_RPC_MESSAGE.constraint;
    return { ok: false, kind: "constraint", message };
  }
  if (sqlstate === "23503") {
    return { ok: false, kind: "constraint", message: SAFE_ADMIN_RPC_MESSAGE.constraint };
  }
  switch (reason) {
    case "rejected":
      return { ok: false, kind: "rejected", message: SAFE_ADMIN_RPC_MESSAGE.rejected };
    case "transport":
    case "timeout":
    case "server_error":
    case "invalid_response":
      return { ok: false, kind: "backend_failure", message: SAFE_ADMIN_RPC_MESSAGE.backend_failure };
    default: {
      const _exhaustive: never = reason;
      void _exhaustive;
      return { ok: false, kind: "backend_failure", message: SAFE_ADMIN_RPC_MESSAGE.backend_failure };
    }
  }
}

function mapTenantRpcFailure(rpc: string, failure: TenantRpcFailure): AdminRpcFailure {
  switch (failure.kind) {
    case "tenancy":
      return { ok: false, kind: "tenancy", message: SAFE_ADMIN_RPC_MESSAGE.tenancy };
    case "not_configured":
      return { ok: false, kind: "not_configured", message: SAFE_ADMIN_RPC_MESSAGE.not_configured };
    case "backend_failure":
      return mapBackendFailure(rpc, failure.reason, failure.sqlstate);
    default: {
      const _exhaustive: never = failure;
      void _exhaustive;
      return { ok: false, kind: "backend_failure", message: SAFE_ADMIN_RPC_MESSAGE.backend_failure };
    }
  }
}

function personOf(row: z.infer<typeof PERSON_ROW>): AdminPerson {
  return { userId: row.user_id, displayName: row.display_name, email: row.email };
}

function parseUuidReturn(data: unknown): AdminCreateOutcome {
  const parsed = UUID.safeParse(data);
  if (!parsed.success) {
    return { ok: false, kind: "backend_failure", message: SAFE_ADMIN_RPC_MESSAGE.backend_failure };
  }
  return { ok: true, id: parsed.data };
}

export interface MemberRoleInput {
  context: TenantContext;
  accessToken: string;
  userId: string;
  roleId: string;
}

export interface CreateProjectInput {
  context: TenantContext;
  accessToken: string;
  key: string;
  name: string;
  visibility: "organisation" | "project";
}

export interface ProjectMemberInput {
  context: TenantContext;
  accessToken: string;
  projectId: string;
  userId: string;
}

export interface CreateCollectionInput {
  context: TenantContext;
  accessToken: string;
  key: string;
  name: string;
  /** Service key for the collection (T-111b); not a free-form description. */
  service: string;
  dataClass: "public" | "internal" | "client_confidential";
  projectId: string | null;
}

/**
 * Rename only (T-111b `update_collection_v1`, #41). There is deliberately no data class, project or
 * organisation field: the admin path cannot lower a class or widen an audience. A class raise is
 * T-213's `review_reclass_v1` (#21).
 */
export interface RenameCollectionInput {
  context: TenantContext;
  accessToken: string;
  collectionId: string;
  name: string;
}

export interface InviteMemberInput {
  context: TenantContext;
  accessToken: string;
  /** Raw address from the form; canonicalized before the RPC (plan §4.2). */
  email: string;
  roleId: string;
  /** SHA-256, in hex, of the token in the invitation link (#558). The token itself never comes here. */
  tokenHash: string;
}

export interface AdminReadInput {
  context: TenantContext;
  accessToken: string;
}

export interface AdminRpcClient {
  grantMembershipRole(input: MemberRoleInput): Promise<AdminVoidOutcome>;
  revokeMembershipRole(input: MemberRoleInput): Promise<AdminVoidOutcome>;
  inviteMember(input: InviteMemberInput): Promise<AdminVoidOutcome>;
  listInvitations(input: AdminReadInput): Promise<ListInvitationsOutcome>;
  listProjects(input: AdminReadInput): Promise<ListProjectsOutcome>;
  listProjectMembers(input: AdminReadInput & { projectId: string }): Promise<ListProjectMembersOutcome>;
  listActiveMembers(input: AdminReadInput): Promise<ListActiveMembersOutcome>;
  createProject(input: CreateProjectInput): Promise<AdminCreateOutcome>;
  addProjectMember(input: ProjectMemberInput): Promise<AdminVoidOutcome>;
  removeProjectMember(input: ProjectMemberInput): Promise<AdminVoidOutcome>;
  createCollection(input: CreateCollectionInput): Promise<AdminCreateOutcome>;
  renameCollection(input: RenameCollectionInput): Promise<AdminVoidOutcome>;
}

export function createAdminRpcClient(deps: AdminRpcDeps): AdminRpcClient {
  const config = {
    postgrestBaseUrl: deps.postgrestBaseUrl,
    publishableKey: deps.publishableKey,
    ...(deps.fetchImpl === undefined ? {} : { fetchImpl: deps.fetchImpl }),
  };

  async function voidRpc(
    context: TenantContext,
    name: string,
    args: Record<string, unknown>,
    accessToken: string,
  ): Promise<AdminVoidOutcome> {
    const outcome = await withTenantRpc(context, name, args, accessToken, config);
    if (!outcome.ok) return mapTenantRpcFailure(name, outcome);
    return { ok: true };
  }

  /** An unexpected body is a failure, never an empty list: "none" and "unknown" differ. */
  async function readRows<T>(
    input: AdminReadInput,
    name: string,
    args: Record<string, unknown>,
    schema: z.ZodType<T>,
  ): Promise<{ ok: true; rows: T } | AdminRpcFailure> {
    const outcome = await withTenantRpc(input.context, name, args, input.accessToken, config);
    if (!outcome.ok) return mapTenantRpcFailure(name, outcome);
    const rows = schema.safeParse(outcome.data);
    return rows.success
      ? { ok: true, rows: rows.data }
      : { ok: false, kind: "backend_failure", message: SAFE_ADMIN_RPC_MESSAGE.backend_failure };
  }

  return {
    async grantMembershipRole(input) {
      if (!UUID.safeParse(input.userId).success || !UUID.safeParse(input.roleId).success) {
        return { ok: false, kind: "validation", message: SAFE_ADMIN_RPC_MESSAGE.validation };
      }
      return voidRpc(
        input.context,
        "grant_membership_role_v1",
        { p_user_id: input.userId, p_role_id: input.roleId },
        input.accessToken,
      );
    },

    async revokeMembershipRole(input) {
      if (!UUID.safeParse(input.userId).success || !UUID.safeParse(input.roleId).success) {
        return { ok: false, kind: "validation", message: SAFE_ADMIN_RPC_MESSAGE.validation };
      }
      return voidRpc(
        input.context,
        "revoke_membership_role_v1",
        { p_user_id: input.userId, p_role_id: input.roleId },
        input.accessToken,
      );
    },

    async inviteMember(input) {
      const email = canonicalEmail(input.email);
      if (email === null || !UUID.safeParse(input.roleId).success) {
        return { ok: false, kind: "validation", message: SAFE_ADMIN_RPC_MESSAGE.validation };
      }
      return voidRpc(
        input.context,
        "invite_member_v1",
        { p_email: email, p_role_id: input.roleId, p_token_hash: input.tokenHash },
        input.accessToken,
      );
    },

    async listInvitations(input) {
      const read = await readRows(input, "list_invitations_v1", {}, INVITATION_ROWS);
      if (!read.ok) return read;
      return {
        ok: true,
        invitations: read.rows.map((row) => ({
          id: row.id,
          email: row.email,
          roleId: row.role_id,
          expiresAt: new Date(row.expires_at).toISOString(),
          createdAt: new Date(row.created_at).toISOString(),
        })),
      };
    },

    async listProjects(input) {
      const read = await readRows(input, "list_admin_projects_v1", {}, PROJECT_ROWS);
      return read.ok ? { ok: true, projects: read.rows } : read;
    },

    async listProjectMembers(input) {
      if (!UUID.safeParse(input.projectId).success) {
        return { ok: false, kind: "validation", message: SAFE_ADMIN_RPC_MESSAGE.validation };
      }
      const args = { p_project_id: input.projectId };
      const read = await readRows(input, "list_project_members_v1", args, PROJECT_MEMBER_ROWS);
      if (!read.ok) return read;
      return { ok: true, members: read.rows.map((row) => ({ ...personOf(row), status: row.membership_status })) };
    },

    async listActiveMembers(input) {
      const read = await readRows(input, "list_active_members_v1", {}, z.array(PERSON_ROW));
      return read.ok ? { ok: true, people: read.rows.map(personOf) } : read;
    },

    async createProject(input) {
      if (
        !PROJECT_KEY.safeParse(input.key).success ||
        !PROJECT_NAME.safeParse(input.name).success ||
        !PROJECT_VISIBILITY.safeParse(input.visibility).success
      ) {
        return { ok: false, kind: "validation", message: SAFE_ADMIN_RPC_MESSAGE.validation };
      }
      const outcome = await withTenantRpc(
        input.context,
        "create_project_v1",
        { p_key: input.key, p_name: input.name, p_visibility: input.visibility },
        input.accessToken,
        config,
      );
      if (!outcome.ok) return mapTenantRpcFailure("create_project_v1", outcome);
      return parseUuidReturn(outcome.data);
    },

    async addProjectMember(input) {
      if (!UUID.safeParse(input.projectId).success || !UUID.safeParse(input.userId).success) {
        return { ok: false, kind: "validation", message: SAFE_ADMIN_RPC_MESSAGE.validation };
      }
      return voidRpc(
        input.context,
        "add_project_member_v1",
        { p_project_id: input.projectId, p_user_id: input.userId },
        input.accessToken,
      );
    },

    async removeProjectMember(input) {
      if (!UUID.safeParse(input.projectId).success || !UUID.safeParse(input.userId).success) {
        return { ok: false, kind: "validation", message: SAFE_ADMIN_RPC_MESSAGE.validation };
      }
      return voidRpc(
        input.context,
        "remove_project_member_v1",
        { p_project_id: input.projectId, p_user_id: input.userId },
        input.accessToken,
      );
    },

    async createCollection(input) {
      const service = COLLECTION_SERVICE.safeParse(input.service);
      if (
        !COLLECTION_KEY.safeParse(input.key).success ||
        !COLLECTION_NAME.safeParse(input.name).success ||
        !service.success ||
        !DATA_CLASS.safeParse(input.dataClass).success
      ) {
        return { ok: false, kind: "validation", message: SAFE_ADMIN_RPC_MESSAGE.validation };
      }
      if (input.dataClass === "client_confidential" && input.projectId === null) {
        return {
          ok: false,
          kind: "validation",
          message: "A client-confidential collection must belong to a project.",
        };
      }
      if (input.projectId !== null && !UUID.safeParse(input.projectId).success) {
        return { ok: false, kind: "validation", message: SAFE_ADMIN_RPC_MESSAGE.validation };
      }
      const outcome = await withTenantRpc(
        input.context,
        "create_collection_v1",
        {
          p_key: input.key,
          p_name: input.name,
          p_service: service.data,
          p_project_id: input.projectId,
          p_data_class: input.dataClass,
        },
        input.accessToken,
        config,
      );
      if (!outcome.ok) return mapTenantRpcFailure("create_collection_v1", outcome);
      return parseUuidReturn(outcome.data);
    },

    async renameCollection(input) {
      if (
        !UUID.safeParse(input.collectionId).success ||
        !COLLECTION_NAME.safeParse(input.name).success
      ) {
        return { ok: false, kind: "validation", message: SAFE_ADMIN_RPC_MESSAGE.validation };
      }
      // Built field by field: nothing a caller adds to `input` reaches the wire (FAQ-0011).
      return voidRpc(
        input.context,
        "update_collection_v1",
        { p_collection_id: input.collectionId, p_name: input.name },
        input.accessToken,
      );
    },
  };
}
