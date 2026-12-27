-- T-407 (#687), first of four: the owner erases one conversation. ADR-0029.
--
-- A record in toi_control.erasures is what opens the delete guards, for one conversation and only inside
-- the transaction that wrote it. So nothing can be deleted without a record, and a direct delete stays
-- refused, also for the owner.
--
-- Edits no merged migration. chat_run_evidence_immutable is redefined; its only change is the exception.
-- pgTAP: 191_erase_conversation. 096 test 81 pinned the foreign key that is dropped here.

begin;

-- ---------------------------------------------------------------- the record
create table toi_control.erasures (
  id uuid primary key default gen_random_uuid(),
  -- The document, person and organization erasures add their kind in their own migration.
  kind text not null check (kind in ('conversation')),
  organisation_id uuid not null,
  subject_id uuid not null,
  reason text not null check (reason in ('person', 'tenant', 'retention', 'legal')),
  requested_by text not null check (char_length(btrim(requested_by)) between 1 and 200),
  actor_role text not null,
  counts jsonb not null check (jsonb_typeof(counts) = 'object'),
  transaction_id xid8 not null default pg_current_xact_id(),
  erased_at timestamptz not null default now()
);
create index erasures_subject_idx on toi_control.erasures (organisation_id, kind, subject_id);
comment on table toi_control.erasures is
  'Append-only: one row for each erasure (#687, ADR-0029). Holds ids and numbers, never erased content. No foreign key, so the record outlives the organization.';
comment on column toi_control.erasures.requested_by is
  'The operator, not the person whose data is erased. The database cannot verify it.';
comment on column toi_control.erasures.transaction_id is
  'The delete guards accept a delete only in this transaction.';

alter table toi_control.erasures enable row level security;
revoke all on table toi_control.erasures from public, anon, authenticated, service_role, toi_control_plane;

create function toi_control.erasures_append_only() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  raise exception 'erasure records are append-only (#687)' using errcode = '23514';
end;
$$;
create trigger erasures_no_change before update or delete on toi_control.erasures
  for each row execute function toi_control.erasures_append_only();
create trigger erasures_no_truncate before truncate on toi_control.erasures
  for each statement execute function toi_control.erasures_append_only();

-- ---------------------------------------------------------------- the guards
create function toi_control.conversation_erasure_open_v1(p_organisation_id uuid, p_conversation_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from toi_control.erasures e
     where e.kind = 'conversation'
       and e.organisation_id = p_organisation_id
       and e.subject_id = p_conversation_id
       and e.transaction_id = pg_current_xact_id_if_assigned()
  )
$$;

-- On conversations, messages and agent_runs.
create function public.chat_refuse_direct_delete() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_row jsonb;
begin
  if tg_op = 'DELETE' then
    v_row := to_jsonb(old);
    if toi_control.conversation_erasure_open_v1(
         old.organisation_id, coalesce(v_row ->> 'conversation_id', v_row ->> 'id')::uuid) then
      return old;
    end if;
  end if;
  raise exception 'chat rows are deleted only by toi_control.erase_conversation_v1 (#687)' using errcode = '23514';
end;
$$;

create trigger conversations_refuse_delete before delete on public.conversations
  for each row execute function public.chat_refuse_direct_delete();
create trigger messages_refuse_delete before delete on public.messages
  for each row execute function public.chat_refuse_direct_delete();
create trigger agent_runs_refuse_delete before delete on public.agent_runs
  for each row execute function public.chat_refuse_direct_delete();
create trigger conversations_no_truncate before truncate on public.conversations
  for each statement execute function public.chat_refuse_direct_delete();
create trigger messages_no_truncate before truncate on public.messages
  for each statement execute function public.chat_refuse_direct_delete();
create trigger agent_runs_no_truncate before truncate on public.agent_runs
  for each statement execute function public.chat_refuse_direct_delete();

-- Supabase grants service_role every privilege on a new table. The guards refuse it as well.
revoke delete, truncate on table public.conversations, public.messages, public.agent_runs, public.agent_run_evidence
  from public, anon, authenticated, service_role;

-- The erasure deletes evidence while its run is still there, so the run names the conversation.
create or replace function public.chat_run_evidence_immutable()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if tg_op = 'DELETE' and exists (
    select 1 from public.agent_runs r
     where r.id = old.run_id and r.organisation_id = old.organisation_id
       and toi_control.conversation_erasure_open_v1(r.organisation_id, r.conversation_id)
  ) then
    return old;
  end if;
  raise exception 'answer evidence rows are append-only: a new outcome is a new row (§9.4, T-214)'
    using errcode = '23514';
end;
$$;

-- ---------------------------------------------------------------- the keys
-- The plain form also emptied organisation_id, which is not null (#687).
alter table public.agent_runs drop constraint agent_runs_user_message_fk;
alter table public.agent_runs add constraint agent_runs_user_message_fk
  foreign key (user_message_id, organisation_id)
  references public.messages (id, organisation_id) on delete set null (user_message_id);

-- The run audit has no text and stays after its run. Its writers still check the run (lock_run_v1), and
-- the guard above now refuses what these keys refused.
alter table public.run_audit_attempts drop constraint run_audit_attempts_run_fk;
alter table public.run_audit_commits drop constraint run_audit_commits_run_fk;
comment on column public.run_audit_attempts.run_id is
  'The chat run. No foreign key: the audit stays when the conversation is erased (#687).';
comment on column public.run_audit_commits.run_id is
  'The chat run. No foreign key: the audit stays when the conversation is erased (#687).';

-- A rated answer's question is copied into eval_cases (#642). Without this lock, a rating saved during an
-- erasure could store the copy after the erasure had looked for copies.
create function public.eval_case_locks_its_run() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform 1 from public.agent_runs r
    where r.id = new.derived_from_run_id and r.organisation_id = new.organisation_id for key share;
  if not found then
    raise exception 'the rated run does not exist in this organisation' using errcode = '23503';
  end if;
  return new;
end;
$$;
create trigger eval_cases_lock_run before insert on public.eval_cases
  for each row when (new.derived_from_run_id is not null) execute function public.eval_case_locks_its_run();

-- ---------------------------------------------------------------- the erasure
create function toi_control.erase_conversation_v1(
  p_organisation_id uuid,
  p_conversation_id uuid,
  p_reason text,
  p_requested_by text
) returns uuid
language plpgsql volatile security definer set search_path = '' as $$
declare
  v_id uuid;
  v_runs uuid[];
  v_messages uuid[];
  v_cases uuid[];
begin
  if p_organisation_id is null or p_conversation_id is null then
    raise exception 'p_organisation_id and p_conversation_id are required' using errcode = '22023';
  end if;
  if p_reason is null or p_reason not in ('person', 'tenant', 'retention', 'legal') then
    raise exception 'p_reason must be person, tenant, retention or legal' using errcode = '22023';
  end if;
  if p_requested_by is null or char_length(btrim(p_requested_by)) not between 1 and 200 then
    raise exception 'p_requested_by is required (1-200 characters)' using errcode = '22023';
  end if;

  -- Runs first, then the conversation: a run being completed holds its row and then touches the
  -- conversation. With the conversation locked, no message or run can be added to it.
  perform 1 from public.agent_runs r
    where r.conversation_id = p_conversation_id and r.organisation_id = p_organisation_id
    order by r.id for update;
  perform 1 from public.conversations c
    where c.id = p_conversation_id and c.organisation_id = p_organisation_id for update;
  if not found then
    select e.id into v_id from toi_control.erasures e
     where e.kind = 'conversation' and e.organisation_id = p_organisation_id and e.subject_id = p_conversation_id
     order by e.erased_at desc, e.id limit 1;
    if v_id is null then
      raise exception 'no such conversation in this organisation' using errcode = 'P0002';
    end if;
    return v_id;
  end if;

  select coalesce(array_agg(r.id), '{}') into v_runs from public.agent_runs r
   where r.conversation_id = p_conversation_id and r.organisation_id = p_organisation_id;
  select coalesce(array_agg(m.id), '{}') into v_messages from public.messages m
   where m.conversation_id = p_conversation_id and m.organisation_id = p_organisation_id;
  select coalesce(array_agg(c.id), '{}') into v_cases from public.eval_cases c
   where c.organisation_id = p_organisation_id
     and (c.derived_from_run_id = any (v_runs) or c.derived_from_message_id = any (v_messages));

  insert into toi_control.erasures (kind, organisation_id, subject_id, reason, requested_by, actor_role, counts)
  values ('conversation', p_organisation_id, p_conversation_id, p_reason, btrim(p_requested_by), session_user::text,
    jsonb_build_object(
      'messages', cardinality(v_messages),
      'runs', cardinality(v_runs),
      'evidence', (select count(*) from public.agent_run_evidence e where e.run_id = any (v_runs)),
      'feedback', (select count(*) from public.chat_feedback f where f.run_id = any (v_runs)),
      'evalCases', cardinality(v_cases),
      'savedNotesKept', (select count(*) from public.knowledge_submissions s
                          where s.organisation_id = p_organisation_id and s.agent_run_id = any (v_runs))))
  returning id into v_id;

  -- The copied cases stay as rows, because eval results name them.
  update public.eval_cases
     set question = 'Erased with its conversation.', payload = '{}'::jsonb,
         status = 'drafted', approved_by = null, approved_at = null, updated_at = now()
   where organisation_id = p_organisation_id and id = any (v_cases);
  update public.eval_reviews set edits = '{}'::jsonb
   where organisation_id = p_organisation_id and case_id = any (v_cases);

  delete from public.agent_run_evidence where organisation_id = p_organisation_id and run_id = any (v_runs);
  -- Cascades to the answers' messages and to chat_feedback.
  delete from public.agent_runs where organisation_id = p_organisation_id and id = any (v_runs);
  delete from public.messages where organisation_id = p_organisation_id and id = any (v_messages);
  delete from public.conversations where organisation_id = p_organisation_id and id = p_conversation_id;
  return v_id;
end;
$$;
comment on function toi_control.erase_conversation_v1(uuid, uuid, text, text) is
  'Erases one conversation with its messages, runs, answers, evidence and feedback, blanks the eval cases copied from it, and writes one erasure record (#687, ADR-0029). For the database owner only: no role has EXECUTE.';

revoke all on function toi_control.erasures_append_only() from public, anon, authenticated, service_role, toi_control_plane;
revoke all on function toi_control.conversation_erasure_open_v1(uuid, uuid) from public, anon, authenticated, service_role, toi_control_plane;
revoke all on function public.chat_refuse_direct_delete() from public, anon, authenticated, service_role;
revoke all on function public.eval_case_locks_its_run() from public, anon, authenticated, service_role;
revoke all on function toi_control.erase_conversation_v1(uuid, uuid, text, text) from public, anon, authenticated, service_role, toi_control_plane;

commit;
