-- T-104 with T-117 (#680, owner decision 2026-12-23): a conversation keeps the project it started with,
-- or none, and every follow-up searches only that project.
--
-- `chat_ensure_conversation_v2` is `chat_ensure_conversation_v1` (20261120216000_chat_persistence.sql)
-- with the stored project in the result: `{"id": uuid, "projectId": uuid | null}`. It reads through v1,
-- so every check v1 makes still runs, and v1 is not changed.
--
-- It reports the stored project; it does not judge it. A 42501 here would reach the employee as "you do not
-- have access to this conversation", and the ruling asks for `out_of_scope`. `prepareChat` (run-chat.ts)
-- compares the stored project with the one the request names, and checks it against the caller's current
-- projects and the expert's grant, before the question is stored.
--
-- SECURITY INVOKER: v1 is granted to `authenticated`, and conversations_owner_scoped_read lets the owner
-- read the row. The read is a new statement, so when two first questions race on one id, the one that waited
-- on v1's insert sees the project the other one stored.
--
-- Deploy: this migration first, then the app Worker, as every deploy does. In between, the old Worker calls
-- v1 and works as before. A new Worker without this migration answers 503 and stores nothing. v1 stays
-- until no deployed Worker calls it.
-- pgTAP: 035 (109-116).

create function public.chat_ensure_conversation_v2(
  p_organisation_id uuid,
  p_conversation_id uuid,
  p_expert_key text,
  p_project_id uuid
) returns jsonb
language plpgsql security invoker set search_path = public, pg_temp as $$
declare
  v_id uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);

  v_id := public.chat_ensure_conversation_v1(p_organisation_id, p_conversation_id, p_expert_key, p_project_id);

  return (
    select jsonb_build_object('id', c.id, 'projectId', c.project_id)
      from public.conversations c
     where c.id = v_id
  );
end;
$$;

comment on function public.chat_ensure_conversation_v2(uuid, uuid, text, uuid) is
  'chat_ensure_conversation_v1 plus the project the conversation is stored with, which is the only one a follow-up may search (#680). p_project_id is used only when the conversation is created. SECURITY INVOKER; granted to authenticated only (#60, FAQ-0010).';

revoke execute on function public.chat_ensure_conversation_v2(uuid, uuid, text, uuid)
  from public, anon, authenticated, service_role;
grant execute on function public.chat_ensure_conversation_v2(uuid, uuid, text, uuid) to authenticated;
