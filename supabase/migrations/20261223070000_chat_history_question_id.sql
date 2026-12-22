-- T-104 (#679 ruling, rule 1): each run in the chat history names the question that started it.
-- chat_load_conversation_v1 orders by seq, and an answer's seq is when it completed, so with two
-- overlapping questions seq alone does not say which answer belongs to which question.
--
-- `create or replace` of the definition in 20261120216000_chat_persistence.sql with one addition:
-- the run object gains `userMessageId`, from agent_runs.user_message_id (nullable). Its grants are
-- unchanged and restated below.
--
-- Deploy order: the app reads this object strictly (RunSummaryShape in src/platform/chat/store.ts),
-- so the reader that accepts the key must be deployed before this migration is applied.

create or replace function public.chat_load_conversation_v1(
  p_organisation_id uuid,
  p_conversation_id uuid
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_conversation jsonb;
  v_history jsonb;
begin
  perform public.set_tenant_scope(p_organisation_id);

  v_organisation := public.current_organisation_id();
  if v_organisation is null then
    raise exception 'tenant scope is required' using errcode = '28000';
  end if;
  -- Owner check first, and one answer for "not yours" and "does not exist" (#13(2)).
  if not public.chat_conversation_owned(p_conversation_id) then
    raise exception 'no such conversation for this caller' using errcode = '42501';
  end if;

  select jsonb_build_object(
           'id', c.id,
           'expertKey', c.expert_key,
           'projectId', c.project_id,
           'status', c.status,
           'createdAt', c.created_at,
           'lastActivityAt', c.last_activity_at
         )
    into v_conversation
    from public.conversations c
   where c.id = p_conversation_id
     and c.organisation_id = v_organisation;

  -- The run is attached to the assistant message that came from it, so one call gives the history
  -- panel everything it renders: the text, the answer, the citations inside it and the class of each.
  -- `bodyText` is the answer summary for an assistant row; the claims live on the run.
  select jsonb_agg(jsonb_build_object(
           'id', m.id,
           'seq', m.seq,
           'role', m.role,
           'bodyText', m.body_text,
           'dataClass', m.data_class,
           'createdAt', m.created_at,
           'runId', m.run_id,
           'run', case
                    when m.run_id is null then null
                    else (
                      select jsonb_build_object(
                               'id', r.id,
                               'userMessageId', r.user_message_id,
                               'status', r.status,
                               'answerStatus', r.answer_status,
                               'dataClass', r.data_class,
                               'policyRevision', r.policy_revision,
                               'expertVersions', r.expert_versions,
                               'corpusGenerations', r.corpus_generations,
                               'asOf', r.as_of,
                               'withheld', public.chat_run_answer_withheld(r.id),
                               'answer', case
                                           when public.chat_run_answer_withheld(r.id) then null
                                           else r.answer_json
                                         end
                             )
                        from public.agent_runs r
                       where r.id = m.run_id
                         and r.organisation_id = m.organisation_id
                    )
                  end
         ) order by m.seq)
    into v_history
    from public.messages m
   where m.conversation_id = p_conversation_id
     and m.organisation_id = v_organisation;

  return jsonb_build_object(
    'conversation', v_conversation,
    'messages', coalesce(v_history, '[]'::jsonb)
  );
end;
$$;

revoke execute on function public.chat_load_conversation_v1(uuid, uuid)
  from public, anon, authenticated;
grant execute on function public.chat_load_conversation_v1(uuid, uuid) to authenticated;
