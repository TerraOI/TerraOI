-- T-213 / #602: review decisions follow their version's readability, and members cannot read outbox_events.
-- Migration: supabase/migrations/20261224040000_review_decision_reads.sql. Slot 131.
--
-- Seed people: a1 company1 owner, Site A member. a2 company1 contributor, not in Site A. a3 suspended.
-- a4 plain member of both tenants, Site A member. b1 company2 owner.
-- Seed versions: 71…01 company1 tenant-wide, 71…02 Site A, 72…01 company2 project.
begin;
create extension if not exists pgtap with schema extensions;

select plan(16);

create function pg_temp.try_scope(p_organisation_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  perform public.set_tenant_scope(p_organisation_id);
  return 'ok';
exception when others then
  return sqlstate::text;
end;
$fn$;

-- The fixture decisions the caller sees, as the sorted labels of their versions.
create function pg_temp.decisions() returns text
language sql stable security invoker as $fn$
  select coalesce(string_agg(right(d.id::text, 2), ',' order by d.id), 'none')
    from public.knowledge_review_decisions d
   where d.id::text like 'd1310000-%';
$fn$;

create function pg_temp.try_outbox() returns text
language plpgsql security invoker as $fn$
begin
  perform 1 from public.outbox_events limit 1;
  return 'ok';
exception when others then
  return sqlstate::text;
end;
$fn$;

create temp table t_out (case_name text, result text);
grant insert, select on t_out to authenticated;

-- ---------------------------------------------------------------- fixtures (as the migration owner)
insert into public.knowledge_review_decisions (id, organisation_id, source_version_id, decision, reviewer_user_id, reason)
values
  ('d1310000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000001', 'approve', '00000000-0000-4000-8000-0000000000a1', 'Synthetic 131 tenant-wide.'),
  ('d1310000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
   '71000000-0000-4000-8000-000000000002', 'approve', '00000000-0000-4000-8000-0000000000a1', 'Synthetic 131 Site A.'),
  ('d1310000-0000-4000-8000-000000000003', '22222222-2222-4222-8222-222222222222',
   '72000000-0000-4000-8000-000000000001', 'approve', '00000000-0000-4000-8000-0000000000b1', 'Synthetic 131 company2.');

select is(pg_temp.decisions(), '01,02,03',
  '1 control: the three fixture decisions exist');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values
  ('a2_scope', pg_temp.try_scope('11111111-1111-4111-8111-111111111111')),
  ('a2_decisions', pg_temp.decisions()),
  ('a2_outbox', pg_temp.try_outbox());
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values
  ('a1_scope', pg_temp.try_scope('11111111-1111-4111-8111-111111111111')),
  ('a1_decisions', pg_temp.decisions()),
  ('a1_outbox', pg_temp.try_outbox());
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_out values
  ('b1_scope', pg_temp.try_scope('22222222-2222-4222-8222-222222222222')),
  ('b1_decisions', pg_temp.decisions()),
  ('b1_outbox', pg_temp.try_outbox());
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('a1_scope_again_' || (select count(*) from t_out), pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_out values
  ('a3_decisions', pg_temp.decisions()),
  ('a3_outbox', pg_temp.try_outbox());
reset role;

select is((select result from t_out where case_name = 'a2_decisions'), '01',
  '2 a member outside Site A sees the tenant-wide review decision and not the Site A one');
select is((select result from t_out where case_name = 'a1_decisions'), '01,02',
  '3 a Site A member sees both company1 review decisions and no company2 decision');
select is((select result from t_out where case_name = 'b1_decisions'), '03',
  '4 company2''s member sees company2''s decision and no company1 decision');
select is((select result from t_out where case_name = 'a3_decisions'), 'none',
  '5 a deactivated member sees no review decision');
select is((select result from t_out where case_name = 'a2_scope') || '/'
          || (select result from t_out where case_name = 'a1_scope') || '/'
          || (select result from t_out where case_name = 'b1_scope'), 'ok/ok/ok',
  '6 each caller scoped to their own tenant');

select is((select result from t_out where case_name = 'a2_outbox') || '/'
          || (select result from t_out where case_name = 'a1_outbox') || '/'
          || (select result from t_out where case_name = 'b1_outbox'), '42501/42501/42501',
  '7 members, the company1 owner included, cannot select outbox_events');
select is((select result from t_out where case_name = 'a3_outbox'), '42501',
  '8 nor can a deactivated member');
select is(has_table_privilege('authenticated', 'public.outbox_events', 'select'), false,
  '9 authenticated holds no SELECT on outbox_events');
select is(has_any_column_privilege('authenticated', 'public.outbox_events', 'select'), false,
  '10 and no column-level SELECT either');
select is(has_table_privilege('anon', 'public.outbox_events', 'select'), false,
  '11 anon holds no SELECT on outbox_events');
select is((select count(*)::int from pg_policies
            where schemaname = 'public' and tablename = 'outbox_events'), 0,
  '12 outbox_events has no read policy left');
select ok((select qual from pg_policies
            where schemaname = 'public' and tablename = 'knowledge_review_decisions'
              and policyname = 'knowledge_review_decisions_scoped_read') like '%source_version_is_readable(source_version_id)%',
  '13 the review-decision read policy asks source_version_is_readable(source_version_id)');
select is((select count(*)::int from pg_policies
            where schemaname = 'public' and tablename = 'knowledge_review_decisions'), 1,
  '14 and it is the only policy on knowledge_review_decisions');
select is(has_table_privilege('authenticated', 'public.knowledge_review_decisions', 'select'), true,
  '15 members still hold SELECT on knowledge_review_decisions');

-- A revoked version's decision follows the version out of view.
update public.source_versions set state = 'revoked' where id = '71000000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('a1_scope_again_' || (select count(*) from t_out), pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_out values ('a1_after_revoke', pg_temp.decisions());
reset role;
select is((select result from t_out where case_name = 'a1_after_revoke'), '02',
  '16 once the tenant-wide version is revoked, its review decision is no longer readable');

select * from finish();
rollback;
