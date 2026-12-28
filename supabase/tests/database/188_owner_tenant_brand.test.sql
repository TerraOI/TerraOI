-- T-103 (#560): the owner sets a tenant's brand with toi_control.set_tenant_brand_v1. pgTAP slot 188.
-- Migration: supabase/migrations/20261226220000_owner_tenant_brand.sql. Written first.
--
-- The $brand$, $assets$, $row$ and $file$ literals below are also read by
-- scripts/set-tenant-brand.test.mjs. It checks that the script sends exactly this brand and these assets,
-- and that the app loads exactly this row and this file. So a brand set by the script loads in the app.
--
-- Fixtures are synthetic. Transaction-local; ends with `rollback;`.
begin;
create extension if not exists pgtap with schema extensions;

select plan(43);

-- ---------------------------------------------------------------- helpers (pg_temp, security invoker)
-- Dynamic SQL, so the EXECUTE privilege is checked against the current role on every call.
create function pg_temp.try_set(p_slug text, p_brand jsonb, p_assets jsonb,
                                p_reason text default 'synthetic brand', p_requested_by text default 'ops@terraoi.test')
returns text language plpgsql security invoker set search_path = pg_temp as $fn$
declare
  v_version bigint;
begin
  execute 'select config_version from toi_control.set_tenant_brand_v1($1, $2, $3, $4, $5)'
    into v_version using p_slug, p_brand, p_assets, p_reason, p_requested_by;
  return coalesce(v_version::text, '<no row>');
exception when others then
  return sqlstate::text;
end;
$fn$;

create function pg_temp.try_put(p_organisation_id uuid, p_brand jsonb, p_assets jsonb)
returns text language plpgsql security invoker set search_path = pg_temp as $fn$
declare
  v_version bigint;
begin
  execute 'select public.put_tenant_brand_v1($1, $2, $3)' into v_version using p_organisation_id, p_brand, p_assets;
  return v_version::text;
exception when others then
  return sqlstate::text;
end;
$fn$;

-- Everything a brand write can change for one tenant.
create function pg_temp.brand_state(p_slug text)
returns text language sql security invoker set search_path = pg_temp as $fn$
  select md5(coalesce((select to_jsonb(b)::text from public.tenant_brands b where b.organisation_id = o.id), 'none'))
      || ':' || (select count(*) from public.tenant_brand_assets a where a.organisation_id = o.id)::text
      || ':' || (select count(*) from toi_control.tenant_brand_events e where e.organisation_id = o.id)::text
    from public.organisations o
   where o.slug = p_slug;
$fn$;

grant toi_control_plane to postgres;

create temp table t_out (case_name text primary key, result text);
grant select, insert on t_out to anon, authenticated, service_role, toi_control_plane;

-- The brand and the assets as the script sends them.
create temp table t_sent as select
$brand${
  "mode": "customer",
  "displayName": "Company1 Geotechnics",
  "legalName": "Company1 Geotechnics Pty Ltd",
  "descriptor": "Operational Intelligence",
  "tagline": "Field data, answered",
  "reportOwner": "Company1 Geotechnics",
  "emailSenderName": "Company1 Answers",
  "emailReplyTo": "help@company1.example",
  "documentPrefix": "CO1",
  "supportLabel": "Company1 help desk",
  "supportUrl": "https://support.company1.example/help",
  "primary": "#007F78",
  "onPrimary": "#FFFFFF",
  "accent": "#A48748",
  "logoName": "logo.svg",
  "faviconName": "favicon.ico"
}$brand$::jsonb as brand,
$assets$[
  {
    "name": "logo.svg",
    "contentType": "image/svg+xml",
    "contentBase64": "PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHBhdGggZD0iTTQgNGgxNnYxNkg0eiIvPjwvc3ZnPg=="
  },
  {
    "name": "favicon.ico",
    "contentType": "image/x-icon",
    "contentBase64": "AAABAA=="
  }
]$assets$::jsonb as assets;
grant select on t_sent to anon, authenticated, service_role, toi_control_plane;

-- ---------------------------------------------------------------- 1-8 who may call what
select is(pg_get_function_arguments('toi_control.set_tenant_brand_v1(text, jsonb, jsonb, text, text)'::regprocedure),
  'p_slug text, p_brand jsonb, p_assets jsonb, p_reason text, p_requested_by text',
  '1 set_tenant_brand_v1 takes a slug, the brand, its assets, a reason and who asked, and no login or user to forge');
select ok((select p.prosecdef and exists (select 1 from unnest(p.proconfig) c where c like 'search_path=%')
             from pg_proc p
            where p.oid = 'toi_control.set_tenant_brand_v1(text, jsonb, jsonb, text, text)'::regprocedure),
  '2 it is SECURITY DEFINER with a pinned search_path');
select ok(has_function_privilege('toi_control_plane',
    'toi_control.set_tenant_brand_v1(text, jsonb, jsonb, text, text)', 'execute'),
  '3 toi_control_plane may execute it');
select is_empty(
  $$ select p.proname || ' ' || case when a.grantee = 0 then 'PUBLIC' else a.grantee::regrole::text end
       from pg_proc p
       cross join lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
      where p.oid in ('toi_control.set_tenant_brand_v1(text, jsonb, jsonb, text, text)'::regprocedure,
                      'toi_control.write_tenant_brand(uuid, jsonb, jsonb)'::regprocedure,
                      'public.put_tenant_brand_v1(uuid, jsonb, jsonb)'::regprocedure)
        and a.privilege_type = 'EXECUTE'
        and a.grantee <> p.proowner
        and not (p.proname = 'set_tenant_brand_v1' and a.grantee = 'toi_control_plane'::regrole) $$,
  '4 nobody else may, and nobody at all may execute the shared writer or put_tenant_brand_v1');

set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
set local role authenticated;
insert into t_out select 'as_authenticated', pg_temp.try_set('company1', brand, assets) from t_sent;
reset role;
set local role anon;
insert into t_out select 'as_anon', pg_temp.try_set('company1', brand, assets) from t_sent;
reset role;
set local role service_role;
insert into t_out select 'as_service_role', pg_temp.try_set('company1', brand, assets) from t_sent;
reset role;
select is((select string_agg(result, ',') from t_out where case_name in ('as_authenticated', 'as_anon', 'as_service_role')),
  '42501,42501,42501',
  '5 a signed-in tenant admin, a visitor and service_role are each refused');
-- session_user is always postgres here, so the in-body gate is swapped for one that refuses (rolled back).
savepoint sp_gate;
create or replace function toi_control.require_control_plane() returns void
  language plpgsql as $f$ begin raise exception 'stand-in gate refused' using errcode = '42501'; end; $f$;
select is((select pg_temp.try_set('company1', brand, assets) from t_sent), '42501',
  '6 it calls require_control_plane and stops when that refuses');
rollback to savepoint sp_gate;
select is_empty(
  $$ select r.rolname || ' ' || x.privilege
       from (values ('anon'), ('authenticated'), ('service_role'), ('toi_control_plane')) r (rolname)
       cross join (values ('select'), ('insert'), ('update'), ('delete')) x (privilege)
      where has_table_privilege(r.rolname, 'toi_control.tenant_brand_events', x.privilege) $$,
  '7 no request role and not the control-plane role may read or change the record of brand changes');
select ok((select relrowsecurity from pg_class where oid = 'toi_control.tenant_brand_events'::regclass),
  '8 and that table has row level security on');

-- ---------------------------------------------------------------- 9-17 a brand is set, and only for that tenant
set local role toi_control_plane;
insert into t_out select 'company2_first', pg_temp.try_set('company2',
  '{"mode": "powered", "displayName": "Company2 Surveys", "documentPrefix": "C2", "primary": "#183B66",
    "onPrimary": "#FFFFFF", "accent": "#637D99"}'::jsonb, '[]'::jsonb);
reset role;
create temp table t_company2 as
  select pg_temp.brand_state('company2') as state,
         (select to_jsonb(b) from public.load_public_brand('company2.terraoi.app') b) as shown;

set local role toi_control_plane;
create temp table t_set as
  select r.* from t_sent, toi_control.set_tenant_brand_v1('company1', brand, assets, 'pilot brand', 'owner@terraoi.test') r;
reset role;

select is((select result from t_out where case_name = 'company2_first'), '1',
  '9 a control-plane login sets the first brand of a tenant at version 1');
select is((select to_jsonb(t) from t_set t),
  '{"organisation_id": "11111111-1111-4111-8111-111111111111", "status": "active",
    "host": "company1.terraoi.app", "config_version": 1}'::jsonb,
  '10 it answers with the tenant, its status, its host and the new brand version');
select is((select to_jsonb(b) from public.load_public_brand('company1.terraoi.app') b),
$row${
  "mode": "customer",
  "display_name": "Company1 Geotechnics",
  "descriptor": "Operational Intelligence",
  "tagline": "Field data, answered",
  "primary_color": "#007F78",
  "on_primary_color": "#FFFFFF",
  "accent_color": "#A48748",
  "logo_path": "1/logo.svg",
  "logo_bytes": 91,
  "favicon_path": "1/favicon.ico",
  "favicon_bytes": 4,
  "support_label": "Company1 help desk",
  "support_url": "https://support.company1.example/help",
  "report_owner": "Company1 Geotechnics",
  "email_sender_name": "Company1 Answers",
  "document_prefix": "CO1",
  "show_powered_by": false
}$row$::jsonb,
  '11 the tenant''s host now shows that brand');
select is((select to_jsonb(a) from public.load_public_brand_asset('company1.terraoi.app', 1, 'logo.svg') a),
$file${
  "content_type": "image/svg+xml",
  "content_base64": "PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAy\nNCI+PHBhdGggZD0iTTQgNGgxNnYxNkg0eiIvPjwvc3ZnPg==",
  "byte_size": 91
}$file$::jsonb,
  '12 and its logo');
select is((select legal_name || ' / ' || email_reply_to from public.tenant_brands
            where organisation_id = '11111111-1111-4111-8111-111111111111'),
  'Company1 Geotechnics Pty Ltd / help@company1.example',
  '13 the two fields that no visitor sees are stored too');
select is((select jsonb_build_object('state', pg_temp.brand_state('company2'), 'shown',
             (select to_jsonb(b) from public.load_public_brand('company2.terraoi.app') b))),
  (select to_jsonb(t) from t_company2 t),
  '14 the other tenant''s brand, files and record are what they were');
select is((select jsonb_agg(to_jsonb(e) - 'id' - 'recorded_at') from toi_control.tenant_brand_events e
            where e.organisation_id = '11111111-1111-4111-8111-111111111111'),
  jsonb_build_array(jsonb_build_object('organisation_id', '11111111-1111-4111-8111-111111111111', 'config_version', 1,
    'reason', 'pilot brand', 'actor_role', session_user::text, 'requested_by', 'owner@terraoi.test')),
  '15 one record names the login, who asked, the reason and the new version');

set local role toi_control_plane;
insert into t_out select 'second', pg_temp.try_set('company1',
  brand || '{"tagline": "Second"}'::jsonb, assets, 'second change') from t_sent;
reset role;
select is((select result from t_out where case_name = 'second')
    || ' ' || (select tagline || ' ' || logo_path from public.load_public_brand('company1.terraoi.app')),
  '2 Second 2/logo.svg', '16 a second change is version 2 and is shown');
select is((select string_agg(config_version || ' ' || reason, ', ' order by id) from toi_control.tenant_brand_events
            where organisation_id = '11111111-1111-4111-8111-111111111111'),
  '1 pilot brand, 2 second change', '17 and leaves its own record beside the first');

-- ---------------------------------------------------------------- 18-31 one set of checks for both functions
-- put_tenant_brand_v1 needs a member with brand.admin. No provisioned role has it, so it is added here.
insert into public.role_permissions (organisation_id, role_id, area, level) values
  ('11111111-1111-4111-8111-111111111111', '31000000-0000-4000-8000-000000000002', 'brand.admin', 'admin')
  on conflict (role_id, area) do nothing;

create temp table t_bad (n int primary key, what text, expected text, brand jsonb, assets jsonb);
insert into t_bad
  select v.n, v.what, v.expected, v.brand, v.assets
    from t_sent s cross join lateral (values
      (18, 'no brand at all', '22023', null::jsonb, s.assets),
      (19, 'a list in place of the brand', '22023', '[]'::jsonb, s.assets),
      (20, 'the platform''s own mode', '23514', s.brand || '{"mode": "terraoi"}', s.assets),
      (21, 'a placeholder for a name', '23514', s.brand || '{"displayName": "{{company}}"}', s.assets),
      (22, 'markup in a name', '23514', s.brand || '{"displayName": "Company1 <b>Geo</b>"}', s.assets),
      (23, 'a color that is not #RRGGBB', '23514', s.brand || '{"primary": "teal"}', s.assets),
      (24, 'a support link that is not https', '23514', s.brand || '{"supportUrl": "http://company1.example"}', s.assets),
      (25, 'a support link over 400 bytes', '23514',
           s.brand || jsonb_build_object('supportUrl', 'https://company1.example/' || repeat('a', 376)), s.assets),
      (26, 'a logo that was not sent', '22023', s.brand || '{"logoName": "other.svg"}', s.assets),
      (27, 'a favicon that was not sent', '22023', s.brand || '{"faviconName": "other.ico"}', s.assets),
      (28, 'the same file twice', '22023', s.brand, s.assets || (s.assets -> 0)),
      (29, 'a logo with a script in it', '22023', s.brand, jsonb_set(s.assets, '{0,contentBase64}',
           to_jsonb(encode(convert_to('<svg><script>1</script></svg>', 'UTF8'), 'base64')))),
      (30, 'a logo over 64 KiB', '22023', s.brand, jsonb_set(s.assets, '{0,contentBase64}',
           to_jsonb(encode(convert_to(repeat('a', 65537), 'UTF8'), 'base64')))),
      (31, 'a file type that is not an image', '23514', s.brand || '{"logoName": "logo.html"}',
           jsonb_set(s.assets, '{0,name}', '"logo.html"')),
      (43, 'a logo that imports a style sheet', '22023', s.brand, jsonb_set(s.assets, '{0,contentBase64}',
           to_jsonb(encode(convert_to('<svg><style>@import "x.css";</style></svg>', 'UTF8'), 'base64'))))
    ) v (n, what, expected, brand, assets);
grant select on t_bad to toi_control_plane;

create temp table t_before as select pg_temp.brand_state('company1') as state;
create temp table t_refused (n int, who text, result text);
grant insert on t_refused to toi_control_plane;
set local role toi_control_plane;
insert into t_refused select n, 'set', pg_temp.try_set('company1', brand, assets) from t_bad;
reset role;
insert into t_refused
  select n, 'put', pg_temp.try_put('11111111-1111-4111-8111-111111111111', brand, assets) from t_bad;
select is((select string_agg(who || ' ' || result, ', ' order by who desc) from t_refused r where r.n = b.n),
    'set ' || b.expected || ', put ' || b.expected,
    b.n || ' both functions refuse ' || b.what)
  from (select n, what, expected from t_bad order by n) b;

-- ---------------------------------------------------------------- 32-34 the old brand stays, and one writer
select is(pg_temp.brand_state('company1'), (select state from t_before),
  '32 after all those refusals the old brand, its files and the record are unchanged');
create temp table t_stored (who text, result text, stored jsonb);
insert into t_stored (who, result)
  select 'put', pg_temp.try_put('11111111-1111-4111-8111-111111111111', brand, assets) from t_sent;
update t_stored set stored = (select to_jsonb(b) from public.tenant_brands b
                               where b.organisation_id = '11111111-1111-4111-8111-111111111111');
set local role toi_control_plane;
insert into t_out select 'same_by_set', pg_temp.try_set('company1', brand, assets) from t_sent;
reset role;
insert into t_stored
  select 'set', o.result, to_jsonb(b) from t_out o, public.tenant_brands b
   where o.case_name = 'same_by_set' and b.organisation_id = '11111111-1111-4111-8111-111111111111';
select is((select string_agg(who || ' ' || result, ', ' order by who) || ', differing in: '
                  || coalesce((select string_agg(p.key, ', ' order by p.key)
                                 from t_stored x cross join lateral jsonb_each(x.stored) p
                                 join t_stored y on y.who = 'set'
                                where x.who = 'put' and p.value is distinct from y.stored -> p.key), 'nothing')
             from t_stored),
  'put 3, set 4, differing in: config_version, favicon_asset_id, logo_asset_id',
  '33 both functions store the same brand from the same input, each as a new version with its own files');
select is((select string_agg(n.nspname || '.' || p.proname, ', ' order by p.proname)
             from pg_proc p join pg_namespace n on n.oid = p.pronamespace
            where p.prosrc ~* '(insert\s+into|update|delete\s+from)\s+public\.tenant_brand(s|_assets)\M'),
  'toi_control.erase_organisation_v1, toi_control.write_tenant_brand', '34 one function writes the brand tables, and the erasure of an organization deletes from them (#687)');

-- ---------------------------------------------------------------- 35-42 the other inputs, and the tenant's status
create temp table t_before_inputs as select pg_temp.brand_state('company1') as state;
set local role toi_control_plane;
insert into t_out
  select x.case_name, pg_temp.try_set(x.slug, s.brand, s.assets, x.reason, x.requested_by)
    from t_sent s cross join (values
      ('in_a_slug_null', null, 'r', 'w'), ('in_b_slug_shape', 'Company 1', 'r', 'w'),
      ('in_c_slug_unknown', 'nobody', 'r', 'w'),
      ('in_d_reason_null', 'company1', null, 'w'), ('in_e_reason_blank', 'company1', '  ', 'w'),
      ('in_f_reason_long', 'company1', repeat('r', 501), 'w'),
      ('in_g_who_null', 'company1', 'r', null), ('in_h_who_blank', 'company1', 'r', ' '),
      ('in_i_who_long', 'company1', 'r', repeat('w', 201))
    ) x (case_name, slug, reason, requested_by);
reset role;
select is((select string_agg(result, ',' order by case_name) from t_out where case_name like 'in\_%'),
  '22023,22023,23503,22023,22023,22023,22023,22023,22023',
  '35 a missing or malformed slug, reason or requester is refused, and so is an unknown tenant');
select is(pg_temp.brand_state('company1'), (select state from t_before_inputs), '36 and nothing was written');

set local role toi_control_plane;
create temp table t_prov as
  select p.organisation_id from toi_control.provision_tenant_v1(
    'brand-new', 'brand-new.terraoi.app', 'Brand New', 'en', 'UTC', 'brand fixture', 'ops@terraoi.test') p;
create temp table t_new as
  select r.status || ' ' || r.host || ' ' || r.config_version as answer
    from t_sent, toi_control.set_tenant_brand_v1('brand-new', brand, assets, 'before activation', 'ops@terraoi.test') r;
reset role;
select is((select answer from t_new), 'provisioning brand-new.terraoi.app 1',
  '37 a tenant that is not active yet can be given its brand');
select is((select count(*)::int from public.load_public_brand('brand-new.terraoi.app')), 0,
  '38 which no visitor sees before the tenant is active');
update public.organisations set status = 'active' where slug = 'brand-new';
select is((select display_name from public.load_public_brand('brand-new.terraoi.app')), 'Company1 Geotechnics',
  '39 and every visitor sees after that');

update public.organisations set status = 'suspended' where slug = 'brand-new';
update public.tenant_domains set status = 'suspended' where host = 'brand-new.terraoi.app';
set local role toi_control_plane;
create temp table t_suspended as
  select r.status || ' ' || coalesce(r.host, 'no host') || ' ' || r.config_version as answer
    from t_sent, toi_control.set_tenant_brand_v1('brand-new', brand, assets, 'while suspended', 'ops@terraoi.test') r;
reset role;
select is((select answer from t_suspended), 'suspended no host 2',
  '40 a suspended tenant''s brand can be corrected, and the answer names no host when none is active');

create temp table t_closed (result text);
grant insert on t_closed to toi_control_plane;
create temp table t_before_closed as select pg_temp.brand_state('brand-new') as state;
update public.organisations set status = 'archived' where slug = 'brand-new';
set local role toi_control_plane;
insert into t_closed select 'archived ' || pg_temp.try_set('brand-new', brand, assets) from t_sent;
reset role;
update public.organisations set status = 'deleting' where slug = 'brand-new';
set local role toi_control_plane;
insert into t_closed select 'deleting ' || pg_temp.try_set('brand-new', brand, assets) from t_sent;
reset role;
select is((select string_agg(result, ', ' order by result) from t_closed), 'archived 22023, deleting 22023',
  '41 an archived tenant and one being deleted are refused');
select is(pg_temp.brand_state('brand-new'), (select state from t_before_closed), '42 and keep the brand they had');

select * from finish();
rollback;
