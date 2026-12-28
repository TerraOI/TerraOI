-- T-217 PR-2 (#708): both searches say how authoritative each passage is, and the authority filter works.
begin;
create extension if not exists pgtap with schema extensions;

select plan(24);

-- Four published documents that hold the same sentence, so nothing but the filter can choose between them.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
select ('61000000-0000-4000-8000-0000000195' || n)::uuid, '11111111-1111-4111-8111-111111111111',
       '51000000-0000-4000-8000-000000000001', 'upload', 'synthetic-195-' || n, '00000000-0000-4000-8000-0000000000a2'
  from unnest(array['01', '02', '03', '04']) n;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
  data_class, content_hash, object_ref, state, parser_generation, body_text, published_at, payload)
select ('71000000-0000-4000-8000-0000000195' || n)::uuid, '11111111-1111-4111-8111-111111111111',
       ('61000000-0000-4000-8000-0000000195' || n)::uuid, '51000000-0000-4000-8000-000000000001', 1,
       '00000000-0000-4000-8000-0000000000a2', 'public', md5('t195-' || n) || md5('t195-tail-' || n),
       'knowledge/11111111-1111-4111-8111-111111111111/t195-' || n || '/v1.pdf', 'published', 'v1',
       'Synthetic rule ZQ-195 applies.', now(), jsonb_build_object('filename', 'zq-file-' || n || '.pdf')
  from unnest(array['01', '02', '03', '04']) n;
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
select ('81000000-0000-4000-8000-0000000195' || n)::uuid, '11111111-1111-4111-8111-111111111111',
       ('71000000-0000-4000-8000-0000000195' || n)::uuid, 0, '{"page": 1}', 'Synthetic rule ZQ-195 applies.', 'public'
  from unnest(array['01', '02', '03', '04']) n;

-- What one person's search returns: 'last two digits of the passage:authority' in rank order, 'empty <status>',
-- or the SQLSTATE.
create function pg_temp.found(p_filters text[], p_user text default 'a1', p_question text default 'ZQ-195') returns text
language plpgsql as $fn$
declare
  v_result text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_user, true);
  set local role authenticated;
  begin
    select string_agg(case when o_evidence_kind = 'chunk' then right(o_chunk_id::text, 2) || ':' || o_authority
                           else 'empty ' || o_result_status || coalesce(' ' || o_authority, '') end, ' ' order by o_rank)
      into v_result
      from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null, p_question,
             null, null, null, p_filters, 10);
  exception when others then
    v_result := sqlstate;
  end;
  reset role;
  return v_result;
end;
$fn$;
create function pg_temp.diagnostic(p_filters text[], p_path text[]) returns text
language plpgsql as $fn$
declare
  v_result text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  set local role authenticated;
  select o_diagnostics #>> p_path into v_result
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null, 'ZQ-195',
           null, null, null, p_filters, 10) limit 1;
  reset role;
  return v_result;
end;
$fn$;
create function pg_temp.looked_up(p_identifier text) returns text
language plpgsql as $fn$
declare
  v_result text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  set local role authenticated;
  select string_agg(right(o_chunk_id::text, 2) || ':' || o_authority, ' ' order by o_rank) into v_result
    from public.exact_lookup_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null, p_identifier, 10);
  reset role;
  return v_result;
end;
$fn$;
create function pg_temp.classify(p_n text, p_authority text) returns boolean
language plpgsql as $fn$
declare
  v_result boolean;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  set local role authenticated;
  v_result := public.set_source_authority_v1('11111111-1111-4111-8111-111111111111',
    ('71000000-0000-4000-8000-0000000195' || p_n)::uuid, p_authority);
  reset role;
  return v_result;
end;
$fn$;

-- ---------------------------------------------------------------- 1-4 who may call them, after they were made again
select is(array[(f.oid = to_regprocedure('public.' || v.signature))::text, has_function_privilege('authenticated', f.oid, 'execute')::text,
                has_function_privilege('anon', f.oid, 'execute')::text,
                has_function_privilege('service_role', f.oid, 'execute')::text, f.prosecdef::text, f.provolatile::text],
  array['true', 'true', 'false', 'false', 'false', 'v'],
  v.n || ' ' || v.name || ' has its old arguments, runs as the caller, and only a signed-in person may call it')
  from (values
    (1, 'search_corpus_v1', 'search_corpus_v1(uuid,text[],uuid,uuid[],text,extensions.vector,uuid,date,text[],integer)'),
    (2, 'exact_lookup_v1', 'exact_lookup_v1(uuid,text[],uuid,uuid[],text,integer)')) v(n, name, signature)
  join pg_proc f on f.proname = v.name and f.pronamespace = 'public'::regnamespace
 order by v.n;
select is((select count(*)::int from pg_proc where proname in ('search_corpus_v1', 'exact_lookup_v1')), 2,
  '3 there is one of each');
select is(pg_temp.found(null, 'b1'), '28000', '4 a person of another tenant is still refused');

-- ---------------------------------------------------------------- 5-10 the value
select is(pg_temp.found(null), '01:unclassified 02:unclassified 03:unclassified 04:unclassified',
  '5 a passage of a version nobody classified says unclassified');
select is(pg_temp.looked_up('ZQ-195'), '01:unclassified 02:unclassified 03:unclassified 04:unclassified',
  '6 …in the exact lookup too');
select ok(pg_temp.classify('04', 'company_procedure') and pg_temp.classify('02', 'vendor_manual')
      and pg_temp.classify('03', 'regulation'), '7 a reviewer classifies three of the four');
select is(pg_temp.found(null), '01:unclassified 02:vendor_manual 03:regulation 04:company_procedure',
  '8 the next search says so, and the order is the same: authority does not rank');
select is(pg_temp.looked_up('ZQ-195'), '01:unclassified 02:vendor_manual 03:regulation 04:company_procedure',
  '9 …and so does the exact lookup, for a word match');
select is(pg_temp.looked_up('zq-file-04.pdf'), '04:company_procedure', '10 …and for a file name');

-- ---------------------------------------------------------------- 11-16 the filter
select is(pg_temp.found(array['vendor_manual']), '02:vendor_manual', '11 a filter returns only the matching passages');
select is(pg_temp.found(array['company_procedure', 'regulation', 'regulation']), '03:regulation 04:company_procedure',
  '12 two values return both, and a repeated value changes nothing');
select is(pg_temp.found(array['unclassified']), '01:unclassified', '13 unclassified is a value like the others');
select is(pg_temp.found(array[]::text[]), pg_temp.found(null), '14 an empty list means no filter');
select is(pg_temp.found(array['field_note']), 'empty coverage_unknown',
  '15 a filter that no document meets finds nothing to search, as an empty collection does');
select is(pg_temp.found(array['vendor_manual'], 'a1', 'zzznothing'), 'empty no_accessible_evidence',
  '16 …and one that a document meets, whose text does not match, finds no evidence');

-- ---------------------------------------------------------------- 17-20 what is refused, and what the diagnostics say
select is(pg_temp.found(array['sop']), '22023', '17 an unknown value is refused');
select is(pg_temp.found(array['vendor_manual', 'sop']), '22023', '18 …also beside a known one');
select is(pg_temp.found(array['vendor_manual', null]), '22023', '19 …and so is an empty entry');
select is(concat_ws('/', pg_temp.diagnostic(null, '{filters,authority_filters_applied}'),
                         pg_temp.diagnostic('{}', '{filters,authority_filters_applied}'),
                         pg_temp.diagnostic(array['vendor_manual'], '{filters,authority_filters_applied}')),
  'false/false/true', '20 the diagnostics say whether a filter was applied');
select is(pg_temp.diagnostic(array['vendor_manual'], '{coverage,source_versions_visible}'), '1',
  '21 …and count the documents that the filter leaves');

-- ---------------------------------------------------------------- 22-24 a filter opens nothing
update public.source_versions set state = 'superseded' where id = '71000000-0000-4000-8000-000000019502';
select is(pg_temp.found(array['vendor_manual']), 'empty coverage_unknown', '22 a replaced version is not found by its authority');
update public.knowledge_sources set lifecycle_state = 'revoked', revoked_at = now()
 where id = '61000000-0000-4000-8000-000000019503';
select is(pg_temp.found(array['regulation']), 'empty coverage_unknown', '23 nor is a revoked source');
delete from public.project_memberships
 where project_id = '41000000-0000-4000-8000-000000000001' and user_id = '00000000-0000-4000-8000-0000000000a4';
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000019505', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000002', 'upload', 'synthetic-195-05', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
  content_hash, object_ref, state, parser_generation, body_text, published_at, authority) values
  ('71000000-0000-4000-8000-000000019505', '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000019505',
   '51000000-0000-4000-8000-000000000002', 1, '00000000-0000-4000-8000-0000000000a1', 'client_confidential',
   md5('t195-05') || md5('t195-tail-05'), 'knowledge/11111111-1111-4111-8111-111111111111/t195-05/v1.pdf', 'published', 'v1',
   'Synthetic rule ZQ-195 applies.', now(), 'client_specification');
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class) values
  ('81000000-0000-4000-8000-000000019505', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000019505', 0,
   '{"page": 1}', 'Synthetic rule ZQ-195 applies.', 'client_confidential');
select is(pg_temp.found(array['client_specification']) || ' | ' || pg_temp.found(array['client_specification'], 'a4'),
  '05:client_specification | empty coverage_unknown',
  '24 a project document is found by its authority inside the project, and not outside it');

select * from finish();
rollback;
