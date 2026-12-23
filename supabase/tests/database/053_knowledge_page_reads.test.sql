-- #554 / ADR-0019: list_upload_collections_v1 and list_knowledge_review_queue_v1. Slot 053.
-- Migration: supabase/migrations/20261223150000_knowledge_page_reads.sql.
-- Both are SECURITY DEFINER, so RLS does not filter them: every refusal below is the body's own work.
--
-- Seed people: a1 tenant admin (knowledge.admin), in Site A. a2 contributor (knowledge.write), not in
-- Site A. a3 suspended. a4 plain member, in Site A, active in both companies. b1 company2 admin.
-- Collections: 51..01 company1 tenant-wide, 51..02 Site A, 52..01 company2 tenant-wide, 52..02 company2 X-ray.
-- Every fixture row is synthetic. Version ids are 71…0530NN and tests compare the last two digits.
begin;
create extension if not exists pgtap with schema extensions;

select plan(36);

-- ---------------------------------------------------------------- helpers
-- The answer in returned order, '' for no rows, or the SQLSTATE of a refusal. No scope is carried in.
create function pg_temp.uploads(p_organisation_id uuid) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_answer text;
begin
  perform public.clear_tenant_scope();
  select coalesce(string_agg(left(l.id::text, 2) || right(l.id::text, 2), ',' order by l.id), '') into v_answer
    from public.list_upload_collections_v1(p_organisation_id) l;
  return v_answer;
exception when others then
  return sqlstate::text;
end;
$fn$;

create function pg_temp.queue(p_organisation_id uuid) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_answer text;
begin
  perform public.clear_tenant_scope();
  select coalesce(string_agg(right(l.source_version_id::text, 2), ',' order by l.ordinality), '') into v_answer
    from public.list_knowledge_review_queue_v1(p_organisation_id) with ordinality as l;
  return v_answer;
exception when others then
  return sqlstate::text;
end;
$fn$;

-- One upload source, one version and (unless p_passages is 0) that many passages.
create function pg_temp.mk(
  p_n text, p_collection_id uuid, p_uploader uuid, p_state text, p_minute int, p_passages int
) returns void
language plpgsql as $fn$
declare
  v_org uuid;
  v_class text;
  v_source uuid := ('61000000-0000-4000-8000-0000000530' || p_n)::uuid;
  v_version uuid := ('71000000-0000-4000-8000-0000000530' || p_n)::uuid;
begin
  select c.organisation_id, c.data_class into v_org, v_class
    from public.knowledge_collections c where c.id = p_collection_id;
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
    values (v_source, v_org, p_collection_id, 'upload', 'synthetic-053-' || p_n, p_uploader);
  insert into public.source_versions (
    id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
    object_ref, state, parser_generation, payload, published_at, created_at
  ) values (
    v_version, v_org, v_source, p_collection_id, 1, p_uploader, v_class,
    md5('053-' || p_n) || md5('053-tail-' || p_n),
    'knowledge/' || v_org || '/uploads/53000000-0000-4000-8000-0000000000' || p_n || '/object',
    p_state, 'v1', jsonb_build_object('filename', 'synthetic-' || p_n || '.pdf'),
    case when p_state = 'published' then now() end,
    '2026-01-01T00:00:00Z'::timestamptz + make_interval(mins => p_minute)
  );
  insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
  select v_org, v_version, g.i, '{"page": 1}', 'Passage ' || g.i || ' of ' || p_n || '.', v_class
    from generate_series(0, p_passages - 1) as g(i);
end;
$fn$;

-- ---------------------------------------------------------------- fixtures (as the migration owner)
-- 02 is older than 01, so id order and age order differ.
select pg_temp.mk('01', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'awaiting_review', 20, 2);
select pg_temp.mk('02', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1', 'awaiting_review', 10, 7);
select pg_temp.mk('03', '51000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-0000000000a4', 'awaiting_review', 30, 1);
select pg_temp.mk('04', '51000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-0000000000a1', 'awaiting_review', 40, 1);
select pg_temp.mk('05', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'indexing', 1, 1);
select pg_temp.mk('06', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'published', 2, 1);
select pg_temp.mk('07', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'awaiting_review', 3, 1);
select pg_temp.mk('08', '52000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000b1', 'awaiting_review', 4, 1);

-- 07: its source is revoked.
update public.knowledge_sources set lifecycle_state = 'revoked', revoked_at = now()
 where id = '61000000-0000-4000-8000-000000053007';

-- 01 is flagged by the box, on its second artifact only. 02 carries another note.
insert into public.extraction_artifacts (
  organisation_id, source_version_id, stage, parser_generation, index_generation, artifact_index,
  body_text, confidence, notes, producer, data_class, fence
) values
  ('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000053001', 'extract', 'v1', 1, 0,
   'Synthetic page 1.', 0.9, '[]', 'local_box', 'public', 1),
  ('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000053001', 'extract', 'v1', 1, 1,
   'Synthetic page 2.', 0.4, '["ocr_low_confidence"]', 'local_box', 'public', 1),
  ('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000053002', 'extract', 'v1', 1, 0,
   'Synthetic page 1.', null, '["synthetic_other_note"]', 'cloud_worker', 'public', 1);

-- 03 is approved and its publish step has not happened.
insert into public.knowledge_review_decisions (organisation_id, source_version_id, decision, reviewer_user_id) values
  ('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000053003', 'approve',
   '00000000-0000-4000-8000-0000000000a1');

-- A reviewer role that holds knowledge.review only; assigned to a4 further down.
insert into public.organisation_roles (id, organisation_id, key, name) values
  ('31000000-0000-4000-8000-000000000053', '11111111-1111-4111-8111-111111111111', 'reviewer_053', 'Knowledge reviewer (053)');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000000053', 'knowledge.review', 'write');

-- ---------------------------------------------------------------- 1-6 grants and shape
select is(has_function_privilege('anon', 'public.list_upload_collections_v1(uuid)', 'execute'), false,
  '1 anon cannot list upload collections');
select is(has_function_privilege('service_role', 'public.list_upload_collections_v1(uuid)', 'execute'), false,
  '2 neither can service_role');
select is(has_function_privilege('anon', 'public.list_knowledge_review_queue_v1(uuid)', 'execute'), false,
  '3 anon cannot list the review queue');
select is(has_function_privilege('service_role', 'public.list_knowledge_review_queue_v1(uuid)', 'execute'), false,
  '4 neither can service_role');
select is((select count(*)::int from pg_proc
            where oid in ('public.list_upload_collections_v1(uuid)'::regprocedure,
                          'public.list_knowledge_review_queue_v1(uuid)'::regprocedure)
              and provolatile = 'v' and prosecdef
              and proconfig @> array['search_path=public, pg_temp']), 2,
  '5 both set the tenant scope themselves and pin search_path');
select is(has_table_privilege('authenticated', 'public.extraction_artifacts', 'select'), false,
  '6 the artifact table stays closed: the flag is the only thing that leaves it');

-- ---------------------------------------------------------------- 7-13 upload collections
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.uploads('11111111-1111-4111-8111-111111111111'), '5101,5102',
  '7 an admin in Site A may upload to the tenant-wide and the Site A collection, and to no other company''s');
select is(pg_temp.uploads('22222222-2222-4222-8222-222222222222'), '28000',
  '8 another company''s list is refused');
select is((select concat_ws('|', l.name, l.data_class, l.project_name)
             from public.list_upload_collections_v1('11111111-1111-4111-8111-111111111111') l
            where l.id = '51000000-0000-4000-8000-000000000002'),
  'Site A client data (synthetic)|client_confidential|Site A survey',
  '9 a row names its collection, class and project');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.uploads('11111111-1111-4111-8111-111111111111'), '5101',
  '10 a contributor outside Site A is not offered its collection');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.uploads('11111111-1111-4111-8111-111111111111'), '',
  '11 a member without knowledge.write gets an empty list');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
select is(pg_temp.uploads('11111111-1111-4111-8111-111111111111'), '28000',
  '12 a suspended member is refused');
set local request.jwt.claim.sub = '';
select is(pg_temp.uploads('11111111-1111-4111-8111-111111111111'), '28000',
  '13 a session with no user is refused');

-- ---------------------------------------------------------------- 14-19 who may read the queue
select is(pg_temp.queue('11111111-1111-4111-8111-111111111111'), '28000',
  '14 the queue refuses a session with no user');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
select is(pg_temp.queue('11111111-1111-4111-8111-111111111111'), '28000',
  '15 and a suspended member');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.queue('11111111-1111-4111-8111-111111111111'), '42501',
  '16 knowledge.write is not review (FAQ-0015)');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.queue('11111111-1111-4111-8111-111111111111'), '42501',
  '17 a plain member is refused');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.queue('22222222-2222-4222-8222-222222222222'), '28000',
  '18 another company''s queue is refused');
select is(pg_temp.queue('11111111-1111-4111-8111-111111111111'), '02,01,03,04',
  '19 an admin sees what waits, oldest first: not indexing (05), published (06), revoked (07) or company2 (08)');

-- ---------------------------------------------------------------- 20-26 what a row says
-- Read as the owner, with a1 still the caller: the function answers for auth.uid(), not for the role.
reset role;
create temp table t_rows as
  select right(l.source_version_id::text, 2) as n, l.*
    from public.list_knowledge_review_queue_v1('11111111-1111-4111-8111-111111111111') l;
select is((select concat_ws('|', collection_name, coalesce(project_name, '-'), kind, filename, data_class, passage_count, excerpt)
             from t_rows where n = '01'),
  'UAV reference library (synthetic)|-|upload|synthetic-01.pdf|public|2|' || E'Passage 0 of 01.\n\nPassage 1 of 01.',
  '20 a row carries its collection, file name, class and the start of its passages, in order');
select is((select string_agg(n || low_ocr_confidence::text, ',' order by n) from t_rows),
  '01true,02false,03false,04false',
  '21 any flagged artifact marks the version, and no other note does (#445)');
select is((select string_agg(n || approved::text, ',' order by n) from t_rows),
  '01false,02false,03true,04false',
  '22 an approved version whose publish has not happened stays listed, and says so');
select is((select string_agg(n || may_decide::text, ',' order by n) from t_rows),
  '01true,02true,03true,04false',
  '23 the uploader may not decide in an independent collection (#8), and may elsewhere');
select is((select passage_count || '|' || (excerpt like '%Passage 4 of 02.')::text from t_rows where n = '02'),
  '7|true', '24 the excerpt stops after five passages while the count is of all of them');
select is((select project_name from t_rows where n = '03'), 'Site A survey', '25 a project row names its project');
select is((select bool_or(has_more) from t_rows), false, '26 a short list is not marked as cut');

-- ---------------------------------------------------------------- 27-29 a reviewer, then out of the project
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '31000000-0000-4000-8000-000000000053'
  from public.organisation_memberships m
 where m.organisation_id = '11111111-1111-4111-8111-111111111111'
   and m.user_id = '00000000-0000-4000-8000-0000000000a4';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.queue('11111111-1111-4111-8111-111111111111'), '02,01,03,04',
  '27 knowledge.review at write opens the queue');
select is(pg_temp.queue('22222222-2222-4222-8222-222222222222'), '42501',
  '28 a reviewer in one company is not one in another they belong to');
reset role;
delete from public.project_memberships
 where project_id = '41000000-0000-4000-8000-000000000001' and user_id = '00000000-0000-4000-8000-0000000000a4';
set local role authenticated;
select is(pg_temp.queue('11111111-1111-4111-8111-111111111111'), '02,01',
  '29 a reviewer who left Site A no longer sees its documents');
reset role;

-- ---------------------------------------------------------------- 30-33 a bound source, a rejected version, the cap
-- 09 waits in the tenant-wide collection, but its source is bound to Site A. 0a was rejected in review.
select pg_temp.mk('09', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'awaiting_review', 50, 1);
insert into public.source_acl_bindings (organisation_id, source_id, project_id) values
  ('11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000053009', '41000000-0000-4000-8000-000000000001');
select pg_temp.mk('0a', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'failed', 51, 1);
-- 0b: one passage longer than the excerpt may be. 0c: two passages that together pass the cap.
select pg_temp.mk('0b', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'awaiting_review', 52, 0);
select pg_temp.mk('0c', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'awaiting_review', 53, 0);
insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
select v.organisation_id, v.id, 0, '{"page": 1}', repeat('x', 4500), v.data_class
  from public.source_versions v where v.id = '71000000-0000-4000-8000-00000005300b';
insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
select v.organisation_id, v.id, g.i, '{"page": 1}', repeat('y', 3000), v.data_class
  from public.source_versions v, generate_series(0, 1) as g(i)
 where v.id = '71000000-0000-4000-8000-00000005300c';
set local role authenticated;
select is(pg_temp.queue('11111111-1111-4111-8111-111111111111'), '02,01,0b,0c',
  '30 a source bound to Site A inside a tenant-wide collection stays hidden from a reviewer outside Site A');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.queue('11111111-1111-4111-8111-111111111111'), '02,01,03,04,09,0b,0c',
  '31 a Site A member sees that bound source, and a rejected (failed) version is not in the queue');
select is((select char_length(l.excerpt)::text || '|' || (l.excerpt = repeat('x', 4000))::text
             from public.list_knowledge_review_queue_v1('11111111-1111-4111-8111-111111111111') l
            where l.source_version_id = '71000000-0000-4000-8000-00000005300b'), '4000|true',
  '32 the excerpt is cut at 4,000 characters');
select is((select char_length(l.excerpt)::text || '|' || (l.excerpt = repeat('y', 3000) || E'\n\n' || repeat('y', 998))::text
             from public.list_knowledge_review_queue_v1('11111111-1111-4111-8111-111111111111') l
            where l.source_version_id = '71000000-0000-4000-8000-00000005300c'), '4000|true',
  '33 and the cap counts the joined passages, separators included');
reset role;

-- ---------------------------------------------------------------- 34-36 archived project, and the cut
update public.projects set status = 'archived' where id = '41000000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.uploads('11111111-1111-4111-8111-111111111111'), '5101',
  '34 an archived project''s collection takes no more uploads from the page');
reset role;
select pg_temp.mk(g.n::text, '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2',
                  'awaiting_review', 100 + g.n, 0)
  from generate_series(10, 58) as g(n);
set local role authenticated;
select is((select count(*)::text || bool_and(l.has_more)::text
             from public.list_knowledge_review_queue_v1('11111111-1111-4111-8111-111111111111') l), '50true',
  '35 51 waiting versions come back as 50, and every row says there are more');
select is((select passage_count || coalesce(excerpt, '-')
             from public.list_knowledge_review_queue_v1('11111111-1111-4111-8111-111111111111') l
            where l.source_version_id = '71000000-0000-4000-8000-000000053010'), '0-',
  '36 a version with no passages is listed with none');
reset role;

select * from finish();
rollback;
