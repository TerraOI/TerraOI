-- T-302 / #683: the submission queue says that an identical note or document was rejected or revoked before,
-- and when. Migration: supabase/migrations/20261226020000_note_earlier_copy.sql. What the list itself returns: 088.
--
-- …a1 is company1's admin and in Site A. …a2 gets a review role and is not in Site A. …a4 writes the notes.
-- Collections: 51…01 tenant-wide and public, 51…02 Site A and confidential, 52…01 company2. Published versions:
-- 71…01 in 51…01, 71…02 in 51…02, and e171…01 in 51…01 but limited to Site A by a binding. Each case is one open note and its earlier copies. All rows are synthetic.
begin;
create extension if not exists pgtap with schema extensions;

select plan(24);

create function pg_temp.body(p_case text) returns text
language sql immutable as $fn$ select 'Synthetic 171 ' || p_case || ', geprüft.' $fn$;
-- The hash as review_knowledge_submission_v1 writes it.
create function pg_temp.hash(p_case text) returns text
language sql stable as $fn$ select encode(extensions.digest(convert_to(pg_temp.body(p_case), 'utf8'), 'sha256'), 'hex') $fn$;

-- 'outcome/day/collection' of the open note of a case in the caller's list, 'none' without an earlier copy,
-- 'absent' when the note is not listed, or the SQLSTATE.
create function pg_temp.earlier(p_case text, p_scope text default 'review') returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_answer text;
begin
  perform public.clear_tenant_scope();
  select case when num_nulls(l.earlier_outcome, l.earlier_at, l.earlier_collection_name) = 3 then 'none'
              else concat_ws('/', l.earlier_outcome, coalesce(to_char(l.earlier_at at time zone 'UTC', 'YYYY-MM-DD'), '?'),
                             l.earlier_collection_name) end into v_answer
    from public.list_knowledge_submissions_v2('11111111-1111-4111-8111-111111111111', p_scope) l
   where l.proposed_text = pg_temp.body(p_case);
  return coalesce(v_answer, 'absent');
exception when others then
  return sqlstate::text;
end;
$fn$;

insert into public.organisation_roles (id, organisation_id, key, name) values
  ('31000000-0000-4000-8000-000000000171', '11111111-1111-4111-8111-111111111111', 'reviewer_171', 'Knowledge reviewer (171)');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000000171', 'knowledge.review', 'write');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '31000000-0000-4000-8000-000000000171' from public.organisation_memberships m
 where m.organisation_id = '11111111-1111-4111-8111-111111111111' and m.user_id = '00000000-0000-4000-8000-0000000000a2';

-- Earlier copies that are versions. `cites` marks an approved note, with the version it cites.
create temp table t_version on commit drop as
select f.*, gen_random_uuid() as source_id, gen_random_uuid() as submission_id,
       case when f.name = 'limited' then 'e1710000-0000-4000-8000-000000000001'::uuid else gen_random_uuid() end as id
  from (values
    ('document', '51000000-0000-4000-8000-000000000001'::uuid, 'revoked', '2026-02-02T12:00:00Z'::timestamptz, null::uuid),
    ('declined', '51000000-0000-4000-8000-000000000001', 'failed', null, null),
    ('several', '51000000-0000-4000-8000-000000000001', 'deleted', '2026-04-04T12:00:00Z', null),
    ('rejected-last', '51000000-0000-4000-8000-000000000001', 'revoked', '2026-02-02T12:00:00Z', null),
    ('processing', '51000000-0000-4000-8000-000000000001', 'failed', null, null),
    ('live', '51000000-0000-4000-8000-000000000001', 'published', null, null),
    ('bound', '51000000-0000-4000-8000-000000000001', 'revoked', '2026-02-02T12:00:00Z', null),
    ('limited', '51000000-0000-4000-8000-000000000001', 'published', null, null),
    ('note-cites', '51000000-0000-4000-8000-000000000001', 'revoked', '2026-02-02T12:00:00Z', 'e1710000-0000-4000-8000-000000000001'),
    ('note-below', '51000000-0000-4000-8000-000000000001', 'revoked', '2026-02-02T12:00:00Z', '71000000-0000-4000-8000-000000000002')
  ) as f(name, collection_id, state, revoked_at, cites);
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
select t.source_id, '11111111-1111-4111-8111-111111111111', t.collection_id,
       case when t.cites is null then 'upload' else 'note' end,
       case when t.cites is null then 'synthetic-171-' || t.name else 'knowledge_submission/' || t.submission_id end,
       '00000000-0000-4000-8000-0000000000a4'
  from t_version t;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                    data_class, content_hash, object_ref, state, parser_generation, published_at, revoked_at)
select t.id, c.organisation_id, t.source_id, c.id, 1, '00000000-0000-4000-8000-0000000000a4', c.data_class,
       pg_temp.hash(t.name), 'knowledge/171/' || t.name, t.state, 'v1',
       case when t.state = 'published' then now() end, t.revoked_at
  from t_version t join public.knowledge_collections c on c.id = t.collection_id;
insert into public.knowledge_review_decisions (organisation_id, source_version_id, decision, reviewer_user_id, reason, decided_at)
select '11111111-1111-4111-8111-111111111111', t.id, 'reject', '00000000-0000-4000-8000-0000000000a1',
       'synthetic reason 171', '2026-03-03T12:00:00Z' from t_version t where t.name = 'declined';
insert into public.source_acl_bindings (organisation_id, source_id, project_id)
select '11111111-1111-4111-8111-111111111111', t.source_id, '41000000-0000-4000-8000-000000000001'
  from t_version t where t.name in ('bound', 'limited');

-- Submissions: one open note per case, then the earlier ones.
insert into public.knowledge_submissions (id, organisation_id, collection_id, author_user_id, kind, proposed_text,
  data_class, cited_source_version_ids, state, reviewer_user_id, reviewed_at, source_id, source_version_id, created_at)
select gen_random_uuid(), c.organisation_id, c.id, '00000000-0000-4000-8000-0000000000a4', 'note', pg_temp.body(f.name),
       c.data_class, coalesce(f.cites, '{}'), f.state, case when f.state = 'rejected' then '00000000-0000-4000-8000-0000000000a1'::uuid end,
       f.at, null, null, '2026-01-01T00:00:00Z'::timestamptz + make_interval(mins => f.n::int)
  from (
    select o.name, o.n, '51000000-0000-4000-8000-000000000001'::uuid as collection_id, 'submitted' as state,
           null::timestamptz as at, case when o.name = 'hidden' then array['71000000-0000-4000-8000-000000000002'::uuid] end as cites
      from unnest(array['rejected', 'document', 'declined', 'several', 'rejected-last', 'withdrawn', 'processing', 'live',
                        'project', 'cites', 'cites-revoked', 'note-cites', 'note-below', 'bound', 'foreign', 'spacing', 'hidden'])
           with ordinality as o(name, n)
    union all
    select * from (values
      ('rejected', 100, '51000000-0000-4000-8000-000000000001'::uuid, 'rejected', '2026-03-03T12:00:00Z'::timestamptz, null::uuid[]),
      ('several', 101, '51000000-0000-4000-8000-000000000001', 'rejected', '2026-03-03T12:00:00Z', null),
      ('rejected-last', 102, '51000000-0000-4000-8000-000000000001', 'rejected', '2026-05-05T12:00:00Z', null),
      ('withdrawn', 103, '51000000-0000-4000-8000-000000000001', 'withdrawn', '2026-03-03T12:00:00Z', null),
      ('project', 104, '51000000-0000-4000-8000-000000000002', 'rejected', '2026-03-03T12:00:00Z', null),
      ('cites', 105, '51000000-0000-4000-8000-000000000001', 'rejected', '2026-03-03T12:00:00Z',
       array['71000000-0000-4000-8000-000000000001'::uuid, '71000000-0000-4000-8000-000000000002']),
      ('cites-revoked', 106, '51000000-0000-4000-8000-000000000001', 'rejected', '2026-03-03T12:00:00Z',
       array['71000000-0000-4000-8000-000000000001'::uuid, (select t.id from t_version t where t.name = 'document')]),
      ('foreign', 107, '52000000-0000-4000-8000-000000000001', 'rejected', '2026-03-03T12:00:00Z', null),
      ('spacing, geprüft. ', 108, '51000000-0000-4000-8000-000000000001', 'rejected', '2026-03-03T12:00:00Z', null)
    ) as e(name, n, collection_id, state, at, cites)
  ) as f
  join public.knowledge_collections c on c.id = f.collection_id;
insert into public.knowledge_submissions (id, organisation_id, collection_id, author_user_id, kind, proposed_text,
  data_class, cited_source_version_ids, state, reviewer_user_id, reviewed_at, source_id, source_version_id)
select t.submission_id, c.organisation_id, c.id, '00000000-0000-4000-8000-0000000000a4', 'note', pg_temp.body(t.name),
       c.data_class, array[t.cites], 'approved', '00000000-0000-4000-8000-0000000000a1', now(), t.source_id, t.id
  from t_version t join public.knowledge_collections c on c.id = t.collection_id where t.cites is not null;

create temp table t_out (case_name text, result text);
grant insert, select on t_out to authenticated;
create function pg_temp.got(p_case text) returns text
language sql as $fn$ select result from t_out where case_name = p_case $fn$;

set local request.jwt.claim.role = 'authenticated';
set local role authenticated;
-- A note that went through the real submit, approve and revoke, then the same text again.
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_out select 'first', public.submit_employee_knowledge_v1('11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000001', 'note', pg_temp.body('real'), 'public')::text;
insert into t_out select 'author', pg_temp.earlier('rejected');
insert into t_out select 'author_helper', count(*)::text
  from public.earlier_decided_copies(array[pg_temp.hash('rejected')]);
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
-- A reviewer's own note: their own list says nothing about the copy that they can read.
select public.submit_employee_knowledge_v1('11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000001', 'note', pg_temp.body('rejected'), 'public');
insert into t_out select 'own', pg_temp.earlier('rejected', 'own');
insert into t_out select 'approved', public.review_knowledge_submission_v1('11111111-1111-4111-8111-111111111111',
  pg_temp.got('first')::uuid, 'approve')::text;
reset role;
insert into t_out select 'source', s.source_id::text from public.knowledge_submissions s where s.id = pg_temp.got('first')::uuid;
set local role authenticated;
select public.revoke_source_v1('11111111-1111-4111-8111-111111111111', pg_temp.got('source')::uuid, 'Synthetic 171.');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_out select 'second', public.submit_employee_knowledge_v1('11111111-1111-4111-8111-111111111111',
  '51000000-0000-4000-8000-000000000001', 'note', pg_temp.body('real'), 'public')::text;

create function pg_temp.collect(p_who text) returns void
language sql security invoker as $fn$
  insert into t_out select p_who || ' ' || n, pg_temp.earlier(n)
    from unnest(array['rejected', 'document', 'declined', 'several', 'rejected-last', 'withdrawn', 'processing', 'live', 'project',
                      'cites', 'cites-revoked', 'note-cites', 'note-below', 'bound', 'foreign', 'spacing', 'hidden', 'real']) n
$fn$;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select pg_temp.collect('a1');
insert into t_out select 'helper', string_agg(e.outcome, ',')
  from public.earlier_decided_copies(array[pg_temp.hash('rejected'), pg_temp.hash('rejected'), null]) e;
do $do$ begin perform public.clear_tenant_scope(); end $do$;
insert into t_out select 'helper_unscoped', count(*)::text
  from public.earlier_decided_copies(array[pg_temp.hash('rejected')]);
insert into t_out select 'v1', jsonb_agg(to_jsonb(l))::text
  from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', 'review') with ordinality l;
insert into t_out select 'v2', jsonb_agg(to_jsonb(l) - 'earlier_outcome' - 'earlier_at' - 'earlier_collection_name')::text
  from public.list_knowledge_submissions_v2('11111111-1111-4111-8111-111111111111', 'review') with ordinality l;
insert into t_out select 'scope', pg_temp.earlier('rejected', 'all');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select pg_temp.collect('a2');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_out select 'suspended', pg_temp.earlier('rejected');
reset role;

select is(pg_temp.got('a1 rejected'), 'rejected/2026-03-03/UAV reference library (synthetic)',
  '1 a rejected note with the same text is reported, with the day and its collection');
select matches(pg_temp.got('a1 real'), '^revoked/', '2 so is a note that was approved and then revoked: both sides hash the text as the approval does');
select matches(pg_temp.got('a1 document'), '^revoked/2026-02-02/', '3 and a revoked document with the same content');
select matches(pg_temp.got('a1 declined'), '^rejected/2026-03-03/', '4 and a document that a reviewer rejected');
select matches(pg_temp.got('a1 several'), '^revoked/2026-04-04/', '5 the latest one is reported, and a deleted version counts as revoked');
select matches(pg_temp.got('a1 rejected-last'), '^rejected/2026-05-05/', '6 also when the latest one is the rejected note');
select is(pg_temp.got('a1 withdrawn'), 'none', '7 a withdrawn note was judged by nobody');
select is(pg_temp.got('a1 processing') || ' ' || pg_temp.got('a1 live'), 'none none', '8 nor was a version that failed in processing, and a live one was not refused');
select is(pg_temp.got('a1 spacing'), 'none', '9 a text that differs by one space is another text');
select is(pg_temp.got('a1 foreign'), 'none', '10 a copy in another tenant is never reported');
select matches(pg_temp.got('a1 project') || pg_temp.got('a2 project'), '^rejected/2026-03-03/[^/]*none$', '11 a copy in a project''s collection is reported to its members only');
select matches(pg_temp.got('a1 cites') || pg_temp.got('a2 cites'), '^rejected/2026-03-03/[^/]*none$', '12 a rejected note is reported only to a reviewer who can read every version it cites');
select is(pg_temp.got('a1 cites-revoked'), 'none', '13 and to nobody once a version it cites is revoked');
select matches(pg_temp.got('a1 note-cites') || pg_temp.got('a2 note-cites'), '^revoked/2026-02-02/[^/]*none$', '14 the same holds for an approved note that was revoked');
select is(pg_temp.got('a1 note-below'), 'none', '15 which also stays unmentioned when a version it cites has a higher class than the note (#938)');
select matches(pg_temp.got('a1 bound') || pg_temp.got('a2 bound'), '^revoked/2026-02-02/[^/]*none$', '16 a document limited to a project is reported to its members only');
select matches(pg_temp.got('a2 rejected'), '^rejected/', '17 (control) the reviewer outside the project does get the notice for a copy they can read');
select is(pg_temp.got('a1 hidden') || ' ' || pg_temp.got('a2 hidden'), 'none absent', '18 an open note that cites an unreadable version stays off the list (#673)');
select is(pg_temp.got('v2'), pg_temp.got('v1'), '19 v2 returns the rows, columns and order of v1');
select is(pg_temp.got('own'), 'none', '20 the own list carries no notice, also for a reviewer');
select is(pg_temp.got('author') || ' ' || pg_temp.got('suspended') || ' ' || pg_temp.got('scope'), 'absent 28000 22023', '21 who may read the list does not change');
select is(pg_temp.got('author_helper') || ' ' || pg_temp.got('helper') || ' ' || pg_temp.got('helper_unscoped'), '0 rejected 0',
  '22 asked directly, the helper answers only a reviewer in a tenant scope, once per text');
select is(
  (select string_agg(r || ':' || has_function_privilege(r, f, 'execute'), ' ' order by f, r)
     from unnest(array['anon', 'authenticated', 'service_role']) r,
          unnest(array['public.earlier_decided_copies(text[])', 'public.list_knowledge_submissions_v2(uuid, text)']) f),
  'anon:false authenticated:true service_role:false anon:false authenticated:true service_role:false', '23 only signed-in people can ask');
select is((select prosecdef from pg_proc where oid = 'public.list_knowledge_submissions_v2(uuid, text)'::regprocedure), false,
  '24 the list runs as the caller, so the read policies stay its ceiling');

select * from finish();
rollback;
