-- T-104 (#628, #629 owner decisions, 2026-12-23): a stored chat answer is the one the server committed.
--
-- A member can call chat_complete_run_v1 directly, and until now it stored whatever answer it was given.
--   * run_audit.commit_run_v1 takes the final answer instead of a fingerprint computed by the caller, and
--     stores its SHA-256. The answer text is still never stored in the audit.
--   * chat_complete_run_v1 computes the same digest and refuses an answer that does not match the run's
--     commit (42501). Without a commit it stores only a claim-free `unavailable` answer.
--   * chat_complete_run_v1 accepts only `chunk` citations; `record` and `form_field` are 22023 (#629).
--
-- Both functions are the bodies on main (20261223071000, 20261120216000) with only those changes, and a
-- row lock on the run in chat_complete_run_v1. commit_run_v1 changes its signature, so the old one is
-- dropped: nothing may commit a fingerprint any more.
--
-- Deploy: this migration first, then the app Worker. Until the new Worker runs, a turn with an audit
-- store ends as `unavailable` and stores nothing: the old Worker's commit is refused, and so is an answer
-- it committed just before this migration.
-- pgTAP: 035 tests 98-108, 096 tests 41, 50a and 50b.

begin;

-- ---------------------------------------------------------------- the digest both sides compute
-- One function, so the two sides cannot drift. jsonb text has one key order and spacing, so how the JSON
-- was written by the caller does not matter. The prefix keeps it apart from the old `fp:` fingerprints.
create function run_audit.answer_digest_v1(p_answer jsonb) returns text
language sql
stable
set search_path = ''
as $fn$
  select 'sha256:' || encode(sha256(convert_to(p_answer::text, 'UTF8')), 'hex');
$fn$;
comment on function run_audit.answer_digest_v1(jsonb) is
  'SHA-256 of an answer''s jsonb text (#628). Called by commit_run_v1 and chat_complete_run_v1 as their owner; no role is granted it.';
revoke all on function run_audit.answer_digest_v1(jsonb)
  from public, anon, authenticated, service_role, toi_run_audit;

-- ---------------------------------------------------------------- the commit
drop function run_audit.commit_run_v1(uuid, uuid, uuid, text, text[], integer[], bigint, text, text, text, text, text, jsonb, jsonb, text[]);

create function run_audit.commit_run_v1(
  p_organisation_id uuid,
  p_run_id uuid,
  p_conversation_id uuid,
  p_expert_key text,
  p_expert_versions text[],
  p_corpus_generations integer[],
  p_policy_revision_delivered bigint,
  p_data_class text,
  p_answer_status text,
  p_answer jsonb,
  p_matrix_revision text,
  p_refusal_marker text,
  p_compose_skipped jsonb,
  p_verifier_route jsonb,
  p_attempt_ids text[]
) returns table (result text, audit_id uuid, committed_at timestamptz)
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  v_run public.agent_runs%rowtype;
  v_attempts integer;
  v_id uuid;
  v_at timestamptz;
begin
  v_run := run_audit.lock_run_v1(p_organisation_id, p_run_id);

  if p_expert_key is distinct from v_run.expert_key
     or (p_conversation_id is not null and p_conversation_id <> v_run.conversation_id) then
    raise exception 'the commit does not describe the stored run' using errcode = '22023';
  end if;

  if exists (select 1 from public.run_audit_commits c
              where c.organisation_id = p_organisation_id and c.run_id = p_run_id) then
    return query select 'already_committed'::text, null::uuid, null::timestamptz;
    return;
  end if;

  -- Audit first, then complete (D-9). After the repeat-commit answer above, so a repeat still gets it.
  if v_run.completed_at is not null then
    raise exception 'the run is already completed: its audit commit comes first' using errcode = '55000';
  end if;

  if p_attempt_ids is null or p_expert_versions is null
     or not coalesce(public.data_class_is_valid(p_data_class), false) then
    raise exception 'attempt ids, expert versions and a data class are required' using errcode = '22023';
  end if;
  if exists (select 1 from unnest(p_expert_versions) as e(tag)
              where e.tag is null or e.tag !~ '^[^[:space:]?]{1,160}$' or e.tag ~ '://') then
    raise exception 'expert versions must be identifiers' using errcode = '22023';
  end if;
  if p_answer is null or jsonb_typeof(p_answer) <> 'object' then
    raise exception 'the final answer is required' using errcode = '22023';
  end if;
  if (p_compose_skipped is not null and not run_audit.skips_are_valid_v1(p_compose_skipped))
     or (p_verifier_route is not null and not run_audit.route_is_valid_v1(p_verifier_route)) then
    raise exception 'route facts carry an unknown or malformed field' using errcode = '22023';
  end if;

  select count(*)::integer into v_attempts
    from public.run_audit_attempts a
   where a.organisation_id = p_organisation_id
     and a.run_id = p_run_id;
  if (v_attempts = 0 and p_refusal_marker is null)
     or exists (select 1 from unnest(p_attempt_ids) as n(attempt_id)
                 where not exists (select 1 from public.run_audit_attempts a
                                    where a.organisation_id = p_organisation_id
                                      and a.run_id = p_run_id
                                      and a.attempt_id = n.attempt_id)) then
    return query select 'missing_attempts'::text, null::uuid, null::timestamptz;
    return;
  end if;

  insert into public.run_audit_commits as c (
    organisation_id, run_id, expert_key, expert_versions, corpus_generations,
    policy_revision_started, policy_revision_delivered, data_class, answer_status,
    answer_fingerprint, matrix_revision, attempt_count, refusal_marker, compose_skipped, verifier_route
  ) values (
    p_organisation_id, p_run_id, v_run.expert_key, p_expert_versions, p_corpus_generations,
    v_run.policy_revision, p_policy_revision_delivered,
    -- Never below the class the run was started with (plan §6.2).
    case when public.data_class_rank(p_data_class) >= public.data_class_rank(v_run.data_class)
         then p_data_class else v_run.data_class end,
    p_answer_status, run_audit.answer_digest_v1(p_answer), p_matrix_revision, v_attempts, p_refusal_marker,
    p_compose_skipped, p_verifier_route
  )
  returning c.id, c.committed_at into v_id, v_at;

  return query select 'committed'::text, v_id, v_at;
end;
$fn$;

comment on function run_audit.commit_run_v1(uuid, uuid, uuid, text, text[], integer[], bigint, text, text, jsonb, text, text, jsonb, jsonb, text[]) is
  'F22: the one commit of a run. Takes the final answer and stores only its SHA-256, which chat_complete_run_v1 checks (#628). Returns committed, already_committed or missing_attempts; a first commit for a completed run is 55000 (D-9). Expert, start revision and minimum data class come from the stored run.';
revoke all on function run_audit.commit_run_v1(uuid, uuid, uuid, text, text[], integer[], bigint, text, text, jsonb, text, text, jsonb, jsonb, text[])
  from public, anon, authenticated, service_role;
grant execute on function run_audit.commit_run_v1(uuid, uuid, uuid, text, text[], integer[], bigint, text, text, jsonb, text, text, jsonb, jsonb, text[])
  to toi_run_audit;

comment on table public.run_audit_commits is
  'Append-only: the one audit commit of a chat run, written after verification and before the answer is stored (F22, #297 D-9). Holds a digest of the answer, never its text.';
comment on column public.run_audit_commits.answer_fingerprint is
  'sha256:<hex> of the final answer, computed by commit_run_v1 (#628). A value that starts with fp: was written before that and proves nothing.';

-- ---------------------------------------------------------------- the delivery gate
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

comment on function public.chat_complete_run_v1(uuid, uuid, jsonb) is
  'The delivery gate, in one transaction: refuses an answer that is not the one committed to the run audit (42501, #628) or that cites anything but chunks (22023, #629), re-authorizes every cited source version against the caller''s current rights (42501 — F24, §9.4), computes data_class as the highest rank among the cited sources, the declared class and the question (§6.2), then writes the run row, the dependency rows and the assistant history row. A run completes once.';
revoke all on function public.chat_complete_run_v1(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.chat_complete_run_v1(uuid, uuid, jsonb) to authenticated;

-- ---------------------------------------------------------------- corrected comments
-- Both said, or implied, that a forged assistant turn cannot be stored. The role check never proved that.
comment on function public.chat_append_user_message_v1(uuid, uuid, text, text, text) is
  'Append the employee''s message to their own conversation. Role is fixed to ''user'' here, so this function cannot write an assistant turn (F17). An assistant turn comes only from chat_complete_run_v1, which a member can also call, so what makes it the server''s is the match with the run audit commit there (#628), not the role. (conversation_id, client_message_id) is unique, so a retry reuses the row instead of doubling the history (plan §9.2).';
comment on table public.messages is
  'The visible chat history, ordered by seq; the browser transcript is never history (F17). Written by chat_append_user_message_v1 and chat_complete_run_v1 only. An assistant row holds the summary of the answer the server committed to the run audit, or the text of a claim-free unavailable answer that had no commit, which nothing vouches for (#628). Rows from before 20261224100000 were not checked.';

commit;
