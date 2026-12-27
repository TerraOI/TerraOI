-- T-407 (#687), second of four: the owner erases one document: an upload, an approved note or a
-- submitted form. ADR-0029.
--
-- SQL cannot delete a file in Storage, so this takes two calls of one function. The first erases the text
-- and answers with the files to delete. The second, when no file is left, ends the versions as 'deleted'.
-- A note or a form has no file, so one call ends it.
--
-- Edits no merged migration. Six guards are redefined and one trigger gets a condition, each with
-- one exception that only an erasure record of the current transaction opens. pgTAP: 192_erase_document.

begin;

-- ---------------------------------------------------------------- the record
alter table toi_control.erasures drop constraint erasures_kind_check;
alter table toi_control.erasures add constraint erasures_kind_check
  check (kind in ('conversation', 'document', 'document_files'));
comment on column toi_control.erasures.kind is
  'document: the text is erased. document_files: no file of it is left in Storage.';

create function toi_control.document_erasure_open_v1(p_organisation_id uuid, p_source_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1 from toi_control.erasures e
     where e.kind in ('document', 'document_files')
       and e.organisation_id = p_organisation_id
       and e.subject_id = p_source_id
       and e.transaction_id = pg_current_xact_id_if_assigned()
  )
$$;

create function toi_control.run_cites_open_erasure_v1(p_organisation_id uuid, p_run_id uuid)
returns boolean language sql stable security definer set search_path = '' as $$
  select exists (
    select 1
      from public.agent_run_evidence e
      join public.source_versions v on v.id = e.source_version_id and v.organisation_id = e.organisation_id
     where e.run_id = p_run_id and e.organisation_id = p_organisation_id
       and toi_control.document_erasure_open_v1(v.organisation_id, v.source_id)
  )
$$;

-- ---------------------------------------------------------------- the guards
create or replace function public.source_versions_immutable()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.id is distinct from old.id
     or new.organisation_id is distinct from old.organisation_id
     or new.source_id is distinct from old.source_id
     or new.collection_id is distinct from old.collection_id
     or new.version_number is distinct from old.version_number
     or new.uploaded_by is distinct from old.uploaded_by
     or new.content_hash is distinct from old.content_hash
     or new.parser_generation is distinct from old.parser_generation
     or new.created_at is distinct from old.created_at
  then
    raise exception 'source version % is immutable: a correction creates a new version (§7.2)', old.id
      using errcode = '23514';
  end if;
  -- The erasure of this document may empty its content, and nothing else (#687).
  if (new.object_ref is distinct from old.object_ref
      or new.payload is distinct from old.payload
      or new.body_text is distinct from old.body_text)
     and not (new.state in ('deleting', 'deleted') and new.payload is null and new.body_text is null
              and toi_control.document_erasure_open_v1(old.organisation_id, old.source_id))
  then
    raise exception 'source version % is immutable: a correction creates a new version (§7.2)', old.id
      using errcode = '23514';
  end if;
  if public.data_class_rank(new.data_class) is null
     or public.data_class_rank(new.data_class) < public.data_class_rank(old.data_class)
  then
    raise exception 'a source version''s data class may be raised by a reviewer but never lowered (§6.2)'
      using errcode = '23514';
  end if;
  return new;
end;
$$;

create or replace function public.source_versions_no_resurrection()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  -- Once its files are gone, the erasure turns 'deleting' into 'deleted' (#687).
  if old.state = 'deleting' and new.state = 'deleted'
     and toi_control.document_erasure_open_v1(old.organisation_id, old.source_id) then
    return new;
  end if;
  if old.state in ('deleting', 'deleted') and new.state is distinct from old.state then
    raise exception 'source version % in state % is terminal (§7.3)', old.id, old.state
      using errcode = '23514';
  end if;
  if old.state = 'revoked' and new.state not in ('deleting', 'deleted') then
    raise exception 'a revoked source version % cannot return to service (F14)', old.id
      using errcode = '23514';
  end if;
  return new;
end;
$$;

create or replace function public.knowledge_sources_guard()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare
  v_version_source uuid;
begin
  if TG_OP = 'UPDATE' then
    if new.id is distinct from old.id
       or new.organisation_id is distinct from old.organisation_id
       or new.collection_id is distinct from old.collection_id
       or new.kind is distinct from old.kind
       or (new.external_id is distinct from old.external_id
           and not (new.external_id is null
                    and toi_control.document_erasure_open_v1(old.organisation_id, old.id)))
       or new.created_at is distinct from old.created_at
    then
      raise exception 'knowledge source % identity columns (collection, kind, external id) are immutable; a different document is a different source', old.id
        using errcode = '23514';
    end if;
  end if;
  if new.current_version_id is not null then
    select source_id into v_version_source
      from public.source_versions
     where id = new.current_version_id and organisation_id = new.organisation_id;
    if not found or v_version_source is distinct from new.id then
      -- 23503: the composite FK already put the version in this tenant, so what fails here is
      -- the reference itself — "this version belongs to this source" (F13).
      raise exception 'source % cannot point at version % as its current version (F13)', new.id, new.current_version_id
        using errcode = '23503';
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.knowledge_upload_sessions_guard()
returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
begin
  if new.id is distinct from old.id
     or new.organisation_id is distinct from old.organisation_id
     or new.collection_id is distinct from old.collection_id
     or new.created_by is distinct from old.created_by
     or new.idempotency_key is distinct from old.idempotency_key
     or ((new.filename is distinct from old.filename or new.object_ref is distinct from old.object_ref)
         and not (old.source_id is not null
                  and toi_control.document_erasure_open_v1(old.organisation_id, old.source_id)))
     or new.max_size_bytes is distinct from old.max_size_bytes
     or new.created_at is distinct from old.created_at
  then
    raise exception 'upload session % keeps its tenant, collection, uploader, key and byte bound (§7.2 step 1)', old.id
      using errcode = '23514';
  end if;

  -- #96 clause 2, first half: the grant''s lifetime is fixed when the grant is issued. A stuck upload
  -- is answered by issuing a new session — new id, new object key, new expiry — never by stretching a
  -- key a client may already have written to.
  if new.expires_at is distinct from old.expires_at then
    raise exception 'upload session % keeps its expiry: re-opening an upload issues a new session (§7.2 step 1)', old.id
      using errcode = '23514';
  end if;

  -- #96 clause 2, second half: completed, quarantined, failed and expired are final. The only legal
  -- transition is awaiting_upload -> one of them, which is also exactly what a future expiry sweep
  -- does. Enforced here rather than in one function''s early return, because the definer RPCs, the
  -- pipeline and any later privileged writer all land on the same constraint (§4.3).
  if old.state <> 'awaiting_upload' and new.state is distinct from old.state then
    raise exception 'upload session % is %: only awaiting_upload may change state (§7.2)', old.id, old.state
      using errcode = '23514';
  end if;
  return new;
end;
$$;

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
  if old.completed_at is not null then
    raise exception 'run % is already completed: its answer is history (§9.4)', old.id
      using errcode = '23514';
  end if;
  return new;
end;
$$;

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
  if tg_op = 'UPDATE'
     and new.quoted_text = 'Erased with its source.'
     and to_jsonb(new) - array['quoted_text', 'span_start_char', 'span_end_char']
       = to_jsonb(old) - array['quoted_text', 'span_start_char', 'span_end_char']
     and exists (select 1 from public.source_versions v
                  where v.id = old.source_version_id and v.organisation_id = old.organisation_id
                    and toi_control.document_erasure_open_v1(v.organisation_id, v.source_id))
  then
    return new;
  end if;
  raise exception 'answer evidence rows are append-only: a new outcome is a new row (§9.4, T-214)'
    using errcode = '23514';
end;
$$;

-- The condition is on the trigger, so this migration does not copy the guard's text: #677 changes that text.
drop trigger form_submissions_guard on public.form_submissions;
create trigger form_submissions_guard before insert on public.form_submissions
  for each row execute function public.form_submissions_guard();
create trigger form_submissions_guard_update before update on public.form_submissions
  for each row when (not (
    new.values_json = '{}'::jsonb
    and new.body_text = 'Erased with its source.'
    and to_jsonb(new) - array['values_json', 'body_text'] = to_jsonb(old) - array['values_json', 'body_text']
    and toi_control.document_erasure_open_v1(old.organisation_id, old.source_id)
  )) execute function public.form_submissions_guard();

-- An answer being stored during the erasure would keep a quote. This lock makes it wait, and then refuses it.
create function public.chat_evidence_locks_its_version() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_state text;
begin
  select v.state into v_state from public.source_versions v
   where v.id = new.source_version_id and v.organisation_id = new.organisation_id for key share;
  if v_state in ('deleting', 'deleted') then
    raise exception 'answer withheld: a cited source version is erased' using errcode = '42501';
  end if;
  return new;
end;
$$;
create trigger agent_run_evidence_lock_version before insert on public.agent_run_evidence
  for each row when (new.source_version_id is not null) execute function public.chat_evidence_locks_its_version();

-- Supabase grants service_role every privilege on a new table.
revoke delete, truncate on table public.knowledge_sources, public.source_versions, public.knowledge_chunks,
  public.chunk_embeddings, public.extraction_artifacts, public.ingestion_jobs, public.knowledge_upload_sessions,
  public.knowledge_review_decisions
  from public, anon, authenticated, service_role;

-- ---------------------------------------------------------------- the other four keys of #687
alter table public.knowledge_sources drop constraint knowledge_sources_current_version_fk;
alter table public.knowledge_sources add constraint knowledge_sources_current_version_fk
  foreign key (current_version_id, organisation_id)
  references public.source_versions (id, organisation_id) on delete set null (current_version_id);
alter table public.knowledge_upload_sessions drop constraint knowledge_upload_sessions_source_fk;
alter table public.knowledge_upload_sessions add constraint knowledge_upload_sessions_source_fk
  foreign key (source_id, organisation_id)
  references public.knowledge_sources (id, organisation_id) on delete set null (source_id);
alter table public.knowledge_upload_sessions drop constraint knowledge_upload_sessions_source_version_fk;
alter table public.knowledge_upload_sessions add constraint knowledge_upload_sessions_source_version_fk
  foreign key (source_version_id, organisation_id)
  references public.source_versions (id, organisation_id) on delete set null (source_version_id);
alter table public.extraction_artifacts drop constraint extraction_artifacts_job_fk;
alter table public.extraction_artifacts add constraint extraction_artifacts_job_fk
  foreign key (job_id, organisation_id)
  references public.ingestion_jobs (id, organisation_id) on delete set null (job_id);

-- ---------------------------------------------------------------- the erasure
create function toi_control.erase_document_v1(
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
  end if;

  -- On every call: an eval run that was going on can store its results after the first one.
  update public.eval_cases
     set question = 'Erased with its source.', payload = '{}'::jsonb,
         status = 'drafted', approved_by = null, approved_at = null, updated_at = now()
   where id = any (v_cases);
  update public.eval_reviews set edits = '{}'::jsonb where case_id = any (v_cases);
  update public.eval_results set evidence = '[]'::jsonb
   where organisation_id = p_organisation_id and evidence::text ilike any (v_marks);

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
comment on function toi_control.erase_document_v1(uuid, uuid, text, text) is
  'Erases one document (an upload, an approved note or a submitted form): text, chunks, vectors, artifacts, and what answers and test cases copied from it. Answers with the files to delete in Storage; call it again after that (#687, ADR-0029). For the database owner only: no role has EXECUTE.';

revoke all on function toi_control.document_erasure_open_v1(uuid, uuid) from public, anon, authenticated, service_role, toi_control_plane;
revoke all on function toi_control.run_cites_open_erasure_v1(uuid, uuid) from public, anon, authenticated, service_role, toi_control_plane;
revoke all on function public.chat_evidence_locks_its_version() from public, anon, authenticated, service_role;
revoke all on function toi_control.erase_document_v1(uuid, uuid, text, text) from public, anon, authenticated, service_role, toi_control_plane;

commit;
