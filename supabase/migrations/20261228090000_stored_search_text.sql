-- T-216 / #1075: the rewritten search text of a follow-up question is stored on its run (plan §8.1 step 5, F30).
--
--   * agent_runs gets the text, its data class and how it was made. All three are null when the question was
--     searched as it was asked.
--   * chat_complete_run_v2 writes them on the caller's running run and then calls chat_complete_run_v1, in one
--     transaction: whatever v1 refuses leaves nothing behind. v1 is unchanged. It stays callable for a Worker
--     that was deployed before this migration.
--   * No role gets the columns and no function returns them. The text can quote an earlier answer whose source
--     was revoked since. A reader added later needs the check of that answer, and its class: a class raise does
--     not reach this text.
--   * Erasing a conversation deletes it with the run (#687). Erasing a document empties it in every conversation
--     with an answer that cited the document, because the text may quote that answer.
--
-- Two bodies are redefined, each the latest on main with only the lines marked #1075 added:
--   chat_run_immutable (20261227040000) and toi_control.erase_document_v1 (20261227080000).
--
-- Covered by 207_stored_search_text.

begin;

alter table public.agent_runs
  add column search_text text,
  add column search_text_data_class text,
  add column search_text_origin text,
  add constraint agent_runs_search_text_whole check (
    num_nulls(search_text, search_text_data_class, search_text_origin) in (0, 3)
    and char_length(search_text) between 1 and 2000
    and public.data_class_is_valid(search_text_data_class)
    and search_text_origin ~ '^[a-z_]{1,40}$');
comment on column public.agent_runs.search_text is
  'What was searched for a follow-up question, when it is not the question itself (F30, #1075). Null for any other run. No role reads it: it can quote an earlier answer that is withheld now.';
comment on column public.agent_runs.search_text_data_class is
  'Highest class of the messages the search text was made from, as it was when the run completed.';
comment on column public.agent_runs.search_text_origin is
  'condensed when a model rewrote the question. Otherwise the reason it did not, and the text is the question after the previous one.';

-- ---------------------------------------------------------------- an erased document
create function public.chat_conversation_cites_erased(p_organisation_id uuid, p_conversation_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
      from public.agent_runs r
      join public.agent_run_evidence e on e.run_id = r.id and e.organisation_id = r.organisation_id
      join public.source_versions v on v.id = e.source_version_id and v.organisation_id = e.organisation_id
      join public.knowledge_sources s on s.id = v.source_id and s.organisation_id = v.organisation_id
     where r.organisation_id = p_organisation_id
       and r.conversation_id = p_conversation_id
       and s.lifecycle_state = 'deleted'
  )
$$;
comment on function public.chat_conversation_cites_erased(uuid, uuid) is
  'True when an answer of the conversation cited a document that is erased now (#687). Such a conversation keeps no search text (#1075).';
revoke all on function public.chat_conversation_cites_erased(uuid, uuid) from public, anon, authenticated, service_role;

create or replace function public.chat_run_immutable()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.id is distinct from old.id
     or new.organisation_id is distinct from old.organisation_id
     or new.conversation_id is distinct from old.conversation_id
     or new.requested_by is distinct from old.requested_by
     or new.idempotency_key is distinct from old.idempotency_key
     or new.expert_key is distinct from old.expert_key
     or new.started_at is distinct from old.started_at
  then
    raise exception 'run % identity is fixed once the run has started (§9.4)', old.id
      using errcode = '23514';
  end if;
  -- #938 (b): the one change a completed run accepts is a higher class, in the column and in the answer
  -- together. Everything else in the row has to stay the same.
  if old.completed_at is not null
     and public.data_class_rank(new.data_class) > public.data_class_rank(old.data_class)
     and new.answer_json is not distinct from jsonb_set(old.answer_json, '{dataClass}', to_jsonb(new.data_class))
     and to_jsonb(new) - array['data_class', 'answer_json'] = to_jsonb(old) - array['data_class', 'answer_json']
  then
    return new;
  end if;
  -- #687: erasing a cited document empties the answer that was written from it.
  if old.completed_at is not null
     and new.answer_json is null
     and to_jsonb(new) - 'answer_json' = to_jsonb(old) - 'answer_json'
     and toi_control.run_cites_open_erasure_v1(old.organisation_id, old.id)
  then
    return new;
  end if;
  -- #1075: the search text of a completed run can only go, and only for an erased document.
  if old.completed_at is not null
     and num_nulls(new.search_text, new.search_text_data_class, new.search_text_origin) = 3
     and to_jsonb(new) - array['search_text', 'search_text_data_class', 'search_text_origin']
       = to_jsonb(old) - array['search_text', 'search_text_data_class', 'search_text_origin']
     and public.chat_conversation_cites_erased(old.organisation_id, old.conversation_id)
  then
    return new;
  end if;
  if old.completed_at is not null then
    raise exception 'run % is already completed: its answer is history (§9.4)', old.id
      using errcode = '23514';
  end if;
  return new;
end;
$$;

-- ---------------------------------------------------------------- the erasure
create or replace function toi_control.erase_document_v1(
  p_organisation_id uuid,
  p_source_id uuid,
  p_reason text,
  p_requested_by text
) returns table (o_erasure_id uuid, o_state text, o_files_to_delete text[])
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_source public.knowledge_sources%rowtype;
  v_versions uuid[];
  v_runs uuid[];
  v_cases uuid[];
  v_files text[];
  v_marks text[];
begin
  if p_organisation_id is null or p_source_id is null then
    raise exception 'p_organisation_id and p_source_id are required' using errcode = '22023';
  end if;
  if p_reason is null or p_reason not in ('person', 'tenant', 'retention', 'legal') then
    raise exception 'p_reason must be person, tenant, retention or legal' using errcode = '22023';
  end if;
  if p_requested_by is null or char_length(btrim(p_requested_by)) not between 1 and 200 then
    raise exception 'p_requested_by is required (1-200 characters)' using errcode = '22023';
  end if;

  -- The lock order of revoke_source_v1 (#688): open jobs, source, versions.
  perform 1 from public.ingestion_jobs j
    where j.organisation_id = p_organisation_id
      and j.status in ('queued', 'leased', 'running')
      and j.source_version_id in (select v.id from public.source_versions v
                                   where v.organisation_id = p_organisation_id and v.source_id = p_source_id)
    order by j.id for update;
  select * into v_source from public.knowledge_sources s
    where s.id = p_source_id and s.organisation_id = p_organisation_id for update;
  if not found then
    raise exception 'no such document in this organisation' using errcode = 'P0002';
  end if;
  if v_source.kind = 'connector' then
    raise exception 'a connector document cannot be erased here: its text also lives in the connected system' using errcode = '0A000';
  end if;
  perform 1 from public.source_versions v
    where v.organisation_id = p_organisation_id and v.source_id = p_source_id
    order by v.version_number for update;
  select coalesce(array_agg(v.id), '{}') into v_versions from public.source_versions v
   where v.organisation_id = p_organisation_id and v.source_id = p_source_id;

  -- A test case or an eval result names the version in its JSON.
  select coalesce(array_agg('%' || v.id || '%'), '{}') into v_marks from unnest(v_versions) as v(id);
  select coalesce(array_agg(c.id), '{}') into v_cases from public.eval_cases c
   where c.organisation_id = p_organisation_id
     and (c.payload::text ilike any (v_marks)
          or exists (select 1 from public.eval_reviews r
                      where r.case_id = c.id and r.edits::text ilike any (v_marks)));

  if v_source.lifecycle_state <> 'deleted' then
    select coalesce(array_agg(distinct e.run_id), '{}') into v_runs from public.agent_run_evidence e
     where e.organisation_id = p_organisation_id and e.source_version_id = any (v_versions);

    insert into toi_control.erasures (kind, organisation_id, subject_id, reason, requested_by, actor_role, counts)
    values ('document', p_organisation_id, p_source_id, p_reason, btrim(p_requested_by), session_user::text,
      jsonb_build_object(
        'versions', cardinality(v_versions),
        'chunks', (select count(*) from public.knowledge_chunks c where c.source_version_id = any (v_versions)),
        'artifacts', (select count(*) from public.extraction_artifacts a where a.source_version_id = any (v_versions)),
        'answers', cardinality(v_runs),
        'evalCases', cardinality(v_cases),
        'citingNotesKept', (select count(*) from public.knowledge_submissions s
                             where s.organisation_id = p_organisation_id and s.cited_source_version_ids && v_versions)))
    returning id into o_erasure_id;

    update public.knowledge_sources
       set lifecycle_state = 'deleted', deleted_at = now(), revoked_at = coalesce(revoked_at, now()),
           current_version_id = null, external_id = null
     where id = p_source_id;
    update public.source_versions
       set state = 'deleting', revoked_at = coalesce(revoked_at, now()),
           payload = null, body_text = null, failure_note = null
     where id = any (v_versions);
    update public.ingestion_jobs
       set status = 'failed', last_error = 'source_erased', lease_token = null, lease_expires_at = null
     where source_version_id = any (v_versions) and status in ('queued', 'leased', 'running');
    delete from public.knowledge_chunks where source_version_id = any (v_versions);  -- and their vectors
    delete from public.extraction_artifacts where source_version_id = any (v_versions);
    update public.knowledge_review_decisions set reason = null where source_version_id = any (v_versions);
    update public.knowledge_upload_sessions set filename = 'Erased document'
     where organisation_id = p_organisation_id and source_id = p_source_id;
    update public.knowledge_submissions set proposed_text = 'Erased with its source.', review_reason = null
     where organisation_id = p_organisation_id and source_id = p_source_id;
    update public.form_submissions set values_json = '{}'::jsonb, body_text = 'Erased with its source.'
     where organisation_id = p_organisation_id and source_id = p_source_id;

    -- An answer that cites the document was written from it. Its readers have not seen it since the
    -- document was revoked (#555); the quotes of its other sources stay.
    update public.agent_run_evidence
       set quoted_text = 'Erased with its source.', span_start_char = null, span_end_char = null
     where organisation_id = p_organisation_id and source_version_id = any (v_versions);
    update public.agent_runs set answer_json = null
     where organisation_id = p_organisation_id and id = any (v_runs) and answer_json is not null;
    update public.messages set body_text = 'Erased with its source.'
     where organisation_id = p_organisation_id and run_id = any (v_runs) and role = 'assistant';
    -- #1075: the next questions of those conversations may have been searched with words of the answer.
    update public.agent_runs
       set search_text = null, search_text_data_class = null, search_text_origin = null
     where organisation_id = p_organisation_id and search_text is not null
       and conversation_id in (select r.conversation_id from public.agent_runs r where r.id = any (v_runs));
  end if;

  -- On every call: an eval run that was going on can store its results after the first one.
  update public.eval_cases
     set question = 'Erased with its source.', payload = '{}'::jsonb,
         status = 'drafted', approved_by = null, approved_at = null, updated_at = now()
   where id = any (v_cases);
  update public.eval_reviews set edits = '{}'::jsonb where case_id = any (v_cases);
  update public.eval_results set evidence = '[]'::jsonb
   where organisation_id = p_organisation_id and evidence::text ilike any (v_marks);
  perform public.erase_eval_answers(p_organisation_id, v_cases, v_versions);

  -- A second upload of the same file has its own object and session (#643).
  select coalesce(array_agg(distinct f.object_ref order by f.object_ref), '{}') into v_files
    from (select v.object_ref from public.source_versions v where v.id = any (v_versions)
          union all
          select u.object_ref from public.knowledge_upload_sessions u
           where u.organisation_id = p_organisation_id and u.source_id = p_source_id) f
    join storage.objects o on o.bucket_id = 'knowledge' and o.name = f.object_ref;

  if cardinality(v_files) = 0
     and exists (select 1 from public.source_versions v where v.id = any (v_versions) and v.state = 'deleting') then
    insert into toi_control.erasures (kind, organisation_id, subject_id, reason, requested_by, actor_role, counts)
    values ('document_files', p_organisation_id, p_source_id, p_reason, btrim(p_requested_by), session_user::text, '{}');
    update public.source_versions set state = 'deleted', object_ref = 'knowledge/erased/' || id
     where id = any (v_versions);
    update public.knowledge_upload_sessions set object_ref = 'knowledge/erased/' || id
     where organisation_id = p_organisation_id and source_id = p_source_id;
  end if;

  select e.id into o_erasure_id from toi_control.erasures e
   where e.kind = 'document' and e.organisation_id = p_organisation_id and e.subject_id = p_source_id
   order by e.erased_at, e.id limit 1;
  o_state := case when cardinality(v_files) = 0 then 'deleted' else 'deleting' end;
  o_files_to_delete := v_files;
  return next;
end;
$$;

-- ---------------------------------------------------------------- the completion
create function public.chat_complete_run_v2(
  p_organisation_id uuid,
  p_run_id uuid,
  p_answer jsonb,
  p_search_text text,
  p_search_text_data_class text,
  p_search_text_origin text
) returns jsonb
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_organisation uuid;
  v_conversation uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();

  if num_nonnulls(p_search_text, p_search_text_data_class, p_search_text_origin) > 0 then
    select r.conversation_id into v_conversation
      from public.agent_runs r
     where r.id = p_run_id and r.organisation_id = v_organisation and r.requested_by = auth.uid();

    -- An erasure holds the document until it commits. So either it is finished and seen below, or it starts
    -- after this transaction and empties what is written here. Documents before the run, as the erasure does.
    perform 1
       from public.knowledge_sources s
      where s.organisation_id = v_organisation
        and s.id in (select v.source_id
                       from public.agent_runs r
                       join public.agent_run_evidence e on e.run_id = r.id and e.organisation_id = r.organisation_id
                       join public.source_versions v on v.id = e.source_version_id and v.organisation_id = e.organisation_id
                      where r.organisation_id = v_organisation and r.conversation_id = v_conversation)
      order by s.id
        for share;

    if not public.chat_conversation_cites_erased(v_organisation, v_conversation) then
      -- No row here is a refusal below: v1 makes every check of the caller and the run.
      update public.agent_runs r
         set search_text = p_search_text,
             search_text_data_class = case
               when public.data_class_rank(p_search_text_data_class) < public.data_class_rank(r.data_class) then r.data_class
               else p_search_text_data_class
             end,
             search_text_origin = p_search_text_origin
       where r.id = p_run_id
         and r.organisation_id = v_organisation
         and r.requested_by = auth.uid()
         and r.status = 'running';
    end if;
  end if;

  return public.chat_complete_run_v1(p_organisation_id, p_run_id, p_answer);
end;
$$;
comment on function public.chat_complete_run_v2(uuid, uuid, jsonb, text, text, text) is
  'chat_complete_run_v1 plus the search text of a follow-up question, its class and how it was made (#1075); nulls when the question was searched as asked. Every check is v1''s, in the same transaction. The class is never below the run''s own.';
revoke all on function public.chat_complete_run_v2(uuid, uuid, jsonb, text, text, text) from public, anon, authenticated, service_role;
grant execute on function public.chat_complete_run_v2(uuid, uuid, jsonb, text, text, text) to authenticated;

commit;
