-- T-301 - TerraOI forms: versioned templates, private drafts, submissions that become knowledge.
-- pgTAP slot 080 is this packet's (docs/COORDINATION.md 6b). Plan 7.6 steps 1-4 and 15.0 (two to
-- three seeded forms), F33 over T-112/T-113's capture path; #51 (body_text is written at capture
-- for text-like payloads) and #39 (the merged capture predicate: active membership + project
-- audience + knowledge.write at write or admin).
--
-- Written BEFORE the migration (AGENTS.md 5.2): this file is red until `20261117*_forms.sql`
-- lands, and after that it is the definition of the behaviour.
--
-- Fixtures are supabase/seed.sql: company1 11111111-1111-4111-8111-111111111111 (...a1 owner and
-- admin, ...a2 member + seeded contributor / knowledge.write, ...a3 suspended, ...a4 member of both
-- tenants and of project site-a — read-only for the submit-refusal pin after #39) and company2
-- 22222222-2222-4222-8222-222222222222 (...b1 owner).
-- Collections: 51000000-0000-4000-8000-000000000001 tenant-wide public, 51000000-0000-4000-8000-
-- 000000000002 project site-a client_confidential, 52000000-0000-4000-8000-000000000001 company2
-- public. The three seeded templates are added by this PR; no test here inserts seed rows
-- (AGENTS.md 4.2), so no other slot's counts move.
--
-- auth.uid() only resolves for a real JWT, so every identity case runs in CI's `database` job.

begin;
create extension if not exists pgtap with schema extensions;
select plan(214);

-- ---------------------------------------------------------------- probes: SQLSTATE or a value
create function pg_temp.try_draft(
  p_organisation_id uuid, p_template_id uuid, p_template_version text, p_values jsonb,
  p_supersedes uuid default null
) returns text language plpgsql security invoker as $fn$
begin
  begin
    return public.save_form_draft_v1(p_organisation_id, p_template_id, p_template_version,
                                     p_values, p_supersedes)::text;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_submit(p_organisation_id uuid, p_submission_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    return public.submit_form_v1(p_organisation_id, p_submission_id)::text;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- A hand-written insert, to test the composite FK the RPCs never exercise (AGENTS.md 4.1: the
-- schema itself must make a cross-tenant row impossible, not only the RPC).
create function pg_temp.try_raw_submission(
  p_organisation_id uuid, p_template_id uuid, p_template_version text, p_created_by uuid
) returns text language plpgsql security invoker as $fn$
begin
  begin
    insert into public.form_submissions
      (organisation_id, template_id, template_version, created_by, state, values_json)
      values (p_organisation_id, p_template_id, p_template_version, p_created_by, 'draft',
              '{"airframe_check": "synthetic"}'::jsonb);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_list_templates(p_organisation_id uuid) returns text
language plpgsql security invoker as $fn$
declare
  v_ids text;
begin
  begin
    perform public.clear_tenant_scope();
    select string_agg(t.id::text, ',' order by t.id::text)
      into v_ids
      from public.list_form_templates_v1(p_organisation_id) as t;
    return coalesce(v_ids, 'empty');
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_get_template(p_organisation_id uuid, p_template_id uuid) returns text
language plpgsql security invoker as $fn$
declare
  v_res text;
begin
  begin
    perform public.clear_tenant_scope();
    select t.status || '/' || t.version
      into v_res
      from public.get_form_template_v1(p_organisation_id, p_template_id) as t;
    return coalesce(v_res, 'empty');
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;


-- ------------------------------------------------------------------------ 1..16 shape and grants
select has_table('public', 'form_templates',
  '1 form_templates exists: a template is versioned content with a path into retrieval (7.6)');
select has_table('public', 'form_submissions',
  '2 form_submissions exists: a submission is a knowledge capture, not an app-side blob (F33)');
select has_index('public', 'form_templates', 'form_templates_tenant_id_key',
  '3 (id, organisation_id) is unique so a child can name both columns and cannot cross tenants (4.1)');
select has_index('public', 'form_submissions', 'form_submissions_tenant_id_key',
  '4 the same anti-cross-tenant key on the submission side');
select has_column('public', 'form_submissions', 'template_version',
  '5 the validated template version is stored on the row, never re-resolved from the newest one (16)');
select has_column('public', 'form_submissions', 'body_text',
  '6 the rendered text representation, written at capture (#51 option 1)');
select has_column('public', 'form_submissions', 'source_version_id',
  '7 the submission points at the source version it produced: forms reuse the pipeline (TOI-ADR-16)');
select has_column('public', 'form_submissions', 'supersedes_submission_id',
  '8 a correction links a new submission to the old one instead of editing it (7.6 step 4)');
select has_function('public', 'save_form_draft_v1',
  array['uuid', 'uuid', 'text', 'jsonb', 'uuid'],
  '9 save_form_draft_v1 takes p_organisation_id first, like every scoped RPC (FAQ-0011)');
select has_function('public', 'submit_form_v1', array['uuid', 'uuid'],
  '10 submit_form_v1 is scoped the same way');
-- Postgres has_function_privilege / has_table_privilege are boolean helpers (2–3 args),
-- not pgTAP assertions. Wrap with is(...), matching 001/010/025; a 4-arg call is SQLSTATE 42883.
select is(has_function_privilege('authenticated', 'public.save_form_draft_v1(uuid,uuid,text,jsonb,uuid)', 'execute'), true,
  '11 the request role may call the draft RPC');
select is(has_function_privilege('anon', 'public.submit_form_v1(uuid,uuid)', 'execute'), false,
  '12 anon cannot submit: a submission is an employee action (4.2)');
select is(has_table_privilege('authenticated', 'public.form_templates', 'select'), true,
  '13 templates are readable through RLS, so the shell can render one');
select is(has_table_privilege('authenticated', 'public.form_templates', 'insert'), false,
  '14 templates are not writable by the request role: only platform seeds and later admin RPCs (7.6)');
select has_function('public', 'list_form_templates_v1', array['uuid'],
  '70 list_form_templates_v1 takes p_organisation_id first (FAQ-0011, Round-1 B1)');
select has_function('public', 'get_form_template_v1', array['uuid', 'uuid'],
  '71 get_form_template_v1 takes p_organisation_id first and p_template_id second (FAQ-0011, B1)');
select is((select provolatile::text from pg_proc
            where oid = 'public.list_form_templates_v1(uuid)'::regprocedure), 'v',
  '72 list_form_templates_v1 is volatile because it calls set_tenant_scope (FAQ-0011)');
select is((select provolatile::text from pg_proc
            where oid = 'public.get_form_template_v1(uuid,uuid)'::regprocedure), 'v',
  '73 get_form_template_v1 is volatile because it calls set_tenant_scope (FAQ-0011)');
select is(has_function_privilege('authenticated', 'public.list_form_templates_v1(uuid)', 'execute'), true,
  '74 authenticated may call list_form_templates_v1');
select is(has_function_privilege('anon', 'public.list_form_templates_v1(uuid)', 'execute'), false,
  '75 anon cannot execute list_form_templates_v1');
select is(has_function_privilege('authenticated', 'public.get_form_template_v1(uuid,uuid)', 'execute'), true,
  '76 authenticated may call get_form_template_v1');
select is(has_function_privilege('anon', 'public.get_form_template_v1(uuid,uuid)', 'execute'), false,
  '77 anon cannot execute get_form_template_v1');

-- ------------------------------------------------------------------- 15..16 the seeded catalogue
select is((select count(*) from public.form_templates), 3::bigint,
  '15 three seeded templates: plan 15.0 says two to three, and 7.6 wants one per expert service');
select is_empty($q$select id from public.form_templates
                  where scope <> 'platform' or status <> 'published' or published_at is null$q$,
  '16 every seed is a published platform template, the only M1 authoring path (15.0)');

-- ------------------------------------------------------------- 17..26 drafts against one version
-- Seeded ids: 80000000-0000-4000-8000-000000000001 UAV pre-flight (company1, tenant-wide public
-- collection); ...002 Site observation note (company1, project site-a, client_confidential);
-- ...003 GPR field log (company2).
-- As the owner of company1: ...a1 is an admin, so it holds knowledge.write and may publish into the
-- tenant-wide collection (#39's predicate: membership + audience + knowledge.write). The pg_temp
-- table is created under this role so the role can write its own probe results (025's shape).
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
create table pg_temp.drafts (tag text primary key, result text);

insert into pg_temp.drafts (tag, result) values
  ('a1_uav', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                '80000000-0000-4000-8000-000000000001'::uuid, 'v1',
                                ('{"airframe_check": "tether and props checked", "battery_pct": 92,'
                                || ' "weather_notes": "wind 4 m/s, synthetic"}')::jsonb)),
  ('a1_uav_badtype', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                '80000000-0000-4000-8000-000000000001'::uuid, 'v1',
                                ('{"airframe_check": "synthetic", "battery_pct": "full",'
                                || ' "weather_notes": "synthetic"}')::jsonb)),
  ('a1_uav_missing', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                '80000000-0000-4000-8000-000000000001'::uuid, 'v1',
                                '{"airframe_check": "synthetic"}'::jsonb)),
  ('a1_uav_unknown', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                '80000000-0000-4000-8000-000000000001'::uuid, 'v1',
                                ('{"airframe_check": "synthetic", "battery_pct": 92,'
                                || ' "weather_notes": "synthetic", "sql": "drop table things"}')::jsonb)),
  ('a1_uav_oversize', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                '80000000-0000-4000-8000-000000000001'::uuid, 'v1',
                                jsonb_build_object('airframe_check', repeat('x', 4000),'battery_pct', 92,
                                                   'weather_notes', 'synthetic'))),
  ('a1_uav_version', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                '80000000-0000-4000-8000-000000000001'::uuid, 'v0',
                                ('{"airframe_check": "synthetic", "battery_pct": 92,'
                                || ' "weather_notes": "synthetic"}')::jsonb));

-- Prefer ok(... is not null): isnt_null(text, text) is missing in the CI pgTAP build.
select ok((select result from pg_temp.drafts where tag = 'a1_uav') is not null,
  '17 an owner with knowledge.write can open a draft against the published version');
select is((select state from public.form_submissions
            where id = (select result::uuid from pg_temp.drafts where tag = 'a1_uav')), 'draft',
  '18 a draft is a draft: it is not yet a source version (7.6 step 3)');
select is((select source_version_id is null and body_text is null from public.form_submissions
            where id = (select result::uuid from pg_temp.drafts where tag = 'a1_uav')), true,
  '19 nothing is rendered or captured until submit, so a draft cannot reach retrieval yet');
select is((select count(*) from public.form_submissions), 1::bigint,
  '20 the four rejected drafts created nothing: validation is not a warning (7.6)');
select is((select result from pg_temp.drafts where tag = 'a1_uav_badtype'), '22023',
  '21 a value of the wrong type fails validation against the exact template version');
select is((select result from pg_temp.drafts where tag = 'a1_uav_missing'), '22023',
  '22 a missing required field is refused, not stored half-filled');
select is((select result from pg_temp.drafts where tag = 'a1_uav_unknown'), '22023',
  '23 a field the schema does not declare is refused: a submission cannot invent a column');
select is((select result from pg_temp.drafts where tag = 'a1_uav_oversize'), '22023',
  '24 an oversized value is refused at the boundary, not truncated on the way in');
select is((select result from pg_temp.drafts where tag = 'a1_uav_version'), '22023',
  '25 a draft must name a version that exists; the version is never guessed (16 Forms/OCR row)');
select is((select values_json ->> 'battery_pct' from public.form_submissions
            where id = (select result::uuid from pg_temp.drafts where tag = 'a1_uav')), '92',
  '26 values are stored as JSON as written, so a form_field citation addresses a stored value (7.6)');


-- --------------------------------------------------------------------- 27..34 tenancy and scope
-- company2's owner tries company1's template. Foreign and unknown ids share one 42501 answer so the
-- RPC is not a cross-tenant existence oracle (AGENTS.md §4.1, Round-1 B1).
-- Must run as ...b1: as ...a1 the company2 scope is refused first (28000), which is test 28.
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into pg_temp.drafts (tag, result) values
  ('b1_company1_template', pg_temp.try_draft('22222222-2222-4222-8222-222222222222'::uuid,
                                '80000000-0000-4000-8000-000000000001'::uuid, 'v1',
                                ('{"airframe_check": "synthetic", "battery_pct": 92,'
                                || ' "weather_notes": "synthetic"}')::jsonb)),
  ('b1_unknown_template', pg_temp.try_draft('22222222-2222-4222-8222-222222222222'::uuid,
                                'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'::uuid, 'v1',
                                ('{"airframe_check": "synthetic", "battery_pct": 92,'
                                || ' "weather_notes": "synthetic"}')::jsonb));

select is((select result from pg_temp.drafts where tag = 'b1_company1_template'), '42501',
  '27 a company2 member cannot draft on a company1 template, even with a valid company2 scope');
select is((select result from pg_temp.drafts where tag = 'b1_unknown_template'), '42501',
  '27b an unknown template id gets the same 42501 as a foreign one: no existence signal');
select is((select result from pg_temp.drafts where tag = 'b1_company1_template'),
         (select result from pg_temp.drafts where tag = 'b1_unknown_template'),
  '27c foreign and unknown template ids share one refusal code');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into pg_temp.drafts (tag, result) values
  ('a1_as_company2', pg_temp.try_draft('22222222-2222-4222-8222-222222222222'::uuid,
                                '80000000-0000-4000-8000-000000000003'::uuid, 'v1',
                                '{"line_id": "L1", "passes": 3}'::jsonb));

select is((select result from pg_temp.drafts where tag = 'a1_as_company2'), '28000',
  '28 a company1 member cannot take a company2 scope at all: the scope is checked, not assumed (4.1)');

-- ...a4 belongs to both tenants: the scope argument selects the tenant, membership allows it, and
-- the visible template catalogue follows.
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select set_tenant_scope('11111111-1111-4111-8111-111111111111');
select is((select count(*) from public.form_templates), 2::bigint,
  '29 scoped to company1, a dual member sees company1 templates only');
select set_tenant_scope('22222222-2222-4222-8222-222222222222');
select is((select count(*) from public.form_templates), 1::bigint,
  '30 the same person scoped to company2 sees one template: the same id in both tenants is not a leak');
select ok(pg_temp.try_draft('22222222-2222-4222-8222-222222222222'::uuid,
                                   '80000000-0000-4000-8000-000000000003'::uuid, 'v1',
                                   '{"line_id": "L1", "passes": 3}'::jsonb) is not null,
  '31 a member of the second tenant can draft in it: nothing about the first tenant leaks in');

-- The schema, not only the RPC, must make a cross-tenant row impossible: a hand-built insert with
-- company2's organisation and company1's template is refused by the composite FK (4.1).
reset role;
select is(pg_temp.try_raw_submission('22222222-2222-4222-8222-222222222222',
                                     '80000000-0000-4000-8000-000000000001', 'v1',
                                     '00000000-0000-4000-8000-0000000000b1'), '23503',
  '32 the (template_id, organisation_id) composite FK refuses a cross-tenant submission outright');
select is(pg_temp.try_raw_submission('22222222-2222-4222-8222-222222222222',
                                     '80000000-0000-4000-8000-000000000003', 'v1',
                                     '00000000-0000-4000-8000-0000000000b1'), 'ok',
  '33 the same insert with matching columns works, so 32 tests the pairing and not a typo');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
select set_tenant_scope('22222222-2222-4222-8222-222222222222');
select is((select count(*) from public.form_submissions
            where organisation_id = '11111111-1111-4111-8111-111111111111'), 0::bigint,
  '34 a company2 member sees no company1 submission row, draft or submitted (4.2 negative)');


-- --------------------------------------------------------------- 35..46 submit becomes knowledge
-- 36 and 37 follow the ids the submission names, so they could not see a second row. 171..176 count
-- the tables before and after the one call instead, over every tenant, as the migration role.
reset role;
create function pg_temp.capture_counts()
returns table (submissions bigint, submitted bigint, sources bigint, versions bigint, events bigint)
language sql as $fn$
  select (select count(*) from public.form_submissions),
         (select count(*) from public.form_submissions where state = 'submitted'),
         (select count(*) from public.knowledge_sources),
         (select count(*) from public.source_versions),
         (select count(*) from public.outbox_events
           where event_type = 'knowledge.source_version.received');
$fn$;
create temp table counts_before as select * from pg_temp.capture_counts();

-- Back to company1's admin, whose draft 'a1_uav' is still open. Assert the capture by this
-- submission's own source / version / outbox row as the migration superuser: tenant-wide count
-- deltas are fragile against seed rows, and outbox_events RLS is not the knowledge one (551ae7e).
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select set_tenant_scope('11111111-1111-4111-8111-111111111111');

select is(pg_temp.try_submit('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'a1_uav')),
          (select result from pg_temp.drafts where tag = 'a1_uav'),
  '35 submit_form_v1 returns the submission it captured, so the caller can cite it immediately');

reset role;
create temp table counts_after as select * from pg_temp.capture_counts();
select is((select a.submitted - b.submitted from counts_after a, counts_before b), 1::bigint,
  '171 the call submitted exactly one submission');
select is((select a.submissions - b.submissions from counts_after a, counts_before b), 0::bigint,
  '172 and that is the draft itself: no second submission row was written, in any tenant');
select is((select a.sources - b.sources from counts_after a, counts_before b), 1::bigint,
  '173 the call wrote exactly one knowledge source');
select is((select a.versions - b.versions from counts_after a, counts_before b), 1::bigint,
  '174 the call wrote exactly one source version, linked or not');
select is((select count(*) from public.source_versions v
             join public.form_submissions s
               on s.source_id = v.source_id and s.organisation_id = v.organisation_id
            where s.id = (select result::uuid from pg_temp.drafts where tag = 'a1_uav')), 1::bigint,
  '175 counted by organisation and source, the submission''s source has one version');
select is((select a.events - b.events from counts_after a, counts_before b), 1::bigint,
  '176 the call raised exactly one received event');
select is((select count(*) from public.knowledge_sources
            where id = (select source_id from public.form_submissions
                         where id = (select result::uuid from pg_temp.drafts where tag = 'a1_uav'))),
          1::bigint,
  '36 exactly one source: a submission is a source of knowledge, not an attachment (TOI-ADR-16)');
select is((select count(*) from public.source_versions
            where id = (select source_version_id from public.form_submissions
                         where id = (select result::uuid from pg_temp.drafts where tag = 'a1_uav'))),
          1::bigint,
  '37 exactly one source version in the same transaction: no half-captured form (F33)');
select is((select count(*) from public.outbox_events
            where aggregate_type = 'source_version'
              and aggregate_id = (select source_version_id from public.form_submissions
                                   where id = (select result::uuid from pg_temp.drafts where tag = 'a1_uav'))
              and event_type = 'knowledge.source_version.received'), 1::bigint,
  '38 exactly one outbox event: the pipeline learns of it once, from the trigger, not twice');
select is((select o.event_type from public.outbox_events o
            where o.aggregate_id = (select source_version_id from public.form_submissions
                                     where id = (select result::uuid from pg_temp.drafts where tag = 'a1_uav'))),
          'knowledge.source_version.received',
  '39 the event is the one every other capture path raises, so no new pipeline path is invented');
select is((select v.state from public.source_versions v
            where v.id = (select source_version_id from public.form_submissions
                           where id = (select result::uuid from pg_temp.drafts where tag = 'a1_uav'))),
          'received',
  '40 capture lands at received, never published: review is a later stage (7.2 step 5)');
select is((select v.body_text is not null and v.payload is not null from public.source_versions v
            where v.id = (select source_version_id from public.form_submissions
                           where id = (select result::uuid from pg_temp.drafts where tag = 'a1_uav'))),
          true,
  '41 the version carries rendered text and the structured values together (#51 option 1)');
select is((select v.body_text from public.source_versions v
            where v.id = (select source_version_id from public.form_submissions
                           where id = (select result::uuid from pg_temp.drafts where tag = 'a1_uav'))),
          'airframe_check: tether and props checked' || E'\n' || 'battery_pct: 92' || E'\n'
          || 'weather_notes: wind 4 m/s, synthetic',
  '42 the rendered text is deterministic field-by-field, which is what a chunk can be cited against');
select is((select v.content_hash ~ '^[0-9a-f]{64}$' from public.source_versions v
            where v.id = (select source_version_id from public.form_submissions
                           where id = (select result::uuid from pg_temp.drafts where tag = 'a1_uav'))),
          true,
  '43 a content hash exists for a form too: content identity is per collection, forms included (B3)');
select is((select v.data_class from public.source_versions v
            where v.id = (select source_version_id from public.form_submissions
                           where id = (select result::uuid from pg_temp.drafts where tag = 'a1_uav'))),
          (select c.data_class from public.knowledge_collections c
            where c.id = '51000000-0000-4000-8000-000000000001'),
  '44 the class comes from the collection and never goes down (6.2)');
select is((select state || '/' || template_version from public.form_submissions
            where id = (select result::uuid from pg_temp.drafts where tag = 'a1_uav')),
          'submitted/v1',
  '45 the submission is immutable and records the version it was validated against');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select set_tenant_scope('11111111-1111-4111-8111-111111111111');
select is(pg_temp.try_submit('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'a1_uav')), '22023',
  '46 a replayed submit is refused: one submission, one source version, even on retry');
reset role;
select is((select c::text from pg_temp.capture_counts() as c), (select a::text from counts_after a),
  '177 the refused replay wrote nothing: every count is what the first submit left');

-- ---------------------------------------------------------- 47..54 who may draft and who may submit
-- …a2 holds seeded `contributor` (#39) so it may submit; the submit-refusal case uses …a4.
-- …a2 still owns the Site A audience refusal (not a Site A member) and the private-draft pins.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into pg_temp.drafts (tag, result) values
  ('a2_uav', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                '80000000-0000-4000-8000-000000000001'::uuid, 'v1',
                                ('{"airframe_check": "synthetic", "battery_pct": 70,'
                                || ' "weather_notes": "synthetic"}')::jsonb)),
  ('a2_site_a', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                '80000000-0000-4000-8000-000000000002'::uuid, 'v1',
                                '{"location": "synthetic", "observation": "synthetic"}'::jsonb));

select ok((select result from pg_temp.drafts where tag = 'a2_uav') is not null,
  '47 a plain member may open a draft: filling a form is not publishing (7.6 step 2)');
select is((select result from pg_temp.drafts where tag = 'a2_site_a'), '42501',
  '48 a Site A template refuses a submitter outside Site A: audience is the collection''s (T-214)');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into pg_temp.drafts (tag, result) values
  ('a4_uav', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                '80000000-0000-4000-8000-000000000001'::uuid, 'v1',
                                ('{"airframe_check": "synthetic", "battery_pct": 70,'
                                || ' "weather_notes": "synthetic"}')::jsonb));
select is(pg_temp.try_submit('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'a4_uav')), '42501',
  '49 submitting needs the merged publish predicate: a member without knowledge.write is refused (#39; …a4 after contributor seed on …a2)');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is((select count(*) from public.form_submissions
            where created_by = '00000000-0000-4000-8000-0000000000a2'), 1::bigint,
  '50 the author still sees their own draft');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is((select count(*) from public.form_submissions
            where created_by = '00000000-0000-4000-8000-0000000000a2'), 0::bigint,
  '51 an admin in the same tenant cannot read a colleague''s draft: drafts are private (7.6 step 2)');
select is(pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                            '80000000-0000-4000-8000-000000000001'::uuid, 'v1',
                            ('{"airframe_check": "synthetic", "battery_pct": 70,'
                            || ' "weather_notes": "synthetic"}')::jsonb,
                            (select result::uuid from pg_temp.drafts where tag = 'a2_uav')),
          '42501',
  '51b a correction cannot link to another member''s private draft (Round-1 N1)');
select ok(pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                   '80000000-0000-4000-8000-000000000002'::uuid, 'v1',
                                   '{"location": "synthetic", "observation": "synthetic"}'::jsonb) is not null,
  '52 a Site A member may draft on the project-scoped client_confidential template');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
select is(pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                            '80000000-0000-4000-8000-000000000001'::uuid, 'v1',
                            ('{"airframe_check": "synthetic", "battery_pct": 10,'
                            || ' "weather_notes": "synthetic"}')::jsonb), '28000',
  '53 a suspended membership cannot open a draft at all (4.2 negative: deactivated member)');
select is((select count(*) from public.form_templates), 0::bigint,
  '54 a suspended membership reads no templates either: the catalogue is membership-scoped too');

-- ------------------------------------------------------------------- 55..60 immutability, links
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
create function pg_temp.try_update_submission(p_submission_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    update public.form_submissions set values_json = '{"airframe_check": "rewritten"}'::jsonb
      where id = p_submission_id;
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

select is(pg_temp.try_update_submission((select result::uuid from pg_temp.drafts where tag = 'a1_uav')),
          '42501',
  '55 a submitted row cannot be edited in place, not even by its author: corrections are versions (4.1)');
insert into pg_temp.drafts (tag, result) values
  ('a1_fix', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                '80000000-0000-4000-8000-000000000001'::uuid, 'v1',
                                ('{"airframe_check": "tether and props checked, corrected",'
                                || ' "battery_pct": 92, "weather_notes": "wind 4 m/s, synthetic"}')::jsonb,
                                (select result::uuid from pg_temp.drafts where tag = 'a1_uav'))),
  ('a1_fix_foreign', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                '80000000-0000-4000-8000-000000000001'::uuid, 'v1',
                                ('{"airframe_check": "synthetic", "battery_pct": 92,'
                                || ' "weather_notes": "synthetic"}')::jsonb,
                                '99999999-9999-4999-8999-999999999999'::uuid));

select ok((select result from pg_temp.drafts where tag = 'a1_fix') is not null,
  '56 a correction opens as a new draft linked to the one it replaces (7.6 step 4)');
select is((select result from pg_temp.drafts where tag = 'a1_fix_foreign'), '42501',
  '57 a correction cannot point at a submission from another tenant, even by guessed uuid');
select ok(pg_temp.try_submit('11111111-1111-4111-8111-111111111111'::uuid,
                                    (select result::uuid from pg_temp.drafts where tag = 'a1_fix')) is not null,
  '58 the correction submits: the corrected field values are citable as form_field evidence');
select is((select supersedes_submission_id = (select result::uuid from pg_temp.drafts
                                               where tag = 'a1_uav')
            from public.form_submissions
            where id = (select result::uuid from pg_temp.drafts where tag = 'a1_fix')), true,
  '59 the new submission names the old one, so the history is walkable');
select is((select state || '/' || (values_json ->> 'airframe_check') from public.form_submissions
            where id = (select result::uuid from pg_temp.drafts where tag = 'a1_uav')),
          'submitted/tether and props checked',
  '60 the superseded submission keeps its own values: nothing is rewritten in place');

-- ------------------------------------------- 78..82 identical-value drafts both capture (Round-1 B2)
-- Two distinct drafts with identical values (e.g. consecutive daily pre-flight checks) must both
-- capture into the same collection: content_hash hashes submission_id with body_text, while
-- replay of a single draft is still refused by state = 'submitted'.
insert into pg_temp.drafts (tag, result) values
  ('a1_same_1', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                  '80000000-0000-4000-8000-000000000001'::uuid, 'v1',
                                  ('{"airframe_check": "daily check unchanged", "battery_pct": 100,'
                                  || ' "weather_notes": "clear"}')::jsonb)),
  ('a1_same_2', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                  '80000000-0000-4000-8000-000000000001'::uuid, 'v1',
                                  ('{"airframe_check": "daily check unchanged", "battery_pct": 100,'
                                  || ' "weather_notes": "clear"}')::jsonb));
insert into pg_temp.drafts (tag, result) values
  ('a1_same_1_sub', pg_temp.try_submit('11111111-1111-4111-8111-111111111111'::uuid,
                                       (select result::uuid from pg_temp.drafts where tag = 'a1_same_1'))),
  ('a1_same_2_sub', pg_temp.try_submit('11111111-1111-4111-8111-111111111111'::uuid,
                                       (select result::uuid from pg_temp.drafts where tag = 'a1_same_2')));

select is((select result from pg_temp.drafts where tag = 'a1_same_1_sub'),
          (select result from pg_temp.drafts where tag = 'a1_same_1'),
  '78 first of two drafts with identical field values captures cleanly (Round-1 B2)');
select is((select result from pg_temp.drafts where tag = 'a1_same_2_sub'),
          (select result from pg_temp.drafts where tag = 'a1_same_2'),
  '79 second draft with identical field values also captures into the same collection (Round-1 B2)');

reset role;
select is((select count(distinct v.id)
            from public.form_submissions s
            join public.source_versions v on v.id = s.source_version_id
           where s.id in ((select result::uuid from pg_temp.drafts where tag = 'a1_same_1'),
                          (select result::uuid from pg_temp.drafts where tag = 'a1_same_2'))),
          2::bigint,
  '80 each identical-value submission writes its own distinct source_version');
select is((select count(distinct v.content_hash)
            from public.form_submissions s
            join public.source_versions v on v.id = s.source_version_id
           where s.id in ((select result::uuid from pg_temp.drafts where tag = 'a1_same_1'),
                          (select result::uuid from pg_temp.drafts where tag = 'a1_same_2'))),
          2::bigint,
  '81 content_hash includes submission id with body so identical values get distinct hashes (B2)');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_submit('11111111-1111-4111-8111-111111111111',
                             (select result::uuid from pg_temp.drafts where tag = 'a1_same_2')),
          '22023',
  '82 replaying the second already-submitted draft is still refused with 22023');

-- ------------------------------------------- 83..92 scoped template read RPCs (Round-1 B1)
select is(pg_temp.try_list_templates('11111111-1111-4111-8111-111111111111'),
          '80000000-0000-4000-8000-000000000001,80000000-0000-4000-8000-000000000002',
  '83 Site A member sees both tenant-wide and Site A templates via list_form_templates_v1 (B1)');
select is(pg_temp.try_get_template('11111111-1111-4111-8111-111111111111',
                                   '80000000-0000-4000-8000-000000000002'),
          'published/v1',
  '84 Site A member can fetch the project-scoped template via get_form_template_v1 (B1)');
select is(pg_temp.try_get_template('11111111-1111-4111-8111-111111111111',
                                   '80000000-0000-4000-8000-000000000003'),
          'empty',
  '85 get_form_template_v1 returns no row for a foreign tenant template');
select is(pg_temp.try_list_templates('22222222-2222-4222-8222-222222222222'),
          '28000',
  '86 company1 member cannot call list_form_templates_v1 for company2 (28000)');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.try_list_templates('11111111-1111-4111-8111-111111111111'),
          '80000000-0000-4000-8000-000000000001',
  '87 non-Site-A member sees only tenant-wide templates via list_form_templates_v1 (is_project_member)');
select is(pg_temp.try_get_template('11111111-1111-4111-8111-111111111111',
                                   '80000000-0000-4000-8000-000000000002'),
          'empty',
  '88 non-Site-A member cannot fetch the Site A template by id via get_form_template_v1');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.try_list_templates('11111111-1111-4111-8111-111111111111'),
          '80000000-0000-4000-8000-000000000001,80000000-0000-4000-8000-000000000002',
  '89 dual member scoped to company1 via list_form_templates_v1 sees company1 templates only');
select is(pg_temp.try_list_templates('22222222-2222-4222-8222-222222222222'),
          '80000000-0000-4000-8000-000000000003',
  '90 dual member scoped to company2 via list_form_templates_v1 sees company2 template only');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
select is(pg_temp.try_list_templates('11111111-1111-4111-8111-111111111111'),
          '28000',
  '91 suspended member is refused by list_form_templates_v1 (28000)');
select is(pg_temp.try_get_template('11111111-1111-4111-8111-111111111111',
                                   '80000000-0000-4000-8000-000000000001'),
          '28000',
  '92 suspended member is refused by get_form_template_v1 (28000)');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';


-- ------------------------------------------------- 61 a re-versioned or retired template mid-draft
insert into pg_temp.drafts (tag, result) values
  ('a1_late', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                 '80000000-0000-4000-8000-000000000001'::uuid, 'v1',
                                 ('{"airframe_check": "synthetic", "battery_pct": 88,'
                                 || ' "weather_notes": "synthetic"}')::jsonb));
reset role;
-- published_at must clear with retirement (form_templates_published_marker).
update public.form_templates set status = 'retired', published_at = null
  where id = '80000000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_submit('11111111-1111-4111-8111-111111111111',
                             (select result::uuid from pg_temp.drafts where tag = 'a1_late')),
          '22023',
  '61 a draft opened before the template was retired is refused by name of that version: never '
  || 'silently re-validated against a newer one (16 Forms/OCR row)');
select is(pg_temp.try_list_templates('11111111-1111-4111-8111-111111111111'),
          '80000000-0000-4000-8000-000000000002',
  '93 list_form_templates_v1 drops a retired template from the open list (16, B1)');
select is(pg_temp.try_get_template('11111111-1111-4111-8111-111111111111',
                                   '80000000-0000-4000-8000-000000000001'),
          'retired/v1',
  '94 get_form_template_v1 reports status retired so submit refuses by version name (16, B1)');

-- ----------------------------------------------------- 62..67 untrusted template content at write
-- A template is untrusted content with a path into retrieval (4.8), so the guard lives in the
-- schema as well as in the contract: these inserts are hand-built and must never be storable.
-- Templates have no authenticated INSERT policy (seed/admin writer only); probe as the migration
-- role so RLS does not mask the CHECK/guard with 42501 before the content rules fire.
reset role;
create function pg_temp.try_raw_template(p_json_schema jsonb, p_ui_hints jsonb, p_data_class text)
returns text language plpgsql security invoker as $fn$
begin
  begin
    insert into public.form_templates
      (organisation_id, scope, service_key, name, version, json_schema, ui_hints,
       default_collection_id, data_class, status, published_at)
      values ('11111111-1111-4111-8111-111111111111', 'platform', 'uav-compliance',
              'Synthetic probe template', 'v9', p_json_schema, p_ui_hints,
              '51000000-0000-4000-8000-000000000001', p_data_class, 'published', now());
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

select is(pg_temp.try_raw_template(
            ('{"type": "object", "properties": {"note": {"type": "string", "href": '
            || '"https://example.invalid/x"}}}')::jsonb, '{}'::jsonb, 'public'), '23514',
  '62 a template holding a remote URL is refused at write (7.6, 4.8)');
select is(pg_temp.try_raw_template(
            ('{"type": "object", "properties": {"note": {"type": "string"}}, "$ref": '
            || '"https://example.invalid/schema.json"}')::jsonb, '{}'::jsonb, 'public'), '23514',
  '63 a $ref is refused: a template may not pull in a schema it does not contain');
select is(pg_temp.try_raw_template(
            ('{"type": "object", "properties": {"note": {"type": "string", "default": '
            || '"<script>alert(1)</script>"}}}')::jsonb, '{}'::jsonb, 'public'), '23514',
  '64 markup in a default is refused: the renderer never evaluates template content');
select is(pg_temp.try_raw_template(
            '{"type": "object", "properties": {"note": {"type": "string"}}}'::jsonb,
            '{"note": {"css": "body{display:none}"}}'::jsonb, 'public'), '23514',
  '65 a CSS key in the UI hints is refused: hints are whitelisted, not free-form (7.6)');
select is(pg_temp.try_raw_template(
            '{"type": "object", "properties": {"note": {"type": "string"}}}'::jsonb,
            '{"note": {"placeholder": "https://example.invalid"}}'::jsonb, 'public'), '23514',
  '66 a remote URL in a hint is refused too: the whitelist is not the only check (4.8)');
select is(pg_temp.try_raw_template(
            '{"type": "object", "properties": {"note": {"type": "string"}}}'::jsonb,
            '{}'::jsonb, 'restricted'), '23514',
  '67 restricted is not representable on a form template in M1 (12.4, isIngestibleInM1)');
-- Collection 510…001 is seeded `public`; a higher template class would capture as public and drop
-- the declared class (§6.2). The guard refuses that write (Round-1 B2).
select is(pg_temp.try_raw_template(
            '{"type": "object", "properties": {"note": {"type": "string"}}}'::jsonb,
            '{}'::jsonb, 'internal'), '23514',
  '68 a template whose data_class exceeds its default collection is refused at write (§6.2)');
select is(pg_temp.try_raw_template(
            '{"type": "object", "properties": {"note": {"type": "string"}}, "required": "note"}'::jsonb,
            '{}'::jsonb, 'public'), '23514',
  '69 required must be a JSON array: a string only fails later inside jsonb_array_elements_text');

-- ------------------------------------------- 95..96 unpublished draft template hidden from reads
insert into public.form_templates (
  id, organisation_id, scope, service_key, name, version, json_schema, ui_hints,
  default_collection_id, data_class, status, published_at
) values (
  '80000000-0000-4000-8000-000000000099', '11111111-1111-4111-8111-111111111111', 'tenant',
  'uav-compliance', 'Unpublished draft template (synthetic)', 'v1',
  '{"type": "object", "properties": {"note": {"type": "string"}}}'::jsonb, '{}'::jsonb,
  '51000000-0000-4000-8000-000000000001', 'public', 'draft', null
);

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_list_templates('11111111-1111-4111-8111-111111111111'),
          '80000000-0000-4000-8000-000000000002',
  '95 list_form_templates_v1 hides unpublished draft templates');
select is(pg_temp.try_get_template('11111111-1111-4111-8111-111111111111',
                                   '80000000-0000-4000-8000-000000000099'),
          'empty',
  '96 get_form_template_v1 hides unpublished draft templates');

-- ------------------------------------------------ 97..107 a re-versioned template leaves v1 intact
-- A published version is frozen (form_templates_guard): editing means a new row, version v2, of the
-- same (service_key, name). Template ...002 (Site A observation) is still published at v1 here.
-- A draft opened on v1 before v2 exists must still submit against v1, never against v2.
insert into pg_temp.drafts (tag, result) values
  ('a1_site_v1', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                   '80000000-0000-4000-8000-000000000002'::uuid, 'v1',
                                   '{"location": "synthetic grid", "observation": "synthetic note"}'::jsonb));
select ok((select result from pg_temp.drafts where tag = 'a1_site_v1') is not null,
  '97 a draft is opened on v1 before the template is re-versioned');

reset role;
insert into public.form_templates (
  id, organisation_id, scope, service_key, name, version, json_schema, ui_hints,
  default_collection_id, project_id, data_class, status, published_at
) values (
  '80000000-0000-4000-8000-0000000000b2', '11111111-1111-4111-8111-111111111111', 'platform',
  'uav-compliance', 'Site A field observation (synthetic)', 'v2',
  '{"type": "object", "additionalProperties": false, "required": ["location", "observation", "severity"],
    "properties": {"location": {"type": "string", "maxLength": 200},
                   "observation": {"type": "string", "maxLength": 4000},
                   "severity": {"type": "string", "maxLength": 20}}}'::jsonb,
  '{}'::jsonb, '51000000-0000-4000-8000-000000000002', '41000000-0000-4000-8000-000000000001',
  'client_confidential', 'published', now()
);
create function pg_temp.try_edit_template(p_template_id uuid, p_what text) returns text
language plpgsql security invoker as $fn$
begin
  begin
    if p_what = 'schema' then
      update public.form_templates
         set json_schema = '{"type": "object", "properties": {"location": {"type": "string"}}}'::jsonb
       where id = p_template_id;
    else
      update public.form_templates set version = 'v3' where id = p_template_id;
    end if;
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

select is(pg_temp.try_edit_template('80000000-0000-4000-8000-000000000002', 'schema'), '23514',
  '98 editing a published version''s schema in place is refused: a re-version is a new row (16)');
select is(pg_temp.try_edit_template('80000000-0000-4000-8000-000000000002', 'version'), '23514',
  '99 relabelling a published version is refused too');
select is((select json_schema -> 'required' from public.form_templates
            where id = '80000000-0000-4000-8000-000000000002'),
          '["location", "observation"]'::jsonb,
  '100 v1 keeps its original required fields after v2 was published');
select is((select count(distinct json_schema) from public.form_templates
            where organisation_id = '11111111-1111-4111-8111-111111111111'
              and name = 'Site A field observation (synthetic)'),
          2::bigint,
  '101 v1 and v2 coexist as two rows with different schemas: the earlier version was not rewritten');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_get_template('11111111-1111-4111-8111-111111111111',
                                   '80000000-0000-4000-8000-0000000000b2'),
          'published/v2',
  '102 get_form_template_v1 serves the new version as published');
select is(pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                            '80000000-0000-4000-8000-0000000000b2'::uuid, 'v2',
                            '{"location": "synthetic grid", "observation": "synthetic note"}'::jsonb),
          '22023',
  '103 v2 validates against v2: values valid for v1 but missing the new required field are refused');
select ok(pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                            '80000000-0000-4000-8000-0000000000b2'::uuid, 'v2',
                            ('{"location": "synthetic grid", "observation": "synthetic note",'
                            || ' "severity": "low"}')::jsonb) is not null,
  '104 values carrying the new field open a draft on v2');
select is(pg_temp.try_submit('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'a1_site_v1')),
          (select result from pg_temp.drafts where tag = 'a1_site_v1'),
  '105 the v1 draft still submits after v2 exists: it is validated against its own version, not v2');
select is((select state || '/' || template_version from public.form_submissions
            where id = (select result::uuid from pg_temp.drafts where tag = 'a1_site_v1')),
          'submitted/v1',
  '106 the submission keeps the v1 pin, so a form_field citation still names v1');
reset role;
select is((select v.payload ->> 'template_version' from public.source_versions v
            join public.form_submissions s on s.source_version_id = v.id
           where s.id = (select result::uuid from pg_temp.drafts where tag = 'a1_site_v1')),
          'v1',
  '107 the captured source version records v1 too: the reference to the earlier version stays intact');

-- ------------------------------------------------ 108..129 awaiting_review is not published
-- submit_form_v1 stops at `received`; the worker moves a version to `awaiting_review` when the
-- collection's policy needs a reviewer. Forms have no schema state of their own for that (a template
-- is draft/published/retired), so the review state is the source version's. The flip below stands in
-- for the worker, as 050 does with its fixtures. Subjects: sv_uav (public collection, approve path),
-- sv_site (Site A, independent review, approve then publish), sv_rej (reject path), sv_recv (stays
-- `received`).
insert into public.organisation_roles (id, organisation_id, key, name) values
  ('31000000-0000-4000-8000-0000000000e8', '11111111-1111-4111-8111-111111111111', 'reviewer_080',
   'Knowledge reviewer (080)');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-0000000000e8', 'knowledge.review', 'write');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '31000000-0000-4000-8000-0000000000e8'::uuid
  from public.organisation_memberships m
 where m.organisation_id = '11111111-1111-4111-8111-111111111111'
   and m.user_id = '00000000-0000-4000-8000-0000000000a4';

create function pg_temp.try_review(p_org uuid, p_version uuid, p_decision text, p_reason text)
returns text language plpgsql security invoker as $fn$
begin
  begin
    perform public.review_decision_v1(p_org, p_version, p_decision, p_reason);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;
create function pg_temp.try_publish(p_org uuid, p_version uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform public.publish_knowledge_version_v1(p_org, p_version);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;
-- publish_knowledge_version_v1 raises 22023 from three separate guards (state, approval, chunks), so
-- the SQLSTATE alone cannot say which one refused. This variant returns SQLSTATE and message, so each
-- refusal below is pinned to exactly the guard it names.
create function pg_temp.try_publish_msg(p_org uuid, p_version uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform public.publish_knowledge_version_v1(p_org, p_version);
    return 'ok';
  exception when others then
    return sqlstate::text || ': ' || sqlerrm;
  end;
end;
$fn$;

insert into pg_temp.drafts (tag, result)
select t.tag, s.source_version_id::text
  from (values ('sv_uav', 'a1_uav'), ('sv_site', 'a1_site_v1'),
               ('sv_rej', 'a1_same_1'), ('sv_recv', 'a1_same_2')) as t(tag, draft_tag)
  join pg_temp.drafts d on d.tag = t.draft_tag
  join public.form_submissions s on s.id = d.result::uuid;
update public.source_versions set state = 'awaiting_review'
 where id in (select result::uuid from pg_temp.drafts where tag in ('sv_uav', 'sv_site', 'sv_rej'));

select is((select count(*) from public.source_versions
            where id in (select result::uuid from pg_temp.drafts where tag in ('sv_uav', 'sv_site', 'sv_rej'))
              and state = 'awaiting_review' and published_at is null),
          3::bigint,
  '108 three form versions wait for review and none carries a published marker');
select is((select count(*) from public.knowledge_sources ks
            join public.source_versions v on v.source_id = ks.id
           where v.id in (select result::uuid from pg_temp.drafts where tag in ('sv_uav', 'sv_site', 'sv_rej'))
             and ks.current_version_id is null),
          3::bigint,
  '109 awaiting_review is not usable: no source points at it as its current version');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.try_review('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'sv_uav'), 'approve', null), '42501',
  '110 the contributor who may capture forms cannot approve them (knowledge.write is not review)');
select is(pg_temp.try_publish('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'sv_uav')), '42501',
  '111 nor publish an awaiting_review form version');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_review('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'sv_site'), 'approve', null), '42501',
  '112 an independent-review collection refuses the submitter approving their own form (#8)');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.try_review('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'sv_recv'), 'approve', null), '22023',
  '113 a version still at received cannot be reviewed: only awaiting_review can');
select is(pg_temp.try_publish_msg('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'sv_recv')),
          '22023: version is not publishable',
  '114 nor published from received');
select is(pg_temp.try_publish_msg('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'sv_uav')),
          '22023: version requires an approve decision before publish',
  '115 an awaiting_review form version cannot be published without an approve decision');
select is(pg_temp.try_review('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'sv_site'), 'approve', null), 'ok',
  '116 a reviewer other than the submitter approves the Site A form (so 112 is the independence rule)');
select is(pg_temp.try_publish_msg('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'sv_site')),
          '22023: version embedding is incomplete',
  '117 an approved version with no chunks is not publishable: approval alone is not publication');
select is(pg_temp.try_review('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'sv_rej'), 'reject', 'synthetic reject'),
          'ok',
  '118 a reviewer may reject an awaiting_review form version');

reset role;
select is((select state from public.source_versions
            where id = (select result::uuid from pg_temp.drafts where tag = 'sv_uav')),
          'awaiting_review',
  '119 the refused publish left the unapproved version awaiting_review');
select is((select state from public.source_versions
            where id = (select result::uuid from pg_temp.drafts where tag = 'sv_site')),
          'awaiting_review',
  '120 approving moved nothing: the version is still awaiting_review until a publish');
select is((select state || '/' || failure_note from public.source_versions
            where id = (select result::uuid from pg_temp.drafts where tag = 'sv_rej')),
          'failed/synthetic reject',
  '121 a rejection ends the version at failed with the reviewer''s reason');

insert into public.knowledge_chunks (organisation_id, source_version_id, chunk_index, body_text,
                                     data_class, token_count)
values ('11111111-1111-4111-8111-111111111111',
        (select result::uuid from pg_temp.drafts where tag = 'sv_site'), 0,
        'Synthetic form chunk (080)', 'client_confidential', 4);

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.try_publish('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'sv_site')), 'ok',
  '122 approved and embedded, the Site A form version publishes');
select is(pg_temp.try_publish_msg('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'sv_rej')),
          '22023: version is not publishable',
  '123 a rejected (failed) form version cannot be published afterwards');
select is(pg_temp.try_review('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'sv_rej'), 'approve', null), '22023',
  '124 a rejected version cannot be flipped to approve: it is no longer awaiting_review');
select is(pg_temp.try_review('11111111-1111-4111-8111-111111111111',
          (select result::uuid from pg_temp.drafts where tag = 'sv_site'), 'approve', null), '22023',
  '125 a published version takes no further review decision');

reset role;
select is((select v.state = 'published' and ks.current_version_id = v.id
             from public.source_versions v
             join public.knowledge_sources ks on ks.id = v.source_id
            where v.id = (select result::uuid from pg_temp.drafts where tag = 'sv_site')),
          true,
  '126 only after approve and publish is the form version published and the source''s current one');
select is((select ks.current_version_id is null from public.knowledge_sources ks
            join public.source_versions v on v.source_id = ks.id
           where v.id = (select result::uuid from pg_temp.drafts where tag = 'sv_rej')),
          true,
  '127 the rejected form never became a source''s current version');
select is((select state from public.form_submissions
            where id = (select result::uuid from pg_temp.drafts where tag = 'a1_same_1')),
          'submitted',
  '128 the submission record is unchanged by review: it stays the immutable capture');
select is((select ks.current_version_id is null and v.state = 'awaiting_review'
             from public.source_versions v
             join public.knowledge_sources ks on ks.id = v.source_id
            where v.id = (select result::uuid from pg_temp.drafts where tag = 'sv_uav')),
          true,
  '129 the unreviewed form version is still awaiting_review and not retrievable at the end');

-- ------------------------- 130..154 (and 138b) draft reopen and correction prefill reads (#220 N1, N2)
-- `20261204110000_forms_draft_read.sql`: two SECURITY INVOKER reads in the FAQ-0011 shape, so the
-- form_submissions RLS policies (author_read, submitted_read) are the ceiling and the explicit
-- predicates only narrow them. State here: template ...001 is retired, ...002 (Site A v1) and ...0b2
-- (v2) are published; ...a4 is a Site A member whose only company1 draft so far is 'a4_uav'.
create function pg_temp.try_list_drafts(p_organisation_id uuid, p_template_id uuid) returns text
language plpgsql security invoker as $fn$
declare
  v_ids text;
begin
  begin
    select string_agg(d.id::text, ',' order by d.id::text)
      into v_ids
      from public.list_form_drafts_v1(p_organisation_id, p_template_id) as d;
    return coalesce(v_ids, 'empty');
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_get_values(p_organisation_id uuid, p_submission_id uuid) returns text
language plpgsql security invoker as $fn$
declare
  v_res text;
begin
  begin
    select string_agg(v.template_id::text || '/' || v.template_version, ',')
      into v_res
      from public.get_form_submission_values_v1(p_organisation_id, p_submission_id) as v;
    return coalesce(v_res, 'empty');
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;
-- The anon probe writes its result as anon, then asserts as authenticated (018's t_probe shape).
grant insert on pg_temp.drafts to anon;

select has_function('public', 'list_form_drafts_v1', array['uuid', 'uuid'],
  '130 list_form_drafts_v1 takes p_organisation_id first and p_template_id second (FAQ-0011, #220 N1)');
select has_function('public', 'get_form_submission_values_v1', array['uuid', 'uuid'],
  '131 get_form_submission_values_v1 takes p_organisation_id first and p_submission_id second (#220 N2)');
select is((select bool_or(prosecdef) from pg_proc
            where oid in ('public.list_form_drafts_v1(uuid,uuid)'::regprocedure,
                          'public.get_form_submission_values_v1(uuid,uuid)'::regprocedure)), false,
  '132 both reads are SECURITY INVOKER: the form_submissions RLS policies stay the ceiling');
select is((select string_agg(distinct provolatile::text, ',') from pg_proc
            where oid in ('public.list_form_drafts_v1(uuid,uuid)'::regprocedure,
                          'public.get_form_submission_values_v1(uuid,uuid)'::regprocedure)), 'v',
  '133 both reads are volatile because they call set_tenant_scope (FAQ-0011)');
select is(has_function_privilege('authenticated', 'public.list_form_drafts_v1(uuid,uuid)', 'execute')
          and has_function_privilege('authenticated', 'public.get_form_submission_values_v1(uuid,uuid)', 'execute'),
          true,
  '134 authenticated may call both reads');
select is(has_function_privilege('anon', 'public.list_form_drafts_v1(uuid,uuid)', 'execute')
          or has_function_privilege('anon', 'public.get_form_submission_values_v1(uuid,uuid)', 'execute'),
          false,
  '135 anon may call neither read (FAQ-0010)');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into pg_temp.drafts (tag, result) values
  ('a4_resume', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                  '80000000-0000-4000-8000-000000000002'::uuid, 'v1',
                                  '{"location": "resume grid", "observation": "resume note"}'::jsonb)),
  -- #471: the same author's draft in company2, so 138 has a real company2 row to keep out.
  ('a4_company2', pg_temp.try_draft('22222222-2222-4222-8222-222222222222'::uuid,
                                    '80000000-0000-4000-8000-000000000003'::uuid, 'v1',
                                    '{"line_id": "L-471", "passes": 1}'::jsonb));
select is(pg_temp.try_list_drafts('11111111-1111-4111-8111-111111111111',
                                  '80000000-0000-4000-8000-000000000002'),
          (select result from pg_temp.drafts where tag = 'a4_resume'),
  '136 the author lists their own draft on a template, so it can be reopened after a reload (#220 N1)');
select is((select d.template_version || '|' || (d.values_json ->> 'location') || '|'
                  || coalesce(d.supersedes_submission_id::text, 'none')
             from public.list_form_drafts_v1('11111111-1111-4111-8111-111111111111',
                                             '80000000-0000-4000-8000-000000000002') as d),
          'v1|resume grid|none',
  '137 the listed draft carries its pinned version, its stored values and its correction link');
select is(pg_temp.try_list_drafts('11111111-1111-4111-8111-111111111111', null),
          (select string_agg(result, ',' order by result) from pg_temp.drafts
            where tag in ('a4_uav', 'a4_resume')),
  '138 a null template lists all of the author''s drafts in the scoped tenant only, not company2''s');
select ok((select result from pg_temp.drafts where tag = 'a4_company2')
             ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          and strpos(pg_temp.try_list_drafts('22222222-2222-4222-8222-222222222222', null),
                     (select result from pg_temp.drafts where tag = 'a4_company2')) > 0,
  '138b the author''s company2 draft exists and lists under company2''s scope, so 138 keeps a real row out (#471)');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(strpos(pg_temp.try_list_drafts('11111111-1111-4111-8111-111111111111', null),
                 (select result from pg_temp.drafts where tag = 'a4_resume')), 0,
  '139 another member of the same tenant and project does not see that draft: drafts are private');
select is(pg_temp.try_list_drafts('11111111-1111-4111-8111-111111111111',
                                  '80000000-0000-4000-8000-000000000001'),
          (select result from pg_temp.drafts where tag = 'a1_late'),
  '140 submitted rows are not listed as drafts: only a1_late is still a draft on ...001');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
select is(pg_temp.try_list_drafts('22222222-2222-4222-8222-222222222222',
                                  '80000000-0000-4000-8000-000000000002'),
          'empty',
  '141 a company2 member naming a company1 template under its own scope sees nothing');
select is(pg_temp.try_list_drafts('11111111-1111-4111-8111-111111111111',
                                  '80000000-0000-4000-8000-000000000002'),
          '28000',
  '142 a company2 member cannot take company1''s scope to list drafts (28000)');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
select is(pg_temp.try_list_drafts('11111111-1111-4111-8111-111111111111', null),
          '28000',
  '143 a suspended member is refused by list_form_drafts_v1 (28000)');

set local role anon;
insert into pg_temp.drafts (tag, result) values
  ('anon_list', pg_temp.try_list_drafts('11111111-1111-4111-8111-111111111111', null));
set local role authenticated;
select is((select result from pg_temp.drafts where tag = 'anon_list'), '42501',
  '144 anon cannot call list_form_drafts_v1 at all (42501)');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_get_values('11111111-1111-4111-8111-111111111111',
                                 (select result::uuid from pg_temp.drafts where tag = 'a1_uav')),
          '80000000-0000-4000-8000-000000000001/v1',
  '145 the author reads a submitted row''s template and pinned version for a correction (#220 N2)');
select is((select v.values_json
             from public.get_form_submission_values_v1('11111111-1111-4111-8111-111111111111',
                    (select result::uuid from pg_temp.drafts where tag = 'a1_uav')) as v),
          ('{"airframe_check": "tether and props checked", "battery_pct": 92,'
          || ' "weather_notes": "wind 4 m/s, synthetic"}')::jsonb,
  '146 the submitted values come back exactly as captured, so a correction can be prefilled');
select is(pg_temp.try_get_values('11111111-1111-4111-8111-111111111111',
                                 (select result::uuid from pg_temp.drafts where tag = 'a2_uav')),
          'empty',
  '147 another member''s private draft is not readable through the values read');
select is(pg_temp.try_get_values('11111111-1111-4111-8111-111111111111',
                                 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
          'empty',
  '148 an unknown submission id returns no row');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.try_get_values('11111111-1111-4111-8111-111111111111',
                                 (select result::uuid from pg_temp.drafts where tag = 'a4_resume')),
          'empty',
  '149 the author''s own draft is not a correction source: drafts reopen through list_form_drafts_v1');
select is(pg_temp.try_get_values('11111111-1111-4111-8111-111111111111',
                                 (select result::uuid from pg_temp.drafts where tag = 'a1_site_v1')),
          '80000000-0000-4000-8000-000000000002/v1',
  '150 a Site A member reads a colleague''s submitted Site A row: submitted rows follow the audience');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.try_get_values('11111111-1111-4111-8111-111111111111',
                                 (select result::uuid from pg_temp.drafts where tag = 'a1_uav')),
          '80000000-0000-4000-8000-000000000001/v1',
  '151 a non-author member reads a tenant-wide submitted row, so anyone in the audience can correct it');
select is(pg_temp.try_get_values('11111111-1111-4111-8111-111111111111',
                                 (select result::uuid from pg_temp.drafts where tag = 'a1_site_v1')),
          'empty',
  '152 a member outside Site A gets no row for a Site A submission (another project)');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
select is(pg_temp.try_get_values('22222222-2222-4222-8222-222222222222',
                                 (select result::uuid from pg_temp.drafts where tag = 'a1_uav')),
          pg_temp.try_get_values('22222222-2222-4222-8222-222222222222',
                                 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'),
  '153 a company1 id under company2''s scope answers exactly like an unknown id: no existence oracle');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
select is(pg_temp.try_get_values('11111111-1111-4111-8111-111111111111',
                                 (select result::uuid from pg_temp.drafts where tag = 'a1_uav')),
          '28000',
  '154 a suspended member is refused by get_form_submission_values_v1 (28000)');

-- ------------------------------------- 155..161 a foreign collection is not nameable (T-301 negative)
-- A submission has no collection column: where it lands is its template's default_collection_id, and
-- what it captured is its (source_id, source_version_id). Both are composite FKs carrying
-- organisation_id, so the pairing is refused by the schema (23503) even on a hand-built insert as the
-- migration role, with no RPC in the way (AGENTS.md 4.1). Collections: 51...001 company1 public,
-- 52...001 company2 public. Sources: 61...001 / 71...001 company1, 62...001 / 72...001 company2.
reset role;
create function pg_temp.try_template_in_collection(
  p_template_id uuid, p_organisation_id uuid, p_service_key text, p_collection_id uuid
) returns text language plpgsql security invoker as $fn$
begin
  begin
    insert into public.form_templates
      (id, organisation_id, scope, service_key, name, version, json_schema, ui_hints,
       default_collection_id, data_class, status, published_at)
      values (p_template_id, p_organisation_id, 'tenant', p_service_key,
              'Collection pairing probe (synthetic)', 'v1',
              '{"type": "object", "properties": {"note": {"type": "string"}}}'::jsonb, '{}'::jsonb,
              p_collection_id, 'public', 'published', now());
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_repoint_template(p_template_id uuid, p_collection_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    update public.form_templates set default_collection_id = p_collection_id
     where id = p_template_id;
    if not found then
      return 'no row';
    end if;
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- A hand-built *submitted* row: the capture markers CHECK wants body_text and both pointers, so this
-- reaches the two capture FKs instead of stopping at the CHECK.
create function pg_temp.try_raw_captured_submission(
  p_organisation_id uuid, p_template_id uuid, p_created_by uuid, p_source_id uuid,
  p_source_version_id uuid
) returns text language plpgsql security invoker as $fn$
begin
  begin
    insert into public.form_submissions
      (organisation_id, template_id, template_version, created_by, state, values_json, body_text,
       source_id, source_version_id)
      values (p_organisation_id, p_template_id, 'v1', p_created_by, 'submitted',
              '{"note": "synthetic"}'::jsonb, 'note: synthetic', p_source_id, p_source_version_id);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

select is(pg_temp.try_template_in_collection('80000000-0000-4000-8000-0000000000c1',
                                             '11111111-1111-4111-8111-111111111111', 'uav-compliance',
                                             '52000000-0000-4000-8000-000000000001'), '23503',
  '155 a company1 template naming a company2 collection is refused by the composite FK, so no '
  || 'company1 submission can land in a company2 corpus');
select is(pg_temp.try_template_in_collection('80000000-0000-4000-8000-0000000000c2',
                                             '22222222-2222-4222-8222-222222222222', 'gpr',
                                             '51000000-0000-4000-8000-000000000001'), '23503',
  '156 and the other way round: a company2 template cannot name a company1 collection');
select is(pg_temp.try_template_in_collection('80000000-0000-4000-8000-0000000000c1',
                                             '11111111-1111-4111-8111-111111111111', 'uav-compliance',
                                             '51000000-0000-4000-8000-000000000001'), 'ok',
  '157 the same insert naming company1''s own collection works, so 155 tests the pairing and not a typo');
select is(pg_temp.try_repoint_template('80000000-0000-4000-8000-000000000099',
                                       '52000000-0000-4000-8000-000000000001'), '23503',
  '158 an existing company1 template cannot be re-pointed at a company2 collection either');
select is_empty($q$select t.id from public.form_templates t
                    join public.knowledge_collections c on c.id = t.default_collection_id
                   where c.organisation_id <> t.organisation_id$q$,
  '159 after the refused writes no template in any tenant lands in another tenant''s collection');
select is(pg_temp.try_raw_captured_submission('11111111-1111-4111-8111-111111111111',
                                              '80000000-0000-4000-8000-0000000000c1',
                                              '00000000-0000-4000-8000-0000000000a1',
                                              '62000000-0000-4000-8000-000000000001',
                                              '72000000-0000-4000-8000-000000000001'), '23503',
  '160 a company1 submission naming a source and version in a company2 collection is refused by the '
  || 'composite FK');
select is(pg_temp.try_raw_captured_submission('11111111-1111-4111-8111-111111111111',
                                              '80000000-0000-4000-8000-0000000000c1',
                                              '00000000-0000-4000-8000-0000000000a1',
                                              '61000000-0000-4000-8000-000000000001',
                                              '71000000-0000-4000-8000-000000000001'), 'ok',
  '161 the same row naming a company1 source and version is storable, so 160 tests the pairing');
-- 160 breaks both keys at once, so either one alone would still refuse it. 181 and 182 break one each.
select is(pg_temp.try_raw_captured_submission('11111111-1111-4111-8111-111111111111',
                                              '80000000-0000-4000-8000-0000000000c1',
                                              '00000000-0000-4000-8000-0000000000a1',
                                              '62000000-0000-4000-8000-000000000001',
                                              '71000000-0000-4000-8000-000000000001'), '23503',
  '181 a company2 source with a company1 version is refused: form_submissions_source_fk holds alone');
select is(pg_temp.try_raw_captured_submission('11111111-1111-4111-8111-111111111111',
                                              '80000000-0000-4000-8000-0000000000c1',
                                              '00000000-0000-4000-8000-0000000000a1',
                                              '61000000-0000-4000-8000-000000000001',
                                              '72000000-0000-4000-8000-000000000001'), '23503',
  '182 a company1 source with a company2 version is refused: form_submissions_source_version_fk holds alone');

-- ----------------------------- 162..170 a member suspended after drafting cannot submit (T-301 negative)
-- 53 covers a membership that was already suspended when it tried to draft. This is the other half:
-- ...a2 (seeded contributor, so the publish predicate would pass) opens a draft while active on the
-- published tenant-wide probe template from 157, is suspended, and then tries to submit it. The
-- membership flip stands in for the admin action, as 026 and 038 do with theirs; it is put back for
-- the control in 170.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into pg_temp.drafts (tag, result) values
  ('a2_susp', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                '80000000-0000-4000-8000-0000000000c1'::uuid, 'v1',
                                '{"note": "synthetic, written while active"}'::jsonb));
select ok((select result from pg_temp.drafts where tag = 'a2_susp')
             ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
  '162 while active, the member opens a draft on a published tenant-wide template');

reset role;
update public.organisation_memberships set status = 'suspended'
 where organisation_id = '11111111-1111-4111-8111-111111111111'
   and user_id = '00000000-0000-4000-8000-0000000000a2';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into pg_temp.drafts (tag, result) values
  ('a2_susp_submit', pg_temp.try_submit('11111111-1111-4111-8111-111111111111'::uuid,
                                        (select result::uuid from pg_temp.drafts where tag = 'a2_susp'))),
  ('a2_susp_draft', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                      '80000000-0000-4000-8000-0000000000c1'::uuid, 'v1',
                                      '{"note": "synthetic, written while suspended"}'::jsonb));

select is((select result from pg_temp.drafts where tag = 'a2_susp_submit'), '28000',
  '163 once suspended, the author cannot submit the draft they opened while active (4.2 negative)');
select is((select result from pg_temp.drafts where tag = 'a2_susp_draft'), '28000',
  '164 nor open another draft');
select is((select count(*) from public.form_submissions), 0::bigint,
  '165 and reads no submission row any more, not even their own draft');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
select is(pg_temp.try_submit('11111111-1111-4111-8111-111111111111'::uuid,
                             (select result::uuid from pg_temp.drafts where tag = 'a2_susp')),
          '28000',
  '166 the seeded suspended member is refused at the scope too, before any submission is looked up');

reset role;
select is((select state || '/' || coalesce(source_version_id::text, 'none')
             from public.form_submissions
            where id = (select result::uuid from pg_temp.drafts where tag = 'a2_susp')),
          'draft/none',
  '167 the refused submits captured nothing: the row is still a draft with no source version');
select is((select count(*) from public.knowledge_sources
            where external_id = 'form_submission/'
                                || (select result from pg_temp.drafts where tag = 'a2_susp')),
          0::bigint,
  '168 and no knowledge source was written for it');
select is((select count(*) from public.form_submissions
            where created_by = '00000000-0000-4000-8000-0000000000a2'
              and template_id = '80000000-0000-4000-8000-0000000000c1'),
          1::bigint,
  '169 the draft refused in 164 created no row: one row by that author on the template, not two');

update public.organisation_memberships set status = 'active'
 where organisation_id = '11111111-1111-4111-8111-111111111111'
   and user_id = '00000000-0000-4000-8000-0000000000a2';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
select is(pg_temp.try_submit('11111111-1111-4111-8111-111111111111'::uuid,
                             (select result::uuid from pg_temp.drafts where tag = 'a2_susp')),
          (select result from pg_temp.drafts where tag = 'a2_susp'),
  '170 reactivated, the same draft submits: the suspension alone is what refused 163');

-- ------------------------------- 178..180 every seeded template is bound to a publishable collection
-- "Publishable" is the packet's own predicate, user_may_publish_into(uuid) (#39): an active tenant, the
-- caller in the collection's audience, and knowledge.write or knowledge.admin. It is asked about the
-- collection each supabase/seed.sql template really names. No request role may call it, so it is read as
-- the migration role with the member's claim and scope set. seed.sql gives company2 no write role, so
-- ...b1 gets the transaction-local `publisher` that 040 uses.
reset role;
insert into public.organisation_roles (id, organisation_id, key, name) values
  ('32000000-0000-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', 'publisher',
   'Knowledge publisher');
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('22222222-2222-4222-8222-222222222222', '32000000-0000-4000-8000-000000000002', 'knowledge.write',
   'write');
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '32000000-0000-4000-8000-000000000002'
  from public.organisation_memberships m
 where m.organisation_id = '22222222-2222-4222-8222-222222222222'
   and m.user_id = '00000000-0000-4000-8000-0000000000b1';

create temp table seeded_bindings as
  select t.id as template_id, t.organisation_id, t.default_collection_id as collection_id,
         null::boolean as writer_may, null::boolean as reader_may
    from public.form_templates t
   where t.id in ('80000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000002',
                  '80000000-0000-4000-8000-000000000003');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select set_tenant_scope('11111111-1111-4111-8111-111111111111');
update seeded_bindings set writer_may = public.user_may_publish_into(collection_id)
 where organisation_id = '11111111-1111-4111-8111-111111111111';
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
select set_tenant_scope('22222222-2222-4222-8222-222222222222');
update seeded_bindings set writer_may = public.user_may_publish_into(collection_id)
 where organisation_id = '22222222-2222-4222-8222-222222222222';
-- ...a4 is in every one of these audiences (both tenants, Site A) and holds no write permission.
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select set_tenant_scope('11111111-1111-4111-8111-111111111111');
update seeded_bindings set reader_may = public.user_may_publish_into(collection_id)
 where organisation_id = '11111111-1111-4111-8111-111111111111';
select set_tenant_scope('22222222-2222-4222-8222-222222222222');
update seeded_bindings set reader_may = public.user_may_publish_into(collection_id)
 where organisation_id = '22222222-2222-4222-8222-222222222222';

select is((select string_agg(right(template_id::text, 1) || ':' || writer_may::text, ',' order by template_id)
             from seeded_bindings), '1:true,2:true,3:true',
  '178 a writer of its tenant may publish into the collection each of the three seeded templates names');
select is((select string_agg(right(template_id::text, 1) || ':' || reader_may::text, ',' order by template_id)
             from seeded_bindings), '1:false,2:false,3:false',
  '179 a reader in the same audience may not, so 178 is not true for everyone');

-- 35 submitted on template 1 and the re-version block on template 2; template 3 is submitted here.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into pg_temp.drafts (tag, result) values
  ('b1_gpr', pg_temp.try_draft('22222222-2222-4222-8222-222222222222'::uuid,
                               '80000000-0000-4000-8000-000000000003'::uuid, 'v1',
                               '{"line_id": "L-01", "passes": 3}'::jsonb));
insert into pg_temp.drafts (tag, result) values
  ('b1_gpr_submit', pg_temp.try_submit('22222222-2222-4222-8222-222222222222'::uuid,
                                       (select result::uuid from pg_temp.drafts where tag = 'b1_gpr')));
reset role;
select is((select string_agg(right(b.template_id::text, 1), ',' order by b.template_id)
             from seeded_bindings b
            where exists (select 1 from public.form_submissions s
                            join public.source_versions v
                              on v.id = s.source_version_id and v.organisation_id = s.organisation_id
                           where s.template_id = b.template_id
                             and v.collection_id = b.collection_id)), '1,2,3',
  '180 and a submission on each seeded template was captured into the collection it names');

-- ================================================================ #677: a draft is updated in place
-- `20261226140000_form_draft_update.sql`. The blocks above retired the seeded versions, so these are copies of
-- templates ...001 and ...002. ...a1 may publish into the first one's collection; ...a4 may not.
insert into public.form_templates (id, organisation_id, scope, service_key, name, description, version, json_schema,
                                   ui_hints, default_collection_id, project_id, data_class, status)
select case t.id when '80000000-0000-4000-8000-000000000001' then '80000000-0000-4000-8000-000000000677'::uuid
                 else '80000000-0000-4000-8000-000000000678'::uuid end,
       t.organisation_id, t.scope, t.service_key, t.name, t.description, 'v677', t.json_schema,
       t.ui_hints, t.default_collection_id, t.project_id, t.data_class, 'published'
  from public.form_templates t
 where t.id in ('80000000-0000-4000-8000-000000000001', '80000000-0000-4000-8000-000000000002');
create function pg_temp.try_update(p_organisation_id uuid, p_tag text, p_revision integer, p_values jsonb)
returns text language plpgsql security invoker as $fn$
declare v_detail text;
begin
  return public.update_form_draft_v1(p_organisation_id,
    (select result::uuid from pg_temp.drafts where tag = p_tag), p_revision, p_values)::text;
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlstate || coalesce(':' || nullif(v_detail, ''), '');
end;
$fn$;
create function pg_temp.try_submit_v2(p_organisation_id uuid, p_tag text, p_revision integer)
returns text language plpgsql security invoker as $fn$
declare v_detail text;
begin
  return public.submit_form_v2(p_organisation_id,
    (select result::uuid from pg_temp.drafts where tag = p_tag), p_revision)::text;
exception when others then
  get stacked diagnostics v_detail = pg_exception_detail;
  return sqlstate || coalesce(':' || nullif(v_detail, ''), '');
end;
$fn$;
-- What is stored, read as the owner of the table so that RLS cannot hide a change.
create function pg_temp.stored(p_tag text) returns text
language sql security definer as $fn$
  select s.state || '|' || s.revision || '|' || (s.values_json ->> 'airframe_check')
    from public.form_submissions s
   where s.id = (select result::uuid from pg_temp.drafts where tag = p_tag);
$fn$;
create function pg_temp.edit_values(p_check text) returns jsonb language sql as $fn$
  select jsonb_build_object('airframe_check', p_check, 'battery_pct', 80, 'weather_notes', 'calm');
$fn$;

select is((select string_agg(p.proname || ':' || has_function_privilege('authenticated', p.oid, 'execute')
                             || ':' || has_function_privilege('anon', p.oid, 'execute'), ',' order by p.proname)
             from pg_proc p
            where p.pronamespace = 'public'::regnamespace
              and p.proname in ('update_form_draft_v1', 'submit_form_v2', 'list_form_drafts_v2')),
          'list_form_drafts_v2:true:false,submit_form_v2:true:false,update_form_draft_v1:true:false',
  '181 a signed-in member may call the three functions of #677, and anon none (FAQ-0010)');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into pg_temp.drafts (tag, result) values
  ('edit', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                             '80000000-0000-4000-8000-000000000677'::uuid, 'v677', pg_temp.edit_values('first')));
create temp table drafts_before as
  select count(*) as n from public.list_form_drafts_v2('11111111-1111-4111-8111-111111111111', null);
select is(pg_temp.stored('edit'), 'draft|1|first', '182 a new draft has revision 1');
select is(pg_temp.try_update('11111111-1111-4111-8111-111111111111', 'edit', 1, pg_temp.edit_values('second'))
          || pg_temp.try_update('11111111-1111-4111-8111-111111111111', 'edit', 2, pg_temp.edit_values('third')),
          '23', '183 each save returns the next revision');
select is((select count(*) - (select n from drafts_before) || '|'
                  || max(d.revision || '|' || (d.values_json ->> 'airframe_check'))
                       filter (where d.id = (select result::uuid from pg_temp.drafts where tag = 'edit'))
             from public.list_form_drafts_v2('11111111-1111-4111-8111-111111111111', null) as d),
          '0|3|third', '184 saving a draft again leaves one draft, with the latest values and their revision');
select is((select string_agg(d.id::text, ',' order by d.id)
             from public.list_form_drafts_v2('11111111-1111-4111-8111-111111111111', null) as d),
          pg_temp.try_list_drafts('11111111-1111-4111-8111-111111111111', null),
  '185 the list with revisions holds the same drafts as list_form_drafts_v1');

select is(pg_temp.try_update('11111111-1111-4111-8111-111111111111', 'edit', 2, pg_temp.edit_values('stale'))
          || '|' || pg_temp.try_update('11111111-1111-4111-8111-111111111111', 'edit', null, pg_temp.edit_values('stale')),
          '22023:stale_draft|22023:stale_draft', '186 a save that names an old revision, or none, is refused');
select is(pg_temp.try_submit_v2('11111111-1111-4111-8111-111111111111', 'edit', 2)
          || '|' || pg_temp.try_submit_v2('11111111-1111-4111-8111-111111111111', 'edit', null),
          '22023:stale_draft|22023:stale_draft', '187 so is a submit');
select is(pg_temp.try_update('11111111-1111-4111-8111-111111111111', 'edit', 3, '{"airframe_check": 5}'::jsonb),
          '22023', '188 values that fail the template are refused');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.try_update('11111111-1111-4111-8111-111111111111', 'edit', 3, pg_temp.edit_values('colleague'))
          || '|' || pg_temp.try_submit_v2('11111111-1111-4111-8111-111111111111', 'edit', 3)
          || '|' || pg_temp.try_update('22222222-2222-4222-8222-222222222222', 'edit', 3, pg_temp.edit_values('foreign')),
          '42501|42501|42501', '189 another member cannot save or submit it, nor name it from another organisation');
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
select is(pg_temp.try_update('11111111-1111-4111-8111-111111111111', 'edit', 3, pg_temp.edit_values('outsider')),
          '28000', '190 a member of another organisation cannot take this one''s scope');
select is(pg_temp.stored('edit'), 'draft|3|third', '191 none of 186 to 190 changed the draft');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into pg_temp.drafts (tag, result) values
  ('edit_reader', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                    '80000000-0000-4000-8000-000000000677'::uuid, 'v677', pg_temp.edit_values('before')));
select is(pg_temp.try_update('11111111-1111-4111-8111-111111111111', 'edit_reader', 1, pg_temp.edit_values('after'))
          || '|' || pg_temp.try_submit_v2('11111111-1111-4111-8111-111111111111', 'edit_reader', 2)
          || '|' || pg_temp.stored('edit_reader'),
          '2|42501|draft|2|after', '192 when the submit is refused, the draft keeps the new edits');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
select is(pg_temp.try_submit_v2('11111111-1111-4111-8111-111111111111', 'edit', 3),
          (select result from pg_temp.drafts where tag = 'edit'), '193 the author submits the revision they had open');
select is((select count(*)::int from public.list_form_drafts_v2('11111111-1111-4111-8111-111111111111', null) as d
            where d.id = (select result::uuid from pg_temp.drafts where tag = 'edit')), 0,
          '194 and no draft is left behind');
select is(pg_temp.try_update('11111111-1111-4111-8111-111111111111', 'edit', 3, pg_temp.edit_values('late'))
          || '|' || pg_temp.try_submit_v2('11111111-1111-4111-8111-111111111111', 'edit', 3)
          || '|' || pg_temp.stored('edit'),
          '22023|22023|submitted|3|third', '195 a submitted row can be neither saved nor submitted again');
reset role;
select is((select count(*) || '|' || max(v.payload -> 'values' ->> 'airframe_check')
             from public.source_versions v
            where v.payload ->> 'submission_id' = (select result from pg_temp.drafts where tag = 'edit')),
          '1|third', '196 one record was captured, with the latest values');

-- The guard, under the table owner: no RPC reaches these.
create function pg_temp.try_raw_edit(p_tag text, p_set text) returns text language plpgsql as $fn$
begin
  execute format('update public.form_submissions set %s where id = %L', p_set,
                 (select result from pg_temp.drafts where tag = p_tag));
  return 'changed';
exception when others then
  return sqlstate;
end;
$fn$;
select is(pg_temp.try_raw_edit('edit_reader', 'values_json = ''{}''')
          || '|' || pg_temp.try_raw_edit('edit_reader', 'values_json = ''{}'', revision = revision + 2')
          || '|' || pg_temp.try_raw_edit('edit_reader', 'revision = revision - 1'),
          '23514|23514|23514', '197 the values of a draft change only with its next revision');
select is(pg_temp.try_raw_edit('edit_reader', 'created_by = ''00000000-0000-4000-8000-0000000000a1''')
          || '|' || pg_temp.try_raw_edit('edit_reader', format('supersedes_submission_id = %L',
                      (select result from pg_temp.drafts where tag = 'edit'))),
          '23514|23514', '198 its author and its correction link do not change');

select is(pg_temp.try_raw_edit('edit', 'state = ''draft'', source_id = null, source_version_id = null, body_text = null, '
            || 'values_json = ''{}'', revision = revision + 1') || '|' || pg_temp.stored('edit'),
          '23514|submitted|3|third', '201 a submitted row cannot be opened again as a draft');

-- A project that the author has left, then a version that has closed.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into pg_temp.drafts (tag, result) values
  ('edit_site_a', pg_temp.try_draft('11111111-1111-4111-8111-111111111111'::uuid,
                                    '80000000-0000-4000-8000-000000000678'::uuid, 'v677',
                                    '{"location": "grid", "observation": "note"}'::jsonb));
reset role;
delete from public.project_memberships where user_id = '00000000-0000-4000-8000-0000000000a4';
set local role authenticated;
select is(pg_temp.try_update('11111111-1111-4111-8111-111111111111', 'edit_site_a', 1,
                             '{"location": "grid", "observation": "changed"}'::jsonb),
          '42501', '199 a draft of a project that the author has left cannot be saved');
reset role;
update public.form_templates set status = 'retired' where id = '80000000-0000-4000-8000-000000000677';
set local role authenticated;
select is(pg_temp.try_update('11111111-1111-4111-8111-111111111111', 'edit_reader', 2, pg_temp.edit_values('closed'))
          || '|' || pg_temp.stored('edit_reader'),
          '22023|draft|2|after', '200 a draft on a closed template version is refused');
reset role;

-- ---------------------------------------------------------------- 202..208 acceptance lines of T-301
-- a4 may write knowledge now, so only the project they left can refuse the submit (the draft of 199).
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, r.id
  from public.organisation_memberships m
  join public.organisation_roles r on r.organisation_id = m.organisation_id and r.key = 'contributor'
 where m.user_id = '00000000-0000-4000-8000-0000000000a4'
   and m.organisation_id = '11111111-1111-4111-8111-111111111111'
on conflict (membership_id, role_id) do nothing;
create temp table counts_left as select * from pg_temp.capture_counts();
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
select is(pg_temp.try_submit_v2('11111111-1111-4111-8111-111111111111', 'edit_site_a', 1), '42501',
          '202 an author who has left the project cannot submit their draft into it, even with knowledge.write');
reset role;
select ok((select c = b from pg_temp.capture_counts() c, counts_left b), '203 and the refusal captured nothing');

-- A failure after the capture's first inserts takes them back: the event is the last row of the four.
insert into public.project_memberships (organisation_id, project_id, user_id) values
  ('11111111-1111-4111-8111-111111111111', '41000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4');
create function pg_temp.fail_event() returns trigger language plpgsql as $fn$
begin
  raise exception 'synthetic outbox failure' using errcode = 'XX000';
end;
$fn$;
create trigger t301_fail_event before insert on public.outbox_events
  for each row execute function pg_temp.fail_event();
set local role authenticated;
select is(pg_temp.try_submit_v2('11111111-1111-4111-8111-111111111111', 'edit_site_a', 1), 'XX000',
          '204 a submit whose event cannot be written fails');
reset role;
select ok((select c = b from pg_temp.capture_counts() c, counts_left b)
          and (select state = 'draft' and source_id is null and source_version_id is null and body_text is null
                 from public.form_submissions where id = (select result::uuid from pg_temp.drafts where tag = 'edit_site_a')),
          '205 and leaves no source, no version and an open draft: the capture is one transaction');
drop trigger t301_fail_event on public.outbox_events;
set local role authenticated;
select is(pg_temp.try_submit_v2('11111111-1111-4111-8111-111111111111', 'edit_site_a', 1),
          (select result from pg_temp.drafts where tag = 'edit_site_a'),
          '206 control: back in the project, the same draft is submitted, so 202 and 204 refuse for their own reason');
reset role;

select is(pg_temp.try_raw_submission('11111111-1111-4111-8111-111111111111',
                                     '80000000-0000-4000-8000-000000000003', 'v1',
                                     '00000000-0000-4000-8000-0000000000a1'), '23503',
  '207 a company1 submission that names a company2 template is refused by the composite FK (32, the other way round)');

create temp table counts_bad as select * from pg_temp.capture_counts();
set local role authenticated;
insert into pg_temp.drafts (tag, result) values
  ('bad_unknown', pg_temp.try_draft('11111111-1111-4111-8111-111111111111', '80000000-0000-4000-8000-000000000678', 'v677',
                                    '{"location": "grid", "observation": "note", "invented": "x"}')),
  ('bad_oversize', pg_temp.try_draft('11111111-1111-4111-8111-111111111111', '80000000-0000-4000-8000-000000000678', 'v677',
                                     jsonb_build_object('location', 'grid', 'observation', repeat('x', 200000))));
reset role;
select is((select string_agg(result, '|' order by tag) from pg_temp.drafts where tag like 'bad\_%')
          || '|' || (select c = b from pg_temp.capture_counts() c, counts_bad b), '22023|22023|true',
  '208 an unknown field and an oversized value are refused, and no draft, source or source version is written');

select * from finish();
rollback;
