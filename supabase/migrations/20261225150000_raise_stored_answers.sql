-- T-213 / #938 (b) (owner decision, 2026-12-25): a class raise also raises the stored answers that cite it.
--
-- An answer takes the highest class of its sources when it is delivered. A later raise of a source left the
-- answer, which quotes that source, with the old class. Now review_reclass_v1 raises it in the same transaction:
--   * agent_runs.data_class, dataClass inside answer_json, and the assistant row in messages;
--   * never down: an answer with the same class or a higher one is not touched;
--   * a revoked version is not raised (#943), so it raises no answer. Its answers stay withheld (#555);
--   * the audit row counts the answers in answers_raised.
--
-- Not changed: agent_run_evidence stays append-only and keeps the class each source had at delivery. The run
-- audit keeps the class it committed. The question keeps its own class. Raises made before this migration are
-- not repeated.
--
-- Three function bodies, each the latest on main with only the changes marked #938 (b):
--   * review_reclass_v1 (20261224200000);
--   * chat_run_immutable (20261120216000): a completed run accepts that raise and nothing else;
--   * chat_complete_run_v1 (20261224100000): reads the cited collections `for share`, as a capture does (#672).
--     Without it, an answer completed during a raise could be stored with the old class.
--
-- Lock order of a completion: its own run, then the collections. A raise never takes a run that is still
-- running, because such a run has no evidence rows, so the two cannot wait for each other.
--
-- Covered by 151_raise_stored_answers and 152_raise_during_answer.

begin;

alter table public.knowledge_reclass_audits
  add column answers_raised integer not null default 0 check (answers_raised >= 0);
comment on column public.knowledge_reclass_audits.answers_raised is
  'Stored answers whose class the raise lifted (#938). 0 for a raise made before 20261225150000.';

-- ---------------------------------------------------------------- the backstop on a completed run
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
  if old.completed_at is not null then
    raise exception 'run % is already completed: its answer is history (§9.4)', old.id
      using errcode = '23514';
  end if;
  return new;
end;
$$;

comment on function public.chat_run_immutable() is
  'Before update on agent_runs: identity is fixed and a completed run is never rewritten (plan §9.4). The one exception is a class raise, in data_class and in the answer together (#938). The delivery gate lives in chat_complete_run_v1; this is the backstop.';
revoke all on function public.chat_run_immutable() from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- the raise
create or replace function public.review_reclass_v1(
  p_organisation_id uuid,
  p_collection_id uuid,
  p_new_data_class text
) returns uuid
language plpgsql volatile security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_collection public.knowledge_collections%rowtype;
  v_old text;
  v_versions int := 0;
  v_chunks int := 0;
  v_artifacts int := 0;
  v_embeddings int := 0;
  v_runs uuid[];
  v_answers int := 0;
  v_audit uuid;
begin
  perform public.set_tenant_scope(p_organisation_id);
  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null or v_organisation is null or not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not public.user_may_review_knowledge(v_organisation) then
    raise exception 'not permitted to reclass knowledge' using errcode = '42501';
  end if;
  if p_new_data_class is null or not public.data_class_is_valid(p_new_data_class) then
    raise exception 'new data class is invalid' using errcode = '22023';
  end if;
  -- #21 constraint 2: restricted is not ingestible in M1 — revoke instead.
  if p_new_data_class = 'restricted' or not public.data_class_is_ingestible_in_m1(p_new_data_class) then
    raise exception 'raising to restricted is refused in M1; revoke the sources instead'
      using errcode = '23514';
  end if;

  select * into v_collection
    from public.knowledge_collections
   where id = p_collection_id
     and organisation_id = v_organisation
   for update;
  if not found then
    raise exception 'no such collection' using errcode = 'P0002';
  end if;
  -- #267 B2 / FAQ-0015: the project-audience check applies on top of the permission for every
  -- caller, knowledge.admin included. A reviewer outside a project cannot reclass its collection.
  if not public.user_in_collection_audience(p_collection_id) then
    raise exception 'not permitted to reclass this collection' using errcode = '42501';
  end if;

  v_old := v_collection.data_class;
  if public.data_class_rank(p_new_data_class) < public.data_class_rank(v_old) then
    raise exception 'a collection data class may be raised but never lowered' using errcode = '23514';
  end if;
  if public.data_class_rank(p_new_data_class) = public.data_class_rank(v_old) then
    -- Idempotent no-op: return a fresh audit id is wrong; refuse with 22023 like duplicate review.
    raise exception 'collection already has this data class' using errcode = '22023';
  end if;
  -- #21 constraint 3: tenant-wide → client_confidential is refused (CHECK + immutable project_id).
  if p_new_data_class = 'client_confidential' and v_collection.project_id is null then
    raise exception 'tenant-wide collections cannot become client_confidential; create a project-scoped collection and re-capture'
      using errcode = '23514';
  end if;

  update public.knowledge_collections
     set data_class = p_new_data_class,
         review_independent = case
           when p_new_data_class = 'client_confidential' then true
           else review_independent
         end,
         updated_at = now()
   where id = p_collection_id
     and organisation_id = v_organisation;

  -- #536: the open jobs, before the versions, which is the workers' order. A finished job is left as it is.
  -- No job can be added meanwhile: capture and dispatch take this collection `for share` first.
  perform 1
     from public.ingestion_jobs j
    where j.organisation_id = v_organisation
      and j.status in ('queued', 'leased', 'running')
      and j.source_version_id in (select v.id from public.source_versions v
                                   where v.organisation_id = v_organisation
                                     and v.collection_id = p_collection_id)
    order by j.id
      for update;
  -- #943: from here on, a revoked version and what hangs on it is left as it is.
  update public.ingestion_jobs j
     set data_class = p_new_data_class
   where j.organisation_id = v_organisation
     and j.status in ('queued', 'leased', 'running')
     and j.source_version_id in (select v.id from public.source_versions v
                                  where v.organisation_id = v_organisation
                                    and v.collection_id = p_collection_id
                                    and v.state <> 'revoked')
     and public.data_class_rank(j.data_class) < public.data_class_rank(p_new_data_class);

  update public.source_versions v
     set data_class = p_new_data_class,
         updated_at = now()
   where v.organisation_id = v_organisation
     and v.collection_id = p_collection_id
     and v.state <> 'revoked'
     and public.data_class_rank(v.data_class) < public.data_class_rank(p_new_data_class);
  get diagnostics v_versions = row_count;

  update public.knowledge_chunks c
     set data_class = p_new_data_class
    from public.source_versions v
   where c.source_version_id = v.id
     and c.organisation_id = v_organisation
     and v.organisation_id = v_organisation
     and v.collection_id = p_collection_id
     and v.state <> 'revoked'
     and public.data_class_rank(c.data_class) < public.data_class_rank(p_new_data_class);
  get diagnostics v_chunks = row_count;

  update public.extraction_artifacts a
     set data_class = p_new_data_class
    from public.source_versions v
   where a.source_version_id = v.id
     and a.organisation_id = v_organisation
     and v.organisation_id = v_organisation
     and v.collection_id = p_collection_id
     and v.state <> 'revoked'
     and public.data_class_rank(a.data_class) < public.data_class_rank(p_new_data_class);
  get diagnostics v_artifacts = row_count;

  -- #21 constraint 4 / E2: drop vectors whose index does not clear the new class.
  with doomed as (
    select e.id
      from public.chunk_embeddings e
      join public.knowledge_chunks c on c.id = e.chunk_id and c.organisation_id = e.organisation_id
      join public.source_versions v on v.id = c.source_version_id and v.organisation_id = c.organisation_id
      join public.embedding_indexes i on i.id = e.index_id and i.organisation_id = e.organisation_id
     where e.organisation_id = v_organisation
       and v.collection_id = p_collection_id
       and v.state <> 'revoked'
       and not (i.cleared_for @> array[p_new_data_class]::text[])
  )
  delete from public.chunk_embeddings e
   using doomed d
   where e.id = d.id;
  get diagnostics v_embeddings = row_count;

  -- #938 (b): the stored answers that cite a version raised above. Locked in id order, so two raises whose
  -- answers overlap wait for each other. An answer that already has this class or a higher one stays as it is.
  v_runs := array(
    select r.id
      from public.agent_runs r
     where r.organisation_id = v_organisation
       and r.id in (select e.run_id
                      from public.agent_run_evidence e
                      join public.source_versions v
                        on v.id = e.source_version_id and v.organisation_id = e.organisation_id
                     where e.organisation_id = v_organisation
                       and v.collection_id = p_collection_id
                       and v.state <> 'revoked')
     order by r.id
       for no key update of r);
  update public.agent_runs r
     set data_class = p_new_data_class,
         answer_json = jsonb_set(r.answer_json, '{dataClass}', to_jsonb(p_new_data_class))
   where r.organisation_id = v_organisation
     and r.id = any (v_runs)
     and public.data_class_rank(r.data_class) < public.data_class_rank(p_new_data_class);
  get diagnostics v_answers = row_count;
  update public.messages m
     set data_class = p_new_data_class
    from public.agent_runs r
   where r.organisation_id = v_organisation
     and r.id = any (v_runs)
     and m.organisation_id = r.organisation_id
     and m.conversation_id = r.conversation_id
     and m.run_id = r.id
     and m.role = 'assistant'
     and public.data_class_rank(m.data_class) < public.data_class_rank(p_new_data_class);

  insert into public.knowledge_reclass_audits (
    organisation_id, collection_id, reviewer_user_id,
    old_data_class, new_data_class,
    versions_raised, chunks_raised, artifacts_raised, embeddings_removed,
    answers_raised
  ) values (
    v_organisation, p_collection_id, v_user,
    v_old, p_new_data_class,
    v_versions, v_chunks, v_artifacts, v_embeddings,
    v_answers
  )
  returning id into v_audit;

  return v_audit;
end;
$$;

comment on function public.review_reclass_v1(uuid, uuid, text) is
  'F13/#21: raise a collection data class and every descendant below it, open ingestion jobs (#536) and the stored answers that cite it (#938) included, in one transaction; E2 drops uncleared vectors. Revoked versions and what hangs on them keep their class (#943).';
revoke all on function public.review_reclass_v1(uuid, uuid, text)
  from public, anon, authenticated, service_role;
grant execute on function public.review_reclass_v1(uuid, uuid, text) to authenticated;

-- ---------------------------------------------------------------- the completion
create or replace function public.chat_complete_run_v1(
  p_organisation_id uuid,
  p_run_id uuid,
  p_answer jsonb
) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_organisation uuid;
  v_user uuid;
  v_status text;
  v_declared text;
  v_class text;
  v_rank integer;
  v_cited uuid[];
  v_expert_versions text[];
  v_corpus_generations integer[];
  v_run record;
  v_committed text;
  v_message_id uuid;
  v_as_of timestamptz;
  v_completed timestamptz := now();
begin
  perform public.set_tenant_scope(p_organisation_id);

  v_organisation := public.current_organisation_id();
  v_user := auth.uid();
  if v_user is null then
    raise exception 'no authenticated user' using errcode = '28000';
  end if;
  if not public.is_active_member(v_organisation) then
    raise exception 'not an active member of this organization' using errcode = '28000';
  end if;
  if not public.chat_actor_may_ask(v_organisation) then
    raise exception 'not permitted to complete a run in this organization' using errcode = '42501';
  end if;
  if p_run_id is null then
    raise exception 'run id is required' using errcode = '22023';
  end if;

  -- Shape first: nothing is written until the answer is at least structurally the contract, so a
  -- malformed payload cannot leave a run half-completed (AGENTS.md §2: Zod at the boundary, and the
  -- same rule applied once more where the row is written).
  if p_answer is null or jsonb_typeof(p_answer) <> 'object' then
    raise exception 'answer must be a json object' using errcode = '22023';
  end if;
  v_status := p_answer->>'status';
  if v_status is null or v_status not in ('answered', 'partial', 'refused', 'unavailable') then
    raise exception 'answer status must be answered, partial, refused or unavailable'
      using errcode = '22023';
  end if;
  v_declared := p_answer->>'dataClass';
  if not public.data_class_is_valid(v_declared) then
    raise exception 'answer dataClass is not one of the four' using errcode = '22023';
  end if;
  if jsonb_typeof(coalesce(p_answer->'claims', 'null'::jsonb)) <> 'array'
     or jsonb_typeof(coalesce(p_answer->'unknowns', 'null'::jsonb)) <> 'array' then
    raise exception 'answer claims and unknowns must both be arrays' using errcode = '22023';
  end if;
  -- `answered` has to be grounded in something the platform can prove, which is the same rule
  -- contracts/answer.ts enforces in TypeScript; stating it here too is deliberate, because this is
  -- the write that makes an answer durable (§12.1, issue #16 N2).
  if v_status = 'answered' and not exists (
    select 1
      from jsonb_array_elements(p_answer->'claims') as cl(value)
     where coalesce(cl.value->>'type', '') <> 'inference'
       and jsonb_typeof(coalesce(cl.value->'evidence', '[]'::jsonb)) = 'array'
       and jsonb_array_length(cl.value->'evidence') > 0
  ) then
    raise exception 'an answered status needs a non-inference claim with evidence'
      using errcode = '22023';
  end if;
  -- Evidence entries are checked before any of them is read as a uuid, so a malformed citation
  -- answers 22023 rather than 22P02 with a cast in the message.
  if exists (
    select 1
      from jsonb_array_elements(p_answer->'claims') as cl(value)
      cross join lateral jsonb_array_elements(coalesce(cl.value->'evidence', '[]'::jsonb)) as ev(value)
     where coalesce(cl.value->>'id', '') !~ '^[A-Za-z0-9_-]{1,128}$'
        -- #629: only a chunk citation has a rule for who may read it, its class and its withholding.
        -- The packet that first emits 'record' or 'form_field' defines that rule before it is accepted.
        or coalesce(ev.value->>'kind', '') <> 'chunk'
        or coalesce(ev.value->>'sourceVersionId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
        or coalesce(ev.value->>'chunkId', '') !~ '^[A-Za-z0-9_-]{1,128}$'
        or coalesce(ev.value->>'quotedText', '') = ''
  ) then
    raise exception 'an evidence reference is malformed or not a chunk citation' using errcode = '22023';
  end if;

  select r.id, r.conversation_id, r.status, r.data_class
    into v_run
    from public.agent_runs r
   where r.id = p_run_id
     and r.organisation_id = v_organisation
     and r.requested_by = v_user
     -- The lock run_audit.lock_run_v1 takes: a commit in progress is finished before it is read below.
     for no key update;
  if not found then
    raise exception 'no such run for this caller' using errcode = '42501';
  end if;
  if v_run.status <> 'running' then
    raise exception 'run is already completed' using errcode = '42501';
  end if;
  if not public.chat_conversation_owned(v_run.conversation_id) then
    raise exception 'no such conversation for this caller' using errcode = '42501';
  end if;

  -- #628: a member can call this function directly, so the answer must be the one the server committed
  -- to the run audit. Without a commit (no audit store bound) only a claim-free unavailable answer is
  -- stored, and nothing vouches for its text.
  select c.answer_fingerprint into v_committed
    from public.run_audit_commits c
   where c.organisation_id = v_organisation
     and c.run_id = p_run_id;
  if found then
    if v_committed is distinct from run_audit.answer_digest_v1(p_answer) then
      raise exception 'answer is not the one committed to the run audit' using errcode = '42501';
    end if;
  elsif v_status <> 'unavailable' or jsonb_array_length(p_answer->'claims') > 0 then
    raise exception 'answer has no run audit commit' using errcode = '42501';
  end if;

  select coalesce(array_agg(distinct (ev.value->>'sourceVersionId')::uuid), '{}'::uuid[])
    into v_cited
    from jsonb_array_elements(p_answer->'claims') as cl(value)
    cross join lateral jsonb_array_elements(coalesce(cl.value->'evidence', '[]'::jsonb)) as ev(value)
   where ev.value->>'kind' = 'chunk';

  -- #938 (b): `for share` meets a class raise. If the raise is first, this waits and reads the raised class
  -- below. If this is first, the raise waits and then finds the answer. Collections in id order.
  perform 1
     from public.knowledge_collections c
    where c.organisation_id = v_organisation
      and c.id in (select sv.collection_id
                     from public.source_versions sv
                    where sv.id = any (v_cited)
                      and sv.organisation_id = v_organisation)
    order by c.id
      for share;

  -- Every cited version has to be a version of this tenant **and** readable by this caller right
  -- now. `source_version_is_readable` is the merged predicate (knowledge_core.sql:464-474): it walks
  -- the collection''s audience and project membership, so a co-worker cannot complete an answer
  -- built from a project corpus they are not in, and the composite FK below is the backstop that
  -- stops a citation naming a version that does not exist (F24, §9.4, §12.4).
  if exists (
    select 1
      from unnest(v_cited) as cited(id)
     where not exists (
       select 1 from public.source_versions sv
        where sv.id = cited.id
          and sv.organisation_id = v_organisation
          and public.source_version_is_readable(cited.id)
     )
  ) then
    raise exception 'answer withheld: a cited source version is not readable by this caller'
      using errcode = '42501';
  end if;

  -- The class of the run, from the dependencies rather than from the caller: greatest of the cited
  -- sources'' classes, what the answer declared, and what the run started with.
  select greatest(
    coalesce((select max(public.data_class_rank(sv.data_class))
                from public.source_versions sv
               where sv.id = any (v_cited)
                 and sv.organisation_id = v_organisation), -1),
    coalesce(public.data_class_rank(v_declared), -1),
    coalesce(public.data_class_rank(v_run.data_class), -1)
  ) into v_rank;
  v_class := case v_rank
    when 0 then 'public'
    when 1 then 'internal'
    when 2 then 'client_confidential'
    when 3 then 'restricted'
    else null
  end;
  if v_class is null then
    raise exception 'could not compute the answer data class' using errcode = '22023';
  end if;

  -- The staleness inputs T-213 reads are validated before they are cast, so a bad array answers
  -- 22023 like every other malformed argument rather than 22P02 with a cast in the message.
  if jsonb_typeof(coalesce(p_answer->'expertVersions', '[]'::jsonb)) <> 'array'
     or jsonb_typeof(coalesce(p_answer->'corpusGenerations', '[]'::jsonb)) <> 'array' then
    raise exception 'expertVersions and corpusGenerations must both be arrays' using errcode = '22023';
  end if;
  if exists (
    select 1 from jsonb_array_elements_text(coalesce(p_answer->'expertVersions', '[]'::jsonb)) as g(element)
     where char_length(g.element) < 1 or char_length(g.element) > 160
  ) or exists (
    select 1 from jsonb_array_elements_text(coalesce(p_answer->'corpusGenerations', '[]'::jsonb)) as g(element)
     where g.element !~ '^[1-9][0-9]*$'
  ) then
    raise exception 'expert versions must be 1-160 characters and corpus generations positive integers'
      using errcode = '22023';
  end if;
  select array_agg(distinct g.element) into v_expert_versions
    from jsonb_array_elements_text(coalesce(p_answer->'expertVersions', '[]'::jsonb)) as g(element);
  select array_agg(distinct g.element::integer) into v_corpus_generations
    from jsonb_array_elements_text(coalesce(p_answer->'corpusGenerations', '[]'::jsonb)) as g(element);

  -- `asOf` is an ISO timestamp in the contract; an unreadable one falls back to now() rather than
  -- aborting a run whose answer is otherwise deliverable, and the guard below never trusts it.
  begin
    v_as_of := (p_answer->>'asOf')::timestamptz;
  exception when others then
    v_as_of := null;
  end;

  -- Round-1 B3: store the *computed* class inside answer_json too, so resume/history never
  -- re-deliver the caller's under-declared dataClass while agent_runs.data_class was raised (§6.2).
  update public.agent_runs
     set status = v_status,
         answer_status = v_status,
         answer_json = jsonb_set(p_answer, '{dataClass}', to_jsonb(v_class)),
         data_class = v_class,
         expert_versions = v_expert_versions,
         corpus_generations = v_corpus_generations,
         as_of = coalesce(v_as_of, now()),
         completed_at = v_completed
   where id = p_run_id
     and organisation_id = v_organisation
     and requested_by = v_user
     and status = 'running';
  if not found then
    raise exception 'run could not be completed' using errcode = '42501';
  end if;

  -- The dependency rows, with each class read from the source it cites. The run row already carries
  -- the computed maximum, so a later edit of a source class cannot make this table''s rows agree by
  -- accident with an answer that was delivered under a different class (§6.2).
  insert into public.agent_run_evidence (
    organisation_id, run_id, claim_id, evidence_kind, source_version_id, chunk_id,
    quoted_text, span_start_char, span_end_char, tool_call_id, record_type, record_id,
    record_version, observed_at, submission_id, field_path, template_version, data_class
  )
  select v_organisation, p_run_id, cl.value->>'id', ev.value->>'kind',
         nullif(coalesce(ev.value->>'sourceVersionId', ''), '')::uuid,
         ev.value->>'chunkId',
         ev.value->>'quotedText',
         nullif(coalesce(ev.value->'span'->>'startChar', ''), '')::integer,
         nullif(coalesce(ev.value->'span'->>'endChar', ''), '')::integer,
         ev.value->>'toolCallId', ev.value->>'recordType', ev.value->>'recordId',
         nullif(coalesce(ev.value->>'recordVersion', ''), '')::bigint,
         nullif(coalesce(ev.value->>'observedAt', ''), '')::timestamptz,
         nullif(coalesce(ev.value->>'submissionId', ''), '')::uuid,
         ev.value->>'fieldPath', ev.value->>'templateVersion',
         coalesce(
           (select sv.data_class from public.source_versions sv
             where sv.id = nullif(coalesce(ev.value->>'sourceVersionId', ''), '')::uuid
               and sv.organisation_id = v_organisation),
           v_class
         )
    from jsonb_array_elements(p_answer->'claims') as cl(value)
    cross join lateral jsonb_array_elements(coalesce(cl.value->'evidence', '[]'::jsonb)) as ev(value);

  -- The assistant half of the history, written by the same call as the answer row: reload needs the
  -- server''s own copy, never the browser''s transcript (F17, F22). The claims and citations of the
  -- answer are read from `answer_json` on the run row by whoever renders the history.
  insert into public.messages (organisation_id, conversation_id, role, body_text, data_class, run_id)
  values (v_organisation, v_run.conversation_id, 'assistant',
          coalesce(nullif(btrim(p_answer->>'summary'), ''), 'No answer.'), v_class, p_run_id)
  returning id into v_message_id;

  update public.conversations
     set last_activity_at = v_completed
   where id = v_run.conversation_id
     and organisation_id = v_organisation;

  return jsonb_build_object(
    'runId', p_run_id,
    'conversationId', v_run.conversation_id,
    'messageId', v_message_id,
    'status', v_status,
    'dataClass', v_class,
    'completedAt', v_completed
  );
end;
$$;

revoke all on function public.chat_complete_run_v1(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.chat_complete_run_v1(uuid, uuid, jsonb) to authenticated;

commit;
