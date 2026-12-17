-- T-304 follow-up: a provider kill switch names a registered provider (#45 / #199).
--
-- 20261120214000_lifecycle_switches.sql left `toi_control.lifecycle_switches.scope_key` as free text,
-- checked only by the ProviderKey regex, and said "No FK until #143 merges" (:35, :268, :273). #143
-- has merged (`public.model_providers.provider_key` is its primary key, provider_configuration.sql:36),
-- so the ruling applies now: #199 §3 keys the provider switch on the registry "with a foreign key once
-- #143 merges", and the T-304 packet repeats it under Contract. Without it an operator can switch off
-- a misspelled or unregistered key, get `ok`, and `provider_switch_state_v1` keeps answering `on` for
-- the real provider.
--
-- Shape. The table holds expert and provider rows in one `scope_key` column, and an expert key is not
-- a provider, so a plain FK on `scope_key` is wrong. A stored generated column carries the key for
-- provider rows only (null for expert rows, which a foreign key ignores) and the FK hangs off that.
-- No writer sets it: `set_lifecycle_switch_v1` names its insert columns and recomputes on upsert.
--   * ON DELETE RESTRICT: deleting a registry row that still has a switch is refused. Retiring a
--     provider is a reviewed registry change; it must not silently erase or orphan a kill switch.
--   * No FK on `lifecycle_switch_flips`: the append-only history records what was flipped and must
--     outlive any registry row.
--   * Reads are unchanged: a provider with no row still reads `on` (#199). The read functions are not
--     redefined; only their comments change. Their in-body "No FK until #143" remark is in a merged
--     migration (AGENTS.md §6), and the function comments below supersede it.
--
-- Deploy-time risk, stated rather than hidden. Adding the constraint validates every existing row. If
-- a deployed database already holds a provider switch row whose key is not in `model_providers`, the
-- migration fails. The preflight below fails first, naming the keys, so the operator sees which ones;
-- it deletes nothing, because silently dropping a kill switch is worse than a failed deploy.
--
-- Acceptance tests: supabase/tests/database/100_lifecycle_switches.test.sql 34b-34i. No Docker on the
-- authoring machine; the pgTAP file runs in CI's `database` job (FAQ-0009). The one other suite that
-- writes a provider switch row, 075 test 109 (an owner-role insert under a key shared with an expert),
-- now registers that key in its own rolled-back setup, so it keeps probing the scope-kind filter.
--
-- Timestamp 20261203221000 sorts after every merged migration (newest on main:
-- 20261203215000_current_access.sql) and is unique among open PRs, COORDINATION §3. Named so it
-- does not end in `_lifecycle_switches.sql`, which scripts/provision-tenant.test.mjs locates by
-- suffix.

-- ---------------------------------------------------------------- preflight: no unregistered provider row
do $$
declare
  v_unregistered text;
begin
  select string_agg(s.scope_key, ', ' order by s.scope_key)
    into v_unregistered
    from toi_control.lifecycle_switches s
   where s.scope_kind = 'provider'
     and not exists (
       select 1 from public.model_providers p where p.provider_key = s.scope_key
     );
  if v_unregistered is not null then
    raise exception 'provider switch rows name providers that are not in public.model_providers: %', v_unregistered
      using errcode = '23503',
            hint = 'Register each provider in public.model_providers (a reviewed T-116 change), or deliberately clear that switch, then re-run. This migration deletes no switch.';
  end if;
end
$$;

-- ---------------------------------------------------------------- provider-only key and its foreign key
alter table toi_control.lifecycle_switches
  add column provider_key text
    generated always as (case when scope_kind = 'provider' then scope_key end) stored;

alter table toi_control.lifecycle_switches
  add constraint lifecycle_switches_provider_key_fkey
    foreign key (provider_key) references public.model_providers (provider_key)
    on delete restrict;

comment on column toi_control.lifecycle_switches.provider_key is
  'Generated: scope_key for a provider row, null for an expert row. References public.model_providers (#45 / #199), so a provider switch names a registered provider. ON DELETE RESTRICT: a provider with a switch row is not deleted from the registry underneath it.';

-- ---------------------------------------------------------------- comments that said "no FK"
comment on function toi_control.set_lifecycle_switch_v1(text, uuid, text, text, text, text) is
  'F05/§972: flip an expert or provider switch, with a reason. A provider key must be registered in public.model_providers (23503 otherwise; nothing is written, history included). Tenant is refused here on purpose (use suspend_tenant_v1). Same-state retries write nothing. Control-plane only.';

comment on function toi_control.provider_switch_state_v1(text) is
  'Server-path provider switch read for the gateway (#199 option A). Missing row means on. A stored provider switch references public.model_providers (FK since 20261203221000; #45 / #199), so a row exists only for a registered provider. EXECUTE goes to toi_gateway_config when that role exists; otherwise the grant moves to T-116.';
