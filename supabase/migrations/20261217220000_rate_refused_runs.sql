-- T-302b follow-up, #446 ruling (FAQ-0030): which runs can be rated.
-- Follows 20261209120000_whitespace_only_text.sql, the newest definition of rate_answer_v1.
--
-- rate_answer_v1 refused only `running`, so a run that ended `unavailable` could be rated. That is an
-- outage, not the expert's answer. It now accepts `answered`, `partial` and `refused` runs (a rated
-- refusal is the over-refusal signal the pilot needs) and refuses every other status. The check lists
-- what it accepts, so a status added to agent_runs later is refused until someone lists it.
--
-- Only that check and its message change; every other statement is the body on main, statement for
-- statement. The SQLSTATE stays 22023. Signature, language, volatility, SECURITY DEFINER and
-- search_path are unchanged, so database.types.ts and the 001 allow-list are unchanged, and the
-- function keeps its comment. The revoke and grant are restated by full signature (FAQ-0010).
-- pgTAP: 085 tests 41-47.

-- ---------------------------------------------------------------- rate_answer_v1
create or replace function public.rate_answer_v1(
  p_organisation_id uuid,
  p_run_id uuid,
  p_kind text,
  p_correction_text text default null
) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_org uuid;
  v_user uuid;
  v_run public.agent_runs%rowtype;
  -- #443: trim all ASCII whitespace, not only spaces (see 20261209120000).
  v_text text := nullif(btrim(coalesce(p_correction_text, ''), E' \t\n\r\f' || chr(11)), '');
  v_id uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_org := public.current_organisation_id();
  v_user := auth.uid();
  if p_kind is null or p_kind not in ('useful', 'incorrect', 'suggest_correction') then
    raise exception 'kind must be useful, incorrect or suggest_correction' using errcode = '22023';
  end if;
  if p_kind = 'suggest_correction' then
    if v_text is null or char_length(v_text) > 4000 then
      raise exception 'a suggested correction needs 1-4000 characters of text' using errcode = '22023';
    end if;
  elsif v_text is not null then
    raise exception 'only a suggested correction carries text' using errcode = '22023';
  end if;

  select * into v_run
    from public.agent_runs r
   where r.id = p_run_id
     and r.organisation_id = v_org;
  -- Someone else's run, another tenant's run and no run at all are the same refusal.
  if not found or v_run.requested_by <> v_user then
    raise exception 'not permitted to rate this answer' using errcode = '42501';
  end if;
  -- #446: an allow-list, so a status added later is refused by default.
  if v_run.status is null or v_run.status not in ('answered', 'partial', 'refused') then
    raise exception 'only an answered, partial or refused run can be rated' using errcode = '22023';
  end if;

  insert into public.chat_feedback (organisation_id, run_id, user_id, kind, correction_text, data_class)
  values (v_org, p_run_id, v_user, p_kind, v_text, v_run.data_class)
  on conflict (run_id, user_id) do update
     set kind = excluded.kind,
         correction_text = excluded.correction_text,
         data_class = excluded.data_class,
         updated_at = now()
  returning id into v_id;
  return v_id;
end;
$$;

-- ---------------------------------------------------------------- privileges (FAQ-0010)
revoke all on function public.rate_answer_v1(uuid, uuid, text, text) from public, anon, authenticated, service_role;
grant execute on function public.rate_answer_v1(uuid, uuid, text, text) to authenticated;
