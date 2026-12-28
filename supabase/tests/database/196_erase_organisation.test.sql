-- T-407 (#687): the owner erases one organization. Slot 196.
-- company1 of the seed is erased; company2 has to stay exactly as it was. Test 1 fails when a table with
-- an organisation_id has no row here: add one, so that the erasure is tested on it.
begin;
create extension if not exists pgtap with schema extensions;

select plan(41);

-- ---------------------------------------------------------------- fixtures
-- The tables of our schemas that have a row of this organization (p_filled) or have none.
create function pg_temp.tables_of(p_org uuid, p_filled boolean) returns text language plpgsql as $$
declare
  v_table regclass;
  v_hit boolean;
  v_found text[] := '{}';
begin
  for v_table in
    select c.oid::regclass from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
      join pg_attribute a on a.attrelid = c.oid and a.attname = 'organisation_id' and not a.attisdropped
     where c.relkind in ('r', 'p') and n.nspname not in ('pg_catalog', 'information_schema') and n.nspname !~ '^pg_'
     order by n.nspname::text, c.relname::text
  loop
    execute format('select exists (select 1 from %s t where t.organisation_id = %L)', v_table, p_org) into v_hit;
    if v_hit = p_filled then v_found := v_found || v_table::text; end if;
  end loop;
  return array_to_string(v_found, ' ');
end;
$$;
-- Every table of our schemas whose rows hold this text, in any column.
create function pg_temp.tables_with(p_mark text) returns text language plpgsql as $$
declare
  v_table regclass;
  v_hit boolean;
  v_found text[] := '{}';
begin
  for v_table in
    select c.oid::regclass from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p') and n.nspname in ('public', 'toi_control', 'toi_identity', 'intake', 'job_api', 'gateway_config')
     order by n.nspname::text, c.relname::text
  loop
    execute format('select exists (select 1 from %s t where t::text ilike %L)', v_table, '%' || p_mark || '%')
      into v_hit;
    if v_hit then v_found := v_found || v_table::text; end if;
  end loop;
  return array_to_string(v_found, ' ');
end;
$$;
-- One digest of every row that names this organization.
create function pg_temp.digest_of(p_org uuid) returns text language plpgsql as $$
declare
  v_table regclass;
  v_part text;
  v_all text := '';
begin
  for v_table in
    select c.oid::regclass from pg_class c join pg_namespace n on n.oid = c.relnamespace
     where c.relkind in ('r', 'p') and n.nspname in ('public', 'toi_control', 'gateway_config')
     order by n.nspname::text, c.relname::text
  loop
    execute format('select md5(coalesce(string_agg(t::text, ''|'' order by t::text), '''')) from %s t where t::text like %L',
      v_table, '%' || p_org || '%') into v_part;
    v_all := v_all || v_part;
  end loop;
  return md5(v_all);
end;
$$;
create function pg_temp.erase(p_slug text default 'company1') returns text language sql as $$
  select o_state || ' ' || array_to_string(o_files_to_delete, ',')
    from toi_control.erase_organisation_v1('11111111-1111-4111-8111-111111111111', p_slug, 'tenant', 'synthetic operator')
$$;

update public.organisations set slug = 'company1' where id = '11111111-1111-4111-8111-111111111111' and slug <> 'company1';
-- d1 is an operator of TerraOI who is a member of company1 only.
insert into auth.users (id, instance_id, aud, role, email, created_at, updated_at) values
  ('19600000-0000-4000-8000-0000000000d1', '00000000-0000-4000-8000-000000000000', 'authenticated', 'authenticated', 'operator196@terraoi.test', now(), now());
insert into public.profiles (id, email, display_name, is_platform_admin) values
  ('19600000-0000-4000-8000-0000000000d1', 'operator196@terraoi.test', 'Synthetic Operator', true);
insert into public.organisation_memberships (organisation_id, user_id, status) values
  ('11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-0000000000d1', 'active');

-- Documents: an upload with everything, an approved note and a submitted form.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, owner_user_id)
select ('19600000-0000-4000-8000-0000000000a' || n)::uuid, '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001',
       (array['upload', 'note', 'form_submission'])[n], '00000000-0000-4000-8000-0000000000a2' from generate_series(1, 3) n;
insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by, data_class, content_hash, object_ref, state, parser_generation, body_text)
select ('19600000-0000-4000-8000-0000000000b' || n)::uuid, '11111111-1111-4111-8111-111111111111', ('19600000-0000-4000-8000-0000000000a' || n)::uuid,
       '51000000-0000-4000-8000-000000000001', 1, '00000000-0000-4000-8000-0000000000a2', 'public', repeat('d' || n, 32),
       'knowledge/11111111-1111-4111-8111-111111111111/uploads/' || n || '/object', 'received', 'v1', 'erase196 document' from generate_series(1, 3) n;
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class, token_count) values
  ('19600000-0000-4000-8000-0000000000c1', '11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-0000000000b1', 0, '{"page":1}', 'erase196 passage', 'public', 3);
insert into public.chunk_embeddings (organisation_id, chunk_id, index_id, index_generation, embedding)
select '11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-0000000000c1', '91000000-0000-4000-8000-000000000001', 1,
       ('[' || array_to_string(array_fill(0.1::real, array[1024]), ',') || ']')::extensions.vector;
insert into public.ingestion_jobs (id, organisation_id, source_version_id, stage, executor, status, data_class, parser_generation, index_generation) values
  ('19600000-0000-4000-8000-0000000000e1', '11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-0000000000b1', 'extract', 'cloud_worker', 'queued', 'public', 'v1', 1);
insert into public.extraction_artifacts (organisation_id, source_version_id, job_id, stage, parser_generation, index_generation, artifact_index, locator, body_text, producer, data_class, fence) values
  ('11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-0000000000b1', '19600000-0000-4000-8000-0000000000e1', 'extract', 'v1', 1, 0, '{"page":1}', 'erase196 page', 'cloud_worker', 'public', 1);
insert into public.knowledge_upload_sessions (organisation_id, collection_id, created_by, idempotency_key, filename, object_ref, max_size_bytes, state, expires_at, source_id, source_version_id) values
  ('11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'erase-196-01', 'erase196.pdf',
   'knowledge/11111111-1111-4111-8111-111111111111/uploads/1/object', 1000, 'completed', now(), '19600000-0000-4000-8000-0000000000a1', '19600000-0000-4000-8000-0000000000b1');
insert into public.knowledge_submissions (organisation_id, collection_id, author_user_id, kind, proposed_text, data_class, state, reviewed_at, reviewer_user_id, source_id, source_version_id) values
  ('11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a2', 'note', 'erase196 note', 'public', 'approved', now(), '00000000-0000-4000-8000-0000000000a1',
   '19600000-0000-4000-8000-0000000000a2', '19600000-0000-4000-8000-0000000000b2');
insert into public.form_submissions (organisation_id, template_id, template_version, created_by, state, values_json, body_text, source_id, source_version_id) values
  ('11111111-1111-4111-8111-111111111111', '80000000-0000-4000-8000-000000000001', 'v1', '00000000-0000-4000-8000-0000000000a2', 'submitted', '{"weather_notes":"erase196"}', 'erase196 form',
   '19600000-0000-4000-8000-0000000000a3', '19600000-0000-4000-8000-0000000000b3');
insert into public.knowledge_review_decisions (organisation_id, source_version_id, decision, reviewer_user_id, reason) values
  ('11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-0000000000b1', 'reject', '00000000-0000-4000-8000-0000000000a1', 'erase196 reason');
insert into public.knowledge_reclass_audits (organisation_id, collection_id, reviewer_user_id, old_data_class, new_data_class, versions_raised, chunks_raised, artifacts_raised, embeddings_removed) values
  ('11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a1', 'public', 'internal', 0, 0, 0, 0);
insert into public.source_authority_changes (organisation_id, source_version_id, old_authority, new_authority, changed_by) values
  ('11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-0000000000b1', 'unclassified', 'company_procedure', '00000000-0000-4000-8000-0000000000a1');
insert into public.source_acl_bindings (organisation_id, source_id, project_id) values
  ('11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-0000000000a1', '41000000-0000-4000-8000-000000000001');
insert into toi_control.synthetic_sources (source_id, organisation_id, marked_via, reason, actor_role) values
  ('19600000-0000-4000-8000-0000000000a1', '11111111-1111-4111-8111-111111111111', 'operator', 'synthetic', 'synthetic');

-- Chat: an answered, cited, rated and audited run, and one that is still going on.
insert into public.conversations (id, organisation_id, user_id, project_id, expert_key) values
  ('19600000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a4', '41000000-0000-4000-8000-000000000001', 'uav-doc-expert');
insert into public.messages (id, organisation_id, conversation_id, role, body_text, data_class) values
  ('19600000-0000-4000-8000-000000000011', '11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-000000000001', 'user', 'erase196 question', 'public');
insert into public.agent_runs (id, organisation_id, conversation_id, user_message_id, requested_by, idempotency_key, expert_key, status, data_class, policy_revision, answer_status, answer_json, completed_at) values
  ('19600000-0000-4000-8000-0000000000f1', '11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-000000000001', '19600000-0000-4000-8000-000000000011', '00000000-0000-4000-8000-0000000000a4',
   'idem-196-1', 'uav-doc-expert', 'answered', 'public', 1, 'answered', '{"dataClass":"public","summary":"erase196 answer"}', now()),
  ('19600000-0000-4000-8000-0000000000f2', '11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-000000000001', null, '00000000-0000-4000-8000-0000000000a4',
   'idem-196-2', 'uav-doc-expert', 'running', 'public', 1, null, null, null);
insert into public.messages (organisation_id, conversation_id, role, body_text, data_class, run_id) values
  ('11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-000000000001', 'assistant', 'erase196 answer', 'public', '19600000-0000-4000-8000-0000000000f1');
insert into public.agent_run_evidence (organisation_id, run_id, claim_id, evidence_kind, source_version_id, chunk_id, quoted_text, data_class) values
  ('11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-0000000000f1', 'c1', 'chunk', '19600000-0000-4000-8000-0000000000b1', '19600000-0000-4000-8000-0000000000c1', 'erase196 quote', 'public');
insert into public.chat_feedback (organisation_id, run_id, user_id, data_class, kind, correction_text) values
  ('11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-0000000000f1', '00000000-0000-4000-8000-0000000000a4', 'public', 'suggest_correction', 'erase196 correction');
insert into public.source_opens (organisation_id, reader_user_id, source_version_id, chunk_id, kind) values
  ('11111111-1111-4111-8111-111111111111', '00000000-0000-4000-8000-0000000000a4', '19600000-0000-4000-8000-0000000000b1', '19600000-0000-4000-8000-0000000000c1', 'citation');
insert into public.run_audit_attempts (organisation_id, run_id, attempt_id, provider_key, chain_position, capability_tier, outcome, matrix_revision, reserved_input_units, reserved_output_units, recorded_at) values
  ('11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-0000000000f1', 'attempt-196', 'synthetic', 0, 'small', 'answered', 'm1', 1, 1, now());
insert into public.run_audit_commits (organisation_id, run_id, expert_key, expert_versions, corpus_generations, policy_revision_started, policy_revision_delivered, data_class, answer_status, answer_fingerprint, attempt_count) values
  ('11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-0000000000f1', 'uav-doc-expert', array['1.0.0'], array[1], 1, 1, 'public', 'answered', 'sha256:synthetic', 1);
insert into public.run_audit_outcomes (organisation_id, run_id, outcome) values
  ('11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-0000000000f1', 'delivered');
insert into public.budget_accounts (organisation_id, daily_ceiling_units, monthly_ceiling_units, concurrent_run_cap, burst_per_user, day_key, month_key) values
  ('11111111-1111-4111-8111-111111111111', 1000, 1000, 1, 1, current_date, to_char(now(), 'YYYY-MM')) on conflict do nothing;
insert into public.budget_reservations (organisation_id, run_id, attempt_id, task, provider_key, max_units, state, day_key, month_key) values
  ('11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-0000000000f1', 'attempt-196', 'compose', 'synthetic', 10, 'reserved', current_date, to_char(now(), 'YYYY-MM'));

-- Evals.
insert into public.eval_cases (id, organisation_id, case_key, expert_key, status, origin, case_type, question, data_class, payload, created_by, drafted_by, drafted_on) values
  ('19600000-0000-4000-8000-000000000021', '11111111-1111-4111-8111-111111111111', 'E-196-1', 'uav-doc-expert', 'drafted', 'expert_written', 'answerable', 'erase196 case', 'public', '{}',
   '00000000-0000-4000-8000-0000000000a2', 'synthetic', current_date);
insert into public.eval_reviews (organisation_id, case_id, reviewer_id, decision, edits) values
  ('11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-000000000021', '00000000-0000-4000-8000-0000000000a1', 'edit', '{"question":"erase196 edit"}');
insert into public.eval_runs (id, organisation_id, expert_key, expert_version, corpus_generation) values
  ('19600000-0000-4000-8000-000000000031', '11111111-1111-4111-8111-111111111111', 'uav-doc-expert', '1.0.0', 'synthetic-196');
insert into public.eval_results (id, organisation_id, run_id, case_id, score) values
  ('19600000-0000-4000-8000-000000000032', '11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-000000000031', '19600000-0000-4000-8000-000000000021', 1);
insert into public.eval_answers (result_id, organisation_id, answer, data_class, input_version_ids) values
  ('19600000-0000-4000-8000-000000000032', '11111111-1111-4111-8111-111111111111', '{"summary":"erase196 eval answer"}', 'public', array['19600000-0000-4000-8000-0000000000b1'::uuid]);
insert into public.eval_marks (organisation_id, run_id, case_id, correct, unsupported_claims, marked_by) values
  ('11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-000000000031', '19600000-0000-4000-8000-000000000021', true, 0, '00000000-0000-4000-8000-0000000000a1');
insert into public.eval_audit_attempts (organisation_id, run_id, case_id, attempt_id, chain_position, capability_tier, outcome, data_class, matrix_revision, reserved_input_units, reserved_output_units, recorded_at) values
  ('11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-000000000031', '19600000-0000-4000-8000-000000000021', 'eval-196', 0, 'small', 'answered', 'public', 'm1', 1, 1, now());
insert into gateway_config.eval_release_tickets (organisation_id, expert_key, expert_version) values
  ('11111111-1111-4111-8111-111111111111', 'uav-doc-expert', '1.0.0');

-- The organization itself.
insert into public.tenant_brand_assets (id, organisation_id, config_version, name, content_type, byte_size, content) values
  ('19600000-0000-4000-8000-000000000041', '11111111-1111-4111-8111-111111111111', 196, 'logo196.svg', 'image/svg+xml', 5, '<svg>');
insert into toi_control.tenant_brand_events (organisation_id, config_version, reason, actor_role, requested_by) values
  ('11111111-1111-4111-8111-111111111111', 1, 'synthetic', 'synthetic', 'synthetic operator');
insert into public.tenant_brands (organisation_id, mode, display_name, descriptor, tagline, report_owner, email_sender_name, document_prefix, support_label, primary_color, on_primary_color, accent_color, logo_asset_id) values
  ('11111111-1111-4111-8111-111111111111', 'powered', 'Erase196', 'Operational Intelligence', '', 'Erase196', 'Erase196', 'ER196', 'Support', '#0B3D2E', '#FFFFFF', '#0B3D2E', '19600000-0000-4000-8000-000000000041')
on conflict do nothing;
insert into public.tenant_services (organisation_id, service_key, enabled)
select '11111111-1111-4111-8111-111111111111'::uuid, e.service_key, true from public.expert_definitions e order by e.expert_key, e.version limit 1 on conflict do nothing;
insert into public.tenant_experts (organisation_id, service_key, expert_key, expert_version)
select '11111111-1111-4111-8111-111111111111'::uuid, e.service_key, e.expert_key, e.version from public.expert_definitions e order by e.expert_key, e.version limit 1 on conflict do nothing;
insert into public.model_providers (provider_key, capability_tier, cost_rank, max_cleared_class, clearance_revision, enabled) values
  ('local_box', 'medium', 1, 'restricted', 1, true) on conflict (provider_key) do nothing;
insert into public.tenant_provider_policy (organisation_id, data_class, provider_key)
select '11111111-1111-4111-8111-111111111111'::uuid, 'public', p.provider_key from public.model_providers p order by p.provider_key limit 1 on conflict do nothing;
insert into public.tenant_invitations (organisation_id, email, role_id, status, invited_by, expires_at)
select '11111111-1111-4111-8111-111111111111', 'invited196@company1.test', r.id, 'pending', '00000000-0000-4000-8000-0000000000a1', now()
  from public.organisation_roles r where r.organisation_id = '11111111-1111-4111-8111-111111111111' and r.key = 'contributor';
insert into public.tenant_entra_issuers (organisation_id, issuer_tenant_id) values
  ('11111111-1111-4111-8111-111111111111', '19600000-0000-4000-8000-000000000051');
insert into toi_control.lifecycle_switch_flips (scope_kind, organisation_id, state, reason, actor_role, requested_by, activation_outcome, invited_email) values
  ('tenant', '11111111-1111-4111-8111-111111111111', 'on', 'synthetic', 'synthetic', 'synthetic operator', 'activated', 'owner1@company1.test');
insert into toi_control.tenant_entitlement_events (organisation_id, service_key, action, reason, actor_role, requested_by)
select '11111111-1111-4111-8111-111111111111'::uuid, s.service_key, 'entitle_service', 'synthetic', 'synthetic', 'synthetic operator' from public.service_definitions s order by s.service_key limit 1;

-- Rows elsewhere that name the organization or its people.
insert into toi_identity.sessions (session_key, user_id, host, expires_at, key_version, access_token_ciphertext, refresh_token_ciphertext, token_expires_at) values
  (repeat('a', 43), '19600000-0000-4000-8000-0000000000d1', 'company1.terraoi.app', now() + interval '1 hour', 'v1', 'v1.' || repeat('A', 16) || '.' || repeat('B', 24), 'v1.' || repeat('A', 16) || '.' || repeat('B', 24), now() + interval '1 hour'),
  (repeat('b', 43), '00000000-0000-4000-8000-0000000000a4', 'company2.terraoi.app', now() + interval '1 hour', 'v1', 'v1.' || repeat('A', 16) || '.' || repeat('B', 24), 'v1.' || repeat('A', 16) || '.' || repeat('B', 24), now() + interval '1 hour');
insert into job_api.worker_credentials (label, token_hash, executor, organisations) values
  ('erase-196-one', repeat('1', 64), 'cloud_worker', array['11111111-1111-4111-8111-111111111111'::uuid]),
  ('erase-196-two', repeat('2', 64), 'cloud_worker', array['11111111-1111-4111-8111-111111111111'::uuid, '22222222-2222-4222-8222-222222222222'::uuid]);
insert into intake.pilot_inquiries (name, email, company, services, ip_hash) values
  ('Synthetic Owner', 'owner1@company1.test', 'Company1', '{uav}', repeat('c', 64)),
  ('Synthetic Other', 'owner2@company2.test', 'Company2', '{uav}', repeat('d', 64));
insert into storage.objects (bucket_id, name) values
  ('knowledge', 'knowledge/11111111-1111-4111-8111-111111111111/uploads/1/object'),
  ('knowledge', 'knowledge/11111111-1111-4111-8111-111111111111/uploads/never-registered/object'),
  ('knowledge', 'knowledge/22222222-2222-4222-8222-222222222222/uploads/1/object');
create temp table t_other as select pg_temp.digest_of('22222222-2222-4222-8222-222222222222') as digest;

-- ---------------------------------------------------------------- 1-11 before, and refused calls
select is(pg_temp.tables_of('11111111-1111-4111-8111-111111111111', false), 'toi_control.erasures', '1 control: every table with an organisation_id has a row of company1');
select throws_ok($$select pg_temp.erase()$$, '55000', null, '2 an organization in use is refused');
update public.organisations set status = 'suspended' where id = '11111111-1111-4111-8111-111111111111';
select throws_ok($$select pg_temp.erase('company2')$$, '22023', null, '3 a slug of another organization is refused');
select throws_ok($$select pg_temp.erase(null)$$, '22023', null, '4 and so is no slug');
select throws_ok($$select * from toi_control.erase_organisation_v1('11111111-1111-4111-8111-111111111111', 'company1', 'other', 'synthetic operator')$$, '22023', null, '5 the reason is one of four words');
select throws_ok($$select * from toi_control.erase_organisation_v1('11111111-1111-4111-8111-111111111111', 'company1', 'tenant', ' ')$$, '22023', null, '6 the operator is required');
select throws_ok($$select * from toi_control.erase_organisation_v1('19600000-0000-4000-8000-0000000000ff', 'company1', 'tenant', 'synthetic operator')$$, 'P0002', null, '7 an unknown organization is refused');
select throws_ok($$delete from public.organisations where id = '11111111-1111-4111-8111-111111111111'$$, '23514', null, '8 a direct delete of the organization is refused');
select throws_ok($$delete from public.source_opens where organisation_id = '11111111-1111-4111-8111-111111111111'$$, '23514', null, '9 and of its open records');
select is((select count(*)::integer from toi_control.erasures), 0, '10 no refused call left a record');
select isnt(pg_temp.tables_with('erase196'), '', '11 control: the texts are found');

-- ---------------------------------------------------------------- 12-30 the erasure
select is(pg_temp.erase(), 'deleting knowledge/11111111-1111-4111-8111-111111111111/uploads/1/object,knowledge/11111111-1111-4111-8111-111111111111/uploads/never-registered/object',
  '12 the first call answers with the files, also of an upload that was never finished');
select is(pg_temp.tables_of('11111111-1111-4111-8111-111111111111', true),
  'run_audit_attempts run_audit_commits run_audit_outcomes toi_control.erasures', '13 only the run audit and the erasure record are left');
select is(pg_temp.tables_with('11111111-1111-4111-8111-111111111111'),
  'run_audit_attempts run_audit_commits run_audit_outcomes toi_control.erasures', '14 no other table names the organization in any column');
select is(pg_temp.tables_with('erase196'), '', '15 none of its texts is left');
select is(pg_temp.tables_with('company1'), '', '16 nor its name or an address of its people');
select is((select count(*)::integer from public.organisations where id = '11111111-1111-4111-8111-111111111111'), 0, '17 the organization is gone');
select is(pg_temp.tables_with('company1.terraoi.app'), '', '18 its host is free, and no session is left on it');
select is((select string_agg(right(u.id::text, 2), ' ' order by u.id) from auth.users u
            where u.id::text like '00000000-0000-4000-8000-0000000000%' or u.id::text like '19600000-%'), 'a4 b1 d1',
  '19 the sign-ins of its people are gone; a member of company2 and an operator of TerraOI keep theirs');
select is((select count(*)::integer from public.profiles where id in ('00000000-0000-4000-8000-0000000000a1', '00000000-0000-4000-8000-0000000000a2', '00000000-0000-4000-8000-0000000000a3')
            and (email is not null or display_name is not null)), 0, '20 their profiles have no name or address');
select is((select email from public.profiles where id = '00000000-0000-4000-8000-0000000000a4'), 'multi@example.test', '21 the member of both keeps the address');
select is((select string_agg(email, ' ') from intake.pilot_inquiries where email like '%@company_.test'), 'owner2@company2.test', '22 its inquiry is gone, and company2''s stays');
select is((select string_agg(label || cardinality(organisations), ' ') from job_api.worker_credentials where label like 'erase-196-%'), 'erase-196-two1', '23 a worker that served only it is gone; a shared one serves company2');
select is((select string_agg(host, ' ') from toi_identity.sessions where session_key in (repeat('a', 43), repeat('b', 43))), 'company2.terraoi.app', '24 the session on company2''s host stays');
select is((select counts from toi_control.erasures where kind = 'organisation'), '{"people":4,"conversations":1,"documents":5,"evalRuns":1}'::jsonb, '25 the record holds numbers only');
select is((select string_agg(kind || ':' || reason || ':' || requested_by, ' ') from toi_control.erasures), 'organisation:tenant:synthetic operator', '26 there is one record');
select is(pg_temp.digest_of('22222222-2222-4222-8222-222222222222'), (select digest from t_other), '27 company2 is exactly as it was');
select isnt((select digest from t_other), md5(''), '28 control: that digest is of real rows');
select throws_ok($$delete from toi_control.erasures$$, '23514', null, '29 the record cannot be deleted');
select throws_ok($$delete from public.run_audit_commits where organisation_id = '11111111-1111-4111-8111-111111111111'$$, '23514', null, '30 nor the run audit');

-- ---------------------------------------------------------------- 31-36 the files, and repeated calls
-- Supabase refuses a direct delete here. The setting ends with this transaction; the owner uses the dashboard.
set local storage.allow_delete_query = 'true';
delete from storage.objects where name = 'knowledge/11111111-1111-4111-8111-111111111111/uploads/1/object';
select is(pg_temp.erase(), 'deleting knowledge/11111111-1111-4111-8111-111111111111/uploads/never-registered/object', '31 the next call answers with what is left');
select is((select count(*)::integer from toi_control.erasures), 1, '32 and adds no record');
delete from storage.objects where name like 'knowledge/11111111-1111-4111-8111-111111111111/%';
select is(pg_temp.erase(), 'deleted ', '33 without files it is deleted');
select is(pg_temp.erase(), 'deleted ', '34 a repeated call answers the same');
select is((select string_agg(kind, ' ' order by kind) from toi_control.erasures), 'organisation organisation_files', '35 with one more record in all');
select is((select count(*)::integer from storage.objects where name like 'knowledge/22222222-%'), 1, '36 company2''s file was never listed or touched');

-- ---------------------------------------------------------------- 37-41 rights, and an organization without data
select is_empty($$
  select r.name || ' ' || f.name
    from unnest(array['anon', 'authenticated', 'service_role', 'toi_control_plane', 'toi_job_api']) r(name)
   cross join unnest(array['toi_control.erase_organisation_v1(uuid, text, text, text)', 'toi_control.organisation_erasure_open_v1(uuid)']) f(name)
   where has_function_privilege(r.name, f.name, 'execute')$$, '37 only the database owner may erase');
select is_empty($$
  select r.name || ' ' || p.name
    from unnest(array['anon', 'authenticated', 'service_role']) r(name) cross join unnest(array['delete', 'truncate']) p(name)
   where has_table_privilege(r.name, 'public.organisations', p.name)$$, '38 no request role may delete an organization');
insert into public.organisations (id, slug, display_name, status) values ('19600000-0000-4000-8000-0000000000aa', 'empty-196', 'Empty 196', 'suspended');
select is((select o_state from toi_control.erase_organisation_v1('19600000-0000-4000-8000-0000000000aa', 'empty-196', 'tenant', 'synthetic operator')), 'deleted', '39 an organization without data is erased in one call');
insert into public.conversations (id, organisation_id, user_id, expert_key) values ('19600000-0000-4000-8000-000000000002', '22222222-2222-4222-8222-222222222222', '00000000-0000-4000-8000-0000000000a4', 'gpr-doc-expert');
select throws_ok($$delete from public.conversations where organisation_id = '22222222-2222-4222-8222-222222222222'$$, '23514', null, '40 inside the same transaction, the guards of another organization stay closed');
select is((select count(*)::integer from public.organisations where id = '22222222-2222-4222-8222-222222222222'), 1, '41 company2 is still there');

select * from finish();
rollback;
