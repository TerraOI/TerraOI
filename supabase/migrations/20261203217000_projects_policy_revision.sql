-- policy_revision on projects (owner ruling 2026-12-03; #98, raised in the #335 review).
--
-- A project's `status` ('active' / 'archived') and `visibility` ('project' / 'organisation') decide
-- who can read its knowledge and which project ids `current_access_v1` returns. Until now `projects`
-- had no #98 trigger, so archiving a project, or widening or narrowing its visibility, left
-- `organisations.policy_revision` unchanged, and the pre-delivery re-check (T-214, T-304, #322) could
-- not see the change mid-run.
--
-- `public.bump_policy_revision()` (20261120215000_tenant_admin_rpc.sql) is generic: it reads
-- `organisation_id` from the transition tables, joins UPDATE rows on `id`, and ignores rows whose
-- jsonb minus created_at/updated_at/policy_revision is unchanged. `projects` has both `id` and
-- `organisation_id`, so the same three statement-level triggers apply unchanged. No function or grant
-- changes here.

create trigger projects_bump_policy_rev_insert
  after insert on public.projects
  referencing new table as new_rows
  for each statement execute function public.bump_policy_revision();

create trigger projects_bump_policy_rev_update
  after update on public.projects
  referencing old table as old_rows new table as new_rows
  for each statement execute function public.bump_policy_revision();

create trigger projects_bump_policy_rev_delete
  after delete on public.projects
  referencing old table as old_rows
  for each statement execute function public.bump_policy_revision();
