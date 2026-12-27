-- T-312 (#548 part 2, ruling of 2026-12-25 point 1): the release read for eval runs.
-- Migration: 20261226100000_eval_release_read.sql. Slot 179.
-- `open_eval_expert_release_v1` proves the signed-in user and returns a ticket; `load_eval_expert_release_v1`
-- exchanges it for the release as `toi_gateway_config`. a2 holds evals.review at write, a4 is an active
-- member without it, a3 is suspended, b1 is company2's reviewer. All data is synthetic (AGENTS.md §4.7).
begin;
create extension if not exists pgtap with schema extensions;

select plan(31);

-- SET ROLE works only for roles the session is a member of (105's idiom).
grant toi_gateway_config to postgres;

-- One whole eval read. Runs p_setup, opens as p_sub, runs p_between, then loads as toi_gateway_config,
-- and rolls all of it back. Returns the row as text, '<none>' for zero rows, or 'SQLSTATE message'.
create function pg_temp.eval_read(
  p_sub text,
  p_version text default '9.1.0',
  p_setup text default null,
  p_between text default null,
  p_key text default 'uav-expert',
  p_org uuid default '11111111-1111-4111-8111-111111111111'
) returns text language plpgsql as $fn$
declare
  v_ticket uuid;
  v text;
begin
  if p_setup is not null then execute p_setup; end if;
  perform set_config('request.jwt.claim.sub', coalesce(p_sub, ''), true);
  perform set_config('role', case when p_sub is null then 'anon' else 'authenticated' end, true);
  v_ticket := public.open_eval_expert_release_v1(p_org, p_key, p_version);
  execute 'reset role';
  if p_between is not null then execute p_between; end if;
  execute 'set local role toi_gateway_config';
  select string_agg(r.organisation_id || ' ' || r.expert_key || '@' || r.version || ' ' || r.status || ' '
                    || right(r.collection_bindings::text, 4) || ' ' || r.prompt_template_version || ' '
                    || (r.prompt_body_hash = encode(sha256(convert_to(r.prompt_body, 'utf8')), 'hex')), ';')
    into v
    from gateway_config.load_eval_expert_release_v1(v_ticket) r;
  raise exception using errcode = 'P0001', message = 'RESULT:' || coalesce(v, '<none>');
exception when others then
  return case when sqlstate = 'P0001' and sqlerrm like 'RESULT:%' then substr(sqlerrm, 8)
              else sqlstate || ' ' || sqlerrm end;
end;
$fn$;

-- What chat's own loader returns for a version, after p_setup. Rolled back in the same way.
create function pg_temp.chat_read(p_version text, p_setup text default null) returns text
language plpgsql as $fn$
declare
  v text;
begin
  if p_setup is not null then execute p_setup; end if;
  execute 'set local role toi_gateway_config';
  select string_agg(r.version || ' ' || r.status, ';') into v
    from gateway_config.load_expert_release_v1('11111111-1111-4111-8111-111111111111', 'uav-expert', p_version) r;
  raise exception using errcode = 'P0001', message = 'RESULT:' || coalesce(v, '<none>');
exception when others then
  return case when sqlstate = 'P0001' and sqlerrm like 'RESULT:%' then substr(sqlerrm, 8)
              else sqlstate || ' ' || sqlerrm end;
end;
$fn$;

-- ---------------------------------------------------------------- fixtures (owner, rolled back)
-- company1 runs the published 9.0.0. 9.1.0 is registered and the tenant has no row for it.
-- 9.2.0 is withdrawn. company1 also runs another expert of the same service, whose collections must not be
-- used. company2 is entitled to the service and has no expert.
insert into public.tenant_services (organisation_id, service_key, enabled)
values ('11111111-1111-4111-8111-111111111111', 'uav-compliance', true),
       ('11111111-1111-4111-8111-111111111111', 'gpr', true),
       ('22222222-2222-4222-8222-222222222222', 'uav-compliance', true)
on conflict (organisation_id, service_key) do update set enabled = true;

insert into public.expert_definitions (
  expert_key, version, service_key, instruction_template_version, retrieval_profile_version,
  tool_keys, workflow_keys, answer_schema_version, evaluation_set_version, risk_class,
  prompt_template_id, prompt_template_version, model_chains, embedding_index_key, limits,
  clarification_policy, refusal_templates, min_verifier_tier, status)
select v.key, v.version, ed.service_key, ed.instruction_template_version, ed.retrieval_profile_version,
       ed.tool_keys, ed.workflow_keys, ed.answer_schema_version, ed.evaluation_set_version, ed.risk_class,
       ed.prompt_template_id, ed.prompt_template_version, ed.model_chains, ed.embedding_index_key, ed.limits,
       ed.clarification_policy, ed.refusal_templates, ed.min_verifier_tier, v.status
  from public.expert_definitions ed
 cross join (values ('uav-expert', '9.0.0', 'published'), ('uav-expert', '9.1.0', 'registered'),
                    ('uav-expert', '9.2.0', 'withdrawn'), ('uav-other', '9.0.0', 'published')) as v(key, version, status)
 where ed.expert_key = 'uav-expert' and ed.version = '1.0.0';

update public.tenant_experts set enabled = false where expert_key = 'uav-expert';
insert into public.tenant_experts (organisation_id, service_key, expert_key, expert_version, enabled, collection_bindings)
values ('11111111-1111-4111-8111-111111111111', 'uav-compliance', 'uav-expert', '9.0.0', true,
        array['51000000-0000-4000-8000-000000000001']::uuid[]),
       ('11111111-1111-4111-8111-111111111111', 'uav-compliance', 'uav-other', '9.0.0', true, '{}');

-- The suspended a3 keeps the reviewer role, so its status alone refuses it.
insert into public.membership_roles (organisation_id, membership_id, role_id)
select m.organisation_id, m.id, '31000000-0000-4000-8000-000000000005'
  from public.organisation_memberships m
 where m.organisation_id = '11111111-1111-4111-8111-111111111111'
   and m.user_id = '00000000-0000-4000-8000-0000000000a3';

-- ---------------------------------------------------------------- 1-6 shape and privileges
select is(
  (select string_agg(r.rolname, ',' order by r.rolname)
     from pg_roles r
    where r.rolname in ('anon', 'authenticated', 'service_role', 'toi_control_plane', 'toi_gateway_config')
      and has_function_privilege(r.rolname, 'public.open_eval_expert_release_v1(uuid, text, text)', 'execute')),
  'authenticated',
  '1 only a signed-in user may open a release: the server path cannot open one for a user it names');
select is(
  (select string_agg(r.rolname, ',' order by r.rolname)
     from pg_roles r
    where r.rolname in ('anon', 'authenticated', 'service_role', 'toi_control_plane', 'toi_gateway_config')
      and has_function_privilege(r.rolname, 'gateway_config.load_eval_expert_release_v1(uuid)', 'execute')),
  'toi_gateway_config',
  '2 only the server path may load one: the prompt and the model chains stay closed to every request role');
select is(
  (select count(*)::int
     from pg_roles r
    where r.rolname in ('anon', 'authenticated', 'service_role', 'toi_control_plane', 'toi_gateway_config')
      and has_function_privilege(r.rolname, 'gateway_config.eval_release_binding_v1(uuid, text, text)', 'execute')),
  0, '3 no role may call the shared release check directly');
select is(
  (select count(*)::int
     from pg_proc p
    where p.oid in ('public.open_eval_expert_release_v1(uuid, text, text)'::regprocedure,
                    'gateway_config.load_eval_expert_release_v1(uuid)'::regprocedure)
      and p.prosecdef
      and replace(array_to_string(p.proconfig, ','), ' ', '') = 'search_path=pg_catalog,pg_temp'),
  2, '4 both functions are SECURITY DEFINER with a pinned search_path');
select ok(
  (select c.relrowsecurity from pg_class c where c.oid = 'gateway_config.eval_release_tickets'::regclass)
  and not exists (
    select 1 from pg_roles r
     where r.rolname in ('anon', 'authenticated', 'service_role', 'toi_control_plane', 'toi_gateway_config')
       and has_table_privilege(r.rolname, 'gateway_config.eval_release_tickets', 'select, insert, update, delete')),
  '5 the ticket table has RLS and no role holds a privilege on it');
select is(
  pg_get_function_result('gateway_config.load_eval_expert_release_v1(uuid)'::regprocedure),
  pg_get_function_result('gateway_config.load_expert_release_v1(uuid, text, text)'::regprocedure),
  '6 the row has the columns and types of chat''s read, which one parser checks');

-- ---------------------------------------------------------------- 7-10 the read
select is(
  pg_temp.eval_read('00000000-0000-4000-8000-0000000000a2'),
  '11111111-1111-4111-8111-111111111111 uav-expert@9.1.0 registered 001} 1.0.0 true',
  '7 a member with evals.review at write reads the named unpublished release, with the collections of the '
  || 'expert the tenant runs now and the hashed prompt');
select is(
  pg_temp.eval_read('00000000-0000-4000-8000-0000000000a2', p_setup =>
    $$insert into public.tenant_experts (organisation_id, service_key, expert_key, expert_version, enabled, collection_bindings)
      values ('11111111-1111-4111-8111-111111111111', 'uav-compliance', 'uav-expert', '9.1.0', false, '{}')$$),
  '11111111-1111-4111-8111-111111111111 uav-expert@9.1.0 registered {} 1.0.0 true',
  '8 the tenant''s own row for that version comes first, switched on or not');
select is(
  pg_temp.eval_read('00000000-0000-4000-8000-0000000000a2', p_between =>
    $x$do $d$ begin perform gateway_config.load_eval_expert_release_v1(id) from gateway_config.eval_release_tickets; end $d$$x$),
  '<none>', '9 a ticket opens the release once');
select is(
  pg_temp.eval_read('00000000-0000-4000-8000-0000000000a2', p_between =>
    $$update gateway_config.eval_release_tickets set expires_at = now()$$),
  '<none>', '10 an expired ticket opens nothing');

-- ---------------------------------------------------------------- 11-19 one answer for every release refused
select is(pg_temp.eval_read(who, version, setup, null, key), '42501 not permitted to read this expert release', label)
  from (values
    (1, '00000000-0000-4000-8000-0000000000a4', '9.1.0', null, 'uav-expert',
     '11 a member without evals.review is refused'),
    (2, '00000000-0000-4000-8000-0000000000a2', '9.9.9', null, 'uav-expert',
     '12 an unknown version gets the same answer'),
    (3, '00000000-0000-4000-8000-0000000000a2', '9.1.0', null, 'gpr-expert',
     '13 so does the version of another expert'),
    (4, '00000000-0000-4000-8000-0000000000a2', '9.2.0', null, 'uav-expert',
     '14 so does a withdrawn release'),
    (5, '00000000-0000-4000-8000-0000000000a2', '9.0.0', null, 'uav-expert',
     '15 so does a published release: chat''s read serves it'),
    (6, '00000000-0000-4000-8000-0000000000a2', '9.1.0',
     $$update public.prompt_templates set status = 'retired' where id = 'uav-expert-system'$$, 'uav-expert',
     '16 so does a release whose prompt is retired'),
    (7, '00000000-0000-4000-8000-0000000000a2', '9.1.0',
     $$insert into toi_control.lifecycle_switches (scope_kind, scope_key, state, reason, actor_role, requested_by)
       values ('expert', 'uav-expert', 'off', '179 probe', 'postgres', '179')$$, 'uav-expert',
     '17 so does an expert that is switched off'),
    (8, '00000000-0000-4000-8000-0000000000a2', '9.1.0',
     $$update public.tenant_services set enabled = false where service_key = 'uav-compliance'$$, 'uav-expert',
     '18 so does an expert whose service the tenant does not have'),
    (9, '00000000-0000-4000-8000-0000000000a2', '9.1.0',
     $$update public.tenant_experts set enabled = false where expert_key = 'uav-expert'$$, 'uav-expert',
     '19 so does an expert the tenant has no row for: no collections were chosen for it')
  ) as t(n, who, version, setup, key, label)
 order by n;

-- ---------------------------------------------------------------- 20-25 who is asking
select is(
  pg_temp.eval_read('00000000-0000-4000-8000-0000000000b1', p_org => '22222222-2222-4222-8222-222222222222'),
  '42501 not permitted to read this expert release',
  '20 another tenant''s reviewer cannot read it through their own tenant, which has no such expert');
select is(
  pg_temp.eval_read('00000000-0000-4000-8000-0000000000b1'),
  '28000 not an active member of this organization', '21 nor by naming this tenant');
select is(
  pg_temp.eval_read('00000000-0000-4000-8000-0000000000a3'),
  '28000 not an active member of this organization', '22 a suspended member who still has the reviewer role is refused');
select is(
  pg_temp.eval_read('00000000-0000-4000-8000-0000000000a3', '9.9.9'),
  '28000 not an active member of this organization', '23 with the same answer for a version that does not exist');
select is(
  pg_temp.eval_read(null),
  '42501 permission denied for function open_eval_expert_release_v1', '24 an anonymous caller is refused');
select is(
  pg_temp.eval_read('00000000-0000-4000-8000-0000000000a4', p_setup =>
    $$insert into public.role_permissions (organisation_id, role_id, area, level)
      select mr.organisation_id, mr.role_id, 'evals.review', 'read'
        from public.membership_roles mr
        join public.organisation_memberships m on m.id = mr.membership_id
       where m.user_id = '00000000-0000-4000-8000-0000000000a4'
         and m.organisation_id = '11111111-1111-4111-8111-111111111111' limit 1$$),
  '42501 not permitted to read this expert release', '25 evals.review at read is not enough, as in record_eval_run_v1');

-- ---------------------------------------------------------------- 26-27 a ticket is not the release
select is(
  pg_temp.eval_read('00000000-0000-4000-8000-0000000000a2', p_between =>
    $$update public.expert_definitions set status = 'withdrawn' where version = '9.1.0'$$),
  '<none>', '26 the release is checked again when the ticket is used');
select is(
  pg_temp.eval_read('00000000-0000-4000-8000-0000000000a2', p_between =>
    $$update public.organisations set status = 'suspended' where id = '11111111-1111-4111-8111-111111111111'$$),
  '<none>', '27 and so is the organisation');

-- ---------------------------------------------------------------- 28-31 chat
select is(pg_temp.chat_read('9.0.0'), '9.0.0 published', '28 control: chat reads the published release');
select is(pg_temp.chat_read('9.1.0'), '<none>', '29 chat reads nothing for the unpublished one');
select is(
  pg_temp.chat_read('9.1.0', $$
    update public.tenant_experts set enabled = false;
    insert into public.tenant_experts (organisation_id, service_key, expert_key, expert_version, collection_bindings)
    values ('11111111-1111-4111-8111-111111111111', 'uav-compliance', 'uav-expert', '9.1.0',
            array['51000000-0000-4000-8000-000000000001']::uuid[]);
    insert into gateway_config.eval_release_tickets (organisation_id, expert_key, expert_version)
    values ('11111111-1111-4111-8111-111111111111', 'uav-expert', '9.1.0')$$),
  '<none>', '30 not even when the tenant switched it on and an eval ticket is open');
select is(
  (select count(*)::int
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
    where p.prosrc ~ 'eval_release_binding_v1|eval_release_tickets|eval_expert_release_v1'
      and p.proname not in ('open_eval_expert_release_v1', 'load_eval_expert_release_v1')
      and n.nspname !~ '^pg_temp'),
  0, '31 no other function uses the eval read');

select * from finish();
rollback;
