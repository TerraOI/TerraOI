-- #848 / ADR-0022: read_knowledge_review_text_v1. Slot 124.
-- Migration: supabase/migrations/20261223180000_knowledge_review_text.sql.
-- SECURITY DEFINER, so RLS does not filter it: every refusal below is the body's own work.
--
-- Seed people: a1 tenant admin (knowledge.admin), in Site A. a2 contributor (knowledge.write), not in
-- Site A. a3 suspended. a4 plain member, in Site A, active in both companies. b1 company2 admin.
-- Collections: 51..01 company1 tenant-wide, 51..02 Site A, 52..01 company2 tenant-wide.
-- Every fixture row is synthetic. Version ids are 71…1240NN.
begin;
create extension if not exists pgtap with schema extensions;

select plan(35);

-- ---------------------------------------------------------------- helpers
-- The reading pages' text in returned order, joined by '~'; '' for no rows; or the SQLSTATE of a refusal.
create function pg_temp.text_of(p_organisation_id uuid, p_version uuid, p_page integer) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_answer text;
begin
  perform public.clear_tenant_scope();
  select coalesce(string_agg(coalesce(r.body_text, '<none>'), '~' order by r.ordinality), '') into v_answer
    from public.read_knowledge_review_text_v1(p_organisation_id, p_version, p_page) with ordinality as r;
  return v_answer;
exception when others then
  return sqlstate::text;
end;
$fn$;

-- Every reading page of a version, walked one reading page at a time.
create function pg_temp.all_text(p_version uuid) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare
  v_answer text := '';
  v_page integer := 0;
  v_count integer;
  v_part text;
begin
  loop
    perform public.clear_tenant_scope();
    select coalesce(string_agg(r.body_text, '~' order by r.ordinality), ''), max(r.reading_page_count)
      into v_part, v_count
      from public.read_knowledge_review_text_v1('11111111-1111-4111-8111-111111111111', p_version, v_page)
           with ordinality as r;
    v_answer := case when v_page = 0 then v_part else v_answer || '~' || v_part end;
    v_page := v_page + 1;
    exit when v_count is null or v_page >= v_count;
  end loop;
  return v_answer;
exception when others then
  return sqlstate::text;
end;
$fn$;

create function pg_temp.mk(
  p_n text, p_collection_id uuid, p_uploader uuid, p_state text, p_body text default null
) returns uuid
language plpgsql as $fn$
declare
  v_org uuid;
  v_class text;
  v_source uuid := ('61000000-0000-4000-8000-0000001240' || p_n)::uuid;
  v_version uuid := ('71000000-0000-4000-8000-0000001240' || p_n)::uuid;
begin
  select c.organisation_id, c.data_class into v_org, v_class
    from public.knowledge_collections c where c.id = p_collection_id;
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
    values (v_source, v_org, p_collection_id, 'upload', 'synthetic-124-' || p_n, p_uploader);
  insert into public.source_versions (
    id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
    object_ref, state, parser_generation, payload, body_text, published_at
  ) values (
    v_version, v_org, v_source, p_collection_id, 1, p_uploader, v_class,
    md5('124-' || p_n) || md5('124-tail-' || p_n),
    'knowledge/' || v_org || '/uploads/54000000-0000-4000-8000-0000000000' || p_n || '/object',
    p_state, 'v1', jsonb_build_object('filename', 'synthetic-' || p_n || '.pdf'), p_body,
    case when p_state = 'published' then now() end
  );
  return v_version;
end;
$fn$;

create function pg_temp.art(
  p_version uuid, p_index integer, p_locator jsonb, p_body text, p_notes jsonb default '[]',
  p_generation text default 'v1', p_index_generation integer default 1
) returns void
language plpgsql as $fn$
begin
  insert into public.extraction_artifacts (
    organisation_id, source_version_id, stage, parser_generation, index_generation, artifact_index,
    locator, body_text, confidence, notes, producer, data_class, fence
  )
  select v.organisation_id, v.id, 'extract', p_generation, p_index_generation, p_index,
         p_locator, p_body, 0.5, p_notes, 'local_box', v.data_class, 1
    from public.source_versions v where v.id = p_version;
end;
$fn$;

-- ---------------------------------------------------------------- fixtures (as the migration owner)
-- 01: a seven-page scan; pages 2 and 7 were read with low confidence.
select pg_temp.mk('01', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'awaiting_review');
select pg_temp.art('71000000-0000-4000-8000-000000124001', g.i, jsonb_build_object('page', g.i + 1),
                   'Page ' || (g.i + 1) || ' of 01.',
                   case when g.i in (1, 6) then '["ocr_low_confidence"]'::jsonb else '[]'::jsonb end)
  from generate_series(0, 6) as g(i);
-- An older extract set of 01 is not what is read.
select pg_temp.art('71000000-0000-4000-8000-000000124001', 0, '{"page": 1}', 'Stale page.', '[]', 'v0', 1);

-- 02: unpaged blocks, twenty-five of them, so they are packed.
select pg_temp.mk('02', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'awaiting_review');
select pg_temp.art('71000000-0000-4000-8000-000000124002', g.i, jsonb_build_object('section', 'S' || g.i),
                   'Block ' || g.i || '.')
  from generate_series(0, 24) as g(i);

-- 03: Site A.
select pg_temp.mk('03', '51000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-0000000000a1', 'awaiting_review');
select pg_temp.art('71000000-0000-4000-8000-000000124003', 0, '{"page": 1}', 'Site A page.');

-- 04: passages only.
select pg_temp.mk('04', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'awaiting_review');
insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
select '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124004', g.i,
       jsonb_build_object('page', g.i + 1), 'Passage ' || g.i || '.', 'public'
  from generate_series(0, 2) as g(i);

-- 05: version text only.
select pg_temp.mk('05', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'awaiting_review',
                  'Version text of 05.');

-- 06: nothing extracted.
select pg_temp.mk('06', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'awaiting_review');

-- 07: published. 08: company2. 09: revoked source.
select pg_temp.mk('07', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'published');
select pg_temp.art('71000000-0000-4000-8000-000000124007', 0, '{"page": 1}', 'Published page.');
select pg_temp.mk('08', '52000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000b1', 'awaiting_review');
select pg_temp.art('71000000-0000-4000-8000-000000124008', 0, '{"page": 1}', 'Company2 page.');
select pg_temp.mk('09', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'awaiting_review');
select pg_temp.art('71000000-0000-4000-8000-000000124009', 0, '{"page": 1}', 'Revoked page.');
update public.knowledge_sources set lifecycle_state = 'revoked', revoked_at = now()
 where id = '61000000-0000-4000-8000-000000124009';

-- 10: one page with two artifacts, the second flagged; and a long page.
select pg_temp.mk('10', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'awaiting_review');
select pg_temp.art('71000000-0000-4000-8000-000000124010', 0, '{"page": 1}', 'First half.');
select pg_temp.art('71000000-0000-4000-8000-000000124010', 1, '{"page": 1}', 'Second half.', '["ocr_low_confidence"]');
select pg_temp.art('71000000-0000-4000-8000-000000124010', 2, '{"page": 2}', repeat('x', 13000));
select pg_temp.art('71000000-0000-4000-8000-000000124010', 3, '{"page": 2}', 'Tail of page 2.');

-- 11: the version is public and one extracted unit is client confidential.
select pg_temp.mk('11', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'awaiting_review');
select pg_temp.art('71000000-0000-4000-8000-000000124011', 0, '{"page": 1}', 'Public page.');
select pg_temp.art('71000000-0000-4000-8000-000000124011', 1, '{"page": 2}', 'Confidential page.');
update public.extraction_artifacts
   set data_class = 'client_confidential'
 where source_version_id = '71000000-0000-4000-8000-000000124011'
   and artifact_index = 1;

-- 12: an older flagged extract names no page of the text shown.
select pg_temp.mk('12', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'awaiting_review');
select pg_temp.art('71000000-0000-4000-8000-000000124012', 0, '{"page": 1}', 'Shown page.');
select pg_temp.art('71000000-0000-4000-8000-000000124012', 0, '{"section": "old"}', 'Older flagged text.',
                   '["ocr_low_confidence"]', 'v0', 1);

-- A reviewer role that holds knowledge.review only; assigned to a4 further down.
insert into public.organisation_roles (id, organisation_id, key, name) values
  ('31000000-0000-4000-8000-000000000124', '11111111-1111-4111-8111-111111111111', 'reviewer_124', 'Knowledge reviewer (124)');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000000124', 'knowledge.review', 'write');
insert into public.organisation_roles (id, organisation_id, key, name) values
  ('32000000-0000-4000-8000-000000000124', '22222222-2222-4222-8222-222222222222', 'reviewer_124', 'Knowledge reviewer (124)');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('22222222-2222-4222-8222-222222222222', '32000000-0000-4000-8000-000000000124', 'knowledge.review', 'write');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '32000000-0000-4000-8000-000000000124'
  from public.organisation_memberships m
 where m.organisation_id = '22222222-2222-4222-8222-222222222222'
   and m.user_id = '00000000-0000-4000-8000-0000000000b1';

-- ---------------------------------------------------------------- 1-5 grants and shape
select is(has_function_privilege('anon', 'public.read_knowledge_review_text_v1(uuid, uuid, integer)', 'execute'), false,
  '1 anon cannot read review text');
select is(has_function_privilege('service_role', 'public.read_knowledge_review_text_v1(uuid, uuid, integer)', 'execute'), false,
  '2 neither can service_role');
select is(has_function_privilege('authenticated', 'public.read_knowledge_review_text_v1(uuid, uuid, integer)', 'execute'), true,
  '3 authenticated may execute it; the body decides who reads');
select is((select count(*)::int from pg_proc
            where oid = 'public.read_knowledge_review_text_v1(uuid, uuid, integer)'::regprocedure
              and provolatile = 'v' and prosecdef
              and proconfig @> array['search_path=public, pg_temp']), 1,
  '4 it sets the tenant scope itself and pins search_path');
select is(has_table_privilege('authenticated', 'public.extraction_artifacts', 'select'), false,
  '5 the artifact table stays closed');

-- ---------------------------------------------------------------- 6-12 who may read
set local role authenticated;
set local request.jwt.claim.sub = '';
select is(pg_temp.text_of('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124001', 0), '28000',
  '6 a session with no user is refused');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
select is(pg_temp.text_of('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124001', 0), '28000',
  '7 a suspended member is refused');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.text_of('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124001', 0), '42501',
  '8 a member without review permission is refused');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.text_of('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124001', 0), '42501',
  '9 a plain member is refused');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.text_of('22222222-2222-4222-8222-222222222222', '71000000-0000-4000-8000-000000124008', 0), '28000',
  '10 another tenant is refused');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
select is(pg_temp.text_of('22222222-2222-4222-8222-222222222222', '71000000-0000-4000-8000-000000124001', 0), '',
  '11 a reviewer of another tenant reads nothing of this tenant''s document');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.text_of('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124008', 0), '',
  '12 another tenant''s document is not readable through this tenant');

-- ---------------------------------------------------------------- 13-20 what a reviewer reads
select is(pg_temp.text_of('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124001', 0),
  'Page 1 of 01.', '13 the first reading page is the first extracted page of the current set');
select is(pg_temp.text_of('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124001', 6),
  'Page 7 of 01.', '14 a later page is readable');
select is(pg_temp.all_text('71000000-0000-4000-8000-000000124001'),
  'Page 1 of 01.~Page 2 of 01.~Page 3 of 01.~Page 4 of 01.~Page 5 of 01.~Page 6 of 01.~Page 7 of 01.',
  '15 walking every reading page reads all of the extracted text, in order');
select is((select r.low_confidence_pages::text
             from public.read_knowledge_review_text_v1('11111111-1111-4111-8111-111111111111',
                  '71000000-0000-4000-8000-000000124001', 0) r limit 1),
  '[{"page": 2, "reading_page": 1}, {"page": 7, "reading_page": 6}]',
  '16 the pages with low OCR confidence are named, whichever page is read');
select is((select string_agg(r.low_ocr_confidence::text, ',' order by r.ordinality)
             from public.read_knowledge_review_text_v1('11111111-1111-4111-8111-111111111111',
                  '71000000-0000-4000-8000-000000124001', 1) with ordinality as r),
  'true', '17 the low-confidence page says so');
select is(pg_temp.all_text('71000000-0000-4000-8000-000000124002'),
  (select string_agg('Block ' || g.i || '.', '~' order by g.i) from generate_series(0, 24) as g(i)),
  '18 unpaged blocks are all readable');
select is((select max(r.reading_page_count) from public.read_knowledge_review_text_v1(
             '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124002', 0) r), 3,
  '19 unpaged blocks are packed twelve to a reading page');
select is(pg_temp.all_text('71000000-0000-4000-8000-000000124004'),
  'Passage 0.~Passage 1.~Passage 2.', '20 with no artifacts, every passage is read');
select is(pg_temp.all_text('71000000-0000-4000-8000-000000124005'),
  'Version text of 05.', '21 with no artifacts or passages, the version''s text is read');
select is(pg_temp.text_of('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124006', 0),
  '<none>', '22 a waiting version with no text is readable and empty');
select is(pg_temp.text_of('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124007', 0), '',
  '23 a published version is not read this way');
select is(pg_temp.text_of('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124009', 0), '',
  '24 a revoked source is not read');
select is(pg_temp.text_of('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124001', -1), '22023',
  '25 a negative reading page is refused');
select is(pg_temp.text_of('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124001', 7), '22023',
  '26 a reading page past the end is refused');

-- ---------------------------------------------------------------- 21-24 pages and packing
select is((select concat_ws('|', max(r.reading_page_count), bool_or(r.low_ocr_confidence), max(r.page))
             from public.read_knowledge_review_text_v1('11111111-1111-4111-8111-111111111111',
                  '71000000-0000-4000-8000-000000124010', 0) r),
  '3|t|1', '27 two artifacts of one page are one reading page, flagged when either is');
select is((select max(char_length(r.body_text)) from public.read_knowledge_review_text_v1(
             '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124010', 1) r), 13000,
  '28 a long page is returned whole');
select is(pg_temp.all_text('71000000-0000-4000-8000-000000124010'),
  'First half.~Second half.~' || repeat('x', 13000) || '~Tail of page 2.',
  '29 a page longer than the budget is split, and nothing is cut');

-- ---------------------------------------------------------------- 25-30 a reviewer, then out of the project
reset role;
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '31000000-0000-4000-8000-000000000124'
  from public.organisation_memberships m
 where m.organisation_id = '11111111-1111-4111-8111-111111111111'
   and m.user_id = '00000000-0000-4000-8000-0000000000a4';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.text_of('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124003', 0),
  'Site A page.', '30 knowledge.review at write reads a waiting document of its project');
select is(pg_temp.text_of('22222222-2222-4222-8222-222222222222', '71000000-0000-4000-8000-000000124008', 0), '42501',
  '31 a reviewer in one company is not one in another they belong to');
reset role;
delete from public.project_memberships
 where project_id = '41000000-0000-4000-8000-000000000001' and user_id = '00000000-0000-4000-8000-0000000000a4';
set local role authenticated;
select is(pg_temp.text_of('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124003', 0), '',
  '32 a reviewer who left Site A cannot read its document');
select is(pg_temp.text_of('11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000124001', 0),
  'Page 1 of 01.', '33 and still reads a tenant-wide document');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is((select distinct r.data_class
             from public.read_knowledge_review_text_v1('11111111-1111-4111-8111-111111111111',
                  '71000000-0000-4000-8000-000000124011', 0) r),
  'client_confidential',
  '34 the read returns the highest class among the version and the units');
select is((select r.low_confidence_pages::text
             from public.read_knowledge_review_text_v1('11111111-1111-4111-8111-111111111111',
                  '71000000-0000-4000-8000-000000124012', 0) r limit 1),
  '[{"page": null, "reading_page": null}]',
  '35 a flagged extract that names no shown page is listed as unlocated');
reset role;

select * from finish();
rollback;
