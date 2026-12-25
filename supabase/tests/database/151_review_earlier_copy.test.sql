-- T-205 with T-213 / #643: the review queue says that an identical file was revoked or rejected before, and when.
-- Migration: supabase/migrations/20261225150000_review_earlier_copy.sql. What the queue itself lists: 053.
--
-- …a1 is company1's admin and in Site A; …a2 gets a review role and is not in Site A. Collections: 51…01
-- tenant-wide, 51…02 Site A, 52…01 company2. Versions 71…1510NN, all synthetic; h is the shared content.
begin;
create extension if not exists pgtap with schema extensions;

select plan(12);

create function pg_temp.vid(n int) returns uuid
language sql immutable as $fn$ select ('71000000-0000-4000-8000-0000001510' || lpad(n::text, 2, '0'))::uuid $fn$;

-- 'outcome/day/collection' for version n in the caller's queue, 'none' without an earlier copy, 'absent' when
-- the version is not listed, or the SQLSTATE.
create function pg_temp.earlier(n int) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_answer text;
begin
  perform public.clear_tenant_scope();
  select coalesce(q.earlier_outcome || '/' || to_char(q.earlier_at at time zone 'UTC', 'YYYY-MM-DD') || '/'
                  || q.earlier_collection_name, 'none') into v_answer
    from public.list_knowledge_review_queue_v2('11111111-1111-4111-8111-111111111111') q
   where q.source_version_id = pg_temp.vid(n);
  return coalesce(v_answer, 'absent');
exception when others then
  return sqlstate::text;
end;
$fn$;

create temp table t_out (case_name text, result text);
grant insert, select on t_out to authenticated;

insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
select ('61000000-0000-4000-8000-0000001510' || lpad(f.n::text, 2, '0'))::uuid, c.organisation_id, c.id, 'upload',
       'synthetic-151-' || f.n, f.owner::uuid
  from (values
    (1, '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1'),
    (2, '51000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-0000000000a1'),
    (3, '52000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000b1')
  ) as f(n, collection_id, owner)
  join public.knowledge_collections c on c.id = f.collection_id::uuid;

-- Waiting: 1 to 7, one per case. Earlier copies: 11 rejected; 12 revoked; 13 rejected, then 14 revoked later;
-- 15 only failed in processing; 16 rejected in Site A; 17 revoked in company2; 18 approved and later superseded.
insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
  object_ref, state, parser_generation, payload, published_at, revoked_at, created_at
)
select pg_temp.vid(f.n), s.organisation_id, s.id, s.collection_id, f.n, s.owner_user_id, c.data_class,
       md5('151-' || f.content) || md5('151-tail-' || f.content), 'knowledge/' || s.organisation_id || '/fixtures/151-' || f.n,
       f.state, 'v1', jsonb_build_object('filename', 'synthetic-' || f.n || '.pdf'),
       case when f.state = 'superseded' then now() end, f.revoked_at::timestamptz,
       '2026-01-01T00:00:00Z'::timestamptz + make_interval(mins => f.n)
  from (values
    (1, 1, 'rejected', 'awaiting_review', null), (2, 1, 'revoked', 'awaiting_review', null),
    (3, 1, 'both', 'awaiting_review', null), (4, 1, 'processing', 'awaiting_review', null),
    (5, 1, 'project', 'awaiting_review', null), (6, 1, 'foreign', 'awaiting_review', null),
    (7, 1, 'superseded', 'awaiting_review', null),
    (11, 1, 'rejected', 'failed', null), (12, 1, 'revoked', 'revoked', '2026-02-02T12:00:00Z'),
    (13, 1, 'both', 'failed', null), (14, 1, 'both', 'deleted', '2026-04-04T12:00:00Z'),
    (15, 1, 'processing', 'failed', null), (16, 2, 'project', 'failed', null),
    (17, 3, 'foreign', 'revoked', '2026-02-02T12:00:00Z'), (18, 2, 'superseded', 'superseded', null)
  ) as f(n, source, content, state, revoked_at)
  join public.knowledge_sources s on s.id = ('61000000-0000-4000-8000-0000001510' || lpad(f.source::text, 2, '0'))::uuid
  join public.knowledge_collections c on c.id = s.collection_id;

insert into public.knowledge_review_decisions (organisation_id, source_version_id, decision, reviewer_user_id, reason, decided_at)
select '11111111-1111-4111-8111-111111111111', pg_temp.vid(n), case when n = 18 then 'approve' else 'reject' end,
       '00000000-0000-4000-8000-0000000000a1', 'synthetic reason 151', '2026-03-03T12:00:00Z'
  from unnest(array[11, 13, 16, 18]) n;

insert into public.organisation_roles (id, organisation_id, key, name) values
  ('31000000-0000-4000-8000-000000000151', '11111111-1111-4111-8111-111111111111', 'reviewer_151', 'Knowledge reviewer (151)');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000000151', 'knowledge.review', 'write');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '31000000-0000-4000-8000-000000000151' from public.organisation_memberships m
 where m.organisation_id = '11111111-1111-4111-8111-111111111111' and m.user_id = '00000000-0000-4000-8000-0000000000a2';

set local request.jwt.claim.role = 'authenticated';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out select 'a1_' || n, pg_temp.earlier(n) from generate_series(1, 7) n;
do $do$ begin perform public.clear_tenant_scope(); end $do$;
insert into t_out select 'order', string_agg(right(q.source_version_id::text, 2), ',' order by q.ordinality)
  from public.list_knowledge_review_queue_v2('11111111-1111-4111-8111-111111111111') with ordinality q
 where q.source_version_id::text like '%1510__';
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values ('a2_5', pg_temp.earlier(5)), ('a2_1', pg_temp.earlier(1));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_out values ('a4', pg_temp.earlier(1));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_out values ('a3', pg_temp.earlier(1));
reset role;

create function pg_temp.got(p_case text) returns text
language sql as $fn$ select result from t_out where case_name = p_case $fn$;

select is(pg_temp.got('a1_1'), 'rejected/2026-03-03/' || (select name from public.knowledge_collections where id = '51000000-0000-4000-8000-000000000001'),
  '1 an identical file that was rejected is reported, with the day of the decision and its collection');
select matches(pg_temp.got('a1_2'), '^revoked/2026-02-02/', '2 so is one that was revoked, with the day it was revoked');
select matches(pg_temp.got('a1_3'), '^revoked/2026-04-04/', '3 with several, the latest one is reported, and a deleted copy counts as revoked');
select is(pg_temp.got('a1_4'), 'none', '4 a copy that only failed in processing was never judged, so it is not reported');
select matches(pg_temp.got('a1_5'), '^rejected/2026-03-03/', '5 a copy in another collection counts when the reviewer may read that collection');
select is(pg_temp.got('a2_5'), 'none', '6 a reviewer who may not read that collection is told nothing about it');
select matches(pg_temp.got('a2_1'), '^rejected/', '7 (control) that reviewer does see the copy in a collection they can read');
select is(pg_temp.got('a1_6'), 'none', '8 a copy in another tenant is never reported');
select is(pg_temp.got('a1_7'), 'none', '9 a copy that was approved and later superseded was not withdrawn by anyone');
select is(pg_temp.got('order'), '01,02,03,04,05,06,07', '10 the queue keeps its order, oldest first, and one row per document');
select is(pg_temp.got('a4') || ' ' || pg_temp.got('a3'), '42501 28000', '11 a member who may not review and a suspended one are refused, as before');
select is(
  (select string_agg(r || ':' || has_function_privilege(r, 'public.list_knowledge_review_queue_v2(uuid)', 'execute'), ' ' order by r)
     from unnest(array['anon', 'authenticated', 'service_role']) r),
  'anon:false authenticated:true service_role:false', '12 only signed-in people can ask');

select * from finish();
rollback;
