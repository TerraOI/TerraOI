-- T-214, #630: an archived project is invisible and closed. Slot 185 (COORDINATION.md §6b).
--
-- Every action below runs in a block that undoes itself, so the same probe is taken while the projects are
-- active, while they are archived and after they are restored. Synthetic fixtures only. …a1 is the tenant admin
-- and reviewer, and a member of all three projects; …a2 is a member of none of them.
--   site-a  41…001  visibility project        archived in the second part
--   open-b  43…002  visibility organisation   archived in the second part
--   ctrl-c  43…003  visibility project        never archived
begin;
create extension if not exists pgtap with schema extensions;

select plan(24);

insert into public.projects (id, organisation_id, key, name, visibility) values
  ('43000000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'open-b', 'Open B (synthetic)', 'organisation'),
  ('43000000-0000-4000-8000-000000000003', '11111111-1111-4111-8111-111111111111', 'ctrl-c', 'Control C (synthetic)', 'project');
insert into public.project_memberships (organisation_id, project_id, user_id)
select '11111111-1111-4111-8111-111111111111', p, '00000000-0000-4000-8000-0000000000a1'
  from unnest(array['43000000-0000-4000-8000-000000000002', '43000000-0000-4000-8000-000000000003']::uuid[]) p;

-- The seeded admin role has no chat.ask; the member role has.
insert into public.membership_roles (organisation_id, membership_id, role_id)
select organisation_id, id, '31000000-0000-4000-8000-000000000001' from public.organisation_memberships
 where organisation_id = '11111111-1111-4111-8111-111111111111' and user_id = '00000000-0000-4000-8000-0000000000a1';

-- One collection per project: …18501 site-a, …18502 open-b, …18503 ctrl-c. Every other id ends in the same digit.
create temp table t_case (n int primary key, name text, project_id uuid);
insert into t_case values
  (1, 'site-a', '41000000-0000-4000-8000-000000000001'),
  (2, 'open-b', '43000000-0000-4000-8000-000000000002'),
  (3, 'ctrl-c', '43000000-0000-4000-8000-000000000003');
grant select on t_case to authenticated;
create function pg_temp.id(p_prefix text, p_block int, p_n int) returns uuid language sql immutable as $fn$
  select (p_prefix || '000000-0000-4000-8000-0000000185' || p_block || p_n)::uuid;
$fn$;

insert into public.knowledge_collections (id, organisation_id, key, service_key, project_id, name, data_class, review_independent)
select pg_temp.id('51', 0, n), '11111111-1111-4111-8111-111111111111', 'c185-' || n, 'uav-compliance', project_id,
       'Collection ' || n || ' (synthetic)', 'internal', false from t_case;
insert into public.form_templates (id, organisation_id, scope, service_key, name, description, version, json_schema,
                                   ui_hints, default_collection_id, project_id, data_class, status, published_at)
select pg_temp.id('80', 0, n), '11111111-1111-4111-8111-111111111111', 'platform', 'uav-compliance',
       'Form ' || n || ' (synthetic)', 'Synthetic.', 'v1',
       '{"type":"object","additionalProperties":false,"required":["seen"],"properties":{"seen":{"type":"string","maxLength":100}}}',
       '{"seen":{"order":1}}', pg_temp.id('51', 0, n), project_id, 'internal', 'published', '2026-11-01T00:00:00Z' from t_case;
insert into public.form_submissions (id, organisation_id, template_id, template_version, project_id, created_by, state, values_json)
select pg_temp.id('82', 0, n), '11111111-1111-4111-8111-111111111111', pg_temp.id('80', 0, n), 'v1', project_id,
       '00000000-0000-4000-8000-0000000000a1', 'draft', '{"seen":"synthetic"}' from t_case;

-- Versions by block: 1 published, 2 waiting for review, 3 approved and waiting to be published,
-- 4 approved and still in the worker's hands.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
select pg_temp.id('61', b, n), '11111111-1111-4111-8111-111111111111', pg_temp.id('51', 0, n), 'upload',
       'syn-185-' || b || n, '00000000-0000-4000-8000-0000000000a4' from t_case, generate_series(1, 4) b;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
                                    content_hash, object_ref, state, parser_generation, published_at)
select pg_temp.id('71', b, n), '11111111-1111-4111-8111-111111111111', pg_temp.id('61', b, n), pg_temp.id('51', 0, n), 1,
       '00000000-0000-4000-8000-0000000000a4', 'internal', md5('185-' || b || n) || md5('185t-' || b || n),
       'knowledge/11111111-1111-4111-8111-111111111111/' || pg_temp.id('61', b, n) || '/v1.pdf',
       (array['published', 'awaiting_review', 'awaiting_review', 'indexing'])[b], 'v1', case b when 1 then now() end
  from t_case, generate_series(1, 4) b;
update public.knowledge_sources set current_version_id = ('71' || substr(id::text, 3))::uuid where external_id like 'syn-185-1%';
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class, token_count)
select pg_temp.id('81', b, n), '11111111-1111-4111-8111-111111111111', pg_temp.id('71', b, n), 0, '{"page":1}',
       'Synthetic archived passage.', 'internal', 3 from t_case, generate_series(1, 4) b;
insert into public.knowledge_review_decisions (organisation_id, source_version_id, decision, reviewer_user_id)
select '11111111-1111-4111-8111-111111111111', pg_temp.id('71', b, n), 'approve', '00000000-0000-4000-8000-0000000000a1'
  from t_case, generate_series(3, 4) b;

insert into public.knowledge_submissions (id, organisation_id, collection_id, project_id, author_user_id, kind, proposed_text,
                                          data_class, cited_source_version_ids, state)
select pg_temp.id('d3', b, n), '11111111-1111-4111-8111-111111111111', pg_temp.id('51', 0, n), project_id,
       ('00000000-0000-4000-8000-0000000000a' || case b when 1 then 1 else 4 end)::uuid, 'note',
       'Synthetic 185 note ' || b || n, 'internal', '{}', 'submitted' from t_case, generate_series(1, 2) b;

-- An upload that was begun before the archive.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
create temp table t_session as
  select n, (select o_session_id from public.begin_upload_session_v1('11111111-1111-4111-8111-111111111111',
           pg_temp.id('51', 0, n), 'open-185-' || n, 'open.pdf', 10)) as id from t_case;
reset role;
select is((select count(id)::int from t_session), 3, '1 fixtures: an upload is open in each project');
grant select on t_session to authenticated;

-- What the caller sees of project n, as counts.
create function pg_temp.seen(p_n int) returns text language plpgsql as $fn$
declare
  c_org constant uuid := '11111111-1111-4111-8111-111111111111';
  v_project uuid := (select project_id from t_case where n = p_n);
  v_col uuid := pg_temp.id('51', 0, p_n);
begin
  perform public.set_tenant_scope(c_org);
  return concat_ws(' ',
    'project=' || (select count(*) from public.projects where id = v_project),
    'membership=' || (select count(*) from public.project_memberships where project_id = v_project and user_id = auth.uid()),
    'collection=' || (select count(*) from public.knowledge_collections where id = v_col),
    'upload_into=' || (select count(*) from public.list_upload_collections_v1(c_org) l where l.id = v_col),
    'source=' || (select count(*) from public.knowledge_sources where id = pg_temp.id('61', 1, p_n)),
    'passage=' || (select count(*) from public.knowledge_chunks where id = pg_temp.id('81', 1, p_n)),
    'found=' || (select count(*) from public.search_corpus_v1(c_org, array[]::text[], null, null, 'archived passage',
                   null, null, null, null, 25) where o_source_version_id = pg_temp.id('71', 1, p_n)),
    'queue=' || (select count(*) from public.list_knowledge_review_queue_v1(c_org) q where q.source_version_id = pg_temp.id('71', 2, p_n)),
    'form=' || (select count(*) from public.list_form_templates_v1(c_org) f where f.id = pg_temp.id('80', 0, p_n)),
    'draft=' || (select count(*) from public.list_form_drafts_v1(c_org, null) d where d.id = pg_temp.id('82', 0, p_n)),
    'notes=' || (select count(*) from (select id from public.list_knowledge_submissions_v1(c_org, 'own')
                                       union all select id from public.list_knowledge_submissions_v1(c_org, 'review')) s
                  where s.id in (pg_temp.id('d3', 1, p_n), pg_temp.id('d3', 2, p_n))),
    'audience=' || (select count(*) from public.knowledge_submission_audiences_v1(c_org) a where a.collection_id = v_col));
end;
$fn$;

-- One action on project n: ok or the sqlstate, and its effect is undone.
create function pg_temp.try(p_action text, p_n int) returns text language plpgsql as $fn$
declare
  c_org constant uuid := '11111111-1111-4111-8111-111111111111';
  v_project uuid := (select project_id from t_case where n = p_n);
  v_col uuid := pg_temp.id('51', 0, p_n);
begin
  begin
    case p_action
      when 'begin' then perform public.begin_upload_session_v1(c_org, v_col, 'new-185-' || p_n, 'new.pdf', 10);
      when 'register' then perform public.register_source_version_v1(c_org, (select id from t_session where n = p_n), repeat('ab', 32), 10, 'application/pdf');
      when 'review' then perform public.review_decision_v1(c_org, pg_temp.id('71', 2, p_n), 'approve', null);
      when 'publish' then perform public.publish_knowledge_version_v1(c_org, pg_temp.id('71', 3, p_n));
      when 'draft' then perform public.save_form_draft_v1(c_org, pg_temp.id('80', 0, p_n), 'v1', '{"seen":"new"}');
      when 'submit_form' then perform public.submit_form_v1(c_org, pg_temp.id('82', 0, p_n));
      when 'note' then perform public.submit_employee_knowledge_v1(c_org, v_col, 'note', 'New synthetic note.', 'internal');
      when 'review_note' then perform public.review_knowledge_submission_v1(c_org, pg_temp.id('d3', 2, p_n), 'approve');
      when 'chat' then perform public.chat_ensure_conversation_v2(c_org, gen_random_uuid(), 'uav-expert', v_project);
    end case;
    raise exception 'undo' using errcode = 'ZZ185';
  exception
    when sqlstate 'ZZ185' then return 'ok';
    when others then return sqlstate;
  end;
end;
$fn$;
create function pg_temp.done(p_n int) returns text language sql as $fn$
  select string_agg(a || '=' || pg_temp.try(a, p_n), ' ' order by ord)
    from unnest(array['begin', 'register', 'review', 'publish', 'draft', 'submit_form', 'note', 'review_note', 'chat'])
         with ordinality as u(a, ord);
$fn$;

create function pg_temp.all_seen(p_count int) returns text language sql immutable as $fn$
  select string_agg(w || '=' || case w when 'notes' then p_count * 2 else p_count end, ' ' order by ord)
    from unnest(array['project', 'membership', 'collection', 'upload_into', 'source', 'passage', 'found', 'queue', 'form',
                      'draft', 'notes', 'audience']) with ordinality as u(w, ord);
$fn$;
create function pg_temp.all_done(p_answer text) returns text language sql immutable as $fn$
  select string_agg(a || '=' || case a when 'review_note' then replace(p_answer, '42501', 'P0002') else p_answer end, ' ' order by ord)
    from unnest(array['begin', 'register', 'review', 'publish', 'draft', 'submit_form', 'note', 'review_note', 'chat'])
         with ordinality as u(a, ord);
$fn$;

-- ---------------------------------------------------------------- active
set local role authenticated;
select is(pg_temp.seen(n), pg_temp.all_seen(1), (n + 1) || ' active: a member sees all of ' || name) from t_case order by n;
select is(pg_temp.done(n), pg_temp.all_done('ok'), (n + 4) || ' active: a member can do everything in ' || name) from t_case order by n;
reset role;

-- ---------------------------------------------------------------- archived
create temp table t_rev as select policy_revision as before from public.organisations where id = '11111111-1111-4111-8111-111111111111';
update public.projects set status = 'archived'
 where id in ('41000000-0000-4000-8000-000000000001', '43000000-0000-4000-8000-000000000002');
select cmp_ok((select policy_revision from public.organisations where id = '11111111-1111-4111-8111-111111111111'), '>',
  (select before from t_rev), '8 archiving moves the policy revision, so an answer already running is withheld before delivery');

set local role authenticated;
select is(pg_temp.seen(1), pg_temp.all_seen(0), '9 archived: a member sees nothing of site-a');
select is(pg_temp.seen(2), pg_temp.all_seen(0), '10 archived: nor of a project open to the whole organisation');
select is(pg_temp.seen(3), pg_temp.all_seen(1), '11 another project is unaffected');
select is(pg_temp.done(1), pg_temp.all_done('42501'),
  '12 archived: every action in site-a is refused, with the answers a non-member gets');
select is(pg_temp.done(2), pg_temp.all_done('42501'), '13 archived: and in the project open to the whole organisation');
select is(pg_temp.done(3), pg_temp.all_done('ok'), '14 another project still takes every action');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.try('chat', 2), '42501', '15 archived: someone who is not a member cannot start a chat in the open project');
select is((select count(*)::int from public.projects where id = '43000000-0000-4000-8000-000000000002'), 0, '16 nor see it');
reset role;

-- ---------------------------------------------------------------- the containment rule: two sources whose only common project is archived
-- One is bound to open-b and ctrl-c, the other to open-b and a second control. Their common project is open-b.
insert into public.projects (id, organisation_id, key, name, visibility) values
  ('43000000-0000-4000-8000-000000000004', '11111111-1111-4111-8111-111111111111', 'ctrl-d', 'Control D (synthetic)', 'project');
insert into public.project_memberships (organisation_id, project_id, user_id) values
  ('11111111-1111-4111-8111-111111111111', '43000000-0000-4000-8000-000000000004', '00000000-0000-4000-8000-0000000000a1');
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
select pg_temp.id('61', 5, n), '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload',
       'syn-185-5' || n, '00000000-0000-4000-8000-0000000000a4' from generate_series(1, 2) n;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
                                    content_hash, object_ref, state, parser_generation, published_at)
select pg_temp.id('71', 5, n), '11111111-1111-4111-8111-111111111111', pg_temp.id('61', 5, n), '51000000-0000-4000-8000-000000000001', 1,
       '00000000-0000-4000-8000-0000000000a4', 'public', md5('185-5' || n) || md5('185t-5' || n),
       'knowledge/11111111-1111-4111-8111-111111111111/' || pg_temp.id('61', 5, n) || '/v1.pdf', 'published', 'v1', now()
  from generate_series(1, 2) n;
update public.knowledge_sources set current_version_id = ('71' || substr(id::text, 3))::uuid where external_id like 'syn-185-5%';
insert into public.source_acl_bindings (organisation_id, source_id, project_id) values
  ('11111111-1111-4111-8111-111111111111', pg_temp.id('61', 5, 1), '43000000-0000-4000-8000-000000000002'),
  ('11111111-1111-4111-8111-111111111111', pg_temp.id('61', 5, 1), '43000000-0000-4000-8000-000000000003'),
  ('11111111-1111-4111-8111-111111111111', pg_temp.id('61', 5, 2), '43000000-0000-4000-8000-000000000002'),
  ('11111111-1111-4111-8111-111111111111', pg_temp.id('61', 5, 2), '43000000-0000-4000-8000-000000000004');

-- The reason the read gives for ctrl-c's collection, the one the save gives, and the bindings the caller sees.
create function pg_temp.reasons() returns text language plpgsql as $fn$
declare
  c_org constant uuid := '11111111-1111-4111-8111-111111111111';
  v_cited uuid[] := array[pg_temp.id('71', 5, 1), pg_temp.id('71', 5, 2)];
  v_read text;
  v_save text := 'saved';
begin
  select refused_reason into v_read from public.knowledge_submission_audiences_v1(c_org, v_cited)
   where collection_id = pg_temp.id('51', 0, 3);
  begin
    perform public.submit_employee_knowledge_v1(c_org, pg_temp.id('51', 0, 3), 'note', 'Synthetic.', 'internal', v_cited);
  exception when others then
    get stacked diagnostics v_save = pg_exception_detail;
  end;
  return v_read || ' ' || v_save || ' '
    || (select count(*) from public.source_acl_bindings where source_id in (pg_temp.id('61', 5, 1), pg_temp.id('61', 5, 2)));
end;
$fn$;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.reasons(), 'sources_span_projects sources_span_projects 2',
  '17 an archived project is no common audience for the read or the save, and its bindings are not listed');
reset role;

-- ---------------------------------------------------------------- the worker: processing finishes, nothing is published
-- Block 6 is a note that nobody reviewed, in a collection that publishes notes by itself.
update public.knowledge_collections set auto_publish = true where key like 'c185-%';
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id)
select pg_temp.id('61', 6, n), '11111111-1111-4111-8111-111111111111', pg_temp.id('51', 0, n), 'note', 'syn-185-6' || n,
       '00000000-0000-4000-8000-0000000000a4' from t_case;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class,
                                    content_hash, object_ref, state, parser_generation)
select pg_temp.id('71', 6, n), '11111111-1111-4111-8111-111111111111', pg_temp.id('61', 6, n), pg_temp.id('51', 0, n), 1,
       '00000000-0000-4000-8000-0000000000a4', 'internal', md5('185-6' || n) || md5('185t-6' || n),
       'knowledge/11111111-1111-4111-8111-111111111111/' || pg_temp.id('61', 6, n) || '/v1.pdf', 'indexing', 'v1' from t_case;
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class, token_count)
select pg_temp.id('81', 6, n), '11111111-1111-4111-8111-111111111111', pg_temp.id('71', 6, n), 0, '{"page":1}',
       'Synthetic archived note.', 'internal', 3 from t_case;
insert into job_api.worker_credentials (label, token_hash, executor, organisations) values
  ('syn-185', md5('185w') || md5('185w2'), 'cloud_worker', array['11111111-1111-4111-8111-111111111111']::uuid[]);
insert into public.ingestion_jobs (id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation,
                                   index_generation, attempt, lease_token, lease_expires_at, lease_fence)
select pg_temp.id(case s when 'index' then '95' else '96' end, b, n), '11111111-1111-4111-8111-111111111111', pg_temp.id('71', b, n), s,
       'cloud_worker', case s when 'index' then 'succeeded' else 'leased' end, 'internal', 'v1', 1, 1,
       case s when 'publish' then 'syn-lease' end, case s when 'publish' then now() + interval '5 minutes' end, 1
  from t_case, unnest(array['index', 'publish']) s, unnest(array[1, 4, 6]) b;
create function pg_temp.worker(p_b int, p_n int) returns text language plpgsql as $fn$
begin
  return (select o_outcome from job_api.publish_version_v1(md5('185w') || md5('185w2'), pg_temp.id('96', p_b, p_n),
            'syn-lease', 1, pg_temp.id('71', p_b, p_n), 1));
exception when others then return sqlstate;
end;
$fn$;
create temp table t_worker as select b, n, pg_temp.worker(b, n) as result
  from (values (4, 1), (4, 2), (4, 3), (1, 1), (6, 1), (6, 3)) as w(b, n);
create function pg_temp.worker_state(p_b int, p_n int) returns text language sql as $fn$
  select w.result || ' ' || v.state || ' ' || j.status || ' '
         || case when s.current_version_id = v.id then 'current' else 'not current' end
    from t_worker w
    join public.source_versions v on v.id = pg_temp.id('71', p_b, p_n)
    join public.knowledge_sources s on s.id = v.source_id
    join public.ingestion_jobs j on j.id = pg_temp.id('96', p_b, p_n)
   where w.b = p_b and w.n = p_n;
$fn$;
select is(array[pg_temp.worker_state(4, 1), pg_temp.worker_state(4, 2), pg_temp.worker_state(6, 1)],
  array_fill('awaiting_review awaiting_review succeeded not current'::text, array[3]),
  '18 the worker finishes an approved version, and a note that needs no review, and publishes neither in an archived project');
select is(array[pg_temp.worker_state(4, 3), pg_temp.worker_state(6, 3)],
  array_fill('published published succeeded current'::text, array[2]), '19 another project''s version and note are published');
select is(pg_temp.worker_state(1, 1), 'already_published published succeeded current',
  '20 a version that was already published stays as it is, and its job is not left to fail');

-- ---------------------------------------------------------------- restored
update public.projects set status = 'active'
 where id in ('41000000-0000-4000-8000-000000000001', '43000000-0000-4000-8000-000000000002');
set local role authenticated;
select is(pg_temp.seen(1) || ' ' || pg_temp.seen(2), pg_temp.all_seen(1) || ' ' || pg_temp.all_seen(1),
  '21 restored: the member sees all of both projects again');
select is(pg_temp.done(1) || ' ' || pg_temp.done(2), pg_temp.all_done('ok') || ' ' || pg_temp.all_done('ok'),
  '22 restored: and can do everything again');
select is(pg_temp.reasons(), 'audience_wider_than_sources audience_wider_than_sources 4',
  '23 restored: the open project is the common audience again');
select is(array(select public.publish_knowledge_version_v1('11111111-1111-4111-8111-111111111111', pg_temp.id('71', b, 1))
                  from unnest(array[4, 6]) with ordinality as u(b, ord) order by ord),
  array[pg_temp.id('71', 4, 1), pg_temp.id('71', 6, 1)],
  '24 restored: a reviewer publishes the version and the note that the worker held back');
reset role;

select * from finish();
rollback;
