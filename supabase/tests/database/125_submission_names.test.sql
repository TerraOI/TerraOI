-- #824 / ADR-0021: knowledge_submission_names_v1 and submission_author_name. Slot 125 (COORDINATION.md §6b).
-- Every fixture row is synthetic.
begin;
create extension if not exists pgtap with schema extensions;

select plan(37);

-- The names read as one text per submission, or the sqlstate of a refusal.
create function pg_temp.names(p_organisation_id uuid, p_scope text, p_submission uuid) returns text
language plpgsql security invoker as $fn$
declare
  v_text text;
begin
  begin
    select concat_ws('|', coalesce(n.author_name, '-'), coalesce(n.project_name, '-'), n.cited_sources::text)
      into v_text
      from public.knowledge_submission_names_v1(p_organisation_id, p_scope) as n
     where n.submission_id = p_submission;
    return coalesce(v_text, '');
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.listed(p_organisation_id uuid, p_scope text) returns text
language plpgsql security invoker as $fn$
declare
  v_ids text;
begin
  begin
    select coalesce(string_agg(right(n.submission_id::text, 3), ',' order by n.ordinality), '')
      into v_ids
      from public.knowledge_submission_names_v1(p_organisation_id, p_scope) with ordinality as n;
    return v_ids;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.author(p_submission uuid) returns text
language plpgsql security invoker as $fn$
declare
  v_name text;
begin
  begin
    select public.submission_author_name(p_submission) into v_name;
    return coalesce(v_name, '-');
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- ---------------------------------------------------------------- fixtures (as the migration owner)
-- Seed people: a1 tenant admin, in Site A. a2 contributor, not in Site A. a3 suspended.
-- a4 plain member of both companies, in Site A. b1 in company2.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000824', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-824-upload', '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000000825', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000002', 'upload', 'synthetic-824-site', '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000000826', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'form_submission', 'synthetic-824-form', '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000000827', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'note', 'synthetic-824-note', '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000000828', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-824-bound', '00000000-0000-4000-8000-0000000000a1'),
  ('62000000-0000-4000-8000-000000000824', '22222222-2222-4222-8222-222222222222',
   '52000000-0000-4000-8000-000000000001', 'upload', 'synthetic-824-other', '00000000-0000-4000-8000-0000000000b1');

insert into public.source_versions (
  id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
  object_ref, state, parser_generation, payload, published_at
) values
  ('71000000-0000-4000-8000-000000000824', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000824', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('8241', 16),
   'knowledge/11111111-1111-4111-8111-111111111111/uploads/82400000-0000-4000-8000-000000000001/object',
   'published', 'v1', '{"filename": "synthetic-824-manual.pdf"}'::jsonb, now()),
  ('71000000-0000-4000-8000-000000000825', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000825', '51000000-0000-4000-8000-000000000002', 1,
   '00000000-0000-4000-8000-0000000000a1', 'client_confidential', repeat('8242', 16),
   'knowledge/11111111-1111-4111-8111-111111111111/uploads/82400000-0000-4000-8000-000000000002/object',
   'published', 'v1', '{"filename": "synthetic-824-site-a.pdf"}'::jsonb, now()),
  ('71000000-0000-4000-8000-000000000826', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000826', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('8243', 16),
   'knowledge/forms/11111111-1111-4111-8111-111111111111/82400000-0000-4000-8000-000000000003.json',
   'published', 'v1', '{"name": "Synthetic 824 checklist"}'::jsonb, now()),
  ('71000000-0000-4000-8000-000000000827', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000827', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('8244', 16),
   'knowledge/submissions/11111111-1111-4111-8111-111111111111/82400000-0000-4000-8000-000000000004.json',
   'published', 'v1', '{"kind": "note"}'::jsonb, now()),
  ('71000000-0000-4000-8000-000000000828', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000828', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('8245', 16),
   'knowledge/11111111-1111-4111-8111-111111111111/uploads/82400000-0000-4000-8000-000000000005/object',
   'published', 'v1', '{"filename": "synthetic-824-bound.pdf"}'::jsonb, now()),
  ('71000000-0000-4000-8000-000000000829', '11111111-1111-4111-8111-111111111111',
   '61000000-0000-4000-8000-000000000824', '51000000-0000-4000-8000-000000000001', 2,
   '00000000-0000-4000-8000-0000000000a1', 'public', repeat('8246', 16),
   'knowledge/11111111-1111-4111-8111-111111111111/uploads/82400000-0000-4000-8000-000000000006/object',
   'published', 'v1', '{"filename": "synthetic-824-revoked.pdf"}'::jsonb, now()),
  ('72000000-0000-4000-8000-000000000824', '22222222-2222-4222-8222-222222222222',
   '62000000-0000-4000-8000-000000000824', '52000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000b1', 'public', repeat('8247', 16),
   'knowledge/22222222-2222-4222-8222-222222222222/uploads/82400000-0000-4000-8000-000000000007/object',
   'published', 'v1', '{"filename": "synthetic-824-company2.pdf"}'::jsonb, now());

insert into public.source_acl_bindings (organisation_id, source_id, project_id) values
  ('11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000828',
   '41000000-0000-4000-8000-000000000001');

insert into public.knowledge_submissions (
  id, organisation_id, collection_id, project_id, author_user_id, kind, proposed_text, data_class,
  cited_source_version_ids, state, created_at
) values
  -- Tenant-wide submission by a2, citing a readable upload, a Site A source, a form, a note and a bound
  -- source. a1 can read all of them. a2 is not in Site A.
  ('d8240000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', null, '00000000-0000-4000-8000-0000000000a2', 'note',
   'Synthetic 824 open note.', 'public',
   array['71000000-0000-4000-8000-000000000824'::uuid, '71000000-0000-4000-8000-000000000825'::uuid,
         '71000000-0000-4000-8000-000000000826'::uuid, '71000000-0000-4000-8000-000000000827'::uuid,
         '71000000-0000-4000-8000-000000000828'::uuid],
   'submitted', '2026-01-01T00:01:00Z'),
  -- Site A submission by a4.
  ('d8240000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000002', '41000000-0000-4000-8000-000000000001',
   '00000000-0000-4000-8000-0000000000a4', 'note', 'Synthetic 824 Site A note.', 'client_confidential',
   array['71000000-0000-4000-8000-000000000825'::uuid], 'submitted', '2026-01-01T00:02:00Z'),
  -- a1's own submission.
  ('d8240000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', null, '00000000-0000-4000-8000-0000000000a1', 'note',
   'Synthetic 824 own note.', 'public', '{}', 'submitted', '2026-01-01T00:03:00Z'),
  -- a1's own submission, citing a company2 version and a version that will be revoked. A reviewer who
  -- cannot read a cited source does not see the note (#673, 138), so its author is who reads these.
  ('d8240000-0000-4000-8000-000000000005', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', null, '00000000-0000-4000-8000-0000000000a1', 'note',
   'Synthetic 824 own note with unreadable citations.', 'public',
   array['72000000-0000-4000-8000-000000000824'::uuid, '71000000-0000-4000-8000-000000000829'::uuid],
   'submitted', '2026-01-01T00:05:00Z'),
  -- company2 submission by a4, citing company2's source.
  ('d8240000-0000-4000-8000-000000000101', '22222222-2222-4222-8222-222222222222',
   '52000000-0000-4000-8000-000000000001', null, '00000000-0000-4000-8000-0000000000a4', 'note',
   'Synthetic 824 company2 note.', 'public',
   array['72000000-0000-4000-8000-000000000824'::uuid], 'submitted', '2026-01-01T00:01:00Z');

insert into public.organisation_roles (id, organisation_id, key, name) values
  ('31000000-0000-4000-8000-000000000824', '11111111-1111-4111-8111-111111111111', 'reviewer-824', 'Knowledge reviewer 824'),
  ('32000000-0000-4000-8000-000000000824', '22222222-2222-4222-8222-222222222222', 'reviewer-824', 'Knowledge reviewer 824');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000000824', 'knowledge.review', 'write'),
  ('22222222-2222-4222-8222-222222222222', '32000000-0000-4000-8000-000000000824', 'knowledge.review', 'write');

-- ---------------------------------------------------------------- 1-7 shape and grants
select has_function('public', 'knowledge_submission_names_v1', array['uuid', 'text'],
  '1 knowledge_submission_names_v1 takes p_organisation_id first (FAQ-0011)');
select is((select prosecdef from pg_proc
            where oid = 'public.knowledge_submission_names_v1(uuid,text)'::regprocedure), false,
  '2 the names read is SECURITY INVOKER: projects and sources stay under the caller''s RLS');
select is((select provolatile::text from pg_proc
            where oid = 'public.knowledge_submission_names_v1(uuid,text)'::regprocedure), 'v',
  '3 the names read is volatile (sets tenant scope)');
select is(has_function_privilege('authenticated',
  'public.knowledge_submission_names_v1(uuid,text)', 'execute'), true, '4 authenticated may read names');
select is(has_function_privilege('anon',
  'public.knowledge_submission_names_v1(uuid,text)', 'execute'), false, '5 anon may not read names');
select is(has_function_privilege('service_role',
  'public.knowledge_submission_names_v1(uuid,text)', 'execute'), false, '6 service_role may not read names');
select is(has_function_privilege('anon',
  'public.submission_author_name(uuid)', 'execute'), false, '7 anon may not execute submission_author_name');

-- ---------------------------------------------------------------- 8-12 a reviewer who can read Site A
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'review'), '001,002',
  '8 review names cover the same rows as the review list');
select is((select n.author_name
             from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'review') as n
            where n.submission_id = 'd8240000-0000-4000-8000-000000000001'),
  'Company1 Field', '9 the review queue names the author');
select is((select n.project_name
             from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'review') as n
            where n.submission_id = 'd8240000-0000-4000-8000-000000000002'),
  'Site A survey', '10 the review queue names the project');
select is((select n.cited_sources -> 0 ->> 'source_title'
             from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'review') as n
            where n.submission_id = 'd8240000-0000-4000-8000-000000000001'),
  'synthetic-824-manual.pdf', '11 a readable cited upload shows its filename');
select is((select concat_ws('|', n.cited_sources -> 2 ->> 'source_title', n.cited_sources -> 3 ->> 'source_kind')
             from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'review') as n
            where n.submission_id = 'd8240000-0000-4000-8000-000000000001'),
  'Synthetic 824 checklist|note', '12 a readable form shows its template name, and a readable note its kind');
reset role;

-- ---------------------------------------------------------------- 13-17 another tenant's cited source
-- a1 is a member of company1 only. The company2 version is cited by id only.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is((select (n.cited_sources -> 0)::text
             from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'own') as n
            where n.submission_id = 'd8240000-0000-4000-8000-000000000005'),
  '{"readable": false, "source_kind": null, "source_title": null, "version_number": null, "source_version_id": "72000000-0000-4000-8000-000000000824"}',
  '13 another tenant''s cited version reveals no title');
select is(pg_temp.listed('22222222-2222-4222-8222-222222222222', 'review'), '28000',
  '14 a company1 reviewer cannot read company2''s names');
reset role;

-- a4 belongs to both tenants. Under company2, company1's names are not returned.
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '32000000-0000-4000-8000-000000000824'::uuid
  from public.organisation_memberships m
 where m.user_id = '00000000-0000-4000-8000-0000000000b1'
   and m.organisation_id = '22222222-2222-4222-8222-222222222222';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.listed('22222222-2222-4222-8222-222222222222', 'own'), '101',
  '15 a member of two tenants reads only the scoped tenant''s names');
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'review'), '',
  '16 a member who may not review gets no review names');
select is(pg_temp.author('d8240000-0000-4000-8000-000000000001'), '-',
  '17 a member who may not review cannot ask the author helper for a name');
reset role;

-- ---------------------------------------------------------------- 18-22 another project
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '31000000-0000-4000-8000-000000000824'::uuid
  from public.organisation_memberships m
 where m.user_id = '00000000-0000-4000-8000-0000000000a2'
   and m.organisation_id = '11111111-1111-4111-8111-111111111111';
-- a2 is now a reviewer outside Site A. Submission 001 is a2's own and cites Site A sources. 004 is a
-- tenant-wide submission by someone else that cites them, so a2 does not see it (#673).
insert into public.knowledge_submissions (
  id, organisation_id, collection_id, project_id, author_user_id, kind, proposed_text, data_class,
  cited_source_version_ids, state, created_at
) values
  ('d8240000-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111111',
   '51000000-0000-4000-8000-000000000001', null, '00000000-0000-4000-8000-0000000000a4', 'note',
   'Synthetic 824 note citing Site A.', 'public',
   array['71000000-0000-4000-8000-000000000825'::uuid, '71000000-0000-4000-8000-000000000828'::uuid],
   'submitted', '2026-01-01T00:04:00Z');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'review'), '003',
  '18 a reviewer outside Site A sees names only for rows they may review, not for a note citing Site A (#673)');
select is((select (n.cited_sources -> 1)::text
             from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'own') as n
            where n.submission_id = 'd8240000-0000-4000-8000-000000000001'),
  '{"readable": false, "source_kind": null, "source_title": null, "version_number": null, "source_version_id": "71000000-0000-4000-8000-000000000825"}',
  '19 a cited source of another project reveals no title');
select is((select (n.cited_sources -> 4)::text
             from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'own') as n
            where n.submission_id = 'd8240000-0000-4000-8000-000000000001'),
  '{"readable": false, "source_kind": null, "source_title": null, "version_number": null, "source_version_id": "71000000-0000-4000-8000-000000000828"}',
  '20 a cited source bound to another project reveals no title');
select is(pg_temp.author('d8240000-0000-4000-8000-000000000002'), '-',
  '21 the author helper names no author of a submission in another project');
select is(pg_temp.author('d8240000-0000-4000-8000-000000000003') || ',' || pg_temp.author('d8240000-0000-4000-8000-000000000004'),
  'Company1 Owner,-', '22 the author helper names the author of a submission the caller may review, not of one that cites Site A');
reset role;

-- ---------------------------------------------------------------- 23-26 revoked, superseded, author gone
update public.source_versions set state = 'revoked', revoked_at = now()
 where id = '71000000-0000-4000-8000-000000000829';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is((select (n.cited_sources -> 1)::text
             from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'own') as n
            where n.submission_id = 'd8240000-0000-4000-8000-000000000005'),
  '{"readable": false, "source_kind": null, "source_title": null, "version_number": null, "source_version_id": "71000000-0000-4000-8000-000000000829"}',
  '23 a revoked cited version reveals no title');
reset role;

update public.source_versions set state = 'superseded'
 where id = '71000000-0000-4000-8000-000000000824';
set local role authenticated;
select is((select n.cited_sources -> 0 ->> 'source_title'
             from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'review') as n
            where n.submission_id = 'd8240000-0000-4000-8000-000000000001'),
  'synthetic-824-manual.pdf',
  '24 a superseded version the caller may still read keeps its title');
reset role;

update public.organisation_memberships set status = 'suspended'
 where user_id = '00000000-0000-4000-8000-0000000000a2'
   and organisation_id = '11111111-1111-4111-8111-111111111111';
set local role authenticated;
select is((select coalesce(n.author_name, '-')
             from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'review') as n
            where n.submission_id = 'd8240000-0000-4000-8000-000000000001'),
  '-', '25 a suspended author is not named');
reset role;
update public.organisation_memberships set status = 'active'
 where user_id = '00000000-0000-4000-8000-0000000000a2'
   and organisation_id = '11111111-1111-4111-8111-111111111111';

update public.profiles set display_name = null
 where id = '00000000-0000-4000-8000-0000000000a2';
set local role authenticated;
select is((select coalesce(n.author_name, '-')
             from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'review') as n
            where n.submission_id = 'd8240000-0000-4000-8000-000000000001'),
  '-', '26 an author with no display name is not named by email');
reset role;
update public.profiles set display_name = 'Company1 Field'
 where id = '00000000-0000-4000-8000-0000000000a2';

-- ---------------------------------------------------------------- 27-30 own scope and refusals
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is((select coalesce(n.author_name, '-')
             from public.knowledge_submission_names_v1('11111111-1111-4111-8111-111111111111', 'own') as n
            where n.submission_id = 'd8240000-0000-4000-8000-000000000003'),
  '-', '27 own names carry no author name');
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'all'), '22023',
  '28 an unknown scope is refused');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'own'), '28000',
  '29 a suspended member is refused');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
select is(pg_temp.listed('11111111-1111-4111-8111-111111111111', 'review'), '28000',
  '30 another tenant''s member is refused');
reset role;

-- ---------------------------------------------------------------- 31-36 helper limits
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
do $$ begin perform public.set_tenant_scope('11111111-1111-4111-8111-111111111111'); end $$;
select is(pg_temp.author('d8240000-0000-4000-8000-000000000003'), '-',
  '31 the author helper does not name the caller''s own submission');
select is(pg_temp.author('d8240000-0000-4000-8000-000000000101'), '-',
  '32 the author helper does not name another tenant''s author');
select is((select count(*)::int from public.profiles where id = '00000000-0000-4000-8000-0000000000a2'), 0,
  '33 profiles itself stays closed: a reviewer still cannot read a co-worker''s profile');
reset role;

-- The helper is the only new door, and it is closed to anon and service_role.
select is(has_function_privilege('service_role',
  'public.submission_author_name(uuid)', 'execute'), false, '34 service_role may not execute the author helper');
select is(has_function_privilege('authenticated',
  'public.submission_author_name(uuid)', 'execute'), true, '35 authenticated may execute the author helper');
select is((select prosecdef from pg_proc
            where oid = 'public.submission_author_name(uuid)'::regprocedure), true,
  '36 the author helper is SECURITY DEFINER, because profiles_read_own admits only the caller');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select public.review_knowledge_submission_v1(
  '11111111-1111-4111-8111-111111111111',
  'd8240000-0000-4000-8000-000000000001',
  'reject',
  'Synthetic 824 reject.');
do $$ begin perform public.set_tenant_scope('11111111-1111-4111-8111-111111111111'); end $$;
select is(pg_temp.author('d8240000-0000-4000-8000-000000000001'), '-',
  '37 a decided submission is not named');
reset role;

select * from finish();
rollback;
