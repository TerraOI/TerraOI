-- T-304 — the lifecycle switch settings, their flip history, the tenant suspend/resume RPCs and
-- `provision_tenant_v1` (F05). pgTAP slot `100`. Packet:
-- docs/tasks/T-304-kill-switch-provisioning.md. Control-plane role: ADR-0012.
--
-- Rulings applied: **#74** / **#199 §4** (M1 stores expert and provider only; tenant is
-- organisations.status), **#98** (policy_revision writer is T-202 / #179 — merge-order coupling:
-- test 40 turns red when that writer merges), **#45** answered (T-116 owns the provider registry;
-- #143 carries the registry), **#62**, **#67**. FAQ-0010: every function revoked by full
-- signature; objects live in non-exposed `toi_control` (#75 toi_identity pattern). Since #143 merged,
-- a provider switch references `public.model_providers` (#45 / #199; 20261203221000_provider_switch_fk.sql,
-- asserted at 34b-34i). **#193 E3**: provisioning writes no entitlement (79); the follow-up slice
-- entitles a just-provisioned tenant through T-311's `entitle_tenant_service_v1` (79b-79i).
-- **#74 half two (gateway)**: an expert switched off through `set_lifecycle_switch_v1` takes its
-- pinned release out of `gateway_config.load_expert_release_v1`, and switching it on brings it back
-- (27b-27f). The "not selectable" listing half is not claimed here (D-14). **Tenant switch off**:
-- uploads (`begin_upload_session_v1`), downloads (`authorize_source_access_v1`) and runs
-- (`chat_start_run_v1`) refuse with 28000 and write nothing (95b-95e); after resume a download is
-- authorized again (101b).
--
-- FAQ-0011 does **not** apply. The gate is EXECUTE to `toi_control_plane` plus an in-body login
-- check (ADR-0012). `provider_switch_state_v1` is the #199 server-path read for the gateway; it is
-- not granted to request roles and not to `toi_control_plane`.
--
-- A missing switch row means "not switched off". Role flow: writes as postgres (IN ROLE
-- toi_control_plane); one write, the B2 provision and the 79b-79i entitlements under
-- `set local role toi_control_plane`; tenant-scope reads as
-- authenticated. Table assertions run as the owner — the only role with table privilege.
--
-- Fixtures: seed.sql company1 / company2. Transaction-local; ends with `rollback;`.
begin;
create extension if not exists pgtap with schema extensions;

select plan(140);

-- ---------------------------------------------------------------- helpers (pg_temp, security invoker)
create function pg_temp.try_switch(p_scope_kind text, p_organisation_id uuid, p_scope_key text,
                                   p_state text, p_reason text, p_requested_by text)
returns text language plpgsql security invoker as $fn$
begin
  begin
    perform toi_control.set_lifecycle_switch_v1(p_scope_kind, p_organisation_id, p_scope_key,
                                           p_state, p_reason, p_requested_by);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_provision(p_slug text, p_host text, p_display_name text,
                                      p_locale text, p_timezone text)
returns text language plpgsql security invoker as $fn$
begin
  begin
    perform 1 from toi_control.provision_tenant_v1(p_slug, p_host, p_display_name, p_locale, p_timezone,
                                       'pilot onboarding', 'ops@terraoi.test');
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_suspend(p_organisation_id uuid)
returns text language plpgsql security invoker as $fn$
begin
  begin
    perform toi_control.suspend_tenant_v1(p_organisation_id, 'incident: suspected data exposure', 'ops@terraoi.test');
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_resume(p_organisation_id uuid)
returns text language plpgsql security invoker as $fn$
begin
  begin
    perform toi_control.resume_tenant_v1(p_organisation_id, 'all clear, signed off in the incident note', 'ops@terraoi.test');
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_scope(p_organisation_id uuid)
returns text language plpgsql security invoker as $fn$
begin
  begin
    perform public.set_tenant_scope(p_organisation_id);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_host(p_host text)
returns text language plpgsql security invoker as $fn$
begin
  begin
    perform public.resolve_tenant_host(p_host);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_table(p_table text)
returns text language plpgsql security invoker as $fn$
declare v integer;
begin
  begin
    execute format('select count(*) from toi_control.%I', p_table) into v;
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_provider_read(p_key text)
returns text language plpgsql security invoker as $fn$
begin
  begin
    perform toi_control.provider_switch_state_v1(p_key);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- #45 / #199: a provider switch names a registered provider. Nothing seeds model_providers (046 owns
-- the registry rows; 105 registers only what it writes against), so register the one provider this
-- suite switches off, at 046's reviewed tier and ceiling. Rank and revision follow whatever is already
-- registered, so the unique cost_rank and model_providers_one_revision both hold.
insert into public.model_providers (
  provider_key, capability_tier, cost_rank, max_cleared_class, clearance_revision
)
select 'deepseek', 'large', coalesce(max(cost_rank), 0) + 1, 'public', coalesce(max(clearance_revision), 1)
  from public.model_providers
on conflict (provider_key) do nothing;

create function pg_temp.try_delete_provider(p_key text)
returns text language plpgsql security invoker as $fn$
begin
  begin
    delete from public.model_providers where provider_key = p_key;
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- #193 E3: the follow-up slice entitles a provisioned tenant through T-311's definer (075 idiom).
create function pg_temp.try_entitle(p_organisation_id uuid, p_service_key text, p_expert_key text,
                                    p_expert_version text, p_reason text)
returns text language plpgsql security invoker as $fn$
begin
  begin
    perform 1 from toi_control.entitle_tenant_service_v1(p_organisation_id, p_service_key, p_expert_key,
                                       p_expert_version, '{}'::uuid[], p_reason, 'ops@terraoi.test');
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- #74 half two: 075's idiom (105_provider_health's before it). SET ROLE only works for roles the
-- session is a member of. Runs p_query as toi_gateway_config and rolls the role change back by raising.
grant toi_gateway_config to postgres;
create function pg_temp.as_gateway(p_query text)
returns text language plpgsql security invoker as $fn$
declare
  v text;
begin
  begin
    execute 'set local role toi_gateway_config';
    execute p_query into v;
    raise exception using errcode = 'P0001', message = 'RESULT:' || coalesce(v, '<null>');
  exception when others then
    if sqlstate = 'P0001' and sqlerrm like 'RESULT:%' then
      return substr(sqlerrm, 8);
    end if;
    return 'ERR:' || sqlstate;
  end;
end;
$fn$;

-- Box 4: the three request entry points a suspended tenant must refuse. Each returns 'ok' (or the
-- decision) or the SQLSTATE, so a refusal is asserted by code rather than by a dead transaction.
create function pg_temp.try_upload(p_organisation_id uuid, p_idempotency_key text)
returns text language plpgsql security invoker as $fn$
begin
  begin
    perform 1 from public.begin_upload_session_v1(p_organisation_id,
                                                  '51000000-0000-4000-8000-000000000001',
                                                  p_idempotency_key, 'a.pdf', 1024);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_authorize(p_organisation_id uuid, p_source_id uuid, p_purpose text)
returns text language plpgsql security invoker as $fn$
declare v_result boolean;
begin
  begin
    v_result := public.authorize_source_access_v1(p_organisation_id, p_source_id, p_purpose);
    return case when v_result then 'true' else 'false' end;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_start_run(p_organisation_id uuid, p_run_id uuid)
returns text language plpgsql security invoker as $fn$
begin
  begin
    perform public.chat_start_run_v1(p_organisation_id, p_run_id,
                                     '00000000-0000-4000-8000-00000000c304',
                                     't304-suspended-run', 'uav-expert',
                                     '00000000-0000-4000-8000-00000000d304', 'public');
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- Capture tables, each created by the role that fills it (016/020 pattern), asserted by the owner.
set local role authenticated;
create temp table t_user (case_name text primary key, result text not null);
insert into t_user values
  ('switch_as_authenticated', pg_temp.try_switch('provider', null, 'deepseek', 'off', 'x', 'ops@terraoi.test')),
  ('provision_as_authenticated', pg_temp.try_provision('somebody', 'somebody.terraoi.app', 'Nope', 'en', 'UTC')),
  ('provider_read_as_authenticated', pg_temp.try_provider_read('deepseek'));
reset role;

grant toi_control_plane to postgres;
set local role toi_control_plane;
create temp table t_ctl (case_name text primary key, result text not null);
insert into t_ctl values
  ('switch_as_control_plane', pg_temp.try_switch('provider', null, 'deepseek', 'off',
                                                 'outage: all 5xx for twenty minutes', 'ops@terraoi.test'));
-- B2: provision read-back under the control-plane role (no table SELECT).
create temp table t_prov_read as
  select * from toi_control.provision_tenant_v1(
    'ctl-readback', 'ctl-readback.terraoi.app', 'Control Readback', 'en', 'UTC',
    'read-back under toi_control_plane', 'ops@terraoi.test');
reset role;

-- ---------------------------------------------------------------- 1-6 shape and grants
select ok(
  exists (select 1 from pg_tables where schemaname = 'toi_control' and tablename = 'lifecycle_switches'),
  '1 toi_control.lifecycle_switches exists');
select ok(
  exists (select 1 from pg_tables where schemaname = 'toi_control' and tablename = 'lifecycle_switch_flips'),
  '2 toi_control.lifecycle_switch_flips exists');
select ok(
  (select rolcanlogin = false from pg_roles where rolname = 'toi_control_plane'),
  '3 toi_control_plane exists and is NOLOGIN (the #75 group-role pattern)');
select ok(
  (select relrowsecurity from pg_class where oid = 'toi_control.lifecycle_switches'::regclass),
  '4 lifecycle_switches has row level security enabled');
select is_empty(
  $$ select r.rolname || ' -> ' || c.relname || ' ' || a.privilege_type
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
       join pg_roles r on r.oid = a.grantee
      where n.nspname = 'toi_control'
        and c.relname in ('lifecycle_switches', 'lifecycle_switch_flips')
        and r.rolname in ('anon', 'authenticated', 'service_role') $$,
  '5 no request role and no service_role holds any privilege on either switch table');
select is_empty(
  $$ select c.relname || ' ' || a.privilege_type
       from pg_class c
       join pg_namespace n on n.oid = c.relnamespace
       cross join lateral aclexplode(coalesce(c.relacl, acldefault('r', c.relowner))) a
      where n.nspname = 'toi_control'
        and c.relname in ('lifecycle_switches', 'lifecycle_switch_flips')
        and a.grantee = 'toi_control_plane'::regrole $$,
  '6 toi_control_plane holds no table privilege, so it cannot write a switch behind the RPC');

-- ---------------------------------------------------------------- 7-19 the switch write path
select is((select result from t_ctl where case_name = 'switch_as_control_plane'), 'ok',
  '7 a login in toi_control_plane can flip a switch at runtime');
select is((select result from t_user where case_name = 'switch_as_authenticated'), '42501',
  '8 a signed-in user is refused at runtime, by the grant, before any body runs');
select is((select result from t_user where case_name = 'provision_as_authenticated'), '42501',
  '9 and so is an attempt to provision through the request path');
select is(state, 'off', '10 the provider the control plane stopped reads off')
  from toi_control.lifecycle_switches where scope_kind = 'provider' and scope_key = 'deepseek';
select is(actor_role, 'postgres',
  '11 the recorded actor is the session login the database saw — here the pg_prove login, and in '
  || 'production the control-plane login — not a value someone passed in')
  from toi_control.lifecycle_switches where scope_kind = 'provider' and scope_key = 'deepseek';
select is(requested_by, 'ops@terraoi.test',
  '12 the named human is stored as named, and no further than that')
  from toi_control.lifecycle_switches where scope_kind = 'provider' and scope_key = 'deepseek';
select is(pg_temp.try_switch('provider', null, 'deepseek', 'off', '', 'ops@terraoi.test'),
  '22023', '13 an empty reason is refused before anything is written');
select is((select count(*) from toi_control.lifecycle_switches
            where scope_kind = 'provider' and scope_key = 'deepseek' and state = 'off')::text, '1',
  '14 and that refusal left the current state where it was');
select is(pg_temp.try_switch('tenant', '11111111-1111-4111-8111-111111111111', null, 'off',
                             'tenant stopped pending contract review', 'ops@terraoi.test'),
  '22023', '15 stopping a tenant is suspend_tenant_v1, not a switch row');
select is(pg_temp.try_switch('platform', null, null, 'off', 'x', 'ops@terraoi.test'),
  '22023', '16 platform is not a storable M1 kind (#74 / #199 §4); unknown kinds are refused the same way');
select is(pg_temp.try_switch('service', null, 'geotech_screening', 'off', 'x', 'ops@terraoi.test'),
  '22023', '17 service is not a storable M1 kind either');
select is(pg_temp.try_switch('provider', null, 'Bad Provider', 'off', 'outage', 'ops@terraoi.test'),
  '22023', '18 a provider key must match ProviderKey as src/contracts/keys.ts:13 defines it');
select is(pg_temp.try_switch('provider', null, 'workers_ai', 'maybe', 'x', 'ops@terraoi.test'),
  '22023', '19 state is on or off; there is no third value');

-- ---------------------------------------------------------------- 20-33 reads, #74 / #199
select is(pg_temp.try_switch('provider', '11111111-1111-4111-8111-111111111111', 'deepseek', 'off',
                             'per-tenant provider stop', 'ops@terraoi.test'),
  '22023', '20 a provider switch cannot also name a tenant');
select is(toi_control.lifecycle_switch_state_v1('expert', null, 'geotech_screening'), 'on',
  '21 a switch nobody has ever flipped reads on, not off and not null');
select is(toi_control.lifecycle_switch_state_v1('provider', null, 'openrouter'), 'on',
  '22 and a provider with no row reads on');
select is(toi_control.lifecycle_switch_state_v1('provider', null, 'deepseek'), 'off',
  '23 the provider the operator did stop reads off');
select is((select count(*)
             from toi_control.lifecycle_switch_history_v1('provider', null, 'deepseek'))::text, '1',
  '24 the flip history is queryable for the provider that was flipped');
select is((select reason from toi_control.lifecycle_switch_history_v1('provider', null, 'deepseek') limit 1),
  'outage: all 5xx for twenty minutes',
  '25 the most recent flip carries the operator reason');
select is(has_function_privilege('anon',
  'toi_control.lifecycle_switch_state_v1(text, uuid, text)', 'execute'), false,
  '26 anon may not read switch state');
select is(pg_temp.try_switch('expert', null, 'geotech_screening', 'off',
                             'T-311 expert suspended pending eval', 'ops@terraoi.test'),
  'ok', '27 #74 half one: a switched-off expert is recordable by key');
select is(state, 'off', '28 and it reads back off')
  from toi_control.lifecycle_switches where scope_kind = 'expert' and scope_key = 'geotech_screening';
select is(pg_temp.try_switch('expert', null, 'geotech_screening', 'off',
                             'retry same state', 'ops@terraoi.test'),
  'ok', '29 N3: a same-state set is accepted as a no-op');
select is((select count(*) from toi_control.lifecycle_switch_flips
            where scope_kind = 'expert' and scope_key = 'geotech_screening')::text, '1',
  '30 and the same-state retry recorded no second flip');

-- ---------------------------------------------------------------- 27b-27f #74 half two (gateway)
-- The switch above is recorded under a key no release carries. Here the operator RPC stops a real,
-- published, entitled release, and the gateway's server-path read (load_expert_release_v1, which
-- joins the switch; FAQ-0021) refuses it. Fixture as postgres, from 075's PR-4b idiom: a disposable
-- published uav-expert 9.0.0 that reuses the seeded 1.0.0 specification and its published prompt.
-- company1 is entitled to it through T-311's definer as toi_control_plane (79b idiom), never by
-- writing T-311's tables. company1 is active here; 35 suspends it only after this block.
insert into public.expert_definitions (
  expert_key, version, service_key, instruction_template_version, retrieval_profile_version,
  tool_keys, workflow_keys, answer_schema_version, evaluation_set_version, risk_class,
  prompt_template_id, prompt_template_version, model_chains, embedding_index_key, limits,
  clarification_policy, refusal_templates, min_verifier_tier, status
)
select
  ed.expert_key, '9.0.0', ed.service_key, ed.instruction_template_version, ed.retrieval_profile_version,
  ed.tool_keys, ed.workflow_keys, ed.answer_schema_version, ed.evaluation_set_version, ed.risk_class,
  ed.prompt_template_id, ed.prompt_template_version, ed.model_chains, ed.embedding_index_key, ed.limits,
  ed.clarification_policy, ed.refusal_templates, ed.min_verifier_tier, 'published'
  from public.expert_definitions ed
 where ed.expert_key = 'uav-expert' and ed.version = '1.0.0';

set local role toi_control_plane;
insert into t_ctl values
  ('entitle_company1_uav', pg_temp.try_entitle('11111111-1111-4111-8111-111111111111', 'uav-compliance',
                                               'uav-expert', '9.0.0', '#74 gateway fixture'));
reset role;

create temp table t_gateway (case_name text primary key, result text not null);
insert into t_gateway values
  ('before_off', pg_temp.as_gateway(
     $q$ select count(*)::text from gateway_config.load_expert_release_v1(
           '11111111-1111-4111-8111-111111111111', 'uav-expert', '9.0.0') $q$));
insert into t_gateway values
  ('switch_off', pg_temp.try_switch('expert', null, 'uav-expert', 'off',
                                    'uav-expert withdrawn from service pending review', 'ops@terraoi.test'));
insert into t_gateway values
  ('while_off', pg_temp.as_gateway(
     $q$ select count(*)::text from gateway_config.load_expert_release_v1(
           '11111111-1111-4111-8111-111111111111', 'uav-expert', '9.0.0') $q$));
insert into t_gateway values
  ('switch_on', pg_temp.try_switch('expert', null, 'uav-expert', 'on',
                                   'review passed, uav-expert back in service', 'ops@terraoi.test'));
insert into t_gateway values
  ('after_on', pg_temp.as_gateway(
     $q$ select count(*)::text from gateway_config.load_expert_release_v1(
           '11111111-1111-4111-8111-111111111111', 'uav-expert', '9.0.0') $q$));

select is((select result from t_ctl where case_name = 'entitle_company1_uav')
          || ':' || (select result from t_gateway where case_name = 'before_off'),
  'ok:1', '27b #74 half two (gateway): an entitled, published release loads at the gateway while its switch is on');
select is((select result from t_gateway where case_name = 'switch_off'), 'ok',
  '27c #74 half two (gateway): the operator switches that expert off through set_lifecycle_switch_v1');
select is((select result from t_gateway where case_name = 'while_off'), '0',
  '27d #74 half two (gateway): the gateway''s release read now refuses it (zero rows), for the tenant still entitled to it');
select is((select count(*) from toi_control.lifecycle_switch_flips
            where scope_kind = 'expert' and scope_key = 'uav-expert' and state = 'off'
              and actor_role = 'postgres' and requested_by = 'ops@terraoi.test'
              and reason = 'uav-expert withdrawn from service pending review')::text, '1',
  '27e #74 half two (gateway): that flip is recorded with its actor role and reason');
select is((select result from t_gateway where case_name = 'switch_on')
          || ':' || (select result from t_gateway where case_name = 'after_on'),
  'ok:1', '27f #74 half two (gateway): switching it back on restores the release at the gateway');
select is(toi_control.provider_switch_state_v1('openrouter'), 'on',
  '31 #199: missing provider row reads on through provider_switch_state_v1');
select is(toi_control.provider_switch_state_v1('deepseek'), 'off',
  '32 #199: a stopped provider reads off through the gateway read');
select is(has_function_privilege('anon',
  'toi_control.provider_switch_state_v1(text)', 'execute'), false,
  '33 anon cannot execute provider_switch_state_v1');
select is((select result from t_user where case_name = 'provider_read_as_authenticated'), '42501',
  '34 authenticated cannot execute provider_switch_state_v1 either');

-- ---------------------------------------------------------------- 34b-34i provider key integrity (#45 / #199)
-- The switch row carries a provider-only generated key with a foreign key to the registry, so an
-- operator cannot stop a misspelled provider while the real one keeps reading on. Read through
-- to_jsonb so a missing column fails these assertions rather than the whole file.
select is((select attgenerated::text from pg_attribute
            where attrelid = 'toi_control.lifecycle_switches'::regclass
              and attname = 'provider_key' and not attisdropped), 's',
  '34b lifecycle_switches.provider_key is a stored generated column, so no writer sets it by hand');
select ok(
  exists (select 1 from pg_constraint
           where conrelid = 'toi_control.lifecycle_switches'::regclass
             and contype = 'f'
             and confrelid = 'public.model_providers'::regclass
             and confdeltype = 'r'),
  '34c and it references public.model_providers with ON DELETE RESTRICT');
select is(pg_temp.try_switch('provider', null, 'deepseak', 'off',
                             'outage: typo for deepseek', 'ops@terraoi.test'),
  '23503', '34d switching off an unregistered provider key is refused (foreign key), not stored');
select is((select count(*) from toi_control.lifecycle_switch_flips
            where scope_kind = 'provider' and scope_key = 'deepseak')::text, '0',
  '34e and the refused flip left no history row behind');
select is((select to_jsonb(s) ->> 'provider_key' from toi_control.lifecycle_switches s
            where s.scope_kind = 'provider' and s.scope_key = 'deepseek'), 'deepseek',
  '34f the registered provider''s switch row carries its registry key');
-- 34g reads the jsonb value, not ->>: JSON null renders as the text 'null', while a missing row or a
-- missing column reads SQL NULL, so this cannot pass vacuously when the expert row (27) is absent.
select is((select (to_jsonb(s) -> 'provider_key')::text from toi_control.lifecycle_switches s
            where s.scope_kind = 'expert' and s.scope_key = 'geotech_screening'), 'null',
  '34g the expert switch row exists and carries no provider key, so expert keys never meet the provider registry');
select is_empty(
  $$ select conname from pg_constraint
      where conrelid = 'toi_control.lifecycle_switch_flips'::regclass
        and contype = 'f'
        and confrelid = 'public.model_providers'::regclass $$,
  '34h the append-only flip history has no provider foreign key: history outlives the registry row');
select is(pg_temp.try_delete_provider('deepseek'), '23503',
  '34i a provider with a switch row cannot be deleted from the registry underneath it');

-- ---------------------------------------------------------------- 35-47 suspend and resume
-- Capture the stamp before suspend: seed and this suite's setup already write membership/
-- role/project/org rows that fire bump_policy_revision, so the absolute value is not 1
-- (Round-6 B10). Assert the delta from suspend, and that a same-state replay moves nothing (N14).
create temp table t_rev as
  select policy_revision as before from public.organisations
   where id = '11111111-1111-4111-8111-111111111111';
select is(pg_temp.try_suspend('11111111-1111-4111-8111-111111111111'), 'ok',
  '35 suspend_tenant_v1 accepts a seeded tenant with a reason');
select is(status, 'suspended',
  '36 and it moves organisations.status, the one status resolve_tenant_host and is_active_member read')
  from public.organisations where id = '11111111-1111-4111-8111-111111111111';
select is(policy_revision, (select before from t_rev) + 1,
  '37 #98 / #179: suspend_tenant_v1 changes organisations.status, so the stamp moves by exactly one')
  from public.organisations where id = '11111111-1111-4111-8111-111111111111';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_user values ('scope_after_suspend', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
reset role;
select is((select result from t_user where case_name = 'scope_after_suspend'), '28000',
  '38 (as that tenant admin) the merged scope helper refuses at once');
select is(pg_temp.try_suspend('11111111-1111-4111-8111-111111111111'), 'ok',
  '39 suspending an already-suspended tenant is a no-op rather than an error');
select is((select count(*) from toi_control.lifecycle_switch_flips
            where scope_kind = 'tenant' and organisation_id = '11111111-1111-4111-8111-111111111111')::text, '1',
  '40 and the no-op recorded no second flip');
select is(policy_revision, (select before from t_rev) + 1,
  '40b #98 / #179 N14: a same-state suspend is a no-op write, so bump_policy_revision moves nothing')
  from public.organisations where id = '11111111-1111-4111-8111-111111111111';
select is(pg_temp.try_suspend('00000000-0000-4000-8000-00000000000f'), '23503',
  '41 suspending an unknown organisation is refused, not answered with silence');
select is((select status from public.organisations
            where id = '00000000-0000-4000-8000-00000000000f'::uuid) is null, true,
  '42 and that refusal touched nothing');
select is(pg_temp.try_resume('11111111-1111-4111-8111-111111111111'), 'ok',
  '43 resume_tenant_v1 brings the tenant back');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_user values ('scope_after_resume', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
reset role;
select is((select result from t_user where case_name = 'scope_after_resume'), 'ok',
  '44 (as the same tenant admin) the tenant serves again');
select is(toi_control.lifecycle_switch_state_v1('tenant', '11111111-1111-4111-8111-111111111111', null), 'on',
  '45 and the read derives a resumed tenant as on from organisations.status, not from a switch row');
select is(pg_temp.try_suspend('22222222-2222-4222-8222-222222222222'), 'ok',
  '46 a different tenant can be suspended independently');
select is((select count(*) from public.organisations
            where id = '11111111-1111-4111-8111-111111111111' and status = 'active')::text, '1',
  '47 and that changed nothing about company1, which is back to active');

-- ---------------------------------------------------------------- 48-53 the grant wall and the signatures
select is(has_function_privilege('authenticated',
  'toi_control.provision_tenant_v1(text, text, text, text, text, text, text)', 'execute'), false,
  '48 no signed-in user may provision a tenant (catalog)');
select is(has_function_privilege('service_role',
  'toi_control.set_lifecycle_switch_v1(text, uuid, text, text, text, text)', 'execute'), false,
  '49 not even service_role may flip a switch');
select is_empty(
  $$ select n.nspname || '.' || p.proname
       from pg_proc p
       join pg_namespace n on n.oid = p.pronamespace
       cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where n.nspname in ('public', 'toi_identity', 'intake', 'toi_control')
        and a.grantee = 'toi_control_plane'::regrole
        and a.privilege_type = 'EXECUTE'
        and p.proname not in ('set_lifecycle_switch_v1', 'lifecycle_switch_state_v1',
                              'lifecycle_switch_history_v1', 'suspend_tenant_v1',
                              'resume_tenant_v1', 'provision_tenant_v1',
                              'entitle_tenant_service_v1',
                              'activate_tenant_v1',
                              'set_tenant_brand_v1') $$,
  '50 toi_control_plane is granted execute on the allowed control-plane functions and nothing else (016 idiom; ADR-0012 / #193 E3)');
select ok(
  (select count(*) = 0
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'toi_control'
      and p.proname in ('set_lifecycle_switch_v1', 'suspend_tenant_v1', 'resume_tenant_v1',
                        'provision_tenant_v1')
      and pg_get_function_arguments(p.oid) ~* '(^|, )p_(actor|user_id|member_id|on_behalf_of)( |,)'),
  '51 there is no actor, user or membership parameter to forge in any lifecycle signature');
select ok(
  (select count(*) = 6
     from pg_proc p
     join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'toi_control'
      and p.proname in ('set_lifecycle_switch_v1', 'lifecycle_switch_state_v1',
                        'lifecycle_switch_history_v1', 'suspend_tenant_v1',
                        'resume_tenant_v1', 'provision_tenant_v1')),
  '52 exactly six control-plane lifecycle functions exist in toi_control');
select ok(
  has_schema_privilege('toi_control_plane', 'toi_control', 'USAGE'),
  '53 toi_control_plane has USAGE on toi_control');
select is_empty(
  $$ select a.privilege_type
       from pg_namespace n
       cross join lateral aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
      where n.nspname = 'public'
        and a.grantee = 'toi_control_plane'::regrole $$,
  '53b toi_control_plane holds no direct privilege on schema public (B1: no grant usage on public)');

-- ---------------------------------------------------------------- 54-67 provisioning (F05) + B2 read-back
select is((select status from t_prov_read), 'provisioning',
  '54 B2: provision_tenant_v1 returns status under set local role toi_control_plane');
select is((select host from t_prov_read), 'ctl-readback.terraoi.app',
  '55 B2: and returns the requested host without a table SELECT');
select is((select roles::text from t_prov_read), '2',
  '56 B2: roles count in the read-back');
select is((select permissions::text from t_prov_read), '6',
  '57 B2: permissions count in the read-back');
select is((select members::text from t_prov_read), '0',
  '58 B2: members count is zero (F05)');
select is(pg_temp.try_provision('acme-surveys', 'acme-surveys.terraoi.app', 'Acme Surveys', 'en', 'UTC'),
  'ok', '59 provisioning a new slug is accepted');
select is((select count(*) from public.organisations where slug = 'acme-surveys')::text, '1',
  '60 one organisation row');
select is(status, 'provisioning',
  '61 and it starts in provisioning')
  from public.organisations where slug = 'acme-surveys';
select is((select count(*) from public.tenant_domains d
             join public.organisations o on o.id = d.organisation_id
            where o.slug = 'acme-surveys' and d.host = 'acme-surveys.terraoi.app'
              and d.kind = 'tenant' and d.status = 'active')::text, '1',
  '62 the exact host is registered');
select is((select count(*) from public.organisation_roles r
             join public.organisations o on o.id = r.organisation_id
            where o.slug = 'acme-surveys')::text, '2',
  '63 the default roles are member and admin');
select is((select count(*) from public.role_permissions rp
             join public.organisation_roles r on r.id = rp.role_id
             join public.organisations o on o.id = r.organisation_id
            where o.slug = 'acme-surveys')::text, '6',
  '64 and their permission areas are the seed vocabulary');
select is((select count(*) from public.organisation_memberships m
             join public.organisations o on o.id = m.organisation_id
            where o.slug = 'acme-surveys')::text, '0',
  '65 F05: provisioning creates no membership row');
select is(pg_temp.try_provision('admin', 'admin.terraoi.app', 'Not A Tenant', 'en', 'UTC'),
  '22023', '66 a reserved slug is refused: admin');
select is(pg_temp.try_provision('www', 'www.terraoi.app', 'Not A Tenant', 'en', 'UTC'),
  '22023', '67 www is refused too');

-- ---------------------------------------------------------------- 68-76 more provisioning refusals / resume
select is(pg_temp.try_provision('terraoi', 'terraoi.app', 'Not A Tenant', 'en', 'UTC'),
  '22023', '68 the zone label itself is refused as a slug');
select is(pg_temp.try_provision('Acme Surveys', 'acme-surveys.terraoi.app', 'Bad Slug', 'en', 'UTC'),
  '22023', '69 a slug the merged CHECK rejects is refused');
select is(pg_temp.try_provision('acme-surveys', 'acme.surveys.terraoi.app', 'Acme Surveys', 'en', 'UTC'),
  '22023', '70 a host with two subdomain levels is refused');
-- 71-71h: #67 follow-up (20261204100000_provision_locale_timezone.sql). provision_tenant_v1 checks the
-- widened organisations.locale / timezone CHECKs (20261203210000) exactly, so a legal value is
-- provisioned and an illegal one is refused as 22023 by the RPC, never as a raw 23514 from the table.
-- Each case uses its own fresh slug, so a resume of acme-surveys cannot pass it vacuously.
select is(pg_temp.try_provision('uk-surveys', 'uk-surveys.terraoi.app', 'UK Surveys', 'en-GB', 'Europe/London'),
  'ok', '71 #67: en-GB can be provisioned (Company1 is a UK tenant)');
select is((select locale || ' ' || timezone from public.organisations where slug = 'uk-surveys'),
  'en-GB Europe/London', '71b and the tenant row stores en-GB and Europe/London as given');
select is(pg_temp.try_provision('ar-surveys', 'ar-surveys.terraoi.app', 'AR Surveys', 'es-419',
                                'America/Argentina/Buenos_Aires'),
  'ok', '71c a three-level IANA zone can be provisioned');
select is((select timezone from public.organisations where slug = 'ar-surveys'),
  'America/Argentina/Buenos_Aires', '71d and the tenant row stores it');
select is(pg_temp.try_provision('gbr-surveys', 'gbr-surveys.terraoi.app', 'GBR Surveys', 'en-Gbr', 'UTC'),
  '22023', '71e en-Gbr is refused by the RPC (22023), not by the table CHECK (23514)');
select is(pg_temp.try_provision('dot-surveys', 'dot-surveys.terraoi.app', 'Dot Surveys', 'en', 'Europe/Lon.don'),
  '22023', '71f a dotted timezone segment is refused by the RPC (22023), not by the table CHECK (23514)');
select is(pg_temp.try_provision('long-surveys', 'long-surveys.terraoi.app', 'Long Surveys', 'en',
                                'Etc/' || repeat('a', 61)),
  '22023', '71g a 65-character timezone is refused by the RPC (22023), not by the table CHECK (23514)');
select is((select count(*) from public.organisations
            where slug in ('gbr-surveys', 'dot-surveys', 'long-surveys'))::text, '0',
  '71h and none of those refusals left an organisation row behind');
select is((select count(*) from public.organisations where slug = 'acme-surveys')::text, '1',
  '72 refusals left the tenant provisioned at 59 as the only acme row');
select is(pg_temp.try_provision('acme-surveys', 'acme-surveys.terraoi.app', 'Acme Surveys Renamed', 'en', 'UTC'),
  'ok', '73 the same call again is accepted — resumable');
select is((select count(*) from public.organisations where slug = 'acme-surveys')::text, '1',
  '74 and it created no second organisation');
select is(display_name, 'Acme Surveys',
  '75 provisioning never rewrites an existing tenant identity field')
  from public.organisations where slug = 'acme-surveys';
select is((select count(*) from public.tenant_domains d
             join public.organisations o on o.id = d.organisation_id
            where o.slug = 'acme-surveys')::text, '1',
  '76 no duplicate domain row from a re-run');

-- A second provisioning call with a different host for the same slug is supported by design: the
-- organisation is found by slug, the new host is inserted for it (host unique, owner is this org),
-- and roles / permissions are on-conflict no-ops. Both hosts are kind 'tenant'.
select is(pg_temp.try_provision('acme-surveys', 'acme-surveys-alt.terraoi.app', 'Acme Surveys', 'en', 'UTC'),
  'ok', '76b a second call with a different host for the same slug is accepted');
select is((select count(*) from public.organisations where slug = 'acme-surveys')::text, '1',
  '76c and it still created no second organisation');
select is((select count(*) from public.tenant_domains d
             join public.organisations o on o.id = d.organisation_id
            where o.slug = 'acme-surveys'
              and d.host in ('acme-surveys.terraoi.app', 'acme-surveys-alt.terraoi.app'))::text, '2',
  '76d the new host is registered to that same organisation, next to the first');
select is((select count(*) from public.organisation_roles r
             join public.organisations o on o.id = r.organisation_id
            where o.slug = 'acme-surveys')::text, '2',
  '76e and the default roles were not duplicated');

-- ---------------------------------------------------------------- 77-88 entry points + grant wall
select is(pg_temp.try_provision('company2', 'acme-surveys.terraoi.app', 'Host Steal', 'en', 'UTC'),
  '23505', '77 a host another tenant already owns is refused');
select is((select count(*) from public.organisations where slug = 'company2')::text, '1',
  '78 and that refusal created nothing for company2 beyond the seeded row');
-- #193 E3: T-311's tables exist now, so 79 asserts on tenant_services / tenant_experts for both tenants
-- provisioned above (59 and B2), not on a table name. The leading 2 keeps it from passing on a missing slug.
select is((select count(*) from public.organisations where slug in ('acme-surveys', 'ctl-readback'))::text
          || ':' || (select count(*) from public.tenant_services ts
                       join public.organisations o on o.id = ts.organisation_id
                      where o.slug in ('acme-surveys', 'ctl-readback'))::text
          || ':' || (select count(*) from public.tenant_experts te
                       join public.organisations o on o.id = te.organisation_id
                      where o.slug in ('acme-surveys', 'ctl-readback'))::text,
  '2:0:0', '79 F05 / #193 E3: provisioning itself writes no tenant_services and no tenant_experts row');

-- ---------------------------------------------------------------- 79b-79i provisioning then entitlement (#193 E3)
-- The follow-up slice of the first positive box. scripts/provision-tenant.mjs provisions, then entitles
-- with the organisation id from the provisioning read-back, as toi_control_plane, through T-311's
-- definer and never by writing T-311's tables. The B2 tenant was provisioned under that role, so its
-- read-back row (t_prov_read) carries the id. Seeded definitions only (20261120218000 §7).
set local role toi_control_plane;
create temp table t_entitle_read as
  select * from toi_control.entitle_tenant_service_v1(
    (select organisation_id from t_prov_read), 'uav-compliance', 'uav-expert', '1.0.0', '{}'::uuid[],
    'pilot entitlement after provisioning', 'ops@terraoi.test');
insert into t_ctl values
  ('entitle_replay', pg_temp.try_entitle((select organisation_id from t_prov_read),
                                         'uav-compliance', 'uav-expert', '1.0.0', 'resumed provisioning run'));
create temp table t_entitle_svc as
  select * from toi_control.entitle_tenant_service_v1(
    (select organisation_id from t_prov_read), 'gpr', null, null, '{}'::uuid[],
    'service-only entitlement after provisioning', 'ops@terraoi.test');
reset role;

select is((select (r.organisation_id = p.organisation_id)::text || ':' || r.service_key || ':'
                  || r.service_enabled::text || ':' || r.expert_key || ':' || r.expert_version || ':'
                  || r.expert_enabled::text
             from t_entitle_read r cross join t_prov_read p),
  'true:uav-compliance:true:uav-expert:1.0.0:true',
  '79b a just-provisioned tenant is entitled under toi_control_plane, by the id its provisioning read-back returned');
select is((select result from t_ctl where case_name = 'entitle_replay')
          || ':' || (select count(*) from public.tenant_services
                      where organisation_id = (select organisation_id from t_prov_read)
                        and service_key = 'uav-compliance')::text
          || ':' || (select count(*) from public.tenant_experts
                      where organisation_id = (select organisation_id from t_prov_read)
                        and expert_key = 'uav-expert')::text,
  'ok:1:1', '79c a resumed run repeats the entitlement and writes no duplicate service or expert row');
select is((select r.service_key || ':' || r.service_enabled::text || ':'
                  || coalesce(r.expert_key, '<none>') || ':' || r.expert_enabled::text
             from t_entitle_svc r),
  'gpr:true:<none>:false', '79d a service with no expert pin is entitled by a service-only call');
select is((select count(*) from public.tenant_services
            where organisation_id = (select organisation_id from t_prov_read) and enabled)::text
          || ':' || (select count(*) from public.tenant_experts
                      where organisation_id = (select organisation_id from t_prov_read) and enabled)::text,
  '2:1', '79e and it added a service row only: two services, one pinned expert');
select is(status, 'provisioning',
  '79f entitling does not activate the tenant; it stays provisioning')
  from public.organisations where id = (select organisation_id from t_prov_read);
select is((select count(*) from public.organisation_memberships
            where organisation_id = (select organisation_id from t_prov_read))::text, '0',
  '79g F05: provisioning plus entitlement still creates no membership, so no platform admin gets tenant access');
select is((select count(*) from toi_control.tenant_entitlement_events
            where organisation_id = (select organisation_id from t_prov_read))::text
          || ':' || (select count(*) from toi_control.tenant_entitlement_events
                      where organisation_id = (select organisation_id from t_prov_read)
                        and actor_role = 'postgres' and requested_by = 'ops@terraoi.test'
                        and btrim(reason) <> '')::text,
  '3:3', '79h every entitlement call, the replay included, records actor and reason (ADR-0012 §5)');
select is((select count(*) from public.tenant_services ts
             join public.organisations o on o.id = ts.organisation_id
            where o.slug = 'acme-surveys')::text, '0',
  '79i entitling one tenant entitled nothing for the other tenant provisioned in this run');

select is(pg_temp.try_resume('22222222-2222-4222-8222-222222222222'), 'ok',
  '80 company2 is resumed first (test 46 suspended it)');

set local role anon;
create temp table t_anon_hosts (case_name text primary key, row_count integer not null);
insert into t_anon_hosts values
  ('company2_before', (select count(*) from public.resolve_tenant_host('company2.terraoi.app')));
reset role;

select is(pg_temp.try_suspend('11111111-1111-4111-8111-111111111111'), 'ok',
  '81 the suspend a drill would run');

set local role anon;
insert into t_anon_hosts values
  ('company1_tenant', (select count(*) from public.resolve_tenant_host('company1.terraoi.app'))),
  ('company1_staging', (select count(*) from public.resolve_tenant_host('company1-staging.terraoi.app'))),
  ('company2_after', (select count(*) from public.resolve_tenant_host('company2.terraoi.app')));
reset role;

select is((select row_count::text from t_anon_hosts where case_name = 'company2_before'), '1',
  '82 baseline: company2 resolves before the suspend under test');
select is((select row_count::text from t_anon_hosts where case_name = 'company1_tenant'), '0',
  '83 the suspended tenant resolves to nothing (resolve_tenant_host)');
select is((select row_count::text from t_anon_hosts where case_name = 'company1_staging'), '0',
  '84 and its staging origin stops with it');
select is((select row_count::text from t_anon_hosts where case_name = 'company2_after'), '1',
  '85 the tenant nobody switched off still resolves');

select is(pg_temp.try_host('company1.terraoi.app'), 'ok',
  '86 the refusal is a missing row and not a raised exception');

select is(pg_temp.try_resume('11111111-1111-4111-8111-111111111111'), 'ok',
  '87 the same call that stopped it starts it again');

set local role anon;
insert into t_anon_hosts values
  ('company1_resumed', (select count(*) from public.resolve_tenant_host('company1.terraoi.app')));
reset role;
select is((select row_count::text from t_anon_hosts where case_name = 'company1_resumed'), '1',
  '88 the host resolves again after resume');

set local role authenticated;
insert into t_user values
  ('table_switches_as_user', pg_temp.try_table('lifecycle_switches')),
  ('table_flips_as_user', pg_temp.try_table('lifecycle_switch_flips'));
reset role;
select is((select result from t_user where case_name = 'table_switches_as_user'), '42501',
  '89 a signed-in user cannot select toi_control.lifecycle_switches');
select is((select result from t_user where case_name = 'table_flips_as_user'), '42501',
  '90 nor toi_control.lifecycle_switch_flips');

-- ---------------------------------------------------------------- 91-93 a suspended membership flips nothing
-- Seed user ...a3 holds a `suspended` membership in company1. The write path is gated by the
-- EXECUTE grant to toi_control_plane (42501), whatever membership the caller has.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_user values
  ('switch_as_suspended_member', pg_temp.try_switch('provider', null, 'openrouter', 'off',
                                                    'suspended member tries a flip', 'ops@terraoi.test')),
  ('suspend_as_suspended_member', pg_temp.try_suspend('11111111-1111-4111-8111-111111111111'));
reset role;
select is((select result from t_user where case_name = 'switch_as_suspended_member'), '42501',
  '91 a user whose membership is suspended cannot flip a switch');
select is((select result from t_user where case_name = 'suspend_as_suspended_member'), '42501',
  '92 nor suspend a tenant');
select is(toi_control.lifecycle_switch_state_v1('provider', null, 'openrouter'), 'on',
  '93 and the refused flip left the switch where it was');

-- ---------------------------------------------------------------- 94-101 tenant off: rows intact (§17.1)
create temp table t_rows (phase text primary key, memberships bigint not null, sources bigint not null);
insert into t_rows
  select 'before',
         (select count(*) from public.organisation_memberships
           where organisation_id = '11111111-1111-4111-8111-111111111111'),
         (select count(*) from public.knowledge_sources
           where organisation_id = '11111111-1111-4111-8111-111111111111');
select is(pg_temp.try_suspend('11111111-1111-4111-8111-111111111111'), 'ok',
  '94 the tenant switch goes off for company1');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_user values ('scope_while_off', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
-- Box 4: the same admin tries an upload, a download and a run while the tenant is off.
insert into t_user values
  ('upload_while_off', pg_temp.try_upload('11111111-1111-4111-8111-111111111111', 't304-suspended-upload')),
  ('download_while_off', pg_temp.try_authorize('11111111-1111-4111-8111-111111111111',
                                               '61000000-0000-4000-8000-000000000001', 'download')),
  ('run_while_off', pg_temp.try_start_run('11111111-1111-4111-8111-111111111111',
                                          '00000000-0000-4000-8000-00000000e304'));
reset role;
set local role anon;
insert into t_anon_hosts values
  ('company1_while_off', (select count(*) from public.resolve_tenant_host('company1.terraoi.app')));
reset role;
insert into t_rows
  select 'off',
         (select count(*) from public.organisation_memberships
           where organisation_id = '11111111-1111-4111-8111-111111111111'),
         (select count(*) from public.knowledge_sources
           where organisation_id = '11111111-1111-4111-8111-111111111111');
select is((select result from t_user where case_name = 'scope_while_off'), '28000',
  '95 while it is off, set_tenant_scope grants its admin nothing');
select is((select result from t_user where case_name = 'upload_while_off'), '28000',
  '95b and an upload is refused: begin_upload_session_v1 issues no session for a suspended tenant');
select is((select result from t_user where case_name = 'download_while_off'), '28000',
  '95c a download is refused: authorize_source_access_v1 raises rather than answering true for a readable source (101b)');
select is((select result from t_user where case_name = 'run_while_off'), '28000',
  '95d and a run is refused: chat_start_run_v1 starts nothing');
select is((select count(*) from public.knowledge_upload_sessions
            where organisation_id = '11111111-1111-4111-8111-111111111111'
              and idempotency_key = 't304-suspended-upload')::text
          || ':' || (select count(*) from public.agent_runs
                      where id = '00000000-0000-4000-8000-00000000e304')::text,
  '0:0', '95e (as the owner) those refusals wrote no upload session and no run row');
select is((select row_count::text from t_anon_hosts where case_name = 'company1_while_off'), '0',
  '96 and resolve_tenant_host returns nothing');
select ok(
  (select b.memberships > 0 and b.memberships = o.memberships
     from t_rows b join t_rows o on o.phase = 'off' where b.phase = 'before'),
  '97 the tenant''s membership rows are all still there (the record system is never disabled)');
select ok(
  (select b.sources > 0 and b.sources = o.sources
     from t_rows b join t_rows o on o.phase = 'off' where b.phase = 'before'),
  '98 and so are its knowledge sources');
select is(pg_temp.try_resume('11111111-1111-4111-8111-111111111111'), 'ok',
  '99 turning the tenant switch back on is accepted');
set local role anon;
insert into t_anon_hosts values
  ('company1_restored', (select count(*) from public.resolve_tenant_host('company1.terraoi.app')));
reset role;
select is((select row_count::text from t_anon_hosts where case_name = 'company1_restored'), '1',
  '100 resolution is restored');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_user values ('scope_restored', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_user values
  ('download_restored', pg_temp.try_authorize('11111111-1111-4111-8111-111111111111',
                                              '61000000-0000-4000-8000-000000000001', 'download'));
reset role;
select is((select result from t_user where case_name = 'scope_restored'), 'ok',
  '101 and set_tenant_scope grants its admin the tenant again');
select is((select result from t_user where case_name = 'download_restored'), 'true',
  '101b positive control: the same download that was refused while off is authorized again');

select * from finish();
rollback;
