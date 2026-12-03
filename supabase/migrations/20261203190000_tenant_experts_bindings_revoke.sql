-- T-311 hardening (#330; #221 N1; T-117 D-3 ruling,
-- https://github.com/TerraOI/TerraOI/issues/297#issuecomment-7384587735, FAQ-0021):
-- members never read `tenant_experts.collection_bindings` with their own token.
--
-- 20261120218000_experts_and_prompts.sql §8 grants `select on table public.tenant_experts to
-- authenticated`. A table-level SELECT covers every column, and PostgreSQL cannot subtract one
-- column from a table-level grant: `revoke select (collection_bindings) ... from authenticated`
-- on its own is a no-op while the table-level grant stands. So this migration:
--   1. revokes the table-level SELECT on public.tenant_experts from authenticated;
--   2. grants column-level SELECT to authenticated on every other column, listed explicitly:
--      id, organisation_id, service_key, expert_key, expert_version, enabled,
--      vocabulary_override, created_at, updated_at;
--   3. revokes SELECT (collection_bindings) explicitly as well, so the intent is on record.
--
-- Nothing else changes. authenticated held only SELECT on this table (075 test 10), anon,
-- service_role and toi_control_plane hold nothing (075 tests 9 and 13), and the RLS policy
-- `tenant_experts_scoped_read` is untouched. New columns added later are NOT readable by members
-- until a migration grants them by name.
--
-- Read paths that still see the column all run as the table owner (SECURITY DEFINER):
--   * gateway_config.load_expert_release_v1 (the chat Worker's server-path read, T-311 PR-4b);
--   * toi_control.entitle_tenant_service_v1 (control plane writer);
--   * public.tenant_experts_guard() (trigger validation).
-- public.list_authorized_experts_v1 is SECURITY DEFINER and never selects the column. No code in
-- src/ reads tenant_experts directly. The RLS policy reads only organisation_id, service_key and
-- enabled.
--
-- Effect on members: a member-token `select *` (PostgREST `select=*`) on tenant_experts now fails
-- with 42501; reads must name columns. Under FAQ-0011 such a read returned zero rows anyway.
-- Tests: supabase/tests/database/075_experts_and_prompts.test.sql 12 and 112-118.

revoke select on table public.tenant_experts from authenticated;

grant select (
  id,
  organisation_id,
  service_key,
  expert_key,
  expert_version,
  enabled,
  vocabulary_override,
  created_at,
  updated_at
) on public.tenant_experts to authenticated;

revoke select (collection_bindings) on public.tenant_experts from authenticated;
