-- #876 / ADR-0022: read_knowledge_review_text_v1 says where text is missing. Slot 149.
-- Migration: supabase/migrations/20261225200000_review_text_cuts.sql.
-- Who may read is 124's subject; 19-25 repeat its refusals on a document whose text was cut.
--
-- Seed people: a1 tenant admin (knowledge.admin), in Site A. a2 contributor (knowledge.write).
-- a3 suspended. b1 company2 admin. Every fixture row is synthetic. Version ids are 71…1490NN.
begin;
create extension if not exists pgtap with schema extensions;

select plan(25);

-- ---------------------------------------------------------------- helpers
-- text_cuts as one reading page returns it, 'none' for no rows, or the SQLSTATE of a refusal.
create function pg_temp.cuts_of(p_n text, p_page integer default 0,
  p_organisation_id uuid default '11111111-1111-4111-8111-111111111111') returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
declare v_answer text;
begin
  perform public.clear_tenant_scope();
  select coalesce(string_agg(distinct r.text_cuts::text, '~'), 'none') into v_answer
    from public.read_knowledge_review_text_v1(p_organisation_id,
           ('71000000-0000-4000-8000-0000001490' || p_n)::uuid, p_page) r;
  return v_answer;
exception when others then
  return sqlstate::text;
end;
$fn$;

create function pg_temp.mk(
  p_n text, p_kind text default 'upload', p_body text default null,
  p_collection_id uuid default '51000000-0000-4000-8000-000000000001'
) returns void
language plpgsql as $fn$
declare
  v_org uuid;
  v_class text;
  v_source uuid := ('61000000-0000-4000-8000-0000001490' || p_n)::uuid;
begin
  select c.organisation_id, c.data_class into v_org, v_class
    from public.knowledge_collections c where c.id = p_collection_id;
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
    values (v_source, v_org, p_collection_id, p_kind, 'synthetic-149-' || p_n, '00000000-0000-4000-8000-0000000000a2');
  insert into public.source_versions (
    id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash,
    object_ref, state, parser_generation, payload, body_text
  ) values (
    ('71000000-0000-4000-8000-0000001490' || p_n)::uuid, v_org, v_source, p_collection_id, 1,
    '00000000-0000-4000-8000-0000000000a2', v_class, md5('149-' || p_n) || md5('149-tail-' || p_n),
    'knowledge/' || v_org || '/uploads/54000000-0000-4000-8000-0000000149' || p_n || '/object',
    'awaiting_review', 'v1', jsonb_build_object('filename', 'synthetic-' || p_n || '.pdf'), p_body
  );
end;
$fn$;

create function pg_temp.art(
  p_n text, p_index integer, p_locator jsonb, p_body text, p_notes jsonb default '[]', p_generation text default 'v1',
  p_index_generation integer default 1
) returns void
language sql as $fn$
  insert into public.extraction_artifacts (
    organisation_id, source_version_id, stage, parser_generation, index_generation, artifact_index,
    locator, body_text, notes, producer, data_class, fence
  )
  select v.organisation_id, v.id, 'extract', p_generation, p_index_generation, p_index, p_locator, p_body, p_notes,
         'cloud_worker', v.data_class, 1
    from public.source_versions v where v.id = ('71000000-0000-4000-8000-0000001490' || p_n)::uuid;
$fn$;

-- ---------------------------------------------------------------- fixtures (as the migration owner)
-- 01: page 2 of three was cut, and says so.
select pg_temp.mk('01');
select pg_temp.art('01', 0, '{"page": 1}', 'Page 1.');
select pg_temp.art('01', 1, '{"page": 2}', repeat('x', 100000), '["doc_note", "body_text_truncated"]');
select pg_temp.art('01', 2, '{"page": 3}', 'Page 3.');

-- 02: nothing was cut. Two older extract sets were, one of an older parser and one of an older index
-- generation, and neither is what is read.
select pg_temp.mk('02');
select pg_temp.art('02', 0, '{"page": 1}', 'Page 1.', '["ocr_low_confidence"]', 'v1', 2);
select pg_temp.art('02', 1, '{"page": 2}', repeat('x', 99998), '[]', 'v1', 2);
select pg_temp.art('02', 0, '{"page": 1}', 'Older page.', '["body_text_truncated", "text_budget_exceeded"]', 'v0', 2);
select pg_temp.art('02', 0, '{"page": 1}', 'Older index page.', '["text_budget_exceeded"]');

-- 03: stored at the limit with no note, in ASCII and with one character of two UTF-16 units.
select pg_temp.mk('03');
select pg_temp.art('03', 0, '{"section": "S"}', repeat('x', 100000));
select pg_temp.art('03', 1, '{"section": "T"}', 'Short.');
select pg_temp.art('03', 2, '{"section": "U"}', repeat('x', 99997) || U&'\+01F600');

-- 04: a PDF read before #865, which dropped the text past its budget.
select pg_temp.mk('04');
select pg_temp.art('04', 0, '{"page": 1}', 'Page 1.', '["text_budget_exceeded"]');
select pg_temp.art('04', 1, '{"page": 2}', 'Page 2.', '["text_budget_exceeded"]');

-- 05: an uploaded file with passages only. 06: a note with passages only.
select pg_temp.mk('05');
select pg_temp.mk('06', 'note');
insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
select v.organisation_id, v.id, 0, '{}', 'Passage.', v.data_class
  from public.source_versions v
 where v.id in ('71000000-0000-4000-8000-000000149005', '71000000-0000-4000-8000-000000149006');

-- 07: an uploaded file with its version text only. 08: a submitted form. 09: nothing was extracted.
select pg_temp.mk('07', 'upload', 'Version text.');
select pg_temp.mk('08', 'form_submission', 'Form text.');
select pg_temp.mk('09');

-- 10: Site A, cut.
select pg_temp.mk('10', 'upload', null, '51000000-0000-4000-8000-000000000002');
select pg_temp.art('10', 0, '{"page": 1}', 'Site A page.', '["body_text_truncated"]');

-- 11: a workbook with more cells than are read. 12: a workbook the extractor stopped reading.
select pg_temp.mk('11');
select pg_temp.art('11', 0, '{"table": "Sheet1!A1"}', 'Cell.', '["cell_cap_reached"]');
select pg_temp.mk('12');
select pg_temp.art('12', 0, '{"table": "Sheet1!A1"}', 'Cell.', '["scan_cap_reached"]');

-- A reviewer in company2, for 23.
insert into public.organisation_roles (id, organisation_id, key, name) values
  ('32000000-0000-4000-8000-000000000149', '22222222-2222-4222-8222-222222222222', 'reviewer_149', 'Knowledge reviewer (149)');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('22222222-2222-4222-8222-222222222222', '32000000-0000-4000-8000-000000000149', 'knowledge.review', 'write');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '32000000-0000-4000-8000-000000000149'
  from public.organisation_memberships m
 where m.organisation_id = '22222222-2222-4222-8222-222222222222'
   and m.user_id = '00000000-0000-4000-8000-0000000000b1';

-- ---------------------------------------------------------------- 1-4 the replaced function keeps its grants
select is(has_function_privilege('anon', 'public.read_knowledge_review_text_v1(uuid, uuid, integer)', 'execute'), false,
  '1 anon still cannot read review text');
select is(has_function_privilege('service_role', 'public.read_knowledge_review_text_v1(uuid, uuid, integer)', 'execute'), false,
  '2 neither can service_role');
select is(has_function_privilege('authenticated', 'public.read_knowledge_review_text_v1(uuid, uuid, integer)', 'execute'), true,
  '3 authenticated still may execute it');
select is((select count(*)::int from pg_proc
            where oid = 'public.read_knowledge_review_text_v1(uuid, uuid, integer)'::regprocedure
              and provolatile = 'v' and prosecdef
              and proconfig @> array['search_path=public, pg_temp']), 1,
  '4 it still sets the tenant scope itself and pins search_path');

-- ---------------------------------------------------------------- 5-18 what the reviewer is told
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.cuts_of('01', 0), '[{"page": 2, "certain": true, "reading_page": 1}]',
  '5 the first reading page already names the page that was cut');
select is(pg_temp.cuts_of('01', 1), '[{"page": 2, "certain": true, "reading_page": 1}]', '6 the cut page names itself');
select is(pg_temp.cuts_of('01', 2), '[{"page": 2, "certain": true, "reading_page": 1}]', '7 so does a later page');
select is((select concat_ws('|', r.reading_page_count, char_length(r.body_text), r.low_ocr_confidence)
             from public.read_knowledge_review_text_v1('11111111-1111-4111-8111-111111111111',
                  '71000000-0000-4000-8000-000000149001', 1) r), '3|100000|f',
  '8 the stored text and its paging do not change');
select is(pg_temp.cuts_of('02'), '[]',
  '9 an uncut document has no cuts: not from another note, a long page or either older extract set');
select is(pg_temp.cuts_of('03'),
  '[{"page": null, "certain": false, "reading_page": 0}, {"page": null, "certain": false, "reading_page": 2}]',
  '10 text stored at the limit with no note may have been cut');
select is(pg_temp.cuts_of('04', 1), '[{"page": null, "certain": true, "reading_page": null}]',
  '11 a PDF that lost text past its budget says so once, with no page');
select is(pg_temp.cuts_of('05'), '[{"page": null, "certain": false, "reading_page": null}]',
  '12 a file read from its passages is not shown as complete');
select is(pg_temp.cuts_of('06'), '[]', '13 a note read from its passages was never extracted, so nothing was cut');
select is(pg_temp.cuts_of('07'), '[{"page": null, "certain": false, "reading_page": null}]',
  '14 a file read from its version text is not shown as complete');
select is(pg_temp.cuts_of('08'), '[]', '15 a submitted form is complete');
select is(pg_temp.cuts_of('09'), '[]', '16 a document with no text has no cut to report');
select is(pg_temp.cuts_of('11'), '[{"page": null, "certain": true, "reading_page": null}]',
  '17 a workbook past the cell limit lost cells');
select is(pg_temp.cuts_of('12'), '[{"page": null, "certain": false, "reading_page": null}]',
  '18 a workbook that was not read to its end may have lost cells');

-- ---------------------------------------------------------------- 19-25 who may read does not change
select is(pg_temp.cuts_of('10'), '[{"page": 1, "certain": true, "reading_page": 0}]',
  '19 a reviewer in Site A reads its document');
set local request.jwt.claim.sub = '';
select is(pg_temp.cuts_of('01'), '28000', '20 a session with no user is refused');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
select is(pg_temp.cuts_of('01'), '28000', '21 a suspended member is refused');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.cuts_of('01'), '42501', '22 a member without review permission is refused');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
select is(pg_temp.cuts_of('01', 0, '22222222-2222-4222-8222-222222222222'), 'none',
  '23 a reviewer of another tenant reads nothing of this tenant''s document');
select is(pg_temp.cuts_of('01'), '28000', '24 and is refused in this tenant');
reset role;
delete from public.project_memberships
 where project_id = '41000000-0000-4000-8000-000000000001' and user_id = '00000000-0000-4000-8000-0000000000a1';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.cuts_of('10'), 'none', '25 a reviewer who left Site A reads nothing of its document');
reset role;

select * from finish();
rollback;
