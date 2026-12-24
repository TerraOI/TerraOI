-- T-213 / T-203 (#555, owner decision 2026-12-23): when a source an answer cites is revoked, or the
-- reader loses access to it, the whole answer is withheld at read time. Revoking writes no mark on
-- derived rows: for M1, "marked for revalidation" is met by this withhold.
--
-- chat_load_conversation_v1 and chat_get_run_v1 already withheld answer_json. Four reads still
-- returned the text or part of it, and this file closes them:
--   1. agent_runs.answer_json leaves the member's column privileges (FAQ-0028);
--   2. a restrictive policy on messages hides the assistant row of a withheld answer;
--   3. agent_run_evidence hides every row of a withheld answer, not only the unreadable citation;
--   4. chat_load_conversation_v1 returns a null bodyText for a withheld answer.
--
-- Deploy order: the app reads the history object strictly (HistoryShape in src/platform/chat/store.ts),
-- so the reader that accepts a null bodyText must be deployed before this migration is applied.
-- pgTAP: 129_withhold_revoked_answer, and 035 test 78.

-- ---------------------------------------------------------------- the withhold helper answers its requester
-- The messages and agent_run_evidence policies evaluate this as the querying member, so authenticated needs EXECUTE. The grant
-- must not turn it into a probe: a run that is not the caller's own, in the scoped organisation, answers
-- true, the same as a run that does not exist. The two RPCs that call it only ask about the caller's runs.
create or replace function public.chat_run_answer_withheld(p_run_id uuid)
returns boolean
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  return not exists (
           select 1
             from public.agent_runs r
            where r.id = p_run_id
              and r.organisation_id = public.current_organisation_id()
              and r.requested_by = auth.uid()
         )
      or exists (
           select 1
             from public.agent_run_evidence e
            where e.run_id = p_run_id
              and e.source_version_id is not null
              and not public.source_version_is_readable(e.source_version_id)
         );
end;
$$;

comment on function public.chat_run_answer_withheld(uuid) is
  'True when the caller may not read this run''s answer: a cited source is no longer readable (F24, #555), or the run is not the caller''s own in the scoped organisation, or does not exist. Called by the messages and agent_run_evidence policies and the chat read RPCs.';

revoke execute on function public.chat_run_answer_withheld(uuid) from public, anon, authenticated;
grant execute on function public.chat_run_answer_withheld(uuid) to authenticated;

-- ---------------------------------------------------------------- 1. the run row without its answer
-- A column revoke does nothing while the table grant stands, so the table grant goes and every other
-- column is granted by name (FAQ-0028). A column added later is closed until it is granted here.
revoke select on public.agent_runs from authenticated;
grant select (
  id, organisation_id, conversation_id, requested_by, user_message_id, idempotency_key, expert_key, status,
  data_class, policy_revision, expert_versions, corpus_generations, as_of, answer_status, refusal_reason,
  started_at, completed_at
) on public.agent_runs to authenticated;

-- ---------------------------------------------------------------- 2. the assistant row of a withheld answer
create policy messages_withheld_answer_hidden on public.messages
  as restrictive
  for select to authenticated
  using (
    role <> 'assistant'
    or run_id is null
    or not public.chat_run_answer_withheld(run_id)
  );

-- ---------------------------------------------------------------- 3. the evidence of a withheld answer
-- quoted_text is the text of a source_fact claim, so a row the reader could still read on its own is part of
-- the withheld answer. The helper replaces the per-row readability test: it covers every source the run cites,
-- and the rows without a source version.
alter policy agent_run_evidence_owner_scoped_read on public.agent_run_evidence
  using (
    organisation_id = public.current_organisation_id()
    and public.is_active_member(organisation_id)
    and exists (
      select 1 from public.agent_runs r
       where r.id = agent_run_evidence.run_id
         and r.organisation_id = agent_run_evidence.organisation_id
         and r.requested_by = auth.uid()
    )
    and not public.chat_run_answer_withheld(run_id)
  );

-- ---------------------------------------------------------------- 4. the history without the withheld text
-- `create or replace` of the definition in 20261223070000_chat_history_question_id.sql with one change:
-- bodyText is null when the run's answer is withheld. Its grants are unchanged and restated below.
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
  -- `bodyText` is the answer summary for an assistant row; the claims live on the run. It was written
  -- from the cited sources, so it is withheld with the answer (#555).
  select jsonb_agg(jsonb_build_object(
           'id', m.id,
           'seq', m.seq,
           'role', m.role,
           'bodyText', case
                         when m.role = 'assistant' and m.run_id is not null
                              and public.chat_run_answer_withheld(m.run_id) then null
                         else m.body_text
                       end,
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
