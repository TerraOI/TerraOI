-- #307 / ADR-0017: list_knowledge_submissions_v1. Slot 088 (COORDINATION.md §6b).
-- Every fixture row is synthetic. Ids end in a three-digit suffix, and most assertions compare the
-- comma-separated suffixes in the order the function returned them, so they pin rows and order.
begin;
create extension if not exists pgtap with schema extensions;

select plan(41);

-- The list as suffixes in returned order, or the sqlstate of a refusal. '' means zero rows.
create function pg_temp.listed(p_organisation_id uuid, p_scope text) returns text
language plpgsql security invoker as $fn$
declare
  v_ids text;
begin
  begin
    select coalesce(string_agg(right(l.id::text, 3), ',' order by l.ordinality), '')
      into v_ids
      from public.list_knowledge_submissions_v1(p_organisation_id, p_scope) with ordinality as l;
    return v_ids;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- ---------------------------------------------------------------- fixtures (as the migration owner)
-- Seed people: a1 tenant admin, in Site A. a2 contributor (knowledge.write), not in Site A.
-- a3 suspended. a4 plain member of both companies, in Site A. b1 in company2.
-- 51..01 is company1's tenant-wide collection, 51..02 its Site A collection, 52..01 company2's.
insert into public.knowledge_submissions (
  id, organisation_id, collection_id, project_id, author_user_id, kind, proposed_text, data_class,
  cited_source_version_ids, state, reviewer_user_id, review_reason, reviewed_at, source_id,
  source_version_id, created_at
) values
  ('d3070000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', null, '00000000-0000-4000-8000-0000000000a2', 'note',
   'Synthetic 307 open note, oldest.', 'public', '{}', 'submitted', null, null, null, null, null,
   '2026-01-01T00:01:00Z'),
  ('d3070000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', null, '00000000-0000-4000-8000-0000000000a2', 'note',
   'Synthetic 307 open note with a citation.', 'public',
   array['71000000-0000-4000-8000-000000000001'::uuid], 'submitted', null, null, null, null, null,
   '2026-01-01T00:02:00Z'),
  ('d3070000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000002', '41000000-0000-4000-8000-000000000001',
   '00000000-0000-4000-8000-0000000000a4', 'note', 'Synthetic 307 Site A note.', 'client_confidential',
   array['71000000-0000-4000-8000-000000000002'::uuid], 'submitted', null, null, null, null, null,
   '2026-01-01T00:03:00Z'),
  ('d3070000-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', null, '00000000-0000-4000-8000-0000000000a1', 'note',
   'Synthetic 307 note by the admin.', 'public', '{}', 'submitted', null, null, null, null, null,
   '2026-01-01T00:04:00Z'),
  ('d3070000-0000-4000-8000-000000000005', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', null, '00000000-0000-4000-8000-0000000000a2', 'note',
   'Synthetic 307 rejected note.', 'public', '{}', 'rejected', '00000000-0000-4000-8000-0000000000a1',
   'Synthetic reason.', '2026-01-02T00:00:00Z', null, null, '2026-01-01T00:05:00Z'),
  ('d3070000-0000-4000-8000-000000000006', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', null, '00000000-0000-4000-8000-0000000000a2', 'note',
   'Synthetic 307 approved note.', 'public', '{}', 'approved', '00000000-0000-4000-8000-0000000000a1',
   null, '2026-01-02T00:00:00Z', '61000000-0000-4000-8000-000000000001',
   '71000000-0000-4000-8000-000000000001', '2026-01-01T00:06:00Z'),
  ('d3070000-0000-4000-8000-000000000007', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', null, '00000000-0000-4000-8000-0000000000a2', 'note',
   'Synthetic 307 withdrawn note.', 'public', '{}', 'withdrawn', null, null, '2026-01-02T00:00:00Z',
   null, null, '2026-01-01T00:07:00Z'),
  -- a2 is not in Site A: this is a submission whose author has since lost the project.
  ('d3070000-0000-4000-8000-000000000008', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000002', '41000000-0000-4000-8000-000000000001',
   '00000000-0000-4000-8000-0000000000a2', 'note', 'Synthetic 307 Site A note by a former member.',
   'client_confidential', '{}', 'submitted', null, null, null, null, null, '2026-01-01T00:08:00Z'),
  ('d3070000-0000-4000-8000-000000000101', '22222222-2222-4222-8222-222222222222',
   '52000000-0000-4000-8000-000000000001', null, '00000000-0000-4000-8000-0000000000b1', 'note',
   'Synthetic 307 company2 note by its owner.', 'public', '{}', 'submitted', null, null, null, null,
   null, '2026-01-01T00:01:00Z'),
  ('d3070000-0000-4000-8000-000000000102', '22222222-2222-4222-8222-222222222222',
   '52000000-0000-4000-8000-000000000001', null, '00000000-0000-4000-8000-0000000000a4', 'note',
   'Synthetic 307 company2 note by a member.', 'public', '{}', 'submitted', null, null, null, null,
   null, '2026-01-01T00:02:00Z');

-- One reviewer role per company, assigned below where a test needs it.
insert into public.organisation_roles (id, organisation_id, key, name) values
  ('31000000-0000-4000-8000-000000000307', '11111111-1111-4111-8111-111111111111', 'reviewer-307', 'Knowledge reviewer 307'),
  ('32000000-0000-4000-8000-000000000307', '22222222-2222-4222-8222-222222222222', 'reviewer-307', 'Knowledge reviewer 307');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000000307', 'knowledge.review', 'write'),
  ('22222222-2222-4222-8222-222222222222', '32000000-0000-4000-8000-000000000307', 'knowledge.review', 'write');

-- ---------------------------------------------------------------- 1-6 shape and grants
select has_function('public', 'list_knowledge_submissions_v1', array['uuid', 'text'],
  '1 list_knowledge_submissions_v1 takes p_organisation_id first (FAQ-0011)');
select is((select prosecdef from pg_proc
            where oid = 'public.list_knowledge_submissions_v1(uuid,text)'::regprocedure), false,
  '2 it is SECURITY INVOKER: the merged policies stay the ceiling');
select is((select provolatile::text from pg_proc
            where oid = 'public.list_knowledge_submissions_v1(uuid,text)'::regprocedure), 'v',
  '3 it is volatile (sets tenant scope)');
select is(has_function_privilege('authenticated',
  'public.list_knowledge_submissions_v1(uuid,text)', 'execute'), true, '4 authenticated may list');
select is(has_function_privilege('anon',
  'public.list_knowledge_submissions_v1(uuid,text)', 'execute'), false, '5 anon may not list');
select is(has_function_privilege('service_role',
  'public.list_knowledge_submissions_v1(uuid,text)', 'execute'), false, '6 service_role may not list');

-- ---------------------------------------------------------------- 7-10 a reviewer in Site A
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'review'), '001,002,003,008',
  '7 review: other people''s open rows, oldest first; not the caller''s own (004), not decided (005-007), not company2');
select is((select concat_ws('|', l.collection_name, coalesce(l.project_id::text, '-'), l.kind, l.proposed_text,
                            l.data_class, l.state, l.cited_source_version_ids::text, l.author_user_id::text,
                            coalesce(l.review_reason, '-'), l.has_more::text)
             from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', 'review') as l
            where l.id = 'd3070000-0000-4000-8000-000000000003'),
  'Site A client data (synthetic)|41000000-0000-4000-8000-000000000001|note|Synthetic 307 Site A note.|'
  || 'client_confidential|submitted|{71000000-0000-4000-8000-000000000002}|'
  || '00000000-0000-4000-8000-0000000000a4|-|false',
  '8 a review row carries its collection, project, text, class, citations and author');
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'own'), '004',
  '9 own: a reviewer''s own list holds only their own row');
select is((select count(*)::int
             from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', 'review') as l
            where l.author_user_id is null or l.author_user_id = auth.uid()), 0,
  '10 every review row names an author, and it is never the caller (#8)');
reset role;

-- ---------------------------------------------------------------- 11-13 no review permission
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'review'), '',
  '11 a plain member gets no review rows, even in their own project');
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'own'), '003',
  '12 a member of two companies sees only this company''s submission');
reset role;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'review'), '',
  '13 knowledge.write alone is not review (FAQ-0015)');

-- ---------------------------------------------------------------- 14-15 own
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'own'), '007,006,005,002,001',
  '14 own: any state, newest first; the Site A row (008) is hidden from an author outside Site A');
select is((select concat_ws('|', l.state, l.review_reason, coalesce(l.author_user_id::text, '-'))
             from public.list_knowledge_submissions_v1('11111111-1111-4111-8111-111111111111', 'own') as l
            where l.id = 'd3070000-0000-4000-8000-000000000005'),
  'rejected|Synthetic reason.|-', '15 own: a rejected row carries its reason and names no author');
reset role;

-- ---------------------------------------------------------------- 16-21 permission and project, one at a time
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '31000000-0000-4000-8000-000000000307'::uuid
  from public.organisation_memberships m
 where m.user_id = '00000000-0000-4000-8000-0000000000a2'
   and m.organisation_id = '11111111-1111-4111-8111-111111111111';
set local role authenticated;
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'review'), '004',
  '16 knowledge.review write: open rows by others, but no Site A row for a reviewer outside Site A');
reset role;

update public.role_permissions set level = 'read'
 where role_id = '31000000-0000-4000-8000-000000000307' and area = 'knowledge.review';
set local role authenticated;
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'review'), '',
  '17 knowledge.review at read is not enough (FAQ-0015)');
reset role;
update public.role_permissions set level = 'write'
 where role_id = '31000000-0000-4000-8000-000000000307' and area = 'knowledge.review';

insert into public.project_memberships (organisation_id, project_id, user_id) values
  ('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001',
   '00000000-0000-4000-8000-0000000000a2');
set local role authenticated;
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'review'), '003,004',
  '18 joining Site A adds its open row by someone else (003), never the reviewer''s own (008)');
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'own'), '008,007,006,005,002,001',
  '19 and the author sees their own Site A row again');
reset role;

update public.projects set status = 'archived' where id = '41000000-0000-4000-8000-000000000001';
set local role authenticated;
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'review'), '004',
  '20 archiving Site A removes its rows from the review list');
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'own'), '007,006,005,002,001',
  '21 and from the author''s own list');
reset role;
update public.projects set status = 'active' where id = '41000000-0000-4000-8000-000000000001';

-- ---------------------------------------------------------------- 22-24 suspended
update public.organisation_memberships set status = 'suspended'
 where user_id = '00000000-0000-4000-8000-0000000000a2'
   and organisation_id = '11111111-1111-4111-8111-111111111111';
set local role authenticated;
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'review'), '28000',
  '22 a suspended reviewer is refused the review list');
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'own'), '28000',
  '23 a suspended author is refused their own list');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'own'), '28000',
  '24 the seeded suspended member is refused');
reset role;

-- ---------------------------------------------------------------- 25-28 another tenant
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '32000000-0000-4000-8000-000000000307'::uuid
  from public.organisation_memberships m
 where m.user_id = '00000000-0000-4000-8000-0000000000b1'
   and m.organisation_id = '22222222-2222-4222-8222-222222222222';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'review'), '28000',
  '25 a company2 reviewer cannot open company1''s review list');
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'own'), '28000',
  '26 nor its own list');
select is(pg_temp.listed('22222222-2222-4222-8222-222222222222', 'review'), '102',
  '27 in company2 they see only company2''s open row by someone else');
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'all'), '28000',
  '28 membership is refused before the scope word is read (FAQ-0011)');
reset role;

-- ---------------------------------------------------------------- 29-32 bad input and no user
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'all'), '22023',
  '29 an unknown scope is refused');
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', null), '22023',
  '30 a null scope is refused');
select is(pg_temp.listed(null, 'own'), '22023', '31 a null organisation is refused');
set local request.jwt.claim.sub = '';
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'own'), '28000',
  '32 a request with no user is refused');
reset role;

-- ---------------------------------------------------------------- 33-41 size limits and ties
-- Three proposals of the largest size the table takes: 200000 characters of 4 bytes, 800000 bytes
-- each. Two fit in 2 MiB, three do not.
insert into public.knowledge_submissions (
  id, organisation_id, collection_id, author_user_id, kind, proposed_text, data_class, created_at)
select ('d3070000-0000-4000-8000-000000000' || n)::uuid, '22222222-2222-4222-8222-222222222222',
       '52000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', 'note',
       repeat(chr(128512), 200000), 'public', '2025-01-01T00:00:00Z'::timestamptz + n * interval '1 second'
  from generate_series(201, 203) as g(n);
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
select is(pg_temp.listed('22222222-2222-4222-8222-222222222222', 'review'), '201,202',
  '33 the list stops before 2 MiB of text');
select is((select bool_and(l.has_more)
             from public.list_knowledge_submissions_v1('22222222-2222-4222-8222-222222222222', 'review') as l),
  true, '34 and says so on every row');
-- The author's own list is newest first, so its cut must drop the oldest proposal (201).
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.listed('22222222-2222-4222-8222-222222222222', 'own'), '102,203,202',
  '35 own: the text cut keeps the newest rows and drops the oldest');
select is((select bool_and(l.has_more)
             from public.list_knowledge_submissions_v1('22222222-2222-4222-8222-222222222222', 'own') as l),
  true, '36 own: and says so on every row');
reset role;

-- 100 small rows at one instant, older than 102: with it, 101 rows are eligible.
delete from public.knowledge_submissions
 where id in ('d3070000-0000-4000-8000-000000000201', 'd3070000-0000-4000-8000-000000000202',
              'd3070000-0000-4000-8000-000000000203');
insert into public.knowledge_submissions (
  id, organisation_id, collection_id, author_user_id, kind, proposed_text, data_class, created_at)
select ('d3070000-0000-4000-8000-000000000' || n)::uuid, '22222222-2222-4222-8222-222222222222',
       '52000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', 'note',
       'Synthetic 307 row ' || n || '.', 'public', '2025-01-01T00:00:00Z'
  from generate_series(300, 399) as g(n);
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
select is(pg_temp.listed('22222222-2222-4222-8222-222222222222', 'review'),
  (select string_agg(n::text, ',' order by n) from generate_series(300, 399) as g(n)),
  '37 at most 100 rows; rows of the same instant come in id order');
select is((select bool_and(l.has_more)
             from public.list_knowledge_submissions_v1('22222222-2222-4222-8222-222222222222', 'review') as l),
  true, '38 the 101st row is reported as has_more');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.listed('22222222-2222-4222-8222-222222222222', 'own'),
  '102,' || (select string_agg(n::text, ',' order by n) from generate_series(300, 398) as g(n)),
  '39 own: the row cut keeps the newest row (102) and drops the last one (399)');
select is((select bool_and(l.has_more)
             from public.list_knowledge_submissions_v1('22222222-2222-4222-8222-222222222222', 'own') as l),
  true, '40 own: the 101st row is reported as has_more');
reset role;
delete from public.knowledge_submissions where id = 'd3070000-0000-4000-8000-000000000399';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
select is((select count(*)::text || ' ' || bool_or(l.has_more)::text
             from public.list_knowledge_submissions_v1('22222222-2222-4222-8222-222222222222', 'review') as l),
  '100 false', '41 exactly 100 rows is a complete list');
reset role;

select * from finish();
rollback;
