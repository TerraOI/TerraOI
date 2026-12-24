-- T-304 — `toi_control.activate_tenant_v1` (#460, ADR-0025). pgTAP slot `132`.
-- Migration: supabase/migrations/20261224050000_activate_tenant.sql. Written first.
--
-- The owner decision on #460: one control-plane function, run by the owner, activates a provisioned
-- tenant and writes a pending admin invitation for a named address in one transaction. The person
-- becomes a member only by redeeming it. The platform admin gets no access to the tenant (F05).
-- `resume_tenant_v1` keeps refusing a tenant in provisioning.
--
-- The invitation's one-time token (#558, #624) is 133's subject. Here every activation and every
-- redemption uses the same fixture token.
--
-- The locks need two sessions: 134_activate_tenant_locks.
--
-- Fixtures are synthetic. Transaction-local; ends with `rollback;`.
begin;
create extension if not exists pgtap with schema extensions;

select plan(56);

-- ---------------------------------------------------------------- helpers (pg_temp, security invoker)
-- Dynamic SQL, so the EXECUTE privilege is checked against the current role on every call.
create function pg_temp.try_activate(p_slug text, p_admin_email text,
                                     p_reason text default 'owner activates the provisioned tenant',
                                     p_requested_by text default 'ops@terraoi.test')
returns text language plpgsql security invoker set search_path = pg_temp as $fn$
declare
  v_outcome text;
begin
  begin
    execute 'select outcome from toi_control.activate_tenant_v1($1, $2, $3, $4, $5)'
      into v_outcome using p_slug, p_admin_email, p_reason, p_requested_by,
                           encode(sha256(convert_to('fixture-token', 'UTF8')), 'hex');
    return coalesce(v_outcome, '<no row>');
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_resume(p_organisation_id uuid)
returns text language plpgsql security invoker set search_path = pg_temp as $fn$
begin
  begin
    execute 'select toi_control.resume_tenant_v1($1, $2, $3)'
      using p_organisation_id, 'resume attempt from provisioning', 'ops@terraoi.test';
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_redeem(p_organisation_id uuid)
returns text language plpgsql security invoker set search_path = pg_temp as $fn$
declare
  r text;
begin
  begin
    execute 'select public.redeem_invitation_v1($1, $2)' into r using p_organisation_id, 'fixture-token'::text;
    return r;
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.try_scope(p_organisation_id uuid)
returns text language plpgsql security invoker set search_path = pg_temp as $fn$
begin
  begin
    execute 'select public.set_tenant_scope($1)' using p_organisation_id;
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- Security definer: the roles under test may not read organisations, and this only names the tenant.
create function pg_temp.org_of(p_slug text)
returns uuid language sql security definer set search_path = pg_temp as $fn$
  select o.id from public.organisations o where o.slug = p_slug;
$fn$;

create function pg_temp.state_of(p_slug text)
returns text language sql security invoker set search_path = pg_temp as $fn$
  select o.status || ':'
      || (select count(*) from public.tenant_invitations i where i.organisation_id = o.id)::text || ':'
      || (select count(*) from public.organisation_memberships m where m.organisation_id = o.id)::text || ':'
      || (select count(*) from toi_control.lifecycle_switch_flips f
           where f.scope_kind = 'tenant' and f.organisation_id = o.id)::text
    from public.organisations o
   where o.slug = p_slug;
$fn$;

grant toi_control_plane to postgres;
grant usage on schema extensions to toi_control_plane;

-- Fresh provisioned tenants, through the control-plane provisioning function.
set local role toi_control_plane;
create temp table t_prov as
  select p.* from toi_control.provision_tenant_v1(
    'act-one', 'act-one.terraoi.app', 'Activation One', 'en', 'UTC',
    'activation fixture', 'ops@terraoi.test') p;
insert into t_prov
  select p.* from toi_control.provision_tenant_v1(
    'act-two', 'act-two.terraoi.app', 'Activation Two', 'en', 'UTC',
    'activation fixture', 'ops@terraoi.test') p;
insert into t_prov
  select p.* from toi_control.provision_tenant_v1(
    'act-three', 'act-three.terraoi.app', 'Activation Three', 'en', 'UTC',
    'activation fixture', 'ops@terraoi.test') p;
insert into t_prov
  select p.* from toi_control.provision_tenant_v1(
    'act-four', 'act-four.terraoi.app', 'Activation Four', 'en', 'UTC',
    'activation fixture', 'ops@terraoi.test') p;
insert into t_prov
  select p.* from toi_control.provision_tenant_v1(
    'act-five', 'act-five.terraoi.app', 'Activation Five', 'en', 'UTC',
    'activation fixture', 'ops@terraoi.test') p;
insert into t_prov
  select p.* from toi_control.provision_tenant_v1(
    'act-six', 'act-six.terraoi.app', 'Activation Six', 'en', 'UTC',
    'activation fixture', 'ops@terraoi.test') p;
reset role;

-- Synthetic identities: the named first admin, a platform admin who provisioned, and an outsider.
insert into auth.users (
  id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
  created_at, updated_at, raw_app_meta_data, raw_user_meta_data
) values
  ('00000000-0000-4000-8000-0000000132a1', '00000000-0000-4000-8000-000000000000',
   'authenticated', 'authenticated', 'first-admin@act-one.test',
   extensions.crypt('local-seed-only', extensions.gen_salt('bf', 8)), now(), now(), now(),
   '{"provider":"email","providers":["email"]}'::jsonb, '{"name":"Synthetic First Admin"}'::jsonb),
  ('00000000-0000-4000-8000-0000000132a2', '00000000-0000-4000-8000-000000000000',
   'authenticated', 'authenticated', 'platform-admin@terraoi.test',
   extensions.crypt('local-seed-only', extensions.gen_salt('bf', 8)), now(), now(), now(),
   '{"provider":"email","providers":["email"]}'::jsonb, '{"name":"Synthetic Platform Admin"}'::jsonb),
  ('00000000-0000-4000-8000-0000000132a3', '00000000-0000-4000-8000-000000000000',
   'authenticated', 'authenticated', 'outsider@act-one.test',
   extensions.crypt('local-seed-only', extensions.gen_salt('bf', 8)), now(), now(), now(),
   '{"provider":"email","providers":["email"]}'::jsonb, '{"name":"Synthetic Outsider"}'::jsonb);
insert into public.profiles (id, email, display_name, is_platform_admin) values
  ('00000000-0000-4000-8000-0000000132a2', 'platform-admin@terraoi.test', 'Synthetic Platform Admin', true);

create temp table t_out (case_name text primary key, result text);
grant select, insert on t_out to anon, authenticated, toi_control_plane;

-- ---------------------------------------------------------------- 1-6 shape and grants
select has_function('toi_control', 'activate_tenant_v1',
  array['text', 'text', 'text', 'text', 'text'],
  '1 toi_control.activate_tenant_v1(text, text, text, text, text) exists (ADR-0025)');
select is(pg_get_function_arguments('toi_control.activate_tenant_v1(text, text, text, text, text)'::regprocedure),
  'p_slug text, p_admin_email text, p_reason text, p_requested_by text, p_token_hash text',
  '2 its parameters are the slug, the named admin address, the reason, the requested-by and the hash of the one-time token: no actor or user id, and never the token');
select ok((select p.prosecdef and exists (select 1 from unnest(p.proconfig) cfg where cfg like 'search_path=%')
             from pg_proc p
            where p.oid = 'toi_control.activate_tenant_v1(text, text, text, text, text)'::regprocedure),
  '3 activate_tenant_v1 is SECURITY DEFINER with a pinned search_path');
select ok(has_function_privilege('toi_control_plane',
  'toi_control.activate_tenant_v1(text, text, text, text, text)', 'execute'),
  '4 toi_control_plane may execute activate_tenant_v1');
select is_empty(
  $$ select r.rolname::text
       from pg_roles r
      where r.rolname in ('anon', 'authenticated', 'service_role')
        and has_function_privilege(r.oid, 'toi_control.activate_tenant_v1(text, text, text, text, text)', 'execute') $$,
  '5 no request role and not service_role may execute activate_tenant_v1');
select is_empty(
  $$ select coalesce(a.grantee::regrole::text, 'PUBLIC')
       from pg_proc p
       cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where p.oid = 'toi_control.activate_tenant_v1(text, text, text, text, text)'::regprocedure
        and a.privilege_type = 'EXECUTE'
        and a.grantee <> p.proowner
        and a.grantee <> 'toi_control_plane'::regrole $$,
  '6 nobody but the owner and toi_control_plane holds EXECUTE on activate_tenant_v1');

-- ---------------------------------------------------------------- 7-10 the invitation inviter column
select col_is_null('public', 'tenant_invitations', 'invited_by',
  '7 tenant_invitations.invited_by may be null: a control-plane invitation names no tenant profile as its inviter');
select ok(exists (select 1 from pg_constraint
                   where conrelid = 'public.tenant_invitations'::regclass
                     and conname = 'tenant_invitations_invited_by_fkey'
                     and contype = 'f'),
  '8 a non-null invited_by still references profiles');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('activate_as_tenant_admin',
  pg_temp.try_activate('act-one', 'first-admin@act-one.test'));
reset role;
set local role anon;
insert into t_out values ('activate_as_anon',
  pg_temp.try_activate('act-one', 'first-admin@act-one.test'));
reset role;
select is((select result from t_out where case_name = 'activate_as_tenant_admin'), '42501',
  '9 a signed-in tenant admin cannot activate a tenant');
select is((select result from t_out where case_name = 'activate_as_anon')
          || ':' || pg_temp.state_of('act-one'),
  '42501:provisioning:0:0:0',
  '10 nor can anon, and the tenant stays provisioning with no invitation, no membership and no flip');

-- ---------------------------------------------------------------- 11-16 input refusals
set local role toi_control_plane;
insert into t_out values
  ('bad_slug', pg_temp.try_activate('Act One', 'first-admin@act-one.test')),
  ('unknown_slug', pg_temp.try_activate('act-nobody', 'first-admin@act-one.test')),
  ('bad_email', pg_temp.try_activate('act-one', 'not an address')),
  ('null_email', pg_temp.try_activate('act-one', null)),
  ('empty_reason', pg_temp.try_activate('act-one', 'first-admin@act-one.test', '  ', 'ops@terraoi.test')),
  ('empty_requested_by', pg_temp.try_activate('act-one', 'first-admin@act-one.test', 'owner activates', ''));
reset role;
select is((select string_agg(result, ',' order by case_name) from t_out
            where case_name in ('bad_slug', 'unknown_slug', 'bad_email', 'null_email',
                                'empty_reason', 'empty_requested_by')),
  '22023,22023,22023,22023,22023,23503',
  '11 a malformed slug, a malformed or missing address, an empty reason and an empty requested-by are refused (22023); an unknown slug is 23503');
select is(pg_temp.state_of('act-one'), 'provisioning:0:0:0',
  '12 and those refusals wrote nothing');

-- ---------------------------------------------------------------- 13-14 resume still refuses provisioning
set local role toi_control_plane;
insert into t_out values ('resume_provisioning', pg_temp.try_resume(pg_temp.org_of('act-one')));
reset role;
select is((select result from t_out where case_name = 'resume_provisioning'), '22023',
  '13 resume_tenant_v1 still refuses a tenant in provisioning');
select is(pg_temp.state_of('act-one'), 'provisioning:0:0:0',
  '14 and that refusal leaves it provisioning');

-- ---------------------------------------------------------------- 15-22 activation
set local role toi_control_plane;
create temp table t_act as
  select a.* from toi_control.activate_tenant_v1(
    'act-one', '  First-Admin@Act-One.test ', 'owner activates the provisioned tenant', 'ops@terraoi.test',
    encode(sha256(convert_to('fixture-token', 'UTF8')), 'hex')) a;
reset role;

select is((select outcome || ':' || status from t_act), 'activated:active',
  '15 the control-plane login activates a provisioned tenant');
select is((select status from public.organisations where slug = 'act-one'), 'active',
  '16 organisations.status is active');
select is((select count(*)::text || ':' || min(i.status) || ':' || min(i.email)
             from public.tenant_invitations i where i.organisation_id = pg_temp.org_of('act-one')),
  '1:pending:first-admin@act-one.test',
  '17 one pending invitation is written for the named address, normalized');
select is((select r.key from public.tenant_invitations i
             join public.organisation_roles r on r.id = i.role_id and r.organisation_id = i.organisation_id
            where i.organisation_id = pg_temp.org_of('act-one')),
  'admin', '18 the invitation carries the tenant admin role');
select ok((select i.invited_by is null from public.tenant_invitations i
            where i.organisation_id = pg_temp.org_of('act-one')),
  '19 the invitation has no inviting tenant profile: the control plane is not a tenant member (F05)');
select ok((select i.expires_at = now() + interval '7 days' from public.tenant_invitations i
            where i.organisation_id = pg_temp.org_of('act-one')),
  '20 the invitation expires after the same 7 days invite_member_v1 uses');
select is((select count(*)::text from public.organisation_memberships
            where organisation_id = pg_temp.org_of('act-one')), '0',
  '21 F05: activation writes no membership row');
select is((select a.organisation_id::text || ':' || a.invitation_id::text || ':' || a.admin_email || ':'
                  || a.invitation_status || ':' || a.members::text
             from t_act a),
  pg_temp.org_of('act-one')::text || ':'
    || (select i.id::text from public.tenant_invitations i where i.organisation_id = pg_temp.org_of('act-one'))
    || ':first-admin@act-one.test:pending:0',
  '22 the read-back names that tenant, that pending invitation and zero members');

-- ---------------------------------------------------------------- 23-25 audit and isolation
select is((select count(*)::text from toi_control.lifecycle_switch_flips f
            where f.scope_kind = 'tenant' and f.organisation_id = pg_temp.org_of('act-one')
              and f.state = 'on' and f.actor_role = 'postgres'
              and f.requested_by = 'ops@terraoi.test'
              and f.reason = 'owner activates the provisioned tenant'), '1',
  '23 the activation is recorded in the tenant lifecycle history with actor and reason');
select is(pg_temp.state_of('act-two'), 'provisioning:0:0:0',
  '24 another provisioned tenant is untouched');
select is((select count(*)::text from public.organisation_memberships
            where organisation_id = pg_temp.org_of('act-one')
              and user_id = '00000000-0000-4000-8000-0000000132a2'), '0',
  '25 F05: the platform admin who runs the control plane holds no membership in the activated tenant');

-- ---------------------------------------------------------------- 26-28 replay
set local role toi_control_plane;
insert into t_out values ('replay_same', pg_temp.try_activate('act-one', 'FIRST-ADMIN@act-one.test',
  'retried activation', 'ops@terraoi.test'));
reset role;
select is((select result from t_out where case_name = 'replay_same') || ':' || pg_temp.state_of('act-one'),
  'reissued:active:1:0:2',
  '26 (#558) a second run for the same address writes the same invitation again, with a new token, and records the flip');
select is((select count(*)::text from public.tenant_invitations i
            where i.organisation_id = pg_temp.org_of('act-one') and i.status = 'pending'), '1',
  '27 and the one pending invitation is still the only one');

-- ---------------------------------------------------------------- 28-31 the person becomes a member only by redeeming
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000132a2';
insert into t_out values
  ('platform_admin_scope', pg_temp.try_scope(pg_temp.org_of('act-one'))),
  ('platform_admin_redeem', pg_temp.try_redeem(pg_temp.org_of('act-one')));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000132a3';
insert into t_out values ('outsider_redeem', pg_temp.try_redeem(pg_temp.org_of('act-one')));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000132a1';
insert into t_out values ('invitee_scope_before', pg_temp.try_scope(pg_temp.org_of('act-one')));
reset role;
select is((select result from t_out where case_name = 'platform_admin_scope')
          || ':' || (select result from t_out where case_name = 'platform_admin_redeem'),
  '28000:not_found',
  '28 F05: the platform admin gets no tenant scope and cannot redeem the first-admin invitation');
select is((select result from t_out where case_name = 'outsider_redeem')
          || ':' || (select result from t_out where case_name = 'invitee_scope_before'),
  'not_found:28000',
  '29 another address cannot redeem it, and the invitee has no tenant scope before redeeming');
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000132a1';
insert into t_out values ('invitee_redeem', pg_temp.try_redeem(pg_temp.org_of('act-one')));
insert into t_out values ('invitee_scope_after', pg_temp.try_scope(pg_temp.org_of('act-one')));
reset role;
select is((select result from t_out where case_name = 'invitee_redeem')
          || ':' || (select result from t_out where case_name = 'invitee_scope_after'),
  'redeemed:ok',
  '30 the invited person redeems the invitation through redeem_invitation_v1 and then has tenant scope');
select is((select m.status || ':' || r.key
             from public.organisation_memberships m
             join public.membership_roles mr on mr.membership_id = m.id and mr.organisation_id = m.organisation_id
             join public.organisation_roles r on r.id = mr.role_id and r.organisation_id = m.organisation_id
            where m.organisation_id = pg_temp.org_of('act-one')
              and m.user_id = '00000000-0000-4000-8000-0000000132a1'),
  'active:admin',
  '31 redeeming makes that person an active tenant admin');
select is((select i.status from public.tenant_invitations i where i.organisation_id = pg_temp.org_of('act-one')),
  'accepted', '32 and the invitation is accepted');

-- ---------------------------------------------------------------- 33-35 after redemption the control plane is done
set local role toi_control_plane;
insert into t_out values
  ('after_redeem_same', pg_temp.try_activate('act-one', 'first-admin@act-one.test')),
  ('after_redeem_other', pg_temp.try_activate('act-one', 'outsider@act-one.test'));
reset role;
select is((select result from t_out where case_name = 'after_redeem_same')
          || ':' || (select result from t_out where case_name = 'after_redeem_other'),
  '22023:22023',
  '33 once a member exists, activation refuses to invite anyone else');
select is(pg_temp.state_of('act-one'), 'active:1:1:2',
  '34 and that refusal changed nothing');
select is((select count(*)::text from public.organisation_memberships
            where organisation_id = pg_temp.org_of('act-one')
              and user_id = '00000000-0000-4000-8000-0000000132a2'), '0',
  '35 F05: the platform admin still holds no membership');

-- ---------------------------------------------------------------- 36-39 other statuses
-- act-two is suspended from provisioning; act-three is archived; company1 is a seeded active tenant.
update public.organisations set status = 'suspended' where slug = 'act-two';
update public.organisations set status = 'archived' where slug = 'act-three';
set local role toi_control_plane;
insert into t_out values
  ('suspended', pg_temp.try_activate('act-two', 'first-admin@act-two.test')),
  ('archived', pg_temp.try_activate('act-three', 'first-admin@act-three.test')),
  ('seeded_active', pg_temp.try_activate('company1', 'first-admin@company1.test'));
reset role;
select is((select result from t_out where case_name = 'suspended'), '22023',
  '36 a suspended tenant is not activated here: resume_tenant_v1 is the way back from suspended');
select is((select result from t_out where case_name = 'archived')
          || ':' || pg_temp.state_of('act-three'),
  '22023:archived:0:0:0',
  '37 an archived tenant is refused and stays archived');
select is((select result from t_out where case_name = 'seeded_active'), '22023',
  '38 an active tenant that already has members is refused');
select is((select count(*)::text from public.tenant_invitations
            where organisation_id = '11111111-1111-4111-8111-111111111111'
              and invited_by is null), '0',
  '39 and no control-plane invitation was written for it');

-- ---------------------------------------------------------------- 40-43 readiness checks
update public.tenant_domains set status = 'reserved'
 where organisation_id = pg_temp.org_of('act-four');
delete from public.role_permissions rp
 using public.organisation_roles r
 where rp.role_id = r.id and r.organisation_id = pg_temp.org_of('act-five')
   and r.key = 'admin' and rp.area = 'members.admin';
set local role toi_control_plane;
insert into t_out values
  ('no_domain', pg_temp.try_activate('act-four', 'first-admin@act-four.test')),
  ('no_admin_role', pg_temp.try_activate('act-five', 'first-admin@act-five.test'));
reset role;
select is((select result from t_out where case_name = 'no_domain') || ':' || pg_temp.state_of('act-four'),
  '22023:provisioning:0:0:0',
  '40 a tenant with no active domain is not activated');
select is((select result from t_out where case_name = 'no_admin_role') || ':' || pg_temp.state_of('act-five'),
  '22023:provisioning:0:0:0',
  '41 a tenant whose admin role cannot administer members is not activated');

-- A membership already present on a provisioning tenant.
insert into public.organisation_memberships (organisation_id, user_id, status, joined_at)
values (pg_temp.org_of('act-six'), '00000000-0000-4000-8000-0000000000a1', 'active', now());
set local role toi_control_plane;
insert into t_out values ('has_member', pg_temp.try_activate('act-six', 'first-admin@act-six.test'));
reset role;
select is((select result from t_out where case_name = 'has_member') || ':' || pg_temp.state_of('act-six'),
  '22023:provisioning:0:1:0',
  '42 a provisioning tenant that already has a membership is refused');

-- ---------------------------------------------------------------- 43-44 one transaction
create function pg_temp.fail_invitation() returns trigger language plpgsql as $fn$
begin
  raise exception 'synthetic invitation failure' using errcode = 'P0001';
end;
$fn$;
create trigger t132_fail_invitation before insert on public.tenant_invitations
  for each row execute function pg_temp.fail_invitation();
update public.tenant_domains set status = 'active' where organisation_id = pg_temp.org_of('act-four');
set local role toi_control_plane;
insert into t_out values ('atomic', pg_temp.try_activate('act-four', 'first-admin@act-four.test'));
reset role;
drop trigger t132_fail_invitation on public.tenant_invitations;
select is((select count(*)::text from public.tenant_domains d
            where d.organisation_id = pg_temp.org_of('act-four') and d.status = 'active'), '1',
  '43 (setup) act-four has an active domain again before the forced failure');
select is((select result from t_out where case_name = 'atomic') || ':' || pg_temp.state_of('act-four'),
  'P0001:provisioning:0:0:0',
  '44 one transaction: when the invitation cannot be written, the tenant stays provisioning and no flip remains');

-- ---------------------------------------------------------------- 45-48 reissue before anyone has redeemed
set local role toi_control_plane;
insert into t_out values ('act_four', pg_temp.try_activate('act-four', 'first-admin@act-four.test'));
reset role;
select is((select result from t_out where case_name = 'act_four'), 'activated',
  '45 (setup) act-four activates once its domain is active again');

update public.tenant_invitations set expires_at = now() - interval '1 day'
 where organisation_id = pg_temp.org_of('act-four');
set local role toi_control_plane;
insert into t_out values ('reissue_expired', pg_temp.try_activate('act-four', 'first-admin@act-four.test',
  'reissue the expired first-admin invitation', 'ops@terraoi.test'));
reset role;
select is((select result from t_out where case_name = 'reissue_expired')
          || ':' || (select count(*)::text from public.tenant_invitations i
                      where i.organisation_id = pg_temp.org_of('act-four')
                        and i.status = 'pending' and i.expires_at > now()
                        and i.email = 'first-admin@act-four.test'),
  'reissued:1',
  '46 while nobody has become a member, the owner can reissue an expired first-admin invitation');

set local role toi_control_plane;
insert into t_out values ('reissue_other', pg_temp.try_activate('act-four', 'corrected@act-four.test',
  'correct the first-admin address', 'ops@terraoi.test'));
reset role;
select is((select result from t_out where case_name = 'reissue_other')
          || ':' || (select string_agg(i.email || '=' || i.status, ',' order by i.email)
                       from public.tenant_invitations i
                      where i.organisation_id = pg_temp.org_of('act-four')),
  'reissued:corrected@act-four.test=pending,first-admin@act-four.test=revoked',
  '47 a corrected address replaces the unredeemed first-admin invitation; the earlier one is revoked');

select is((select count(*)::text from public.organisation_memberships
            where organisation_id = pg_temp.org_of('act-four')), '0',
  '48 reissuing still writes no membership');

-- ---------------------------------------------------------------- 49-51 Q1: an accepted invitation closes this path for good
-- The only admin's account is deleted, and the membership goes with it. The tenant had an admin once, so it is
-- not a new tenant (owner decision on #897, 2026-12-24).
delete from public.organisation_memberships
 where organisation_id = pg_temp.org_of('act-one');
select is(pg_temp.state_of('act-one'), 'active:1:0:2',
  '49 (setup) act-one has an accepted invitation and no member left');
set local role toi_control_plane;
insert into t_out values
  ('after_deletion_same', pg_temp.try_activate('act-one', 'first-admin@act-one.test')),
  ('after_deletion_other', pg_temp.try_activate('act-one', 'outsider@act-one.test'));
reset role;
select is((select result from t_out where case_name = 'after_deletion_same')
          || ':' || (select result from t_out where case_name = 'after_deletion_other'),
  '22023:22023',
  '50 a tenant whose only admin was deleted cannot be activated again for anyone');
select is(pg_temp.state_of('act-one'), 'active:1:0:2', '51 and that refusal wrote nothing');

-- ---------------------------------------------------------------- 52-55 Q2: the history names the outcome and the address
set local role toi_control_plane;
create temp table t_history as
  select h.* from toi_control.lifecycle_switch_history_v1('tenant', pg_temp.org_of('act-four'), null) h;
insert into t_out values ('suspend_four', (select 'ok' from toi_control.suspend_tenant_v1(
  pg_temp.org_of('act-four'), 'suspend after activation', 'ops@terraoi.test')));
insert into t_out values ('resume_four', pg_temp.try_resume(pg_temp.org_of('act-four')));
create temp table t_history_after as
  select h.* from toi_control.lifecycle_switch_history_v1('tenant', pg_temp.org_of('act-four'), null) h;
reset role;
select is((select string_agg(h.activation_outcome || '=' || h.invited_email, ',' order by h.flip_id) from t_history h),
  'activated=first-admin@act-four.test,reissued=first-admin@act-four.test,reissued=corrected@act-four.test',
  '52 the history the control plane reads names each outcome and the address that was invited');
select is((select string_agg(h.state || ':' || coalesce(h.activation_outcome, '-') || ':' || coalesce(h.invited_email, '-'),
                             ',' order by h.flip_id)
             from t_history_after h where h.flip_id > (select max(flip_id) from t_history)),
  'off:-:-,on:-:-',
  '53 a suspend and a resume carry neither, so a resume does not look like an activation');
select throws_ok(
  $$ insert into toi_control.lifecycle_switch_flips
       (scope_kind, organisation_id, state, reason, actor_role, requested_by, activation_outcome)
     values ('tenant', '11111111-1111-4111-8111-111111111111', 'on', 'half a record', 'postgres',
             'ops@terraoi.test', 'activated') $$,
  '23514', null,
  '54 an activation row must name both the outcome and the address');
select is_empty(
  $$ select coalesce(a.grantee::regrole::text, 'PUBLIC')
       from pg_proc p
       cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where p.oid = 'toi_control.lifecycle_switch_history_v1(text, uuid, text, integer)'::regprocedure
        and a.privilege_type = 'EXECUTE'
        and a.grantee <> p.proowner
        and a.grantee <> 'toi_control_plane'::regrole $$,
  '55 only the control plane may read that history');

select throws_ok(
  $$ insert into toi_control.lifecycle_switch_flips
       (scope_kind, organisation_id, state, reason, actor_role, requested_by, invited_email)
     values ('tenant', '11111111-1111-4111-8111-111111111111', 'on', 'half a record', 'postgres',
             'ops@terraoi.test', 'half@company1.test') $$,
  '23514', null,
  '56 nor can a row name an address without an outcome');

select * from finish();
rollback;
