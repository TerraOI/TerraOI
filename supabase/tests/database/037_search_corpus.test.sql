-- T-114 `search_corpus_v1`: the hybrid reader (full text + vector, reciprocal-rank fusion) under RLS.
-- Plan §8.1–§8.3, §6.2, §4.3; F08, F16; ADR-0008 (SQL returns text, never offsets); the supervisor's
-- slot-and-role ruling on #136 (security invoker, `authenticated` only, no write path), and the two
-- rulings of 2026-11-11 that this file used to assume around: #161 (authority filters refused and never
-- reported applied; `p_effective_on` is a UTC calendar day — assertions 65-70) and #163 / FAQ-0011 (the
-- RPC establishes its own tenant scope as its first statement and is volatile — assertions 71-77, and
-- the re-scoped 30-33). The R-1 ruling on #298 (FAQ-0028, fixed by #468 in
-- 20261209100000_embedding_index_column_privilege.sql) closes `embedding_indexes.provider_key` and
-- `model` to members and makes the RPC name its index columns — assertions 78-83.
--
-- Structure follows 020_knowledge.test.sql and 040_knowledge_uploads.test.sql: every authorization
-- claim is asserted as `authenticated` with a real JWT subject, under a tenant scope established through
-- `set_tenant_scope` (which is also what the RPC now does for itself, so an unscoped call is exercised
-- too — 30, 73-74), so deleting a predicate from the RPC fails a test rather than quietly passing.
-- Calls go through SECURITY INVOKER
-- pg_temp.try_* wrappers that return the SQLSTATE instead of aborting the test transaction, and rows
-- are captured in temp tables created by the role that fills them, so a fixture call never prints an
-- ok line (COORDINATION §6b).
--
-- Fixtures: the merged seed (two tenants, the Site A project audience, one pinned `corpus` generation
-- per tenant at 1024 dimensions) plus search-shaped rows this file adds and rolls back — provision
-- text, one unpublished version, and synthetic one-hot vectors so the vector lane has something
-- rankable to name. All of it is invented for this repository (AGENTS.md §4.7): the hashes are md5 of
-- a marker string, digests of nothing.
--
-- Fixture map, so the assertions can name rows instead of guessing:
--   81…0101 tenant-wide, version published 2024-02-01, text holds "SQ-118", NO vector
--   81…0102 tenant-wide, published now,           text "chainage", vector spike 2 (vector lane's nearest)
--   81…0103 Site A (client_confidential), published now, text "grid", vector spike 3
--   81…0104 `received`, never published, text holds "SQ-121"
--   81…0105 tenant-wide, same version as 0101, text "aircraft", vector spike 3
--   81…0106 tenant-wide, version published 2024-03-05 **23:30 UTC**, text holds "daystamp", NO vector
--   seed 81…0003 tenant-wide published now "aircraft", vector spike 4
--   seed 81…0004 Site A published now "grid", no vector
--   seed 81…0005 Site A published now "aircraft", no vector
--   seed 82…0001 company2, published now, "couplant", vector spike 5 (company2's index)
--   81…0107 / 81…0108 tenant-wide, published now, both "SQ-131" with different values (30 vs 50
--            metres), NO vector — added just before 84-87 (#455), after every earlier case has run
--   81…0109 tenant-wide, published now, model "ZQX-4820M", vector spike 6 — added just before 88-95
--   81…0110 tenant-wide, published now, model "ZQX-4820K", NO vector — added just before 88-95
begin;
create extension if not exists pgtap with schema extensions;

select plan(118);

-- ---------------------------------------------------------------- helpers
create function pg_temp.syn_hash(p_seed text) returns text
language sql immutable as $fn$
  select md5('t114-synthetic-' || p_seed) || md5('t114-synthetic-' || p_seed || '-tail');
$fn$;

create function pg_temp.try_scope(p_organisation_id uuid) returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform public.set_tenant_scope(p_organisation_id);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- SET LOCAL lives for the whole test transaction, so this is how a block reaches a genuinely unscoped
-- call (the merged tenancy migration's own helper, not a session-level reset).
create function pg_temp.try_clear_scope() returns text
language plpgsql security invoker as $fn$
begin
  begin
    perform public.clear_tenant_scope();
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- The RPC, called as the calling role. Returns the SQLSTATE on a refusal and 'ok' when it ran —
-- including when it ran and legitimately found nothing, which is the distinction 63 pins.
create function pg_temp.try_search(p_organisation_id uuid, p_service_keys text[], p_project_id uuid,
                                   p_collection_ids uuid[], p_query_text text, p_vector text,
                                   p_embedding_index_id uuid, p_effective_on date,
                                   p_authority_filters text[], p_limit integer) returns text
language plpgsql security invoker set search_path = public, pg_temp as $fn$
begin
  begin
    perform 1 from public.search_corpus_v1(p_organisation_id, p_service_keys, p_project_id,
      p_collection_ids, p_query_text, p_vector::extensions.vector, p_embedding_index_id,
      p_effective_on, p_authority_filters, p_limit);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

-- One-hot vector against the pinned 1024 dimensions: cosine order is then exactly "which chunk owns
-- which spike", so a test can name the vector lane's first candidate instead of hoping about models.
-- It hands back text, so each call site that reaches the RPC's vector-typed parameter names the type
-- out loud (spike_vector(n)::extensions.vector): Postgres resolves a function call through implicit
-- casts only, so a text expression never finds search_corpus_v1's extensions.vector parameter. The
-- merged 020_knowledge.test.sql:254 and :268 cast the same way at the vector boundary.
create function pg_temp.spike_vector(p_at integer, p_dims integer default 1024) returns text
language plpgsql security invoker as $fn$
declare
  v_body text;
begin
  select string_agg(case when n = p_at then '1' else '0.001' end, ',')
    into v_body from generate_series(1, p_dims) n;
  return '[' || v_body || ']';
end;
$fn$;

-- Temp tables, created as the role that fills them, so the grants and RLS the test exercises are the
-- ones a real request role has (COORDINATION §6b).
set local role authenticated;
create temp table t_out (case_name text, result text);
create temp table t_rows (case_name text, result_status text, evidence_kind text, chunk_id uuid,
                         collection_id uuid, organisation_id uuid, data_class text, lane text,
                         rank int, lexical_rank int, vector_rank int, exact_match boolean, locator jsonb,
                         rrf numeric, diagnostics jsonb);
create temp table t_count (case_name text, n int);
reset role;

-- ---------------------------------------------------------------- fixtures (owner-written: members hold no write grant, B1/§4.3)
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000101', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload', 'synth-search-provision-118', '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000000102', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload', 'synth-search-provision-119', '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000000103', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000002', 'note', null, '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000000104', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload', 'synth-search-unpublished', '00000000-0000-4000-8000-0000000000a1');

insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number,
                                    uploaded_by, data_class, content_hash, object_ref, state,
                                    parser_generation, body_text, published_at) values
  ('71000000-0000-4000-8000-000000000101', '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000101', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', pg_temp.syn_hash('s118'),
   'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000101/v1.pdf',
   'published', 'v1', 'Synthetic provision SQ-118: verify the couplant bottle is sealed and record the aircraft type.', '2024-02-01'),
  ('71000000-0000-4000-8000-000000000102', '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000102', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', pg_temp.syn_hash('s119'),
   'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000102/v1.pdf',
   'published', 'v1', 'Synthetic provision SQ-119: a degraded coupling trace is re-run at the affected chainage.', now()),
  ('71000000-0000-4000-8000-000000000103', '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000103', '51000000-0000-4000-8000-000000000002', 1,
   '00000000-0000-4000-8000-0000000000a1', 'client_confidential', pg_temp.syn_hash('s120'),
   'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000103/v1.json',
   'published', 'v1', 'Synthetic site note SQ-120: the second pass over grid four used the reserve threshold for the aircraft type.', now()),
  ('71000000-0000-4000-8000-000000000104', '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000104', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', pg_temp.syn_hash('unpublished'),
   'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000104/v1.pdf',
   'received', 'v1', 'Synthetic provision SQ-121 captured but never published: readable, not searchable.', null);

insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class) values
  ('81000000-0000-4000-8000-000000000101', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000101', 0,
   '{"page": 18, "section": "Provisions"}', 'Synthetic provision SQ-118: verify the couplant bottle is sealed and record the aircraft type.', 'public'),
  ('81000000-0000-4000-8000-000000000102', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000102', 0,
   '{"page": 19, "section": "Provisions"}', 'Synthetic provision SQ-119: a degraded coupling trace is re-run at the affected chainage.', 'public'),
  ('81000000-0000-4000-8000-000000000103', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000103', 0,
   '{"page": 2, "section": "Site note"}', 'Synthetic site note SQ-120: the second pass over grid four used the reserve threshold for the aircraft type.', 'client_confidential'),
  ('81000000-0000-4000-8000-000000000104', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000104', 0,
   '{"page": 1, "section": "Draft"}', 'Synthetic provision SQ-121 captured but never published: readable, not searchable.', 'public'),
  ('81000000-0000-4000-8000-000000000105', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000101', 1,
   '{"page": 18, "section": "Provisions"}', 'Synthetic run sheet for the same provision: the aircraft type and the reserve threshold for the sortie are recorded before the first pass.', 'public');

-- The #161 day-boundary fixture: one version published at **23:30 UTC** on 2024-03-05. The offset is
-- written into the literal (`23:30:00+00`) on purpose — the ruling is that an asked date means the UTC
-- calendar day, so the row that proves it has to be pinned in UTC as well, or the session's TimeZone
-- would decide which side of the boundary it falls on and the test would be measuring the venue.
-- `daystamp` is a token no other case queries, so this row stays out of every earlier count while
-- remaining readable, published and tenant-wide.
insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000105', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload', 'synth-search-dayboundary', '00000000-0000-4000-8000-0000000000a1');

insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number,
                                    uploaded_by, data_class, content_hash, object_ref, state,
                                    parser_generation, body_text, published_at) values
  ('71000000-0000-4000-8000-000000000105', '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000105', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', pg_temp.syn_hash('dayboundary'),
   'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000105/v1.pdf',
   'published', 'v1', 'Synthetic boundary note SQ-123: the daystamp marker records one late pass.', '2024-03-05 23:30:00+00');

insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class) values
  ('81000000-0000-4000-8000-000000000106', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000105', 0,
   '{"page": 3, "section": "Boundary"}', 'Synthetic boundary note SQ-123: the daystamp marker records one late pass.', 'public');

-- Vectors against each tenant's pinned `corpus` generation. 0101 deliberately has none: that is what
-- makes assertions 8-10 non-vacuous, because the text lane is the only one that can reach that chunk.
insert into public.chunk_embeddings (organisation_id, index_id, chunk_id, index_generation, embedding) values
  ('11111111-1111-4111-8111-111111111111', '91000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000102', 1, pg_temp.spike_vector(2)::extensions.vector),
  ('11111111-1111-4111-8111-111111111111', '91000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000103', 1, pg_temp.spike_vector(3)::extensions.vector),
  ('11111111-1111-4111-8111-111111111111', '91000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000105', 1, pg_temp.spike_vector(3)::extensions.vector),
  ('11111111-1111-4111-8111-111111111111', '91000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000003', 1, pg_temp.spike_vector(4)::extensions.vector),
  ('22222222-2222-4222-8222-222222222222', '92000000-0000-4000-8000-000000000001', '82000000-0000-4000-8000-000000000001', 1, pg_temp.spike_vector(5)::extensions.vector);

-- ---------------------------------------------------------------- 1-6 shape, role and grants
-- #136: this packet is a reader. A definer here would be a query path that outranks the caller's own
-- policies, which is exactly what plan §4.3 refuses for a retrieval RPC.
select is((select count(*)::int from pg_proc p
             join pg_namespace n on n.oid = p.pronamespace
            where n.nspname = 'public' and p.proname = 'search_corpus_v1'), 1::int,
  '1 search_corpus_v1 exists in public — the assertion that fails first until the migration lands (plan §8.2)');

select is((select p.prosecdef from pg_proc p
            where p.oid = 'public.search_corpus_v1(uuid, text[], uuid, uuid[], text, extensions.vector, uuid, date, text[], integer)'::regprocedure),
  false, '2 the RPC is SECURITY INVOKER, so the querying role''s RLS is the authorization boundary (#136, §4.3)');

select is((select exists (select 1 from unnest(coalesce(p.proconfig, '{}'::text[])) cfg
                             where cfg like 'search_path=%' and cfg like '%pg_temp%')
             from pg_proc p
            where p.oid = 'public.search_corpus_v1(uuid, text[], uuid, uuid[], text, extensions.vector, uuid, date, text[], integer)'::regprocedure),
  true, '3 the RPC pins its search_path, so no caller can re-point a helper it relies on (§4.3)');

select is(has_function_privilege('anon', 'public.search_corpus_v1(uuid, text[], uuid, uuid[], text, extensions.vector, uuid, date, text[], integer)', 'execute'),
  false, '4 anon cannot execute it: knowledge is behind sign-in and 001 rule 31 stays closed (§4.2, FAQ-0010)');

select is(has_function_privilege('authenticated', 'public.search_corpus_v1(uuid, text[], uuid, uuid[], text, extensions.vector, uuid, date, text[], integer)', 'execute'),
  true, '5 authenticated holds EXECUTE by full signature: the request-role grant 001 rule 32 allow-lists in this same PR (FAQ-0010)');

select is((select has_table_privilege('authenticated', 'public.knowledge_chunks', 'insert')
             or has_table_privilege('authenticated', 'public.knowledge_chunks', 'update')
             or has_table_privilege('authenticated', 'public.chunk_embeddings', 'delete')),
  false, '6 the reader adds no write path: members still hold no INSERT, UPDATE or DELETE on any knowledge table (#136, B1)');

-- ---------------------------------------------------------------- 7-14 the two lanes and their fusion
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('scope_a1', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
-- Exact lookup first: the provision number matches lexically while the query vector points elsewhere
-- (spike 2 = chunk 0102). Chunk 0101 has no vector, so both lanes score it 1/61 and the documented
-- deterministic-lookup precedence is the only thing that can decide the tie (§8.1 step 4).
insert into t_rows
  select 'exact_first', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array['uav-compliance']::text[], null, null,
         'SQ-118', pg_temp.spike_vector(2)::extensions.vector, '91000000-0000-4000-8000-000000000001', null, null, 10);
-- The same query with no embedding at all: the degraded lane, labelled rather than failed (§8.1 step 6).
insert into t_rows
  select 'lexical_only', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array['uav-compliance']::text[], null, null,
         'SQ-118', null, null, null, null, 10);
-- A term no chunk contains, with a vector: only the vector lane can answer, so a `vector` row here
-- proves the second lane is real and not the first one wearing another label.
insert into t_rows
  select 'vector_only', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array['uav-compliance']::text[], null, null,
         'quadrant', pg_temp.spike_vector(3)::extensions.vector, '91000000-0000-4000-8000-000000000001', null, null, 10);
-- A term several chunks share, so fusion has something to combine.
insert into t_rows
  select 'both_lanes', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array['uav-compliance']::text[], null, null,
         'aircraft', pg_temp.spike_vector(4)::extensions.vector, '91000000-0000-4000-8000-000000000001', null, null, 10);
-- A valid project the caller may read but no collection is bound to: the tenant-wide corpus stays and
-- other projects' corpora drop out (§8.1 step 3: narrowing, never broadening).
insert into t_rows
  select 'project_field_notes', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[],
         '41000000-0000-4000-8000-000000000002', null, 'aircraft', null, null, null, null, 10);
reset role;

select is((select result from t_out where case_name = 'scope_a1'), 'ok',
  '7 an active company1 member scopes to company1, and that scope is what the RPC reads (F03, §4.3)');

select is((select chunk_id from t_rows where case_name = 'exact_first' and rank = 1),
  '81000000-0000-4000-8000-000000000101',
  '8 the provision-number query returns the chunk naming SQ-118 first, before the vector lane''s nearest neighbour (§8.1 step 4)');

select is((select lane || '/' || coalesce(vector_rank::text, 'none') || '/' || exact_match
             from t_rows where case_name = 'exact_first' and rank = 1),
  'lexical/none/true',
  '9 that first row came only from the text lane and carries the exact-lookup marker, so its win is not a vector score wearing another label (§8.2 ranking diagnostics)');

select is((select chunk_id || '/' || lane || '/' || rank from t_rows
            where case_name = 'exact_first' and vector_rank = 1 and evidence_kind = 'chunk'),
  '81000000-0000-4000-8000-000000000102/vector/2',
  '10 the vector lane did run and did rank chunk 0102 first inside its own lane, and the deterministic hit still outranks it (§8.1 step 6, §8.2)');

select is((select locator ->> 'page' from t_rows where case_name = 'exact_first' and rank = 1), '18',
  '11 the row arrives with its page locator, which is what a citation is later built from (F12, F21)');

select is((select count(*)::int from t_rows where case_name = 'vector_only' and evidence_kind = 'chunk'
             and lane = 'vector' and lexical_rank is null) >= 1, true,
  '12 a query the text lane cannot match still returns rows through the pinned index identity, so the hybrid half is not decorative (§8.2)');

select is((select lane from t_rows where case_name = 'both_lanes' and evidence_kind = 'chunk'
            order by rrf desc, rank limit 1), 'both',
  '13 reciprocal-rank fusion puts a chunk both lanes agree on above any single-lane chunk (§8.1 step 6)');

select is((select count(*)::int from t_rows where case_name = 'project_field_notes' and evidence_kind = 'chunk'
             and collection_id = '51000000-0000-4000-8000-000000000002'), 0::int,
  '14 a readable project with nothing bound to it drops the other project''s corpus: p_project_id narrows and never claims a wider audience (§8.1 step 3)');

-- ---------------------------------------------------------------- 15-18 lexical_only is a label, not a loophole
select is((select lane from t_rows where case_name = 'lexical_only' and rank = 1), 'lexical',
  '15 the degraded lane is labelled and still returns the authorized row (§8.1 step 6)');

select is((select (diagnostics ->> 'retrieval_mode') from t_rows where case_name = 'lexical_only' and rank = 1),
  'lexical_only',
  '16 and the diagnostics say so, so reduced search quality is visible to the employee rather than inferred (§8.2, chat.ts retrievalMode)');

select is((select (diagnostics -> 'signals' ->> 'index_unavailable')::boolean
             from t_rows where case_name = 'lexical_only' and rank = 1), true,
  '17 with no query vector the pinned index is reported unavailable instead of quietly skipped (§8.2 index_unavailable)');

select is((select count(*)::int from t_rows where case_name = 'lexical_only'
             and (chunk_id in ('81000000-0000-4000-8000-000000000103', '82000000-0000-4000-8000-000000000001')
                  or organisation_id = '22222222-2222-4222-8222-222222222222')), 0::int,
  '18 the degraded lane is no wider than the hybrid one: no project-restricted chunk, no other tenant''s chunk (§4.2)');

-- ---------------------------------------------------------------- 19-24 cross-tenant
-- The same question shape under a company2 scope, against company2's own pinned index.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_out values ('scope_b1', pg_temp.try_scope('22222222-2222-4222-8222-222222222222'));
insert into t_rows
  select 'b1_foreign_term', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('22222222-2222-4222-8222-222222222222', array[]::text[], null, null,
         'SQ-118', null, null, null, null, 10);
insert into t_rows
  select 'b1_hybrid', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('22222222-2222-4222-8222-222222222222', array[]::text[], null, null,
         'SQ-118', pg_temp.spike_vector(2)::extensions.vector, '92000000-0000-4000-8000-000000000001', null, null, 10);
insert into t_rows
  select 'b1_own_term', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('22222222-2222-4222-8222-222222222222', array['gpr']::text[], null, null,
         'couplant', pg_temp.spike_vector(5)::extensions.vector, '92000000-0000-4000-8000-000000000001', null, null, 10);
insert into t_rows
  select 'b1_foreign_collection', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('22222222-2222-4222-8222-222222222222', array[]::text[], null,
         array['51000000-0000-4000-8000-000000000001']::uuid[], 'couplant', null, null, null, null, 10);
reset role;

select is((select result from t_out where case_name = 'scope_b1'), 'ok',
  '19 the company2 owner can scope to company2 (F03)');

select is((select count(*)::int from t_rows where case_name = 'b1_foreign_term' and evidence_kind = 'chunk'), 0::int,
  '20 the same question from another tenant returns zero evidence rows: SQ-118 exists only in company1''s corpus (§4.2)');

select is((select result_status from t_rows where case_name = 'b1_foreign_term' and rank = 1),
  'no_accessible_evidence',
  '21 and the caller is told which kind of empty this is, in one diagnostics row rather than an empty array (§8.2)');

select is((select count(*)::int from t_rows where case_name = 'b1_hybrid' and evidence_kind = 'chunk'
             and organisation_id = '11111111-1111-4111-8111-111111111111'), 0::int,
  '22 even with both lanes open no company1 row crosses into a company2 answer: RLS is the boundary, not the query text (§4.2, AGENTS.md §4.1)');

select is((select chunk_id from t_rows where case_name = 'b1_own_term' and rank = 1),
  '82000000-0000-4000-8000-000000000001',
  '23 company2''s own corpus answers the same shape of query on the same index shape, so 20 is audience and not a broken reader (§8.1)');

select is((select count(*)::int from t_rows where case_name = 'b1_foreign_collection' and evidence_kind = 'chunk'), 0::int,
  '24 a company1 collection id handed to a company2 caller narrows to nothing instead of opening that tenant (§4.2, §8.2)');

-- ---------------------------------------------------------------- 25-29 project audience
-- 0103 and seed chunks 81…0004/81…0005 sit in company1's Site A (client_confidential) collection.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values ('scope_a2', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_rows
  select 'a2_grid', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'grid', pg_temp.spike_vector(3)::extensions.vector, '91000000-0000-4000-8000-000000000001', null, null, 10);
insert into t_rows
  select 'a2_own', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'SQ-119', null, null, null, null, 10);
insert into t_out values ('a2_narrow_unreadable', pg_temp.try_search('11111111-1111-4111-8111-111111111111',
  array[]::text[], null, array['51000000-0000-4000-8000-000000000002']::uuid[], 'SQ-120', null, null, null, null, 10));
insert into t_rows
  select 'a2_narrow_unreadable_rows', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null,
         array['51000000-0000-4000-8000-000000000002']::uuid[], 'SQ-120', null, null, null, null, 10);
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_rows
  select 'a1_grid', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'grid', pg_temp.spike_vector(3)::extensions.vector, '91000000-0000-4000-8000-000000000001', null, null, 10);
reset role;

select is((select count(*)::int from t_rows where case_name = 'a2_grid' and evidence_kind = 'chunk'
             and chunk_id in ('81000000-0000-4000-8000-000000000103', '81000000-0000-4000-8000-000000000004',
                              '81000000-0000-4000-8000-000000000005')), 0::int,
  '25 a company1 member outside Site A never sees the project-restricted chunks, through either lane (§1.1, §6.2)');

select is((select count(*)::int from t_rows where case_name = 'a1_grid' and evidence_kind = 'chunk'
             and chunk_id = '81000000-0000-4000-8000-000000000103'), 1::int,
  '26 the same query for a Site A member does return them: the audience rule is membership, not a keyword block (§6.2)');

select is((select data_class from t_rows where case_name = 'a1_grid' and chunk_id = '81000000-0000-4000-8000-000000000103'),
  'client_confidential',
  '27 every row carries the chunk''s own data class, so the caller propagates the highest class among its dependencies (§6.2, AGENTS.md §4.4)');

select is((select count(*)::int from t_rows where case_name = 'a2_own' and evidence_kind = 'chunk'
             and chunk_id = '81000000-0000-4000-8000-000000000102') >= 1, true,
  '28 and that member still reads the tenant-wide corpus, so 25 is a narrowing rather than a shut-off (§4.2)');

select is((select count(*)::int from t_rows where case_name = 'a2_narrow_unreadable_rows' and evidence_kind = 'chunk'), 0::int,
  '29 p_collection_ids naming a collection the caller may not read narrows to nothing: it is a filter, never a grant (§8.2)');

-- ---------------------------------------------------------------- 30-34 the scope and membership gates
insert into t_out values ('clear_scope', pg_temp.try_clear_scope());
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values
  ('no_scope', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
     'aircraft', null, null, null, null, 10)),
  ('null_org', pg_temp.try_search(null, array[]::text[], null, null, 'aircraft', null, null, null, null, 10)),
  ('mismatched_org', pg_temp.try_search('22222222-2222-4222-8222-222222222222', array[]::text[], null, null,
     'aircraft', null, null, null, null, 10)),
  ('re_scope', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
reset role;

select is((select result from t_out where case_name = 'no_scope'), 'ok',
  '30 with no pre-existing scope the RPC establishes one itself through set_tenant_scope instead of refusing an unscoped call: that replaces this PR''s first-cut gate, exactly as #163 ruled, and the read it makes is still confined to the one tenant it scoped — which 73 pins with rows rather than with a status code (FAQ-0011, §4.3:245)');

select is((select result from t_out where case_name = 'null_org'), '22023',
  '31 a missing host-derived organization is a bad request, not a scope for the database to guess: the 22023 now comes from set_tenant_scope itself rather than from a gate in this RPC (§8.2, #163)');

select is((select result from t_out where case_name = 'mismatched_org'), '28000',
  '32 a caller cannot select a tenant it does not belong to: p_organisation_id picks among the caller''s own memberships and nothing wider, and the mismatch answers with the same 28000 either way (set_tenant_scope''s membership check or the arrived-scope guard), so neither half is a probe (§4.1, §4.3:245, #163)');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_rows
  select 'a1_regate', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'SQ-119', null, null, null, null, 10);
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a3';
insert into t_out values ('suspended_search', pg_temp.try_search('11111111-1111-4111-8111-111111111111',
  array[]::text[], null, null, 'SQ-119', null, null, null, null, 10));
reset role;

select is((select result from t_out where case_name = 'suspended_search'), '28000',
  '33 a removed membership is refused under a scope an active member established: the scope GUC is not the grant, `auth.uid()` + membership is, and after #163 that is checked twice over — by set_tenant_scope and by this RPC''s own gate (§4.2, AGENTS.md §4.1)');

select is((select count(*)::int from t_rows where case_name = 'a1_regate' and evidence_kind = 'chunk'
             and chunk_id = '81000000-0000-4000-8000-000000000102') >= 1, true,
  '34 the active member still gets rows in the same transaction after that refusal, so 33 is the membership gate and not a broken connection (§4.2)');

-- ---------------------------------------------------------------- 35-42 narrowing, scope claims, and the pinned index
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values ('scope_a2b', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_out values
  ('a2_bad_project', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[],
     '41000000-0000-4000-8000-000000000001', null, 'aircraft', null, null, null, null, 10)),
  ('a2_foreign_project', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[],
     '42000000-0000-4000-8000-000000000001', null, 'aircraft', null, null, null, null, 10)),
  ('a2_unknown_project', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[],
     '00000000-0000-4000-8000-0000000000ff', null, 'aircraft', null, null, null, null, 10)),
  ('unknown_collection', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[], null,
     array['00000000-0000-4000-8000-0000000000fe']::uuid[], 'aircraft', null, null, null, null, 10));
reset role;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('scope_a1c', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_out values
  ('active_index', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
     'aircraft', pg_temp.spike_vector(3), '91000000-0000-4000-8000-000000000001', null, null, 10)),
  ('wrong_dims', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
     'aircraft', '[0.1,0.2,0.3]', '91000000-0000-4000-8000-000000000001', null, null, 10)),
  ('vector_no_index', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
     'aircraft', pg_temp.spike_vector(3), null, null, null, 10)),
  ('foreign_index', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
     'aircraft', pg_temp.spike_vector(3), '92000000-0000-4000-8000-000000000001', null, null, 10));
reset role;

-- Owner-run, exactly as 040_knowledge_uploads.test.sql:411 and :428 do it: a member holds no UPDATE on
-- embedding_indexes, so retiring a generation has to come from the privileged side (§4.3). The scope
-- set above is SET LOCAL for this transaction, so the call below still runs scoped.
update public.embedding_indexes set status = 'retired' where id = '91000000-0000-4000-8000-000000000001';
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('retired_index', pg_temp.try_search('11111111-1111-4111-8111-111111111111',
  array[]::text[], null, null, 'aircraft', pg_temp.spike_vector(3), '91000000-0000-4000-8000-000000000001', null, null, 10));
reset role;
update public.embedding_indexes set status = 'active' where id = '91000000-0000-4000-8000-000000000001';

select is((select result from t_out where case_name = 'a2_bad_project'), '42501',
  '35 a project id the caller is not a member of is an error, not a filter that quietly disappears and widens the search (§8.2)');

select is((select result from t_out where case_name = 'a2_foreign_project'), '42501',
  '36 and so is another tenant''s project id, answered identically, so project ids are not probeable (§4.2)');

select is((select result from t_out where case_name = 'a2_unknown_project'), '42501',
  '37 an unknown project id answers the same way: no widening and no existence oracle (§4.2)');

select is((select result from t_out where case_name = 'unknown_collection'), 'ok',
  '38 a collection id that does not exist is a filter that matches nothing, which is the deliberate contrast with 37 (§8.2)');

select is((select result from t_out where case_name = 'active_index'), 'ok',
  '39 the tenant''s own active generation is accepted, so 40-42 are the identity rule and not a blanket refusal (§8.3)');

select is((select result from t_out where case_name = 'wrong_dims'), '55000',
  '40 a 3-dimension query vector against an index pinned at 1024 is refused: incomparable vectors are not a ranking signal (§12.4, TOI-ADR-13)');

select is((select result from t_out where case_name = 'vector_no_index'), '22023',
  '41 a vector with no pinned identity cannot be searched at all, so it is never compared against a generation nobody chose (§8.3)');

select is((select result from t_out where case_name = 'foreign_index'), '42501',
  '42 another tenant''s index id is not in this scope: RLS answers, and the reader never becomes a tenant probe (§4.2)');

select is((select result from t_out where case_name = 'retired_index'), '55000',
  '43 a retired generation is refused rather than searched at reduced quality: no active pointer, no vector lane (§8.3)');

-- ---------------------------------------------------------------- 44-48 publication and revocation
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('scope_a1d', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_rows
  select 'unpublished', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'SQ-121', null, null, null, null, 10);
insert into t_count select 'readable_unpublished', (select count(*)::int from public.knowledge_chunks
                                                     where id = '81000000-0000-4000-8000-000000000104');
reset role;

update public.knowledge_sources set lifecycle_state = 'revoked', revoked_at = now()
  where id = '61000000-0000-4000-8000-000000000101';

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('scope_a1e', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_rows
  select 'revoked_hybrid', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'SQ-118', pg_temp.spike_vector(2)::extensions.vector, '91000000-0000-4000-8000-000000000001', null, null, 10);
insert into t_rows
  select 'revoked_other', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'chainage', null, null, null, null, 10);
reset role;

select is((select n from t_count where case_name = 'readable_unpublished'), 1::int,
  '44 the chunk of the `received` version really is readable to this caller, so 45 is the publication predicate and not an RLS accident (§7.2 step 8, F13)');

select is((select count(*)::int from t_rows where case_name = 'unpublished' and evidence_kind = 'chunk'
             and chunk_id = '81000000-0000-4000-8000-000000000104'), 0::int,
  '45 retrieval adds `state = published` on top of visibility: a captured version reaches employees only after publication (§8.2, F14)');

select is((select count(*)::int from t_rows where case_name = 'revoked_hybrid' and evidence_kind = 'chunk'
             and chunk_id in ('81000000-0000-4000-8000-000000000101', '81000000-0000-4000-8000-000000000105')), 0::int,
  '46 a revoked source stops returning results in the same session with nothing re-indexed or re-embedded: its chunks are gone from both lanes (F14)');

select is((select (count(*) >= 1)::text from t_rows where case_name = 'revoked_hybrid' and evidence_kind = 'chunk')
          || '/' || (select result_status from t_rows where case_name = 'revoked_hybrid' and rank = 1),
  'true/ok',
  '47 the rest of the corpus still answers and the status is still ok: revoking a source removed rows, it did not break the reader (§8.1)');

select is((select count(*)::int from t_rows where case_name = 'revoked_other' and evidence_kind = 'chunk'
             and chunk_id = '81000000-0000-4000-8000-000000000102'), 1::int,
  '48 a source the caller can still read is unaffected by that revocation, so the reader did not over-react into a shut-off (§8.1)');

-- 46-48 mutated a fixture, so put it back before the effective-date block reads it: the same
-- mutate / assert / restore shape as the retired-index block at :448-454. Without this the 49-53 block
-- contradicts its own comment: 0101 and 0105 are the only material published before 2024-06-01
-- (version 710000000001, published_at 2024-02-01), and 46 had already revoked them. That is why
-- assertion 49 could never pass as this block was written - the fix is the fixture, not the assertion.
update public.knowledge_sources set lifecycle_state = 'active', revoked_at = null
  where id = '61000000-0000-4000-8000-000000000101';

-- ---------------------------------------------------------------- 49-53 effective date and coverage
-- 0101/0105 sit in a version published 2024-02-01; 0103, seed 81…0003 and seed 81…0005 published now.
-- `aircraft` appears in 0101, 0103, 0105, 81…0003 and 81…0005, so an effective date in the middle of
-- that history has to hold the later material back and admit what it cannot know about that date.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('scope_a1f', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_rows
  select 'effective_2024_06', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'aircraft', null, null, date '2024-06-01', null, 10);
insert into t_rows
  select 'effective_2020_01', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'aircraft', null, null, date '2020-01-01', null, 10);
insert into t_rows
  select 'no_effective', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'aircraft', null, null, null, null, 10);
reset role;

select is((select count(*)::int from t_rows where case_name = 'effective_2024_06' and evidence_kind = 'chunk'
             and chunk_id = '81000000-0000-4000-8000-000000000101'), 1::int,
  '49 material published before the effective date is searched, in the past as well as today (§8.2 p_effective_on)');

select is((select count(*)::int from t_rows where case_name = 'effective_2024_06' and evidence_kind = 'chunk'
             and chunk_id in ('81000000-0000-4000-8000-000000000103', '81000000-0000-4000-8000-000000000003',
                              '81000000-0000-4000-8000-000000000005')), 0::int,
  '50 and material published after it is held back: an answer about June 2024 cannot cite a version that did not exist then (§8.2)');

select is((select (diagnostics -> 'signals' ->> 'historical_gap')::boolean
             from t_rows where case_name = 'effective_2024_06' and rank = 1), true,
  '51 the distance between that date and the corpus that exists now is reported instead of hidden (§8.2 historical_gap)');

select is((select result_status from t_rows where case_name = 'effective_2020_01' and rank = 1),
  'coverage_unknown',
  '52 with nothing published at the asked date the honest answer is coverage_unknown, a different claim from no_accessible_evidence (§8.2)');

select is((select count(*)::int from t_rows where case_name = 'no_effective' and evidence_kind = 'chunk') >
          (select count(*)::int from t_rows where case_name = 'effective_2024_06' and evidence_kind = 'chunk'),
  true, '53 dropping the effective date widens back to today''s corpus, so the filter demonstrably did something (§8.2)');

-- ---------------------------------------------------------------- 54-60 bounded arguments and the empty/error split
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('scope_a1g', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_out values
  ('empty_text', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
     '   ', null, null, null, null, 10)),
  ('null_service_keys', pg_temp.try_search('11111111-1111-4111-8111-111111111111', null, null, null,
     'aircraft', null, null, null, null, 10)),
  ('authority_filters', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
     'aircraft', null, null, null, array['regulation']::text[], 10)),
  ('limit_zero', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
     'aircraft', null, null, null, null, 0)),
  ('limit_huge', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
     'aircraft', null, null, null, null, 500)),
  ('malformed_vector', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
     'aircraft', 'not-a-vector', '91000000-0000-4000-8000-000000000001', null, null, 10)),
  ('ran_and_found_nothing', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
     'zzzplacetoken', null, null, null, null, 10));
insert into t_rows
  select 'limit_one', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'aircraft', pg_temp.spike_vector(4)::extensions.vector, '91000000-0000-4000-8000-000000000001', null, null, 1);
reset role;

select is((select result from t_out where case_name = 'empty_text'), '22023',
  '54 a blank question is a bad request: this RPC has no "hand me the corpus" mode (§8.2, §9.2)');

select is((select result from t_out where case_name = 'null_service_keys'), '22023',
  '55 service keys must be stated; an empty array means tenant-wide, while a null would be an unasked-for widening (§8.2)');

select is((select result from t_out where case_name = 'authority_filters'), '22023',
  '56 an authority filter this corpus cannot evaluate is refused rather than accepted and ignored, which is the widening case §8.2 forbids (§7.1)');

select is((select result from t_out where case_name = 'limit_zero') || '/' ||
          (select result from t_out where case_name = 'limit_huge'), '22023/22023',
  '57 the limit is bounded at both ends, so a caller can ask for neither the whole corpus nor nothing (§8.3)');

select is((select count(*)::int from t_rows where case_name = 'limit_one' and evidence_kind = 'chunk'), 1::int,
  '58 p_limit caps the evidence rows at the number the caller asked for (§8.3 final evidence budget)');

select is((select (diagnostics -> 'limits' ->> 'truncated')::boolean
             from t_rows where case_name = 'limit_one' and rank = 1), true,
  '59 and truncation is visible in the diagnostics, because a cap that affected the answer has to be shown (§8.3)');

select is((select result from t_out where case_name = 'malformed_vector') || '/' ||
          (select result from t_out where case_name = 'ran_and_found_nothing'), '22P02/ok',
  '60 a malformed argument raises a database error while a legitimate empty result does not: failure and "nothing you may see" are never the same answer (§8.2 backend_failure)');

-- ---------------------------------------------------------------- 61-63 what the diagnostics may say
select is((select position('51000000-0000-4000-8000-000000000002' in diagnostics::text)
             from t_rows where case_name = 'a2_own' and rank = 1), 0::int,
  '61 the diagnostics of a caller outside Site A never name the collection they cannot read: coverage is counts and flags, not an inventory (§8.2, AGENTS.md §4.2)');

select is((select (diagnostics -> 'signals' ->> 'max_data_class')
             from t_rows where case_name = 'a1_grid' and rank = 1), 'client_confidential',
  '62 the diagnostics report the highest class among the rows returned, which is what the gateway clears a model call against (§6.2, §12.4)');

select is((select count(*)::int from t_rows where case_name = 'b1_foreign_term'
             and evidence_kind = 'diagnostics'), 1::int,
  '63 exactly one diagnostics row accompanies an empty result, so the caller never has to guess between empty and failed (§8.2)');

-- ---------------------------------------------------------------- 64 the vector lane names pgvector right
-- pgTAP fails here by *name*, and that is the whole point of the assertion. A misspelled distance
-- function inside the RPC is a plan-time `function ... does not exist` (42883) that only surfaces on
-- the first call opening the vector lane - CI saw exactly that on 2026-11-11 - and a scratch harness
-- whose stand-in declares whatever name the migration asked for cannot see it at all. These three are
-- also the procedures the operators <->, <=> and <#> resolve to. Which one runs is decided by the
-- resolved index row's `metric` and never by a default, because incomparable vectors are refused
-- rather than averaged (§12.4, TOI-ADR-13; assertion 40 pins the dimension half).
select ok(
      to_regprocedure('extensions.l2_distance(extensions.vector, extensions.vector)') is not null
  and to_regprocedure('extensions.cosine_distance(extensions.vector, extensions.vector)') is not null
  and to_regprocedure('extensions.vector_negative_inner_product(extensions.vector, extensions.vector)') is not null
  and to_regprocedure('extensions.vector_l2_distance(extensions.vector, extensions.vector)') is null
  and to_regprocedure('extensions.vector_cosine_distance(extensions.vector, extensions.vector)') is null,
  '64 pgvector exports exactly the distance functions the vector lane calls and not the vector_-prefixed names it does not have, so a future rename fails by name here instead of at the first vector query (§8.3, §12.4)');

-- ---------------------------------------------------------------- 65-70 the supervisor's rulings on #161
-- #161 was answered on 2026-11-11 while this PR was open, with one precision about time zones. These
-- assertions are *added*, and 49-53 and 56 are left standing exactly as they were: the rulings confirm
-- the shape those assertions already pinned and settle the boundary they had left to the session.
-- 65/66 are the day boundary the answer asks for; 67 is `historical_gap` measured at that boundary;
-- 68/69 are the second half of (A) that 56 does not cover — `NULL` and `'{}'` are accepted, and the
-- flag stays false in a run that *succeeded*; 70 keeps 51 and 67 honest by showing the flag is false
-- when nothing was published later.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values ('scope_a1h', pg_temp.try_scope('11111111-1111-4111-8111-111111111111'));
insert into t_rows
  select 'boundary_same_day', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'daystamp', null, null, date '2024-03-05', null, 10);
insert into t_rows
  select 'boundary_prev_day', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'daystamp', null, null, date '2024-03-04', null, 10);
insert into t_rows
  select 'effective_future', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'aircraft', null, null, date '2100-01-01', null, 10);
-- The accepted half of (A): an empty authority array is a stated "no filter", not a filter to drop.
insert into t_out values ('empty_authority', pg_temp.try_search('11111111-1111-4111-8111-111111111111',
  array[]::text[], null, null, 'daystamp', null, null, date '2024-03-05', array[]::text[], 10));
insert into t_rows
  select 'empty_authority_rows', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'daystamp', null, null, date '2024-03-05', array[]::text[], 10);
reset role;

select is((select count(*)::int from t_rows where case_name = 'boundary_same_day' and evidence_kind = 'chunk'
             and chunk_id = '81000000-0000-4000-8000-000000000106'), 1::int,
  '65 a version published at 23:30 UTC on 2024-03-05 IS searched when the caller asks about 2024-03-05: the date names the UTC calendar day, not a session-time-zone midnight (#161 (D))');

select is((select count(*)::int from t_rows where case_name = 'boundary_prev_day' and evidence_kind = 'chunk'
             and chunk_id = '81000000-0000-4000-8000-000000000106'), 0::int,
  '66 the same version is NOT available to a caller asking about 2024-03-04: the boundary is UTC midnight, and 65+66 together are why `cast(published_at as date)` is not good enough (#161 (D))');

select is((select (diagnostics -> 'signals' ->> 'historical_gap')::boolean
             from t_rows where case_name = 'boundary_prev_day' and rank = 1), true,
  '67 and the version held back by that boundary is reported as a gap, because readable material published after the asked day exists in scope (#161 (D))');

select is((select result from t_out where case_name = 'empty_authority'), 'ok',
  '68 an empty p_authority_filters array means "no filter" and is accepted: 56 refuses a non-empty one, and only both halves together are the ruled behaviour (#161 (A))');

select is((select diagnostics -> 'filters' ->> 'authority_filters_applied'
             from t_rows where case_name = 'empty_authority_rows' and rank = 1) || '/' ||
           (select diagnostics -> 'filters' ->> 'authority_filters_applied'
             from t_rows where case_name = 'boundary_same_day' and rank = 1), 'false/false',
  '69 authority_filters_applied is false in a run that *succeeded*, whether the caller passed NULL (65) or an empty array (68) — the diagnostics cannot report a filter this corpus does not have as applied (#161 (A))');

select is((select (diagnostics -> 'signals' ->> 'historical_gap')::boolean
             from t_rows where case_name = 'effective_future' and rank = 1), false,
  '70 with an effective date past every published version the gap flag is false, so 51 and 67 report a measured distance rather than a constant true (#161 (D))');

-- ---------------------------------------------------------------- 71-77 the supervisor's ruling on #163 / FAQ-0011
-- The tenant scope used to be a precondition this RPC refused to work without; #163 ruled the plan's own
-- shape instead (§4.3:245-247): the RPC establishes the scope itself, as its first statement, from the
-- server-supplied `p_organisation_id` and the caller's own identity. One existing assertion had to
-- change because of that — 30, whose premise ("no scope, so refuse") stopped being the honest claim — and
-- these pins are what keeps the new shape from being a way to smuggle a tenant in: the argument selects
-- among the caller's own memberships, the merged `set_tenant_scope` membership check decides, a scope
-- already carried by the transaction is not re-pointed, and the volatility promise is written down.
--
-- Seed user `00000000-0000-4000-8000-0000000000a4` is an active member of **both** tenants
-- (`supabase/seed.sql:58, :60`), which is what makes 75-77 non-vacuous: no fixture has to be mutated to
-- reach the guard, and membership alone cannot explain the refusal.
select is(p.provolatile::text, 'v',
  '71 the RPC is VOLATILE, not stable: its first statement calls set_tenant_scope, whose set_config is volatile, so `stable` would be a promise the planner is entitled to rely on inside one statement and the reader would be lying about it (#163 rule 4, pinned by full signature)')
  from pg_proc p
 where p.oid = 'public.search_corpus_v1(uuid, text[], uuid, uuid[], text, extensions.vector, uuid, date, text[], integer)'::regprocedure;

select ok(position('perform public.set_tenant_scope(p_organisation_id);' in p.prosrc) between 1 and position('return query' in p.prosrc),
  '72 and that call sits in the body before the query that reads anything, so a scope exists by the time the first tenant table is reached: an unscoped corpus read is structurally impossible here, not merely declined (FAQ-0011, #163 rule 2)')
  from pg_proc p
 where p.oid = 'public.search_corpus_v1(uuid, text[], uuid, uuid[], text, extensions.vector, uuid, date, text[], integer)'::regprocedure;

-- 73-74: a self-scoping call reads exactly the tenant it named, and only for a caller that belongs to it.
insert into t_out values ('clear_scope_2', pg_temp.try_clear_scope());
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_rows
  select 'a1_selfscoped_company1', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'aircraft', null, null, null, null, 10);
insert into t_out values ('a1_selfscoped_company2', pg_temp.try_search('22222222-2222-4222-8222-222222222222',
  array[]::text[], null, null, 'couplant', null, null, null, null, 10));
reset role;

select is((select (count(*) > 0)::text from t_rows where case_name = 'a1_selfscoped_company1' and evidence_kind = 'chunk') || '/' ||
          (select count(*)::int from t_rows where case_name = 'a1_selfscoped_company1' and evidence_kind = 'chunk'
             and organisation_id is distinct from '11111111-1111-4111-8111-111111111111'::uuid), 'true/0',
  '73 the self-scoped call really answered (rows, not just a status) and every row carries the tenant it named: establishing a scope is not the same as widening a read (§4.1, FAQ-0011)');

select is((select result from t_out where case_name = 'a1_selfscoped_company2'), '28000',
  '74 unscoped and naming a tenant the caller is not a member of still raises (28000): the argument never confers membership, which is the sentence §4.3:245 hangs the whole pattern on (#163 rule 2)');

-- 75-77: the guard the ruling keeps, on a caller that *could* lawfully choose either tenant.
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a4';
insert into t_out values
  ('a4_scope_company1', pg_temp.try_scope('11111111-1111-4111-8111-111111111111')),
  ('a4_match_company1', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
     'aircraft', null, null, null, null, 10)),
  ('a4_switch_to_company2', pg_temp.try_search('22222222-2222-4222-8222-222222222222', array[]::text[], null, null,
     'couplant', null, null, null, null, 10)),
  ('a4_still_company1', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
     'aircraft', null, null, null, null, 10));
insert into t_rows
  select 'a4_after_refusal', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'aircraft', null, null, null, null, 10);
reset role;

select is((select result from t_out where case_name = 'a4_scope_company1') || '/' ||
          (select result from t_out where case_name = 'a4_match_company1'), 'ok/ok',
  '75 the dual-membership caller works normally under the scope it arrived with, so 76 is the mismatch and not a refusal of this user or of company2 (#163)');

select is((select result from t_out where case_name = 'a4_switch_to_company2'), '28000',
  '76 and the pre-existing scope is not an argument to override: a4 may lawfully choose company2 at all, but not from inside a transaction another RPC already scoped to company1 — the guard the ruling asks for, answered with the class set_tenant_scope itself uses so the two refusals are indistinguishable (§4.1, #163)');

select is((select result from t_out where case_name = 'a4_still_company1') || '/' ||
          (select (count(*) > 0)::text from t_rows where case_name = 'a4_after_refusal' and evidence_kind = 'chunk'
             and organisation_id = '11111111-1111-4111-8111-111111111111'::uuid) || '/' ||
          (select count(*)::int from t_rows where case_name = 'a4_after_refusal' and evidence_kind = 'chunk'
             and organisation_id = '22222222-2222-4222-8222-222222222222'::uuid),
  'ok/true/0', '77 the refusal is a refusal, not a re-point: after it the transaction is still company1-scoped and still answers for company1 alone, so a denied call cannot leave the session looking at the other tenant (FAQ-0011 rule 3)');

-- ---------------------------------------------------------------- 78-83 the R-1 ruling on #298 (#468)
-- Provider identity is tenant-admin-only (plan §9.3), so 20261209100000 closes
-- `embedding_indexes.provider_key` and `model` to `authenticated` at the column level (FAQ-0028) and
-- rewrites this RPC's index read to name its columns. 78-80 pin the grants; 81 is the same closure
-- seen from a member's session; 82 is the trap the ruling names: a caller-rights `select *` would turn
-- every vector-lane search into 42501, so a vector-lane call as `authenticated` must still run and
-- rank; 83 is the diagnostics half, which used to echo the model name back to every member.
select is(has_column_privilege('authenticated', 'public.embedding_indexes', 'provider_key', 'select'), false,
  '78 authenticated holds no SELECT on embedding_indexes.provider_key: provider identity is tenant-admin-only (§9.3, #298 R-1, FAQ-0028)');

select is(has_column_privilege('authenticated', 'public.embedding_indexes', 'model', 'select'), false,
  '79 authenticated holds no SELECT on embedding_indexes.model either (§9.3, #298 R-1, FAQ-0028)');

-- The column list is read from the catalog, so a column added later shows up here as a decision to make
-- rather than passing silently. Expected: no table-level grant (it would override the column revoke) and
-- every one of the ten other columns still readable, which is what the RPC and the RLS policy rely on.
select is((select 'table=' || has_table_privilege('authenticated', 'public.embedding_indexes', 'select')::text
                  || ' unreadable=' || coalesce(string_agg(a.attname::text, ',' order by a.attname)
                                                  filter (where not has_column_privilege('authenticated', a.attrelid, a.attnum, 'select')), 'none')
                  || ' readable=' || (count(*) filter (where has_column_privilege('authenticated', a.attrelid, a.attnum, 'select')))::text
             from pg_attribute a
            where a.attrelid = 'public.embedding_indexes'::regclass
              and a.attnum > 0 and not a.attisdropped
              and a.attname not in ('provider_key', 'model')),
  'table=false unreadable=none readable=10',
  '80 the table-level SELECT is gone and each of the ten other columns is granted back by name, so the column revoke is not a no-op and nothing else closed (FAQ-0028)');

-- A member's own read, scoped to its own tenant: the provider columns refuse, the rest still answer.
create function pg_temp.try_read(p_sql text) returns text
language plpgsql security invoker as $fn$
declare
  v_result text;
begin
  begin
    execute p_sql into v_result;
    return coalesce(v_result, '(null)');
  exception when others then
    return 'error:' || sqlstate;
  end;
end;
$fn$;

insert into t_out values ('clear_scope_r1', pg_temp.try_clear_scope());
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values
  ('r1_scope', pg_temp.try_scope('11111111-1111-4111-8111-111111111111')),
  ('r1_provider_key', pg_temp.try_read($q$ select provider_key from public.embedding_indexes
                                          where id = '91000000-0000-4000-8000-000000000001' $q$)),
  ('r1_model', pg_temp.try_read($q$ select model from public.embedding_indexes
                                   where id = '91000000-0000-4000-8000-000000000001' $q$)),
  ('r1_star', pg_temp.try_read($q$ select count(*)::text from (select * from public.embedding_indexes) s $q$)),
  ('r1_named', pg_temp.try_read($q$ select index_key || '/' || dimensions || '/' || metric || '/' || generation || '/' || status
                                   from public.embedding_indexes
                                  where id = '91000000-0000-4000-8000-000000000001' $q$)),
  ('r1_vector_call', pg_temp.try_search('11111111-1111-4111-8111-111111111111', array['uav-compliance']::text[], null, null,
     'quadrant', pg_temp.spike_vector(3), '91000000-0000-4000-8000-000000000001', null, null, 10));
insert into t_rows
  select 'r1_vector', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array['uav-compliance']::text[], null, null,
         'quadrant', pg_temp.spike_vector(3)::extensions.vector, '91000000-0000-4000-8000-000000000001', null, null, 10);
reset role;

select is((select result from t_out where case_name = 'r1_scope') || ' '
          || (select result from t_out where case_name = 'r1_provider_key') || ' '
          || (select result from t_out where case_name = 'r1_model') || ' '
          || (select result from t_out where case_name = 'r1_star') || ' '
          || (select result from t_out where case_name = 'r1_named'),
  'ok error:42501 error:42501 error:42501 corpus/1024/cosine/1/active',
  '81 an active member scoped to its own tenant is refused provider_key, model and a select * (42501), and still reads the named columns of its own index: the closure is the two columns, not the row (§9.3, FAQ-0028)');

select is((select result from t_out where case_name = 'r1_vector_call') || '/'
          || (select (count(*) filter (where evidence_kind = 'chunk' and lane = 'vector' and vector_rank = 1) = 1)::text
                from t_rows where case_name = 'r1_vector') || '/'
          || (select diagnostics -> 'lanes' -> 'vector' ->> 'index_key' || ':' || (diagnostics -> 'lanes' -> 'vector' ->> 'generation')
                from t_rows where case_name = 'r1_vector' and rank = 1),
  'ok/true/corpus:1',
  '82 a vector-lane call as authenticated still runs, ranks a vector-lane first candidate and reports the pinned index it used: the RPC names its columns instead of select *, so the revoke does not turn every vector search into 42501 (#298 ruling)');

select is((select ((diagnostics -> 'lanes' -> 'vector') ? 'model')::text || '/'
                  || (position('synthetic-multilingual-e5' in diagnostics::text) > 0)::text || '/'
                  || (position('workers_ai' in diagnostics::text) > 0)::text
             from t_rows where case_name = 'r1_vector' and rank = 1),
  'false/false/false',
  '83 the diagnostics no longer carry the model name or the provider key, so provider identity does not reach a member through the RPC either (§9.3, #298 R-1)');

-- ---------------------------------------------------------------- 84-87 conflicting authorities (#455)
-- Plan §8.1 step 8 asks the run to surface, clarify or refuse when sources disagree; that decision is
-- compose's (compose.test.ts, "conflicting authorities on one provision"). What retrieval owes it is
-- *both* sides: two readable, published, tenant-wide sources that state different values for the same
-- provision. The fixtures are added here, after every earlier case has run, so no earlier count or
-- coverage figure moves. `SQ-131` is a token no other chunk carries (seed included), and the two bodies
-- are built word for word alike up to the value, so the text lane scores them equally and the order is
-- the documented tie-break (`chunk_id`), not a property of either source. There is no authority column
-- yet (#161), so nothing in this RPC can prefer one side; 87 records that from the diagnostics.
insert into t_out values ('clear_scope_3', pg_temp.try_clear_scope());

insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000106', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload', 'synth-search-conflict-manual', '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000000107', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload', 'synth-search-conflict-procedure', '00000000-0000-4000-8000-0000000000a1');

insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number,
                                    uploaded_by, data_class, content_hash, object_ref, state,
                                    parser_generation, body_text, published_at) values
  ('71000000-0000-4000-8000-000000000106', '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000106', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', pg_temp.syn_hash('s131-manual'),
   'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000106/v1.pdf',
   'published', 'v1', 'Synthetic provision SQ-131 vendor manual: hold the survey drone at least 30 metres from the site boundary.', now()),
  ('71000000-0000-4000-8000-000000000107', '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000107', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', pg_temp.syn_hash('s131-procedure'),
   'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000107/v1.pdf',
   'published', 'v1', 'Synthetic provision SQ-131 site procedure: hold the survey drone at least 50 metres from the site boundary.', now());

insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class) values
  ('81000000-0000-4000-8000-000000000107', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000106', 0,
   '{"page": 7, "section": "Standoff"}', 'Synthetic provision SQ-131 vendor manual: hold the survey drone at least 30 metres from the site boundary.', 'public'),
  ('81000000-0000-4000-8000-000000000108', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000107', 0,
   '{"page": 9, "section": "Standoff"}', 'Synthetic provision SQ-131 site procedure: hold the survey drone at least 50 metres from the site boundary.', 'public');

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_rows
  select 'conflict_pair', o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'SQ-131', null, null, null, null, 10);
reset role;

select is((select count(*)::int from t_rows where case_name = 'conflict_pair' and evidence_kind = 'chunk') || '/' ||
          (select count(*)::int from t_rows where case_name = 'conflict_pair' and evidence_kind = 'chunk'
             and chunk_id in ('81000000-0000-4000-8000-000000000107', '81000000-0000-4000-8000-000000000108')),
  '2/2',
  '84 two readable sources that disagree on one provision both come back, and nothing else does: retrieval drops neither side before compose can see the conflict (§8.1 step 8, #455)');

select is((select string_agg(chunk_id::text, ',' order by rank) from t_rows
            where case_name = 'conflict_pair' and evidence_kind = 'chunk'),
  '81000000-0000-4000-8000-000000000107,81000000-0000-4000-8000-000000000108',
  '85 their order is the documented deterministic tie-break (fused score, exact match, lane ranks, then chunk_id), so the same question always hands compose the two sides in the same order (#455)');

select is((select string_agg(lane || '/' || exact_match || '/' || (locator ->> 'page'), ',' order by rank) from t_rows
            where case_name = 'conflict_pair' and evidence_kind = 'chunk'),
  'lexical/true/7,lexical/true/9',
  '86 both sides stand equally in the text lane (exact matches, no vector) and each keeps its own page locator, so either can be cited against the other (F12, #455)');

select is((select string_agg(diagnostics -> 'filters' ->> 'authority_filters_applied', ',' order by rank) from t_rows
            where case_name = 'conflict_pair' and evidence_kind = 'chunk'),
  'false,false',
  '87 and no authority filter chose between them: there is no authority column to filter on yet (#161 (A)), so resolving the conflict stays with compose (#455)');

-- ---------------------------------------------------------------- 88-95 an exact equipment model
-- Acceptance box 1 names "equipment model / provision number"; 8-11 query only a provision number.
-- Two invented models one character apart, ZQX-4820K and ZQX-4820M, each in its own source. K has no
-- vector and M holds spike 6, so a query for K whose vector is spike 6 has the *wrong* model as its
-- nearest neighbour. M also has the lower chunk id, so the last tie-break would favour it. Added here,
-- after every earlier case has run, for the same reason as 84-87.
insert into t_out values ('clear_scope_4', pg_temp.try_clear_scope());

insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000108', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload', 'synth-search-model-4820m', '00000000-0000-4000-8000-0000000000a1'),
  ('61000000-0000-4000-8000-000000000109', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload', 'synth-search-model-4820k', '00000000-0000-4000-8000-0000000000a1');

insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number,
                                    uploaded_by, data_class, content_hash, object_ref, state,
                                    parser_generation, body_text, published_at) values
  ('71000000-0000-4000-8000-000000000108', '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000108', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', pg_temp.syn_hash('model-4820m'),
   'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000108/v1.pdf',
   'published', 'v1', 'Synthetic equipment model ZQX-4820M uses the long antenna mount.', now()),
  ('71000000-0000-4000-8000-000000000109', '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000109', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', pg_temp.syn_hash('model-4820k'),
   'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000109/v1.pdf',
   'published', 'v1', 'Synthetic equipment model ZQX-4820K uses the short antenna mount.', now());

insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class) values
  ('81000000-0000-4000-8000-000000000109', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000108', 0,
   '{"page": 43, "section": "Equipment"}', 'Synthetic equipment model ZQX-4820M uses the long antenna mount.', 'public'),
  ('81000000-0000-4000-8000-000000000110', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000109', 0,
   '{"page": 42, "section": "Equipment"}', 'Synthetic equipment model ZQX-4820K uses the short antenna mount.', 'public');

insert into public.chunk_embeddings (organisation_id, index_id, chunk_id, index_generation, embedding) values
  ('11111111-1111-4111-8111-111111111111', '91000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000109', 1, pg_temp.spike_vector(6)::extensions.vector);

-- One call shape for every case below, run as the calling role.
create function pg_temp.model_search(p_case text, p_organisation_id uuid, p_query_text text,
                                     p_vector text, p_embedding_index_id uuid) returns void
language sql security invoker as $fn$
  insert into t_rows
  select p_case, o_result_status, o_evidence_kind, o_chunk_id, o_collection_id, o_organisation_id,
         o_data_class, o_lane, o_rank, o_lexical_rank, o_vector_rank, o_exact_match, o_locator, o_rrf_score, o_diagnostics
    from public.search_corpus_v1(p_organisation_id, array[]::text[], null, null,
         p_query_text, p_vector::extensions.vector, p_embedding_index_id, null, null, 10);
$fn$;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
do $do$ begin
  perform pg_temp.model_search('model_hybrid', '11111111-1111-4111-8111-111111111111', 'ZQX-4820K',
    pg_temp.spike_vector(6), '91000000-0000-4000-8000-000000000001');
  perform pg_temp.model_search('model_lexical', '11111111-1111-4111-8111-111111111111', 'ZQX-4820K', null, null);
  -- ZQX-4820X is in no chunk: one character away from both models.
  perform pg_temp.model_search('near_miss_lexical', '11111111-1111-4111-8111-111111111111', 'ZQX-4820X', null, null);
  perform pg_temp.model_search('near_miss_hybrid', '11111111-1111-4111-8111-111111111111', 'ZQX-4820X',
    pg_temp.spike_vector(6), '91000000-0000-4000-8000-000000000001');
end $do$;
reset role;

insert into t_out values ('clear_scope_5', pg_temp.try_clear_scope());
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
do $do$ begin
  perform pg_temp.model_search('b1_model_lexical', '22222222-2222-4222-8222-222222222222', 'ZQX-4820K', null, null);
  perform pg_temp.model_search('b1_model_hybrid', '22222222-2222-4222-8222-222222222222', 'ZQX-4820K',
    pg_temp.spike_vector(6), '92000000-0000-4000-8000-000000000001');
end $do$;
reset role;

select is((select chunk_id from t_rows where case_name = 'model_hybrid' and rank = 1),
  '81000000-0000-4000-8000-000000000110',
  '88 an equipment-model query returns the chunk naming that exact model first, ahead of the vector lane''s nearest neighbour (§8.1 step 4)');

select is((select locator from t_rows where case_name = 'model_hybrid' and rank = 1),
  '{"page": 42, "section": "Equipment"}'::jsonb,
  '89 and it arrives with its own locator, page and section, not its sibling''s (F12, F21)');

select is((select string_agg(chunk_id || '/' || lane || '/' || coalesce(vector_rank::text, 'none') || '/' || exact_match, ',' order by rank)
             from t_rows where case_name = 'model_hybrid' and rank <= 2),
  '81000000-0000-4000-8000-000000000110/lexical/none/true,81000000-0000-4000-8000-000000000109/vector/1/false',
  '90 the text lane alone found it, while the model one character away was the vector lane''s first candidate, ranks second and is not marked exact (§8.1 step 6, §8.2)');

select is((select string_agg(chunk_id || '/' || lane || '/' || exact_match || '/' || (locator ->> 'page'), ',' order by rank)
             from t_rows where case_name = 'model_lexical' and evidence_kind = 'chunk'),
  '81000000-0000-4000-8000-000000000110/lexical/true/42',
  '91 with no query vector the same question returns that one chunk and nothing else, so the exact hit does not depend on a vector search');

select is((select string_agg(evidence_kind || '/' || result_status, ',') from t_rows where case_name = 'near_miss_lexical'),
  'diagnostics/no_accessible_evidence',
  '92 a model one character away from two stored ones matches neither in the text lane (§8.2)');

select is((select bool_or(chunk_id = '81000000-0000-4000-8000-000000000109' and vector_rank = 1)::text || '/' ||
                  count(*) filter (where exact_match)::text || '/' ||
                  count(*) filter (where lane <> 'vector')::text
             from t_rows where case_name = 'near_miss_hybrid' and evidence_kind = 'chunk'),
  'true/0/0',
  '93 with a vector the nearest model does come back for that near miss, but only as a vector neighbour: no row is marked an exact match (§8.2 ranking diagnostics)');

select is((select string_agg(evidence_kind || '/' || result_status, ',') from t_rows where case_name = 'b1_model_lexical') || ' ' ||
          (select string_agg(chunk_id || '/' || lane || '/' || exact_match, ',' order by rank)
             from t_rows where case_name = 'b1_model_hybrid'),
  'diagnostics/no_accessible_evidence 82000000-0000-4000-8000-000000000001/vector/false',
  '94 the same model query from company2 returns none of it: nothing in the text lane, and only company2''s own chunk through the vector lane (§4.2)');

-- 95 is the mutation proof for 88-90: with the text lane's match predicate switched off, the same call
-- puts the wrong model first. The original definition is put back at once, and the file rolls back.
create temp table t_original_fn as
  select pg_get_functiondef('public.search_corpus_v1(uuid, text[], uuid, uuid[], text, extensions.vector, uuid, date, text[], integer)'::regprocedure) as def;
do $do$
declare
  v_def text := (select def from t_original_fn);
  v_mutant text := replace(v_def, 'where search_vector @@ v_query', 'where false');
begin
  if v_mutant = v_def then
    raise exception '037:95 the text lane predicate was not found, so the mutation changed nothing';
  end if;
  execute v_mutant;
end $do$;
insert into t_out values ('clear_scope_6', pg_temp.try_clear_scope());
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
do $do$ begin
  perform pg_temp.model_search('model_mutant', '11111111-1111-4111-8111-111111111111', 'ZQX-4820K',
    pg_temp.spike_vector(6), '91000000-0000-4000-8000-000000000001');
end $do$;
reset role;
do $do$ begin execute (select def from t_original_fn); end $do$;

select is((select chunk_id || '/' || lane || '/' || exact_match from t_rows where case_name = 'model_mutant' and rank = 1),
  '81000000-0000-4000-8000-000000000109/vector/false',
  '95 without the text lane the wrong model comes first, so 88-90 measure the exact lookup and not the fixture order');

-- ---------------------------------------------------------------- 96-117 the word-search ruling (#899)
-- A passage needs one of the question's words, not all of them. Common English words are dropped, a
-- passage holding more different question words ranks higher, and when the question names identifiers
-- (words with both letters and digits) a passage must hold at least one of them. Added here, after every
-- earlier case has run, for the same reason as 84-87. The chunk ids are in the reverse of the expected
-- order, so the last tie-break cannot produce it.
insert into t_out values ('clear_scope_7', pg_temp.try_clear_scope());

insert into public.knowledge_sources (id, organisation_id, collection_id, kind, external_id, owner_user_id) values
  ('61000000-0000-4000-8000-000000000110', '11111111-1111-4111-8111-111111111111', '51000000-0000-4000-8000-000000000001', 'upload', 'synth-search-word-ruling', '00000000-0000-4000-8000-0000000000a1');

insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number,
                                    uploaded_by, data_class, content_hash, object_ref, state,
                                    parser_generation, body_text, published_at) values
  ('71000000-0000-4000-8000-000000000110', '11111111-1111-4111-8111-111111111111', '61000000-0000-4000-8000-000000000110', '51000000-0000-4000-8000-000000000001', 1,
   '00000000-0000-4000-8000-0000000000a1', 'public', pg_temp.syn_hash('word-ruling'),
   'knowledge/11111111-1111-4111-8111-111111111111/61000000-0000-4000-8000-000000000110/v1.pdf',
   'published', 'v1', 'Synthetic word-search passages.', now());

insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class) values
  -- One question word, and the common words of the question.
  ('81000000-0000-4000-8000-000000000111', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000110', 0,
   '{"page": 1}', 'What is in the foundation report.', 'public'),
  -- Two different question words, repeated, so ts_rank alone would put it first.
  ('81000000-0000-4000-8000-000000000112', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000110', 1,
   '{"page": 2}', repeat('Minimum cover. ', 30), 'public'),
  -- The two passages of #899.
  ('81000000-0000-4000-8000-000000000113', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000110', 2,
   '{"page": 3}', 'Minimum cover for reinforcement: 75 mm.', 'public'),
  ('81000000-0000-4000-8000-000000000114', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000110', 3,
   '{"page": 4}', 'The minimum cover for reinforcement in a foundation is 75 mm.', 'public'),
  -- Only common words: nothing may find it through them.
  ('81000000-0000-4000-8000-000000000115', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000110', 4,
   '{"page": 5}', 'What is it, and how do you do that?', 'public'),
  ('81000000-0000-4000-8000-000000000116', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000110', 5,
   '{"page": 6}', 'Airframe UAV-QX17: the tether-winch and line-drum of SQ-731 and KX-732 are optional.', 'public'),
  -- Identifiers that the analyzer keeps as one entry, because a slash or a dot joins them.
  ('81000000-0000-4000-8000-000000000117', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000110', 6,
   '{"page": 8}', 'Sensor is rated IP55/IP67 dust.', 'public'),
  ('81000000-0000-4000-8000-000000000118', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000110', 7,
   '{"page": 9}', 'Camera DJI.P1 lens cap, see ex.com/a1''&!(b:* for more.', 'public'),
  ('81000000-0000-4000-8000-000000000119', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000110', 8,
   '{"page": 10}', 'Channel 5G/LTE modem.', 'public'),
  ('81000000-0000-4000-8000-000000000127', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000110', 9,
   '{"page": 11}', 'Firmware FW2.10 replaces FW1.20.', 'public'),
  ('81000000-0000-4000-8000-000000000128', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000110', 10,
   '{"page": 12}', 'Relay TX_905 runs firmware FW2 only.', 'public'),
  ('81000000-0000-4000-8000-000000000129', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000110', 17,
   '{"page": 13}', 'Housing rated IP55.', 'public');

-- The evidence chunks of one word search, by the last three digits of their id, in rank order.
create function pg_temp.words(p_query_text text, p_organisation_id uuid default '11111111-1111-4111-8111-111111111111',
                              p_project_id uuid default null, p_collection_ids uuid[] default null,
                              p_effective_on date default null, p_limit integer default 25) returns text
language plpgsql security invoker as $fn$
begin
  return (select coalesce(string_agg(right(o_chunk_id::text, 3), ',' order by o_rank)
                            filter (where o_evidence_kind = 'chunk'), min(o_result_status))
            from public.search_corpus_v1(p_organisation_id, array[]::text[], p_project_id, p_collection_ids,
                                         p_query_text, null, null, p_effective_on, null, p_limit));
exception when others then
  return 'error:' || sqlstate;
end;
$fn$;

set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values
  ('w_question', pg_temp.words('What is the minimum cover for the reinforcement in the foundation?')),
  ('w_common', pg_temp.words('What is it, and how do you do that?')),
  ('w_one_model', pg_temp.words('Which antenna mount does the equipment model ZQX-4820K use?')),
  ('w_two_models', pg_temp.words('Does the ZQX-4820K or the ZQX-4820M use the long antenna mount?')),
  ('w_provision', pg_temp.words('Which aircraft type does provision SQ-118 record?')),
  ('w_counted_models', pg_temp.words('ZQX-4820K, QX17, SQ-731')),
  ('w_no_such_model', pg_temp.words('Which antenna mount does the equipment model ZQX-4820X use?')),
  ('w_model_part', pg_temp.words('Is the winch on the QX17 optional?')),
  ('w_model_longer', pg_temp.words('Is the winch on the QX17B optional?')),
  ('w_other_provision', pg_temp.words('What does SQ-732 say?')),
  ('w_hyphen', pg_temp.words('tether-winch') || ' ' || pg_temp.words('tether winch') || ' ' ||
               pg_temp.words('tether-winch, line-drum, minimum cover reinforcement 75 mm')),
  ('w_slash', pg_temp.words('Which sensor is rated IP55/IP67?') || ' ' || pg_temp.words('5G/LTE modem') || ' ' ||
              pg_temp.words('Which sensor is rated IP55/IP68?')),
  ('w_dot', pg_temp.words('Which lens cap fits the DJI.P1?') || ' ' || pg_temp.words('Which lens cap fits the DJI.P2?')),
  ('w_underscore', pg_temp.words('Which firmware does relay TX_905 run?') || ' ' || pg_temp.words('Which firmware does relay TX_906 run?')),
  ('w_decimal', pg_temp.words('What is new in firmware FW2.10?') || ' ' || pg_temp.words('What is new in firmware FW2.1?')),
  ('w_counted_once', pg_temp.words('FW2.10, FW1.20 or what relay TX_905 runs')),
  ('w_no_stemming', pg_temp.words('covers foundations')),
  ('w_site_member', pg_temp.words('Which grid did the second pass survey?')),
  ('w_other_project', pg_temp.words('Which grid did the second pass survey?', p_project_id => '41000000-0000-4000-8000-000000000002')),
  ('w_collection', pg_temp.words('Which grid did the second pass survey?', p_collection_ids => array['51000000-0000-4000-8000-000000000001']::uuid[])),
  ('w_date', pg_temp.words('What is the minimum cover for the reinforcement in the foundation?', p_effective_on => date '2024-06-01'));
-- Untrusted text: every one of these must run. The marker word proves the text around it was read as text.
insert into t_out
  select 'w_hostile', string_agg(t.ord || '=' || pg_temp.words(t.q), ' ' order by t.ord)
    from unnest(array[
      'reinforcement'' | ''x', 'reinforcement:*A & !cover <-> (', '"reinforcement" \ '' \'' ''''', '!!! reinforcement ((( )))',
      'reinforcement %s %I $1 ; --', '&|!():*<->', '''', '\', '-', '. - _ /', 'XJ-', '-999''"\:&',
      repeat('a', 2000), repeat('é', 2000), repeat('q1 ', 666), repeat('''\&|!:*()', 222), repeat('a1-', 666),
      'ex.com/a1''&!(b:*', 'x1/''"\ y1.''"\ z1@''"\', repeat('a1/', 666), repeat('é1/', 666), repeat('b2.c3 ', 333), repeat('d4@e5.f6/', 222)
    ]::text[]) with ordinality as t(q, ord);
do $do$ begin
  perform pg_temp.model_search('w_common_hybrid', '11111111-1111-4111-8111-111111111111', 'What is it, and how do you do that?',
    pg_temp.spike_vector(6), '91000000-0000-4000-8000-000000000001');
end $do$;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a2';
insert into t_out values ('w_non_member', pg_temp.words('Which grid did the second pass survey?'));
reset role;
insert into t_out values ('clear_scope_8', pg_temp.try_clear_scope());
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000b1';
insert into t_out values
  ('w_other_tenant', pg_temp.words('What is the minimum cover for the reinforcement in the foundation?', '22222222-2222-4222-8222-222222222222'));
reset role;

select ok((select result like '%114%' and result like '%113%' from t_out where case_name = 'w_question'),
  '96 the full-sentence question of #899 finds both passages, the one without "foundation" included');

select is((select result from t_out where case_name = 'w_question'), '114,113,112,111',
  '97 a passage with more different question words ranks first: four, three, two (repeated, so ts_rank alone would favour it), then one; the passage with only common words is not there');

select is((select result from t_out where case_name = 'w_common'), 'no_accessible_evidence',
  '98 a question made only of common words finds nothing, not even the passage that repeats it word for word');

select is((select count(*) filter (where lane <> 'vector') || '/' || (count(*) > 0)::text
             from t_rows where case_name = 'w_common_hybrid' and evidence_kind = 'chunk'), '0/true',
  '99 with a query vector the same question still gets vector neighbours, and none of them is credited to the word search');

select is((select result from t_out where case_name = 'w_one_model'), '110',
  '100 a question about one model does not return the passage that names only the other, although it shares four other words with it');

select is((select result from t_out where case_name = 'w_two_models') || ' ' ||
          (select result from t_out where case_name = 'w_counted_models'), '109,110 116,110',
  '101 a question naming two models finds the passage about each, and nothing that names neither; a passage naming two of the identifiers outranks one naming one');

select is((select result from t_out where case_name = 'w_provision') || ' ' ||
          (select result from t_out where case_name = 'w_other_provision'), '101 no_accessible_evidence',
  '102 a provision is matched as a whole: SQ-118 does not bring back SQ-119 or SQ-120, and a passage naming SQ-731 and KX-732 does not name SQ-732');

select is((select result from t_out where case_name = 'w_no_such_model'), 'no_accessible_evidence',
  '103 a model no passage names finds nothing, whatever other words match');

select is((select result from t_out where case_name = 'w_model_part') || ' ' ||
          (select result from t_out where case_name = 'w_model_longer'), '116 no_accessible_evidence',
  '104 QX17 is found where the passage writes UAV-QX17, and QX17B is another identifier');

select is((select result from t_out where case_name = 'w_hyphen'), '116 116 113,114,116,112',
  '105 a hyphenated ordinary word is searched by its parts, with or without the hyphen, and does not count as an extra word: five words outrank two hyphenated ones');

select is((select result from t_out where case_name = 'w_no_stemming'), 'no_accessible_evidence',
  '106 there is still no stemming: "covers" and "foundations" do not match "cover" and "foundation"');

select is((select result from t_out where case_name = 'w_hostile'),
  '1=113,114 2=113,114,112 3=113,114 4=113,114 5=113,114'
  || (select string_agg(' ' || n || '=no_accessible_evidence', '' order by n) from generate_series(6, 17) n)
  || ' 18=118'
  || (select string_agg(' ' || n || '=no_accessible_evidence', '' order by n) from generate_series(19, 23) n),
  '107 quotes, tsquery operators, backslashes, punctuation alone and 2,000 characters are text to search for, never syntax and never an error');

select is((select (result ~ '\m103\M')::text from t_out where case_name = 'w_site_member') || '/' ||
          (select (result ~ '\m(103|004|005)\M')::text from t_out where case_name = 'w_non_member') || '/' ||
          (select (result ~ '\m(103|004|005)\M')::text from t_out where case_name = 'w_other_project') || '/' ||
          (select (result ~ '\m(103|004|005)\M')::text from t_out where case_name = 'w_collection'),
  'true/false/false/false',
  '108 partial matching stays inside the filters: the Site A note comes back for its member, and not for a non-member, under another project or under another collection');

select is((select result from t_out where case_name = 'w_date') || '/' ||
          (select result from t_out where case_name = 'w_other_tenant'),
  'no_accessible_evidence/no_accessible_evidence',
  '109 nor does it reach past the date or the tenant: the passages published later and company1''s passages stay out');

-- The candidate budget is six times the limit. Six more passages hold three of the
-- question's words, repeated, and so have the higher ts_rank: the best
-- passage, with four, survives the cut only if the cut itself goes by the number of words.
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
  select ('81000000-0000-4000-8000-00000000012' || n)::uuid, '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000110', 10 + n,
         '{"page": 7}', repeat('Minimum cover reinforcement. ', 30), 'public'
    from generate_series(1, 6) n;
insert into t_out values ('clear_scope_9', pg_temp.try_clear_scope());
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out
  select 'w_budget', right(o_chunk_id::text, 3) || '/' || (o_diagnostics -> 'lanes' -> 'lexical' ->> 'matched')
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'What is the minimum cover for the reinforcement in the foundation?', null, null, null, null, 1);
reset role;

select is((select result from t_out where case_name = 'w_budget'), '114/6',
  '110 the candidate budget still caps the text lane, and it keeps the passages with the most question words');

select is((select result from t_out where case_name = 'w_slash'), '117,129 119 117,129',
  '111 identifiers joined by a slash are found where the passage writes them joined, and each part alone too (#919): IP55/IP68 names IP55, so it finds both passages that hold it');

select is((select result from t_out where case_name = 'w_dot'), '118 no_accessible_evidence',
  '112 an identifier joined by a dot is found, and DJI.P2 does not find DJI.P1');

select is((select result from t_out where case_name = 'w_underscore'), '128 no_accessible_evidence',
  '113 an underscore belongs to the identifier: TX_906 does not find TX_905');

select is((select result from t_out where case_name = 'w_decimal'), '127 no_accessible_evidence',
  '114 so does a decimal point: FW2.10 does not find a passage that names only FW2, and FW2.1 does not find FW2.10');

select is((select result from t_out where case_name = 'w_counted_once'), '128,127',
  '115 an identifier that the analyzer also keeps as one entry counts as one question word: a passage with three words outranks one with two such identifiers');

-- The tie-breaks after the word count. Passages 131-136 have the lower chunk ids and fill the candidate
-- budget of a limit of 1, so the expected passage comes first only if the cut and the order both use the
-- tie-break: 137 has the words in the question's order, 138 has a higher ts_rank for "damper".
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
  select ('81000000-0000-4000-8000-00000000013' || n)::uuid, '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000110', 20 + n,
         '{"page": 14}', case n when 7 then 'Gimbal damper.' when 8 then 'Damper. Damper. Damper.' else 'Damper, gimbal.' end, 'public'
    from generate_series(1, 8) n;
insert into t_out values ('clear_scope_10', pg_temp.try_clear_scope());
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out values
  ('w_ts_rank', pg_temp.words('damper') || ' ' || pg_temp.words('damper', p_limit => 1)),
  ('w_exact', pg_temp.words('gimbal damper') || ' ' || pg_temp.words('gimbal damper', p_limit => 1));
reset role;

select is((select result from t_out where case_name = 'w_ts_rank'), '138,131,132,133,134,135,136,137 138',
  '116 between passages with the same number of question words the higher ts_rank comes first, also in the candidate cut');

select is((select result from t_out where case_name = 'w_exact'), '137,131,132,133,134,135,136,138 137',
  '117 with the same number of words and the same ts_rank, the passage that holds the question verbatim comes first, also in the candidate cut');

-- Two passages with the same fused score: 141 is first in the word search (a higher ts_rank) and second by
-- vector, 142 the reverse. Only 142 holds the question verbatim, and every later tie-break favours 141.
insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class) values
  ('81000000-0000-4000-8000-000000000141', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000110', 30, '{"page": 15}', 'Shroud, rotor. Shroud, rotor.', 'public'),
  ('81000000-0000-4000-8000-000000000142', '11111111-1111-4111-8111-111111111111', '71000000-0000-4000-8000-000000000110', 31, '{"page": 15}', 'Rotor shroud.', 'public');
insert into public.chunk_embeddings (organisation_id, index_id, chunk_id, index_generation, embedding) values
  ('11111111-1111-4111-8111-111111111111', '91000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000141', 1,
   pg_temp.spike_vector(7)::extensions.vector operator(extensions.+) pg_temp.spike_vector(8)::extensions.vector),
  ('11111111-1111-4111-8111-111111111111', '91000000-0000-4000-8000-000000000001', '81000000-0000-4000-8000-000000000142', 1,
   pg_temp.spike_vector(7)::extensions.vector);
insert into t_out values ('clear_scope_11', pg_temp.try_clear_scope());
set local role authenticated;
set local request.jwt.claim.sub = '00000000-0000-4000-8000-0000000000a1';
insert into t_out
  select 'w_exact_fused_' || n, (select string_agg(right(o_chunk_id::text, 3) || ':' || o_lexical_rank || '/' || o_vector_rank, ' ' order by o_rank)
    from public.search_corpus_v1('11111111-1111-4111-8111-111111111111', array[]::text[], null, null,
         'rotor shroud', pg_temp.spike_vector(7)::extensions.vector, '91000000-0000-4000-8000-000000000001', null, null, n)
   where o_rank <= 2)
    from unnest(array[10, 1]) as n;
reset role;

select is((select result from t_out where case_name = 'w_exact_fused_10') || ', ' ||
          (select result from t_out where case_name = 'w_exact_fused_1'), '142:2/1 141:1/2, 142:2/1',
  '118 between passages with the same fused score, the one that holds the question verbatim comes first, also in the final cut');

select * from finish();
rollback;
