-- T-217 PR-1 (#708): how authoritative a source version is, who may say so, and the record of each change.
begin;
create extension if not exists pgtap with schema extensions;

select plan(38);

-- ---------------------------------------------------------------- helpers
-- One call as one signed-in person: 'true' or 'false' (did the value change), or SQLSTATE and DETAIL.
create function pg_temp.set_as(p_user text, p_version uuid, p_authority text,
  p_organisation_id uuid default '11111111-1111-4111-8111-111111111111') returns text
language plpgsql as $fn$
declare
  v_detail text;
  v_result text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_user, true);
  set local role authenticated;
  begin
    v_result := public.set_source_authority_v1(p_organisation_id, p_version, p_authority)::text;
  exception when others then
    get stacked diagnostics v_detail = pg_exception_detail;
    v_result := btrim(sqlstate || ' ' || coalesce(v_detail, ''));
  end;
  reset role;
  return v_result;
end;
$fn$;

create function pg_temp.review_as(p_user text, p_version uuid, p_decision text) returns text
language plpgsql as $fn$
declare
  v_result text := 'ok';
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_user, true);
  set local role authenticated;
  begin
    perform public.review_decision_v1('11111111-1111-4111-8111-111111111111', p_version, p_decision, null);
    if p_decision = 'approve' then
      perform public.publish_knowledge_version_v1('11111111-1111-4111-8111-111111111111', p_version);
    end if;
  exception when others then
    v_result := sqlstate;
  end;
  reset role;
  return v_result;
end;
$fn$;

-- Source 61…<n> and its awaiting version 71…<n>, with one passage.
create function pg_temp.mk(p_n text, p_collection text, p_kind text, p_uploader text, p_class text) returns void
language plpgsql as $fn$
begin
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
  values (('61000000-0000-4000-8000-0000000019' || p_n)::uuid, '11111111-1111-4111-8111-111111111111',
          p_collection::uuid, p_kind, case when p_kind = 'note' then null else 'synthetic-193-' || p_n end,
          ('00000000-0000-4000-8000-0000000000' || p_uploader)::uuid);
  insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
    data_class, content_hash, object_ref, state, parser_generation, body_text)
  values (('71000000-0000-4000-8000-0000000019' || p_n)::uuid, '11111111-1111-4111-8111-111111111111',
          ('61000000-0000-4000-8000-0000000019' || p_n)::uuid, p_collection::uuid, 1,
          ('00000000-0000-4000-8000-0000000000' || p_uploader)::uuid, p_class,
          md5('t217-' || p_n) || md5('t217-tail-' || p_n),
          'knowledge/11111111-1111-4111-8111-111111111111/t217-' || p_n || '/v1.pdf',
          'awaiting_review', 'v1', 'Synthetic authority fixture ' || p_n);
  insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, locator, body_text, data_class, token_count)
  values ('11111111-1111-4111-8111-111111111111', ('71000000-0000-4000-8000-0000000019' || p_n)::uuid, 0,
          '{"page": 1}', 'Synthetic authority passage ' || p_n, p_class, 5);
end;
$fn$;

create function pg_temp.authority(p_n text) returns text language sql as $$
  select authority from public.source_versions where id = ('71000000-0000-4000-8000-0000000019' || p_n)::uuid;
$$;
create function pg_temp.revision() returns bigint language sql as $$
  select policy_revision from public.organisations where id = '11111111-1111-4111-8111-111111111111';
$$;

-- ---------------------------------------------------------------- people and collections
-- …a1 is the admin, …a2 a member who may only capture, …a4 a reviewer outside project Site A.
insert into public.organisation_roles (id, organisation_id, key, name) values
  ('31000000-0000-4000-8000-000000001931', '11111111-1111-4111-8111-111111111111', 'capture_193', 'Capture only (193)'),
  ('31000000-0000-4000-8000-000000001932', '11111111-1111-4111-8111-111111111111', 'reviewer_193', 'Reviewer (193)');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000001931', 'knowledge.write', 'write'),
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000001932', 'knowledge.review', 'write');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, r.role_id
  from public.organisation_memberships m
  join (values ('00000000-0000-4000-8000-0000000000a2'::uuid, '31000000-0000-4000-8000-000000001931'::uuid),
               ('00000000-0000-4000-8000-0000000000a4'::uuid, '31000000-0000-4000-8000-000000001932'::uuid)) r(user_id, role_id)
    on r.user_id = m.user_id
 where m.organisation_id = '11111111-1111-4111-8111-111111111111';
delete from public.project_memberships
 where project_id = '41000000-0000-4000-8000-000000000001' and user_id = '00000000-0000-4000-8000-0000000000a4';
insert into public.knowledge_collections
  (id, organisation_id, key, service_key, project_id, name, data_class, auto_publish, review_independent) values
  ('51000000-0000-4000-8000-000000001951', '11111111-1111-4111-8111-111111111111', 'uav-193', 'uav-compliance', null, 'UAV 193', 'internal', false, false),
  ('51000000-0000-4000-8000-000000001952', '11111111-1111-4111-8111-111111111111', 'gpr-193', 'gpr', null, 'GPR 193', 'internal', false, false),
  ('51000000-0000-4000-8000-000000001953', '11111111-1111-4111-8111-111111111111', 'indep-193', 'gpr', null, 'Independent 193', 'internal', false, true);

select pg_temp.mk('01', '51000000-0000-4000-8000-000000001951', 'upload', 'a2', 'internal');
select pg_temp.mk('02', '51000000-0000-4000-8000-000000001951', 'upload', 'a4', 'internal');
select pg_temp.mk('03', '51000000-0000-4000-8000-000000001951', 'note', 'a2', 'internal');
select pg_temp.mk('04', '51000000-0000-4000-8000-000000001951', 'form_submission', 'a2', 'internal');
select pg_temp.mk('05', '51000000-0000-4000-8000-000000001952', 'upload', 'a2', 'internal');
select pg_temp.mk('06', '51000000-0000-4000-8000-000000000002', 'upload', 'a1', 'client_confidential');
select pg_temp.mk('07', '51000000-0000-4000-8000-000000001953', 'upload', 'a4', 'internal');
select pg_temp.mk('08', '51000000-0000-4000-8000-000000001951', 'upload', 'a2', 'internal');
select pg_temp.mk('09', '51000000-0000-4000-8000-000000001951', 'upload', 'a2', 'internal');
select pg_temp.mk('10', '51000000-0000-4000-8000-000000001951', 'upload', 'a4', 'internal');

-- ---------------------------------------------------------------- 1-6 the column, the record table and the grants
select is((select string_agg(distinct authority, ',') from public.source_versions), 'unclassified',
  '1 every version that exists reads unclassified');
select throws_ok($$update public.source_versions set authority = 'sop' where id = '71000000-0000-4000-8000-000000001901'$$,
  '23514', null, '2 the table refuses a value outside the list');
select throws_ok($$update public.source_versions set authority = null where id = '71000000-0000-4000-8000-000000001901'$$,
  '23502', null, '3 …and no value');
select ok(not has_table_privilege('authenticated', 'public.source_authority_changes', 'select, insert, update, delete')
      and not has_table_privilege('anon', 'public.source_authority_changes', 'select, insert, update, delete')
      and not has_table_privilege('service_role', 'public.source_authority_changes', 'select, insert, update, delete'),
  '4 no request role reads or writes the record of changes');
select ok((select relrowsecurity from pg_class where oid = 'public.source_authority_changes'::regclass),
  '5 the record of changes has row level security');
select ok(has_function_privilege('authenticated', 'public.set_source_authority_v1(uuid,uuid,text)', 'execute')
      and not has_function_privilege('anon', 'public.set_source_authority_v1(uuid,uuid,text)', 'execute')
      and not has_function_privilege('service_role', 'public.set_source_authority_v1(uuid,uuid,text)', 'execute'),
  '6 only a signed-in person may call the function');

-- ---------------------------------------------------------------- 7-13 who may set a value
select is(pg_temp.set_as('a2', '71000000-0000-4000-8000-000000001901', 'field_note'), '42501',
  '7 a member who may only capture sets nothing');
select is(pg_temp.set_as('b1', '71000000-0000-4000-8000-000000001901', 'field_note'), '28000',
  '8 a person of another tenant cannot enter this one');
select is(pg_temp.set_as('b1', '71000000-0000-4000-8000-000000001901', 'field_note', '22222222-2222-4222-8222-222222222222'), '42501',
  '9 …and does not reach the version from their own');
select is(pg_temp.set_as('a3', '71000000-0000-4000-8000-000000001901', 'field_note'), '28000',
  '10 a suspended member sets nothing');
select is(pg_temp.set_as('a4', '71000000-0000-4000-8000-000000001906', 'client_specification'), '42501',
  '11 a reviewer outside the project does not reach its document');
select is(pg_temp.set_as('a4', '71000000-0000-4000-8000-0000000019ff', 'field_note'), '42501',
  '12 …and a version that does not exist gives the same answer');
select is((select count(*)::int from public.source_authority_changes), 0, '13 no refused call left a record');

-- ---------------------------------------------------------------- 14-20 the uploader
select is(pg_temp.set_as('a4', '71000000-0000-4000-8000-000000001902', v.value), '42501 needs_other_reviewer',
  v.n || ' a reviewer cannot call their own upload a ' || v.value)
  from (values (14, 'company_procedure'), (15, 'client_specification'), (16, 'regulation')) v(n, value) order by v.n;
select is(pg_temp.set_as('a4', '71000000-0000-4000-8000-000000001902', 'vendor_manual'), 'true',
  '17 …and may call it a vendor manual, where the collection lets them review it');
select is(pg_temp.set_as('a4', '71000000-0000-4000-8000-000000001907', 'vendor_manual'), '42501 needs_other_reviewer',
  '18 …but not in a collection that needs another reviewer');
select is(pg_temp.set_as('a1', '71000000-0000-4000-8000-000000001902', 'company_procedure'), 'true',
  '19 another reviewer may call it a company procedure');
select is(pg_temp.review_as('a4', '71000000-0000-4000-8000-000000001902', 'approve'), '42501',
  '20 …after which the uploader cannot approve it (#8)');

-- ---------------------------------------------------------------- 21-27 which values a version can have
select is(pg_temp.set_as('a4', '71000000-0000-4000-8000-000000001901', 'sop'), '22023', '21 an unknown value is refused');
select is(pg_temp.set_as('a4', '71000000-0000-4000-8000-000000001901', null), '22023', '22 …and so is none');
select is(pg_temp.set_as('a4', '71000000-0000-4000-8000-000000001903', 'company_procedure'), '22023 not_for_this_kind',
  '23 a note cannot become a company procedure');
select is(pg_temp.set_as('a4', '71000000-0000-4000-8000-000000001904', 'vendor_manual'), '22023 not_for_this_kind',
  '24 nor a form submission a vendor manual');
select is(pg_temp.set_as('a4', '71000000-0000-4000-8000-000000001903', 'field_note'), 'true', '25 a note may be a field note');
select is(pg_temp.set_as('a4', '71000000-0000-4000-8000-000000001905', 'regulation'), '22023 not_for_this_service',
  '26 regulation is refused outside the UAV service');
select is(pg_temp.set_as('a4', '71000000-0000-4000-8000-000000001901', 'regulation'), 'true', '27 …and accepted in it');

-- ---------------------------------------------------------------- 28-33 later changes, and the record
select is(pg_temp.review_as('a4', '71000000-0000-4000-8000-000000001901', 'approve'), 'ok',
  '28 the reviewer publishes the regulation');
create temp table before_change as
  select pg_temp.revision() as rev, (select count(*) from public.knowledge_chunks) as chunks,
         (select count(*) from public.source_versions) as versions;
select is(pg_temp.set_as('a1', '71000000-0000-4000-8000-000000001901', 'client_specification'), 'true',
  '29 the value of a published version can change');
select is(pg_temp.revision(), (select rev + 1 from before_change),
  '30 …and that moves the policy revision, as any change to a version does');
select is(pg_temp.set_as('a1', '71000000-0000-4000-8000-000000001901', 'client_specification') || ' ' || pg_temp.revision(),
  'false ' || (select rev + 1 from before_change), '31 the same value again changes nothing');
select results_eq($$
  select old_authority, new_authority, right(changed_by::text, 2), changed_at is not null
    from public.source_authority_changes
   where source_version_id = '71000000-0000-4000-8000-000000001901' order by new_authority desc $$,
  $$ values ('unclassified', 'regulation', 'a4', true), ('regulation', 'client_specification', 'a1', true) $$,
  '32 each change left who, when, the old value and the new one, and the repeat left nothing');
select ok((select count(*) from public.knowledge_chunks) = (select chunks from before_change)
      and (select count(*) from public.source_versions) = (select versions from before_change)
      and (select state from public.source_versions where id = '71000000-0000-4000-8000-000000001901') = 'published',
  '33 no new version, no new passage, and the version stays published');

-- ---------------------------------------------------------------- 34-38 what leaving it alone, and an ended version, mean
select is(pg_temp.review_as('a4', '71000000-0000-4000-8000-000000001908', 'approve') || ' ' || pg_temp.authority('08'),
  'ok unclassified', '34 a version nobody classified can be published, and stays unclassified');
select is(pg_temp.review_as('a4', '71000000-0000-4000-8000-000000001910', 'approve'), 'ok',
  '35 an uploader may still approve their own unclassified upload where the collection allows it');
select is(pg_temp.review_as('a4', '71000000-0000-4000-8000-000000001909', 'reject') || ' '
       || pg_temp.set_as('a4', '71000000-0000-4000-8000-000000001909', 'field_note'), 'ok 22023',
  '36 a rejected version takes no value');
update public.knowledge_sources set lifecycle_state = 'revoked', revoked_at = now()
 where id = '61000000-0000-4000-8000-000000001908';
select is(pg_temp.set_as('a4', '71000000-0000-4000-8000-000000001908', 'field_note'), '42501',
  '37 nor does a version of a revoked source');
insert into public.source_versions (organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
  content_hash, object_ref, state, parser_generation)
values ('11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000001901', '51000000-0000-4000-8000-000000001951',
  2, '00000000-0000-4000-8000-0000000000a2', 'internal', md5('t217-v2') || md5('t217-v2-tail'),
  'knowledge/11111111-1111-4111-8111-111111111111/t217-01/v2.pdf', 'received', 'v1');
select is((select authority from public.source_versions where source_id = '61000000-0000-4000-8000-000000001901' and version_number = 2),
  'unclassified', '38 a new version does not take the value of the one before it');

select * from finish();
rollback;
