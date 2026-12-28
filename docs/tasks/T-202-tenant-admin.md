# T-202 Tenant admin: invites, roles, projects and collections

Lane: 1 · Week: 2 · Protected: yes (`src/platform/tenancy/`) · Depends on: T-003, T-101, T-102, T-111 · Status: in progress (wyuinline) — **code complete; staging evidence owed** (T-004 §20.8; [#396](https://github.com/TerraOI/TerraOI/issues/396)). On `main`: **PR-1** [#179](https://github.com/TerraOI/TerraOI/pull/179); **PR-1b** invite [#226](https://github.com/TerraOI/TerraOI/pull/226), contributor seed [#227](https://github.com/TerraOI/TerraOI/pull/227), last-admin [#229](https://github.com/TerraOI/TerraOI/pull/229); **PR-2a** [#232](https://github.com/TerraOI/TerraOI/pull/232), **2b** [#233](https://github.com/TerraOI/TerraOI/pull/233), **2c** [#234](https://github.com/TerraOI/TerraOI/pull/234), **2d** [#235](https://github.com/TerraOI/TerraOI/pull/235), **2e** [#236](https://github.com/TerraOI/TerraOI/pull/236), **2f** [#237](https://github.com/TerraOI/TerraOI/pull/237); **PR-2g** collection rename via `update_collection_v1` [#505](https://github.com/TerraOI/TerraOI/pull/505) and the [#385](https://github.com/TerraOI/TerraOI/issues/385) `buildAdminPorts` wire test [#500](https://github.com/TerraOI/TerraOI/pull/500), both merged 2026-12-16; `list_invitations_v1` [#511](https://github.com/TerraOI/TerraOI/pull/511) and the create-collection catalog service keys in [#516](https://github.com/TerraOI/TerraOI/pull/516), both merged 2026-12-17; the pending invitations list on `list_invitations_v1` [#565](https://github.com/TerraOI/TerraOI/pull/565) and the duplicate-key message [#572](https://github.com/TerraOI/TerraOI/pull/572), both merged 2026-12-20; the list refreshes after an invitation is sent [#617](https://github.com/TerraOI/TerraOI/pull/617), merged 2026-12-22. No open PR.
Plan refs: §4.2, §5.2 (permission areas), §6.1–§6.2, §15.0 (Thin: tenant admin pages); F02, F05, F08

## Owner decision to apply (2026-12-24)
- **Invitation token and email** ([#558](https://github.com/TerraOI/TerraOI/issues/558), [#624](https://github.com/TerraOI/TerraOI/issues/624)): an invitation carries a one-time token. The server stores only its hash, the email link carries the token, and `redeem_invitation_v1` needs it as well as the confirmed address. Inviting again replaces it. The page says "Invitation sent" only when the provider accepted the email. Rules: [ADR-0003 §3d](../decisions/0003-session-and-identity-carrier.md). Tests: suite `133_invitation_token`, `invitation-email.test.ts`, `admin-members-post.test.ts`, `open-invitation.test.ts`. This packet's work includes the sign-in side in `src/platform/identity/`.
- **Project members** ([#559](https://github.com/TerraOI/TerraOI/issues/559)): `/admin/projects` lists the active projects, and opening one shows its members, with add and remove. An admin chooses a person by name and email and never types an id. `list_admin_projects_v1`, `list_project_members_v1` and `list_active_members_v1` read for a holder of `projects.admin` only (`20261226190000_project_member_reads.sql`, suite `186`). `bind_source_to_project_v1` is not in M1.

## Supervisor rulings to apply (2026-12-05)
- **Builder wire test** ([#385 status](https://github.com/TerraOI/TerraOI/issues/385)): add `src/platform/tenancy/admin-adapters.test.ts` for `buildAdminPorts`. It sets a synthetic anon key, stubs `fetch`, and checks that the outgoing `apikey` equals it and appears in no other header or the body (pattern: `src/platform/chat/adapters.test.ts`).

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Collection writes** ([#41](https://github.com/TerraOI/TerraOI/issues/41)): the collection page calls [T-111b](./T-111b-collection-admin-rpc.md)'s `create_collection_v1`/`update_collection_v1`; a class raise calls T-213's `review_reclass_v1` ([#21](https://github.com/TerraOI/TerraOI/issues/21)). This packet writes no knowledge table.
- **Seed** ([#39](https://github.com/TerraOI/TerraOI/issues/39), [#198](https://github.com/TerraOI/TerraOI/issues/198)): one `contributor` role with `knowledge.write`, its permission row and one membership grant, plus the matching fixture in `040_knowledge_uploads.test.sql`. It lands in its own small PR after PR-1 merges, using ids grepped as unused, and that PR is authorized under FAQ-0007 to re-pin exactly `010_tenancy.test.sql` 44–45, `017_scoped_identity_reads.test.sql` 10 and `040_knowledge_uploads.test.sql` 17 ([#179 ruling](https://github.com/TerraOI/TerraOI/pull/179#issuecomment-6985900913)).
- **Brand fallback banner** ([#62](https://github.com/TerraOI/TerraOI/issues/62)): admins see a banner when the tenant brand fell back (`brand.fallback` log event).
- **`policy_revision` writer** ([#98](https://github.com/TerraOI/TerraOI/issues/98)): ship `public.bump_policy_revision()` (after-statement trigger, `security definer`, pinned `search_path`, EXECUTE revoked from request roles) and attach it to `organisation_memberships`, `roles`, `role_permissions`, group membership and `organisations` status changes; replace the table comment at `tenancy_core.sql:34` ("a monotonic stamp … recorded for audit and used as a cache key; access is always re-derived"); pgTAP in `013` asserts each write moves it and a no-op does not.
- **Tenant scope** ([#163](https://github.com/TerraOI/TerraOI/issues/163), FAQ-0011): every scoped RPC this packet calls goes through `withTenantRpc` (T-101c), which injects `p_organisation_id` from `TenantContext`. No page or component passes an organisation id.
- **Invitations** ([#179 ruling](https://github.com/TerraOI/TerraOI/pull/179#issuecomment-6985900913), 2026-11-18): an invitation is a `tenant_invitations` row keyed by `(organisation_id, normalized email)`, not a membership row, because `organisation_memberships.user_id` needs an existing profile. `invite_member_v1` writes only that table, never reads `profiles` or `auth.users`, and gives every well-formed address the same answer (#13(2)). Invitations expire after 7 days. No admin RPC creates an `active` membership or writes `status = 'active'`; only T-201's `redeem_invitation_v1` does. `activate_membership_v1` is not built. The table and the new `invite_member_v1` land in **PR-1b**, after PR-1 (#179), and `bump_policy_revision` also watches `tenant_invitations`. **Reading invitations from the UI** needs a scoped `list_invitations_v1(p_organisation_id)` RPC in PR-2: under PostgREST a direct `select` on `tenant_invitations` has no `current_organisation_id()` (FAQ-0011), so the admin-read policy only matches inside an RPC that called `set_tenant_scope`. Don't read the table directly from a page.
- **Last-admin guard** ([#202](https://github.com/TerraOI/TerraOI/issues/202), 2026-11-20): every RPC that can demote, revoke or deactivate a member refuses a change that would leave the tenant with zero **active** holders of `members.admin`. Count under a lock so two concurrent demotions cannot both pass, and refuse with `23514` and a fixed message (a state rule, not a permission failure). pgTAP in `013`: the last admin cannot demote or revoke themself; with two admins one can be demoted and then the other cannot; a suspended admin does not count. The page shows the refusal as plain copy and does not pre-empt the database. This lands in PR-2 or its own small migration PR; PR-1 (#179) does not need it.

## Goal
A tenant admin invites people, grants roles, creates projects and creates collections **with a data
class** from thin pages inside the tenant shell. Every write goes through a security-invoker RPC
under RLS, so the admin surface cannot touch another tenant's rows, cannot reference another
tenant's ids, and cannot lower a data class or widen an audience.

## Owns (may edit)
- `src/platform/tenancy/` (membership, role, project and invite admin calls), `src/app/(tenant)/admin/`
- `src/components/admin/`, `src/components/knowledge/` (collection list and create UI only)
- `src/platform/tenancy/*.test.ts`, `supabase/tests/database/013_tenant_admin.test.sql`
- one migration per PR, timestamp agreed in the daily sync (migrations are protected, and the merged
  tenancy migration is never edited): PR-1 `supabase/migrations/YYYYMMDDHHMMSS_tenant_admin_rpc.sql`
  (the role, project and membership-status RPCs and `bump_policy_revision`), and PR-1b
  `supabase/migrations/YYYYMMDDHHMMSS_tenant_invitations.sql` (the `tenant_invitations` table and
  `invite_member_v1`)

## Must not edit
`src/contracts/`, merged migrations, `src/platform/knowledge/` (Lane 2),
`src/platform/identity/` (T-101/T-201 own sign-in), `brand/`

## Contract
Tables `organisations`, `organisation_memberships`, `organisation_roles`, `role_permissions`
(`area` like `knowledge.read`, `level` `none | read | write | admin`), `membership_roles`,
`projects`, `project_memberships`, plus `set_tenant_scope(uuid)`, `is_active_member(uuid)` and
`is_project_member(uuid)` from the merged tenancy migration
`supabase/migrations/20261105060000_tenancy_core.sql` (lands with T-003).
[`DataClass`](../../src/contracts/data-class.ts) carries the M1 rule that `client_confidential`
collections are project-scoped (§6.2 of
[the plan](../../docs/plan/TerraOI-plan-v1.3.md)). Collection and source **rows** belong to
[T-111](./T-111-knowledge-schema.md): the owning lane provides the scoped RPC
(`create_collection_v1`) and this page only calls it — never writes a knowledge table (#13(1),
[FAQ-0004](../../docs/FAQ.md)).

## Acceptance tests (write first)
Evidence added 2026-12-22. `NNN` is `supabase/tests/database/NNN_*.test.sql`, then the pgTAP test number
and its line. pgTAP runs only in CI's `database` job, green on main `c39211aa` ([run
51222486206](https://github.com/TerraOI/TerraOI/actions/runs/51222486206)). An open box names what is
still unproven. 013 repeats some numbers, so go by the line.

- [x] positive: `supabase/tests/database/013_tenant_admin.test.sql` — an admin invites an address, a
      pending invitation appears and no membership row exists, and the membership is created `active`
      only by the invitee's verified claim (T-201); a known and an unknown address get the same answer —
      013: 164-165 (`:1347`, `:1351`), 167 (`:1362`), same answer 169 (`:1375`), active only after the
      claim 40 and 42 (`:491`, `:515`); 012: 21-23 (`:459`-`:468`)
- [x] negative: same file — a company1 admin cannot read, invite into or modify company2 rows, and a
      `project_id` from company2 is refused by the composite FK (`23503`), never silently ignored — 013:
      read 68-70 (`:626`-`:630`), invite 177 (`:1456`), modify 46 and 59 (`:553`, `:562`), `23503` 60
      (`:565`) with nothing written 61 (`:571`)
- [x] negative: same file — a member without the matching `*.admin` level is refused by the RPC, a
      suspended membership's admin call fails, and demotion or removal bites on the next request — 013:
      54-56 (`:652`-`:656`), 175 (`:1424`), suspended 57-58 (`:669`, `:671`), demotion 70 (`:774`),
      project removal 110 (`:884`); 012: 7 (`:225`, removed)
- [x] negative: `src/platform/tenancy/collection-admin.test.ts` — `create_collection_v1` (T-111's RPC)
      refuses a `client_confidential` collection with no project; a class may be raised by an authorized
      reviewer and is **never** lowered here, and relabeling never widens an existing source's audience
      — `collection-admin.test.ts:50` (nothing sent), 025: 24 (`:360`, the database refuses it too);
      raise 051: 7-10 (`:165`-`:176`), non-reviewer 21 (`:257`), never lowered 13 (`:191`); a rename
      changes neither class nor audience 025: 35-36 (`:437`, `:441`)
- [x] failure: duplicate invite is idempotent (exactly one membership row); a malformed email or role
      key is a validation error with no partial write; a failed role grant leaves permissions unchanged
      — 013: duplicate invite 170-171 (`:1386`, `:1390`), invited twice and claimed
      once 224-225 (`:1825`, `:1828`), refused invites write no row
      221 (`:1465`), malformed role id refused with roles unchanged 222-223 (`:1787`, `:1790`); the
      validation answers, with no RPC, `admin-members-post.test.ts:234`, `:246`; 013: failed grant 65 (`:589`),
      79 (`:698`)

## Done evidence
`pnpm verify`; `pnpm db:test` for the new RPCs; staging: invite an address on
`company1-staging.terraoi.app`, accept it, see it in the project picker, then show the same admin page
on the company2 host cannot see or edit any company1 row.

## Out of scope
Control-plane UI at `admin.terraoi.app`, provisioning UI, groups, access reviews, connector
credentials (plan §15.0 "Deferred after M1"); invite **sign-in** mechanics are T-201; the review
queue is T-213.
