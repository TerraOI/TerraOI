-- T-304 — the row locks of `toi_control.activate_tenant_v1` (#460, ADR-0025; #897 review B1). pgTAP slot `134`.
--
-- Two orders of events that one session cannot show:
--   * a redemption has locked the invitation and not yet reached the organisation row
--     (`bump_policy_revision` updates that row) when an activation starts. Both must take the two locks in
--     the same order, or one of them ends in `deadlock detected`;
--   * a suspension is uncommitted when an activation starts. The activation must wait for it, not
--     overwrite it.
--
-- dblink sessions, as 097 and 128 use. The links commit their own synthetic rows and delete them again, so
-- this is a file of its own: 132 holds a table lock on tenant_invitations until its rollback.
begin;
create extension if not exists pgtap with schema extensions;
create extension if not exists dblink with schema extensions;

select plan(10);

create temporary table t_obs (k text primary key, v text) on commit drop;

create function pg_temp.obs(p_key text) returns text
language sql as $$ select v from pg_temp.t_obs where k = p_key $$;

create function pg_temp.link_open(p_conn text) returns text
language plpgsql as $$
declare
  v_tail text := format(' dbname=%s user=%s password=postgres connect_timeout=10', current_database(), current_user);
  v_port text := coalesce(inet_server_port()::text, current_setting('port'));
  v_tries text[] := array[
    case when inet_server_addr() is not null
         then format('host=%s port=%s', host(inet_server_addr()), v_port) || v_tail end,
    format('host=127.0.0.1 port=%s', v_port) || v_tail
  ];
  v_try text;
  v_errors text := '';
begin
  foreach v_try in array v_tries loop
    continue when v_try is null;
    begin
      perform extensions.dblink_connect(p_conn, v_try);
      return 'ok';
    exception when others then
      v_errors := v_errors || ' [' || sqlstate || ' ' || sqlerrm || ']';
    end;
  end loop;
  return 'no link:' || v_errors;
end;
$$;

create function pg_temp.link_exec(p_conn text, p_sql text) returns text
language plpgsql as $$
begin
  return extensions.dblink_exec(p_conn, p_sql, true);
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

create function pg_temp.link_text(p_conn text, p_sql text) returns text
language plpgsql as $$
declare
  v text;
begin
  select r into v from extensions.dblink(p_conn, p_sql, true) as t(r text);
  return coalesce(v, 'no row');
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

create function pg_temp.link_send(p_conn text, p_sql text) returns text
language plpgsql as $$
begin
  return case extensions.dblink_send_query(p_conn, p_sql) when 1 then 'sent' else 'not sent' end;
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

create function pg_temp.link_result(p_conn text) returns text
language plpgsql as $$
declare
  v text;
begin
  select r into v from extensions.dblink_get_result(p_conn, false) as t(r text);
  perform 1 from extensions.dblink_get_result(p_conn, false) as t(r text);
  return coalesce(v, 'no result');
exception when others then
  return 'error ' || sqlstate || ' ' || sqlerrm;
end;
$$;

create function pg_temp.pid(p_conn text) returns integer
language sql as $$
  select case when v ~ '^[0-9]+$' then v::integer else -1 end from pg_temp.t_obs where k = 'pid-' || p_conn
$$;

-- Waits until w1 is blocked by ctl.
create function pg_temp.wait_blocked() returns text
language plpgsql as $$
declare
  v_deadline timestamptz := clock_timestamp() + interval '20 seconds';
begin
  loop
    if pg_temp.pid('ctl') = any (pg_blocking_pids(pg_temp.pid('w1'))) then
      return 'waiting';
    end if;
    if clock_timestamp() > v_deadline then
      return 'timeout';
    end if;
    perform pg_sleep(0.05);
  end loop;
end;
$$;

create function pg_temp.clean() returns text
language sql as $$
  select pg_temp.link_exec('ctl', $q$
    delete from public.organisations where slug in ('lock-redeem', 'lock-suspend')
  $q$) || '/' || pg_temp.link_exec('ctl', $q$
    delete from public.profiles where id = '00000000-0000-4000-8000-0000000134a1'
  $q$) || '/' || pg_temp.link_exec('ctl', $q$
    delete from auth.users where id = '00000000-0000-4000-8000-0000000134a1'
  $q$)
$$;

-- ---------------------------------------------------------------- 1-3 two sessions and two committed tenants
insert into t_obs
  select 'open', string_agg(pg_temp.link_open(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;
select is(pg_temp.obs('open'), 'ok ok', '1 two separate database sessions are open');

insert into t_obs select 'preclean', pg_temp.clean();

insert into t_obs
  select 'setup-' || c,
         pg_temp.link_exec(c, 'set statement_timeout = ''60s''') || '/' ||
         pg_temp.link_exec(c, $q$
           create function pg_temp.try_activate(p_slug text, p_admin_email text)
           returns text language plpgsql as $f$
           declare
             r text;
           begin
             select a.outcome into r
               from toi_control.activate_tenant_v1(
                 p_slug, p_admin_email, 'lock test', 'ops@terraoi.test',
                 encode(sha256(convert_to('lock-token', 'UTF8')), 'hex')) a;
             return r;
           exception when others then
             return sqlstate::text;
           end;
           $f$
         $q$)
    from unnest(array['ctl', 'w1']) as c;
select is(pg_temp.obs('setup-ctl') || ' ' || pg_temp.obs('setup-w1'),
  'SET/CREATE FUNCTION SET/CREATE FUNCTION',
  '2 both sessions can call the activation');

insert into t_obs
  select 'pid-' || c, pg_temp.link_text(c, 'select pg_backend_pid()::text')
    from unnest(array['ctl', 'w1']) as c;

insert into t_obs select 'user', pg_temp.link_exec('ctl', $q$
  insert into auth.users (
    id, instance_id, aud, role, email, encrypted_password, email_confirmed_at,
    created_at, updated_at, raw_app_meta_data, raw_user_meta_data
  ) values (
    '00000000-0000-4000-8000-0000000134a1', '00000000-0000-4000-8000-000000000000',
    'authenticated', 'authenticated', 'first-admin@lock-redeem.test', 'no-password', now(),
    now(), now(), '{"provider":"email","providers":["email"]}'::jsonb, '{"name":"Synthetic Lock Admin"}'::jsonb)
$q$);
insert into t_obs
  select 'tenant-' || s, pg_temp.link_text('ctl', format($q$
    select p.status from toi_control.provision_tenant_v1(
      %L, %L, 'Synthetic Lock Tenant', 'en', 'UTC', 'lock fixture', 'ops@terraoi.test') p
  $q$, s, s || '.terraoi.app'))
    from unnest(array['lock-redeem', 'lock-suspend']) as s;
insert into t_obs select 'activate',
  pg_temp.link_text('ctl', $q$ select pg_temp.try_activate('lock-redeem', 'first-admin@lock-redeem.test') $q$);
select is(pg_temp.obs('user') || ' ' || pg_temp.obs('tenant-lock-redeem') || ' '
          || pg_temp.obs('tenant-lock-suspend') || ' ' || pg_temp.obs('activate'),
  'INSERT 0 1 provisioning provisioning activated',
  '3 one tenant waits for its invited first admin, and another is still provisioning');

-- ---------------------------------------------------------------- 4-6 a redemption and an activation
-- ctl takes the redemption's first lock, then the activation starts, then ctl goes on to redeem.
insert into t_obs select 'a-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'a-lock', pg_temp.link_text('ctl', $q$
  select i.status from public.tenant_invitations i
   where i.email = 'first-admin@lock-redeem.test' and i.status = 'pending' for update
$q$);
insert into t_obs select 'a-send', pg_temp.link_send('w1',
  $q$ select pg_temp.try_activate('lock-redeem', 'corrected@lock-redeem.test') $q$);
insert into t_obs select 'a-wait', pg_temp.wait_blocked();
insert into t_obs select 'a-claim', pg_temp.link_text('ctl',
  $q$ select set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000134a1', true) $q$);
insert into t_obs select 'a-redeem', pg_temp.link_text('ctl', $q$
  select public.redeem_invitation_v1(o.id, 'lock-token') from public.organisations o where o.slug = 'lock-redeem'
$q$);
insert into t_obs select 'a-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'a-result', pg_temp.link_result('w1');

select is(pg_temp.obs('a-lock') || ' ' || pg_temp.obs('a-send') || ' ' || pg_temp.obs('a-wait'),
  'pending sent waiting',
  '4 an activation started during a redemption waits for it');
select is(pg_temp.obs('a-redeem') || ' ' || pg_temp.obs('a-commit') || ' ' || pg_temp.obs('a-result'),
  'redeemed COMMIT 22023',
  '5 the redemption succeeds and the activation then refuses: neither is a deadlock (40P01)');
select is((select string_agg(i.email || '=' || i.status, ',' order by i.email)
             from public.tenant_invitations i join public.organisations o on o.id = i.organisation_id
            where o.slug = 'lock-redeem')
          || ':' || (select count(*)::text from public.organisation_memberships m
                       join public.organisations o on o.id = m.organisation_id
                      where o.slug = 'lock-redeem'),
  'first-admin@lock-redeem.test=accepted:1',
  '6 the redeemed admin is the only member, and nobody else was invited');

-- ---------------------------------------------------------------- 7-9 a suspension and an activation
insert into t_obs select 'b-begin', pg_temp.link_exec('ctl', 'begin');
insert into t_obs select 'b-suspend', pg_temp.link_text('ctl', $q$
  select 'suspended' from public.organisations o,
         lateral toi_control.suspend_tenant_v1(o.id, 'lock test', 'ops@terraoi.test') s
   where o.slug = 'lock-suspend'
$q$);
insert into t_obs select 'b-send', pg_temp.link_send('w1',
  $q$ select pg_temp.try_activate('lock-suspend', 'first-admin@lock-suspend.test') $q$);
insert into t_obs select 'b-wait', pg_temp.wait_blocked();
insert into t_obs select 'b-commit', pg_temp.link_exec('ctl', 'commit');
insert into t_obs select 'b-result', pg_temp.link_result('w1');

select is(pg_temp.obs('b-suspend') || ' ' || pg_temp.obs('b-send') || ' ' || pg_temp.obs('b-wait'),
  'suspended sent waiting',
  '7 an activation started during a suspension waits for it');
select is(pg_temp.obs('b-commit') || ' ' || pg_temp.obs('b-result'), 'COMMIT 22023',
  '8 and then refuses the suspended tenant');
select is((select o.status || ':' || (select count(*)::text from public.tenant_invitations i
                                       where i.organisation_id = o.id)
             from public.organisations o where o.slug = 'lock-suspend'),
  'suspended:0',
  '9 the suspension stands and no invitation was written');

-- ---------------------------------------------------------------- 10 the committed rows are gone again
insert into t_obs select 'clean', pg_temp.clean();
select is(pg_temp.obs('clean'), 'DELETE 2/DELETE 1/DELETE 1',
  '10 the synthetic tenants and person are deleted again');

insert into t_obs
  select 'close', string_agg(extensions.dblink_disconnect(c), ' ' order by c)
    from unnest(array['ctl', 'w1']) as c;

select * from finish();
rollback;
