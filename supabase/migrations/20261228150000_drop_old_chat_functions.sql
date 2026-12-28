-- T-104 (#680, review of #985) and T-216 (#1075): the two older chat functions that no deployed Worker calls.
--
--   1. chat_ensure_conversation_v1 is dropped. chat_ensure_conversation_v2 read through it, so v2 now has v1's body
--      (20261226160000_archived_projects.sql) and returns the stored project with the id. It becomes SECURITY DEFINER,
--      as v1 was. The checks are v1's, and the row it returns is always the caller's own in their own tenant.
--   2. chat_complete_run_v1 stays, because chat_complete_run_v2 calls it as its owner. No request role may call it, so
--      no answer to a follow-up question can be stored without going through the function that takes its search text.
--
-- pgTAP: 035 (15, 109-120), 110 (14); `001` test 32 lists what authenticated may call.
begin;

create or replace function public.chat_ensure_conversation_v2(
  p_organisation_id uuid,
  p_conversation_id uuid,
  p_expert_key text,
  p_project_id uuid
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_id uuid;
  v_stored_project uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);

  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null then
    raise exception 'no authenticated user' using errcode = '28000';
  end if;
  if v_organisation is null then
    raise exception 'tenant scope is required to open a conversation' using errcode = '28000';
  end if;
  if not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not public.chat_actor_may_ask(v_organisation) then
    raise exception 'not permitted to start a conversation in this organization' using errcode = '42501';
  end if;
  if p_expert_key is null or p_expert_key !~ '^[a-z0-9][a-z0-9-]{0,63}$' then
    raise exception 'expert key must be a lowercase key' using errcode = '22023';
  end if;

  -- The project is checked, never trusted: it has to be in this tenant, and the caller has to see it
  -- — either a tenant-wide project or one they hold a project_membership for. The answer for a
  -- project they cannot see is 42501 like every other refusal, so the attempt learns nothing about
  -- whether such a project exists (issue #16 N5, plan §1.1, §8.2).
  if p_project_id is not null then
    if not exists (
      select 1 from public.projects pr
       where pr.id = p_project_id
         and pr.organisation_id = v_organisation
         and pr.status = 'active'
         and (pr.visibility = 'organisation' or public.is_project_member(p_project_id))
    ) then
      raise exception 'no such project for this caller' using errcode = '42501';
    end if;
  end if;

  insert into public.conversations (id, organisation_id, user_id, expert_key, project_id)
  values (coalesce(p_conversation_id, gen_random_uuid()), v_organisation, v_user,
          p_expert_key, p_project_id)
  on conflict (id) do nothing
  returning id, project_id into v_id, v_stored_project;

  if v_id is null then
    -- Same id, same caller: a reload or a retry, not a second conversation. Anything else — a id
    -- another user or tenant already holds — answers exactly as "not permitted" would.
    select id, project_id into v_id, v_stored_project
      from public.conversations
     where id = p_conversation_id
       and organisation_id = v_organisation
       and user_id = v_user;
    if not found then
      raise exception 'conversation does not belong to this caller' using errcode = '42501';
    end if;
  end if;

  return jsonb_build_object('id', v_id, 'projectId', v_stored_project);
end;
$$;

comment on function public.chat_ensure_conversation_v2(uuid, uuid, text, uuid) is
  'Open or re-open the caller''s own conversation with one expert: idempotent per id, and an id another user or tenant holds is 42501. Returns the id and the project the conversation is stored with, which is the only one a follow-up may search (#680). p_project_id is stored on a new conversation only; it never moves one.';
revoke all on function public.chat_ensure_conversation_v2(uuid, uuid, text, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.chat_ensure_conversation_v2(uuid, uuid, text, uuid) to authenticated;

drop function public.chat_ensure_conversation_v1(uuid, uuid, text, uuid);

revoke all on function public.chat_complete_run_v1(uuid, uuid, jsonb)
  from public, anon, authenticated, service_role;

commit;
