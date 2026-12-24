-- T-213 / #602: review decisions follow their version's readability, ordinary members cannot read why a
-- document was rejected (owner, 2026-12-24), and members cannot read outbox_events.
-- Migration: supabase/migrations/20261224040000_review_decision_reads.sql. Slot 131.
--
-- Seed people: a1 company1 owner, Site A member. a2 company1 contributor, not in Site A. a3 suspended.
-- a4 plain member of both tenants, Site A member. b1 company2 owner.
-- Seed versions: 71…01 company1 tenant-wide, 71…02 Site A, 72…01 company2 project.
begin;
create extension if not exists pgtap with schema extensions;

select plan(26);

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
              and policyname = 'knowledge_review_decisions_scoped_read') like '%source_version_content_is_readable(source_version_id)%',
  '13 the review-decision read policy asks source_version_content_is_readable(source_version_id)');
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

-- ================================================================ 17-26 a rejected document
-- Two versions rejected through review_decision_v1 by a1 (knowledge.admin):
--   71…131004 in Site A, uploaded by a1. a4 is a Site A member without review rights.
--   71…131005 tenant-wide, uploaded by a4. a4 is its uploader, a2 another member who may read the collection.
-- The RPC writes the reason twice: on the decision, and as source_versions.failure_note.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000131004', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000002', 'upload', 'synthetic-131-04', '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000131005', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-131-05', '00000000-0000-4000-8000-0000000000a4');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state)
select v.id, '11111111-1111-4111-8111-111111111111', v.source_id, c.id, 1, v.uploader, c.data_class,
       md5(v.id::text) || md5(v.source_id::text),
       'knowledge/11111111-1111-4111-8111-111111111111/uploads/' || v.id::text || '/object', 'awaiting_review'
  from (values
    ('71000000-0000-4000-8000-000000131004'::uuid, '61000000-0000-4000-8000-000000131004'::uuid,
     '51000000-0000-4000-8000-000000000002'::uuid, '00000000-0000-4000-8000-0000000000a1'::uuid),
    ('71000000-0000-4000-8000-000000131005'::uuid, '61000000-0000-4000-8000-000000131005'::uuid,
     '51000000-0000-4000-8000-000000000001'::uuid, '00000000-0000-4000-8000-0000000000a4'::uuid)
  ) as v(id, source_id, collection_id, uploader)
  join public.knowledge_collections c on c.id = v.collection_id;
update public.knowledge_collections set review_independent = false
 where id = '51000000-0000-4000-8000-000000000002';

-- The decision rows of the two rejected versions the caller sees, as decision:reason.
create function pg_temp.rejections() returns text
language sql stable security invoker as $fn$
  select coalesce(string_agg(d.decision || ':' || d.reason, ',' order by d.source_version_id), 'none')
    from public.knowledge_review_decisions d
   where d.source_version_id in ('71000000-0000-4000-8000-000000131004', '71000000-0000-4000-8000-000000131005');
$fn$;

-- One statement as the caller: its value, 'no-row', or its sqlstate.
create function pg_temp.try_text(p_sql text) returns text
language plpgsql security invoker as $fn$
declare v_out text;
begin
  execute p_sql into v_out;
  return coalesce(v_out, 'no-row');
exception when others then
  return sqlstate::text;
end;
$fn$;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values
  ('reject_04', pg_temp.try_text($q$ select 'done' from public.review_decision_v1('11111111-1111-4111-8111-111111111111',
     '71000000-0000-4000-8000-000000131004', 'reject', 'Synthetic reason Site A') $q$)),
  ('reject_05', pg_temp.try_text($q$ select 'done' from public.review_decision_v1('11111111-1111-4111-8111-111111111111',
     '71000000-0000-4000-8000-000000131005', 'reject', 'Synthetic reason tenant-wide') $q$));
-- A second statement: the first one's snapshot does not hold the rows it wrote.
insert into t_out values ('a1_rejections', pg_temp.rejections());
reset role;

select is((select string_agg(result, ',' order by case_name) from t_out where case_name in ('reject_04', 'reject_05')),
  'done,done', '17 fixture: a1 rejects both versions through review_decision_v1');
select is((select string_agg(v.state || ':' || v.failure_note, ',' order by v.id) from public.source_versions v
            where v.id in ('71000000-0000-4000-8000-000000131004', '71000000-0000-4000-8000-000000131005')),
  'failed:Synthetic reason Site A,failed:Synthetic reason tenant-wide',
  '18 control: the RPC also copies the reason to source_versions.failure_note');
select is((select result from t_out where case_name = 'a1_rejections'),
  'reject:Synthetic reason Site A,reject:Synthetic reason tenant-wide',
  '19 a reviewer reads the decision and the reason of both rejected versions');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_out values
  ('a4_scope', pg_temp.try_scope('11111111-1111-4111-8111-111111111111')),
  ('a4_rejections', pg_temp.rejections()),
  ('a4_published', pg_temp.decisions()),
  ('a4_state', pg_temp.try_text($q$ select state from public.source_versions
     where id = '71000000-0000-4000-8000-000000131005' $q$)),
  ('a4_note', pg_temp.try_text($q$ select failure_note from public.source_versions
     where id = '71000000-0000-4000-8000-000000131005' $q$)),
  ('a4_row', pg_temp.try_text($q$ select v::text from public.source_versions v
     where v.id = '71000000-0000-4000-8000-000000131005' $q$));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values
  ('a2_scope_again', pg_temp.try_scope('11111111-1111-4111-8111-111111111111')),
  ('a2_rejections', pg_temp.rejections());
reset role;

select is((select result from t_out where case_name = 'a4_scope') || '/'
          || (select result from t_out where case_name = 'a4_rejections'), 'ok/none',
  '20 a member without review rights sees no decision row: not of a rejected document in their own project, '
  || 'and not of one they uploaded themselves');
select is((select result from t_out where case_name = 'a4_published'), '02',
  '21 …while the same member still sees the decision about a published version of that project');
select is((select result from t_out where case_name = 'a2_scope_again') || '/'
          || (select result from t_out where case_name = 'a2_rejections'), 'ok/none',
  '22 another member who may read the collection sees no decision row of the rejected document either');
select is((select result from t_out where case_name = 'a4_state'), 'failed',
  '23 the uploader still reads that their own upload failed (#601)');
select is((select result from t_out where case_name = 'a4_note') || '/'
          || (select result from t_out where case_name = 'a4_row'), '42501/42501',
  '24 …but not failure_note, which holds the reason, by name or in a whole-row read');
select is(has_column_privilege('authenticated', 'public.source_versions', 'failure_note', 'select')::text || '/'
          || has_column_privilege('anon', 'public.source_versions', 'failure_note', 'select')::text || '/'
          || has_table_privilege('authenticated', 'public.source_versions', 'select')::text,
  'false/false/false',
  '25 no request role can select source_versions.failure_note, and no table-level SELECT covers it (FAQ-0028)');
select set_eq($cols$
  select a.attname::text
    from pg_attribute a
   where a.attrelid = 'public.source_versions'::regclass
     and a.attnum > 0 and not a.attisdropped
     and not has_column_privilege('authenticated', a.attrelid, a.attnum, 'SELECT')
$cols$, $want$ values ('failure_note'::text) $want$,
  '26 failure_note is the only source_versions column that members cannot select');

select * from finish();
rollback;
