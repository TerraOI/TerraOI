-- T-202 / T-201: the one-time token an invitation needs (#558, #624 option 2, ADR-0003 §3d). pgTAP slot `133`.
-- Migration: supabase/migrations/20261224060000_invitation_token.sql. Written first.
--
-- A confirmed address is no longer enough to claim an invitation: the caller must also present the token
-- from the invitation link. The database stores only its SHA-256. These tests take one invited person
-- through a missing, wrong, replaced, expired and spent token, and through the other tenant's.
--
-- Fixtures are synthetic. Transaction-local; ends with `rollback;`.
begin;
create extension if not exists pgtap with schema extensions;

select plan(29);

create function pg_temp.hash_of(p_token text) returns text
language sql immutable as $fn$
  select encode(sha256(convert_to(p_token, 'UTF8')), 'hex');
$fn$;

create function pg_temp.try_invite(p_organisation_id uuid, p_email text, p_role_id uuid, p_token_hash text)
returns text language plpgsql security invoker set search_path = pg_temp as $fn$
declare
  r text;
begin
  execute 'select public.invite_member_v1($1, $2, $3, $4)'
    into r using p_organisation_id, p_email, p_role_id, p_token_hash;
  return r;
exception when others then
  return sqlstate::text;
end;
$fn$;

create function pg_temp.try_redeem(p_organisation_id uuid, p_token text)
returns text language plpgsql security invoker set search_path = pg_temp as $fn$
declare
  r text;
begin
  execute 'select public.redeem_invitation_v1($1, $2)' into r using p_organisation_id, p_token;
  return r;
exception when others then
  return sqlstate::text;
end;
$fn$;

create function pg_temp.try_sql(p_sql text)
returns text language plpgsql security invoker set search_path = pg_temp as $fn$
begin
  execute p_sql;
  return 'ok';
exception when others then
  return sqlstate::text;
end;
$fn$;

create function pg_temp.try_activate(p_token_hash text)
returns text language plpgsql security invoker set search_path = pg_temp as $fn$
declare
  r text;
begin
  execute 'select outcome || '':'' || host from toi_control.activate_tenant_v1($1, $2, $3, $4, $5)'
    into r using 'tok-one', 'first-admin@tok-one.test', 'owner activates', 'ops@terraoi.test', p_token_hash;
  return r;
exception when others then
  return sqlstate::text;
end;
$fn$;

-- What the invited person holds: profiles / memberships / the invitation's status in company1.
create function pg_temp.footprint() returns text
language sql security invoker set search_path = pg_temp as $fn$
  select (select count(*) from public.profiles where id = '00000000-0000-4000-8000-0000000133a1')::text || '/'
      || (select count(*) from public.organisation_memberships
           where user_id = '00000000-0000-4000-8000-0000000133a1')::text || '/'
      || coalesce((select string_agg(status, ',') from public.tenant_invitations
           where email = 'token-hire@company1.test'
             and organisation_id = '11111111-1111-4111-8111-111111111111'), 'none');
$fn$;

insert into auth.users (
  id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
  created_at, updated_at, raw_app_meta_data, raw_user_meta_data
) values
  ('00000000-0000-4000-8000-0000000133a1', '00000000-0000-4000-8000-000000000000',
   'authenticated', 'authenticated', 'token-hire@company1.test',
   extensions.crypt('local-seed-only', extensions.gen_salt('bf', 8)), now(), now(), now(),
   '{"provider":"email","providers":["email"]}'::jsonb, '{"name":"Synthetic Token Invitee"}'::jsonb),
  ('00000000-0000-4000-8000-0000000133a2', '00000000-0000-4000-8000-000000000000',
   'authenticated', 'authenticated', 'token-other@company1.test',
   extensions.crypt('local-seed-only', extensions.gen_salt('bf', 8)), now(), now(), now(),
   '{"provider":"email","providers":["email"]}'::jsonb, '{"name":"Synthetic Other Person"}'::jsonb),
  ('00000000-0000-4000-8000-0000000133a3', '00000000-0000-4000-8000-000000000000',
   'authenticated', 'authenticated', 'first-admin@tok-one.test',
   extensions.crypt('local-seed-only', extensions.gen_salt('bf', 8)), now(), now(), now(),
   '{"provider":"email","providers":["email"]}'::jsonb, '{"name":"Synthetic First Admin"}'::jsonb);

create temp table t_out (case_name text primary key, result text);
grant select, insert on t_out to anon, authenticated;

-- ---------------------------------------------------------------- 1-7 shape, grants and what is readable
select is(pg_get_function_arguments('public.redeem_invitation_v1(uuid,text)'::regprocedure),
  'p_organisation_id uuid, p_token text DEFAULT NULL::text',
  '1 redeem_invitation_v1 takes the tenant and the token, and still no address and no user');
select ok(to_regprocedure('public.redeem_invitation_v1(uuid)') is null
          and to_regprocedure('public.invite_member_v1(uuid,text,uuid)') is null
          and to_regprocedure('toi_control.activate_tenant_v1(text,text,text,text)') is null,
  '2 the versions that needed no token are gone, not left beside the new ones');
select is_empty(
  $$ select f.oid::regprocedure::text || ' ' || r.rolname
       from (values ('public.redeem_invitation_v1(uuid,text)'::regprocedure),
                    ('public.invite_member_v1(uuid,text,uuid,text)'::regprocedure),
                    ('toi_control.activate_tenant_v1(text,text,text,text,text)'::regprocedure)) as f(oid)
      cross join pg_roles r
      where r.rolname in ('anon', 'service_role') and has_function_privilege(r.oid, f.oid, 'execute') $$,
  '3 neither anon nor service_role may execute any of the three');
select is(has_column_privilege('authenticated', 'public.tenant_invitations', 'token_hash', 'select'), false,
  '4 no signed-in caller may read token_hash, a tenant admin included');
select is((select string_agg(a.attname, ',' order by a.attname) from pg_attribute a
            where a.attrelid = 'public.tenant_invitations'::regclass and a.attnum > 0 and not a.attisdropped
              and has_column_privilege('authenticated', a.attrelid, a.attnum, 'select')),
  'created_at,email,expires_at,id,invited_by,organisation_id,role_id,status',
  '5 every other column reads as before');
select is(pg_temp.try_sql($$insert into public.tenant_invitations (organisation_id, email, role_id, expires_at, token_hash)
    values ('11111111-1111-4111-8111-111111111111', 'raw@company1.test', '31000000-0000-4000-8000-000000000001',
            now() + interval '7 days', 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')$$), '23514',
  '6 the column refuses a raw token: only a SHA-256 in hex fits');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values
  ('no_hash', pg_temp.try_invite('11111111-1111-4111-8111-111111111111', 'token-hire@company1.test',
     '31000000-0000-4000-8000-000000000001', null)),
  ('raw_hash', pg_temp.try_invite('11111111-1111-4111-8111-111111111111', 'token-hire@company1.test',
     '31000000-0000-4000-8000-000000000001', 'first-token'));
reset role;
select is((select string_agg(result, ',' order by case_name) from t_out where case_name in ('no_hash', 'raw_hash'))
          || ' ' || pg_temp.footprint(), '22023,22023 0/0/none',
  '7 an invitation without a token hash, or with something else in its place, is refused and writes nothing');

-- ---------------------------------------------------------------- 8-13 missing and wrong tokens get nothing
set local role authenticated;
insert into t_out values ('invite_1', pg_temp.try_invite('11111111-1111-4111-8111-111111111111',
  'token-hire@company1.test', '31000000-0000-4000-8000-000000000001', pg_temp.hash_of('first-token')));
reset role;
select is((select result from t_out where case_name = 'invite_1') || ' ' || pg_temp.footprint(), 'invited 0/0/pending',
  '8 the admin invites the person with the hash of a token');
select ok((select to_jsonb(i)::text not like '%first-token%' and i.token_hash = pg_temp.hash_of('first-token')
             from public.tenant_invitations i where i.email = 'token-hire@company1.test'),
  '9 the row holds the hash and nowhere the token');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000133a1';
insert into t_out values
  ('missing', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111', null)),
  ('empty', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111', '')),
  ('wrong', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111', 'another-token')),
  ('hash_as_token', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111', pg_temp.hash_of('first-token'))),
  ('other_tenant', pg_temp.try_redeem('22222222-2222-4222-8222-222222222222', 'first-token'));
select is((select result from t_out where case_name = 'missing'), 'not_found',
  '10 the confirmed owner of the address, without the token, gets nothing');
select is((select result from t_out where case_name = 'empty') || ' '
          || (select result from t_out where case_name = 'wrong'), 'not_found not_found',
  '11 nor with an empty or a wrong one');
select is((select result from t_out where case_name = 'hash_as_token'), 'not_found',
  '12 the stored hash is not itself a token, so reading the table would not be enough');
select is((select result from t_out where case_name = 'other_tenant'), 'not_found',
  '13 the token does nothing in another tenant');
reset role;
select is(pg_temp.footprint(), '0/0/pending', '14 and none of those attempts wrote a profile, a membership or a status');

-- A token that is right does not replace the address check.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000133a2';
insert into t_out values ('other_person', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111', 'first-token'));
reset role;
select is((select result from t_out where case_name = 'other_person') || ' ' || pg_temp.footprint(),
  'not_found 0/0/pending', '15 someone else who holds the link cannot use it: the address must match too');

-- An invitation in both tenants at once: each opens only with its own token.
insert into public.tenant_invitations (organisation_id, email, role_id, invited_by, expires_at, token_hash)
values ('22222222-2222-4222-8222-222222222222', 'token-hire@company1.test', '32000000-0000-4000-8000-000000000001',
        '00000000-0000-4000-8000-0000000000b1', now() + interval '7 days', pg_temp.hash_of('company2-token'));
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000133a1';
insert into t_out values
  ('c1_token_in_c2', pg_temp.try_redeem('22222222-2222-4222-8222-222222222222', 'first-token')),
  ('c2_token_in_c1', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111', 'company2-token'));
reset role;
select is((select result from t_out where case_name = 'c1_token_in_c2') || ' '
          || (select result from t_out where case_name = 'c2_token_in_c1') || ' ' || pg_temp.footprint(),
  'not_found not_found 0/0/pending',
  '16 invited by both tenants, the person cannot open either one with the other''s token');

-- ---------------------------------------------------------------- 17-22 replaced, expired, redeemed, spent
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('invite_2', pg_temp.try_invite('11111111-1111-4111-8111-111111111111',
  'token-hire@company1.test', '31000000-0000-4000-8000-000000000001', pg_temp.hash_of('second-token')));
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000133a1';
insert into t_out values ('old_token', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111', 'first-token'));
reset role;
select is((select result from t_out where case_name = 'invite_2') || ' '
          || (select result from t_out where case_name = 'old_token') || ' ' || pg_temp.footprint(),
  'invited not_found 0/0/pending',
  '17 inviting the address again cancels the earlier token');

update public.tenant_invitations set expires_at = now() - interval '1 minute'
 where email = 'token-hire@company1.test' and organisation_id = '11111111-1111-4111-8111-111111111111';
set local role authenticated;
insert into t_out values ('expired', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111', 'second-token'));
reset role;
select is((select result from t_out where case_name = 'expired') || ' ' || pg_temp.footprint(), 'not_found 0/0/pending',
  '18 the right token on an expired invitation gets nothing');

update public.tenant_invitations set expires_at = now() + interval '1 day', token_hash = null
 where email = 'token-hire@company1.test' and organisation_id = '11111111-1111-4111-8111-111111111111';
set local role authenticated;
insert into t_out values ('tokenless', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111', null)),
  ('tokenless_any', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111', 'second-token'));
reset role;
select is((select result from t_out where case_name = 'tokenless') || ' '
          || (select result from t_out where case_name = 'tokenless_any') || ' ' || pg_temp.footprint(),
  'not_found not_found 0/0/pending',
  '19 an invitation written before tokens existed cannot be claimed at all; the admin invites again');

update public.tenant_invitations set token_hash = pg_temp.hash_of('second-token')
 where email = 'token-hire@company1.test' and organisation_id = '11111111-1111-4111-8111-111111111111';
set local role authenticated;
insert into t_out values ('redeem', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111', 'second-token'));
insert into t_out values ('spent', pg_temp.try_redeem('11111111-1111-4111-8111-111111111111', 'second-token'));
reset role;
select is((select result from t_out where case_name = 'redeem'), 'redeemed',
  '20 the confirmed address with the current token joins');
select is(pg_temp.footprint(), '1/1/accepted', '21 …as one profile and one membership, and the invitation is accepted');
select is((select result from t_out where case_name = 'spent') || ' ' || pg_temp.footprint(), 'not_found 1/1/accepted',
  '22 the same token does nothing a second time');

-- ---------------------------------------------------------------- 23-29 the first admin's invitation
grant toi_control_plane to postgres;
grant usage on schema extensions to toi_control_plane;
grant select, insert on t_out to toi_control_plane;
set local role toi_control_plane;
create temp table t_prov as
  select p.* from toi_control.provision_tenant_v1(
    'tok-one', 'tok-one.terraoi.app', 'Token One', 'en', 'UTC', 'token fixture', 'ops@terraoi.test') p;
insert into t_out values
  ('act_null', pg_temp.try_activate(null)),
  ('act_raw', pg_temp.try_activate('admin-token-1'));
reset role;
select is((select result from t_out where case_name = 'act_null') || ' '
          || (select result from t_out where case_name = 'act_raw') || ' '
          || (select o.status || ':' || (select count(*) from public.tenant_invitations i where i.organisation_id = o.id)
                from public.organisations o where o.slug = 'tok-one'),
  '22023 22023 provisioning:0',
  '23 activation without a token hash is refused and leaves the tenant provisioning');

set local role toi_control_plane;
insert into t_out values ('act_1', pg_temp.try_activate(pg_temp.hash_of('admin-token-1')));
insert into t_out values ('act_2', pg_temp.try_activate(pg_temp.hash_of('admin-token-2')));
reset role;
select is((select result from t_out where case_name = 'act_1'), 'activated:tok-one.terraoi.app',
  '24 activation answers with the tenant''s own host, which is where the link must point');
select is((select result from t_out where case_name = 'act_2'), 'reissued:tok-one.terraoi.app',
  '25 a second run before anyone has joined writes the invitation again');
select is((select count(*)::text || ':' || min(i.token_hash) from public.tenant_invitations i
             join public.organisations o on o.id = i.organisation_id where o.slug = 'tok-one'),
  '1:' || pg_temp.hash_of('admin-token-2'),
  '26 …as the same one invitation, with the new token');

create temp table t_org as select id from public.organisations where slug = 'tok-one';
grant select on t_org to authenticated;
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000133a3';
insert into t_out values
  ('admin_missing', pg_temp.try_redeem((select id from t_org), null)),
  ('admin_old', pg_temp.try_redeem((select id from t_org), 'admin-token-1'));
insert into t_out values ('admin_new', pg_temp.try_redeem((select id from t_org), 'admin-token-2'));
reset role;
select is((select result from t_out where case_name = 'admin_missing'), 'not_found',
  '27 the named admin cannot join without the token');
select is((select result from t_out where case_name = 'admin_old'), 'not_found',
  '28 nor with the one the second run cancelled');
select is((select result from t_out where case_name = 'admin_new') || ':'
          || (select r.key from public.organisation_memberships m
                join public.membership_roles mr on mr.membership_id = m.id
                join public.organisation_roles r on r.id = mr.role_id
               where m.user_id = '00000000-0000-4000-8000-0000000133a3'),
  'redeemed:admin', '29 and joins as the admin with the current one');

select * from finish();
rollback;
