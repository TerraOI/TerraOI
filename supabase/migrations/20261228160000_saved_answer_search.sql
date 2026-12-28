-- T-114 (#1102, ADR-0030): search says when a passage comes from a saved answer.
--
-- An answer or a correction that was saved from chat is indexed like any document (#535), so chat can find it and
-- the document it cites as two passages. A repeated model output is not an independent source (plan §7.4).
--   search_corpus_v1 and exact_lookup_v1 return `o_saved_answer`: true for a passage of an approved submission of
--   kind `answer` or `correction`, false for every other passage. A note that a person wrote is false.
-- The value is the kind that review_knowledge_submission_v1 copied into the version's payload. Only a source of kind
-- `note` can be true, so nothing in an upload or a form can claim it. Ranking, access and arguments do not change.
--
-- A function cannot get another result column in place, so both are dropped and made again, in one transaction.
-- The bodies are those of 20261227090000 with only the lines about `saved_answer` added. The grants to
-- `authenticated` and SECURITY INVOKER stay.
-- Deploy this before the app that reads `o_saved_answer`. The app before it ignores the new column.

begin;

drop function public.search_corpus_v1(uuid, text[], uuid, uuid[], text, extensions.vector, uuid, date, text[], integer);
drop function public.exact_lookup_v1(uuid, text[], uuid, uuid[], text, integer);

create function public.search_corpus_v1(
  p_organisation_id uuid,
  p_service_keys text[],
  p_project_id uuid,
  p_collection_ids uuid[],
  p_query_text text,
  p_query_embedding extensions.vector,
  p_embedding_index_id uuid,
  p_effective_on date,
  p_authority_filters text[],
  p_limit integer
) returns table (
  o_result_status text,
  o_evidence_kind text,
  o_organisation_id uuid,
  o_collection_id uuid,
  o_project_id uuid,
  o_source_id uuid,
  o_source_version_id uuid,
  o_chunk_id uuid,
  o_chunk_index integer,
  o_body_text text,
  o_locator jsonb,
  o_data_class text,
  o_content_hash text,
  o_published_at timestamptz,
  o_service_key text,
  o_authority text,
  o_saved_answer boolean,
  o_index_generation integer,
  o_lane text,
  o_rank integer,
  o_lexical_rank integer,
  o_vector_rank integer,
  o_exact_match boolean,
  o_rrf_score numeric,
  o_diagnostics jsonb
)
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
declare
  -- Read in a declare *initializer*, before the body runs, because the body's first statement overwrites
  -- it: this is the only moment a pre-existing scope is still visible. An initializer is an expression
  -- evaluated on block entry, not a statement, so the ruled shape — the first **statement** is
  -- `perform public.set_tenant_scope(p_organisation_id);` — still holds (FAQ-0011, #163).
  v_arrived_scope uuid := public.current_organisation_id();
  v_scope uuid;
  v_user uuid := auth.uid();
  v_limit integer := 12;
  v_budget integer;
  -- The pinned index identity, one variable per column this function reads (#298 ruling, FAQ-0028).
  -- Not a `public.embedding_indexes` row variable filled by `select *`: `authenticated` holds no
  -- SELECT on `provider_key` or `model`, and this function runs as the caller, so naming either
  -- column, or `*`, raises 42501.
  v_index_key text;
  v_index_dimensions integer;
  v_index_metric text;
  v_index_generation integer;
  v_index_status text;
  v_vector_lane boolean := (p_query_embedding is not null);
  -- The word search (#899). `v_words` are the ordinary question words, `v_identifiers` one query per
  -- identifier, and `v_query` everything joined with OR.
  v_question_rest text;
  v_identifier_words text[];
  v_words text[];
  v_identifiers tsquery[] := '{}';
  v_word text;
  v_word_query tsquery;
  v_query tsquery;
begin
  -- ---------------------------------------------------------------- the tenant scope (#163, FAQ-0011,
  -- plan §4.3:245-247): the first statement, in the same transaction as the work. This RPC establishes
  -- the scope it reads under, so a caller needs no pre-request hook, no direct connection and no forged
  -- claim, and an unscoped corpus read is impossible rather than merely refused. The argument confers
  -- nothing: `set_tenant_scope` raises 22023 for a null id, 28000 when `auth.uid()` is null and 28000
  -- when that user is not an active member of the named organisation (tenancy_core.sql:203-220), so the
  -- caller can only ever select one of its own tenants and every RLS policy below still requires
  -- membership *and* the scope. `set_config(..., true)` makes it transaction-local, so it cannot outlive
  -- this call on a pooled connection (§4.3:247, pinned by the merged `010` suite).
  perform public.set_tenant_scope(p_organisation_id);

  -- A transaction that arrived already scoped to a *different* organisation is refused, not re-pointed:
  -- `set_tenant_scope` would accept it (a member of two tenants may choose either), but a reader must not
  -- re-point a transaction another RPC in the same request already scoped — the host-derived context and
  -- the argument are never allowed to disagree (§4.1). The tenant-scope bullet in the header above states
  -- the code choice (28000) and why 42501 stays reserved for the object-level claims further down.
  if v_arrived_scope is not null and v_arrived_scope <> p_organisation_id then
    raise exception 'search_corpus_v1: this transaction is already scoped to organization %, so it cannot search %: the scope is not an argument to override (§4.1, #163)',
      v_arrived_scope, p_organisation_id using errcode = '28000';
  end if;

  v_scope := p_organisation_id;

  -- ---------------------------------------------------------------- the identity gates (§4.2). These re-read
  -- what `set_tenant_scope` just verified, deliberately: the tenancy gate belongs to this RPC too, so a
  -- later edit that drops the first statement fails here instead of turning the reader into a
  -- cross-tenant search. `auth.uid()` is what decides, never the GUC — that is the claim 037:33 pins.
  if v_user is null then
    raise exception 'search_corpus_v1: no authenticated user' using errcode = '28000';
  end if;
  if not public.is_active_member(v_scope) then
    raise exception 'search_corpus_v1: not an active member of this organization (§4.2)'
      using errcode = '28000';
  end if;

  -- ---------------------------------------------------------------- the argument bounds (§9.2: validate
  -- question size and limit at the boundary rather than discovering them mid-scan).
  if p_query_text is null or btrim(p_query_text) = '' then
    raise exception 'search_corpus_v1: p_query_text must not be blank: this RPC has no "return the corpus" mode'
      using errcode = '22023';
  end if;
  if char_length(p_query_text) > 2000 then
    raise exception 'search_corpus_v1: p_query_text exceeds the 2000-character question bound (§9.2)'
      using errcode = '22023';
  end if;
  if p_service_keys is null then
    raise exception 'search_corpus_v1: p_service_keys must be stated; an empty array means the tenant-wide corpus, a null would be an unasked-for widening (§8.2)'
      using errcode = '22023';
  end if;
  -- #708: an unknown value is refused, because a filter that is dropped would return more than was asked for (§8.2).
  -- An empty entry is refused too: `<@` never finds a null.
  if not coalesce(p_authority_filters, '{}') <@ array['company_procedure', 'client_specification', 'vendor_manual', 'field_note', 'regulation', 'unclassified'] then
    raise exception 'search_corpus_v1: unknown source authority in the filter (§7.1)' using errcode = '22023';
  end if;
  if p_limit is not null and (p_limit < 1 or p_limit > 25) then
    raise exception 'search_corpus_v1: p_limit must be between 1 and 25 evidence chunks (§8.3)'
      using errcode = '22023';
  end if;
  v_limit := coalesce(p_limit, 12);
  v_budget := v_limit * 6;

  -- ---------------------------------------------------------------- a claimed project scope must exist
  -- Same refusal for unknown, foreign-tenant and not-their-project, so a project id cannot be probed
  -- (§4.2). `projects` is itself scope-filtered by RLS, which is what makes "not readable here" the
  -- honest answer for all three cases at once.
  if p_project_id is not null then
    if not exists (select 1 from public.projects pr
                    where pr.id = p_project_id and pr.organisation_id = v_scope) then
      raise exception 'search_corpus_v1: project % is not readable in this scope (§4.2)', p_project_id
        using errcode = '42501';
    end if;
  end if;

  -- ---------------------------------------------------------------- the pinned index identity (§8.3)
  -- An explicit column list, never `select *` (#298 ruling): the five columns below are exactly what
  -- the checks, the distance metric and the diagnostics use, and none of them is provider identity.
  if p_embedding_index_id is not null then
    select ei.index_key, ei.dimensions, ei.metric, ei.generation, ei.status
      into v_index_key, v_index_dimensions, v_index_metric, v_index_generation, v_index_status
      from public.embedding_indexes ei
     where ei.id = p_embedding_index_id
       and ei.organisation_id = v_scope;
    if not found then
      raise exception 'search_corpus_v1: embedding index % is not readable in this scope (§4.2)', p_embedding_index_id
        using errcode = '42501';
    end if;
    if v_index_status <> 'active' then
      raise exception 'search_corpus_v1: embedding index % generation % is %: no vector lane without an active pointer (§8.3)',
        v_index_key, v_index_generation, v_index_status using errcode = '55000';
    end if;
    if v_vector_lane and extensions.vector_dims(p_query_embedding) <> v_index_dimensions then
      raise exception 'search_corpus_v1: query embedding has % dimensions, index % generation % pins %: vectors from different models are incomparable (§12.4, TOI-ADR-13)',
        extensions.vector_dims(p_query_embedding), v_index_key, v_index_generation, v_index_dimensions
        using errcode = '55000';
    end if;
  elsif v_vector_lane then
    raise exception 'search_corpus_v1: a query vector needs the pinned index identity it was produced for (§8.3)'
      using errcode = '22023';
  end if;

  -- ---------------------------------------------------------------- the question's words (#899 ruling)
  -- 'simple' analyzer, deliberately: no stemming of aviation or survey vocabulary in M1
  -- (knowledge_core.sql:250-254). Only common English words are dropped, below.
  --
  -- The question is untrusted text. It is only ever an argument of the text-search functions and is
  -- never pasted into query syntax or into a pattern, so no character in it can be an operator.
  --
  -- First split it into identifiers (words with both a letter and a digit, such as SQ-118 or A17) and
  -- everything else. A hyphen, an underscore or a decimal point inside a word belongs to the word.
  select coalesce(array_agg(distinct piece.word) filter (where piece.is_identifier), '{}'),
         string_agg(case when piece.is_identifier then ' ' else piece.whole end, '' order by piece.ord)
    into v_identifier_words, v_question_rest
    from (
      select m.parts[1] as word,
             coalesce(m.parts[1], m.parts[2]) as whole,
             coalesce(m.parts[1] ~ '[[:alpha:]]' and m.parts[1] ~ '[[:digit:]]', false) as is_identifier,
             m.ord
        from regexp_matches(lower(p_query_text),
               '([[:alnum:]]+(?:(?:[-_]|\.(?=[[:digit:]]))[[:alnum:]]+)*)|([^[:alnum:]]+)', 'g')
             with ordinality as m(parts, ord)
    ) piece;

  -- The analyzer stores words joined by a slash, a dot or an at sign as one entry: IP55/IP67 is
  -- 'ip55/ip67', which neither 'ip55' nor 'ip67' matches. So those entries of the question are
  -- identifiers too. `union` drops repeats: FW2.10 is already in the list and must count once.
  select coalesce(array_agg(i.word), '{}')
    into v_identifier_words
    from (select unnest(v_identifier_words)
          union
          select entry.word
            from unnest(tsvector_to_array(to_tsvector('simple'::regconfig, p_query_text))) as entry(word)
           where entry.word ~ '[[:alpha:]]' and entry.word ~ '[[:digit:]]' and entry.word ~ '[/.@]') as i(word);

  -- The other words, as the analyzer stores them. A hyphen between letters is opened first, because the
  -- analyzer keeps "line-spacing" and also "line" and "spacing": one word must not count three times.
  -- `english_stem` is used only for its stop-word list: it returns an empty array for a stop word.
  -- It is one of PostgreSQL's own dictionaries, so nothing is created here.
  select coalesce(array_agg(w.word), '{}')
    into v_words
    from unnest(tsvector_to_array(to_tsvector('simple'::regconfig,
           regexp_replace(v_question_rest, '([[:alpha:]])-(?=[[:alpha:]])', '\1 ', 'g')))) as w(word)
   where ts_lexize('pg_catalog.english_stem', w.word) is distinct from '{}'::text[];

  -- One word is enough, so the queries are joined with OR. `v_query` stays NULL when no word is left, and
  -- then the text lane matches nothing.
  foreach v_word in array v_words loop
    v_word_query := plainto_tsquery('simple', v_word);
    v_query := coalesce(v_query || v_word_query, v_word_query);
  end loop;

  -- An identifier is matched as a whole: its parts next to each other and in order. `SQ-118` is stored as
  -- 'sq' and '-118', so 'sq' alone would also find SQ-119.
  foreach v_word in array v_identifier_words loop
    v_word_query := phraseto_tsquery('simple', v_word);
    v_identifiers := v_identifiers || v_word_query;
    v_query := coalesce(v_query || v_word_query, v_word_query);
  end loop;

  return query
with readable_sources as materialized (
  -- #1010: each read policy below asks for the caller's access again for every row it is given. Inside one join
  -- that is once per pair of rows when the planner picks nested loops. `materialized` reads each table once, so
  -- each document is asked for once, whatever the statistics are.
  select s.id, s.kind
    from public.knowledge_sources s
   where s.organisation_id = v_scope
     and s.lifecycle_state = 'active'
), readable_versions as materialized (
  select v.id, v.source_id, v.collection_id, v.content_hash, v.published_at, v.authority, v.payload
    from public.source_versions v
   where v.organisation_id = v_scope
     and v.state = 'published'
     and v.published_at is not null
     and (coalesce(cardinality(p_authority_filters), 0) = 0 or v.authority = any (p_authority_filters))
), readable_collections as materialized (
  select col.id, col.project_id, col.service_key
    from public.knowledge_collections col
   where col.organisation_id = v_scope
     and (p_collection_ids is null or col.id = any (p_collection_ids))
     and (cardinality(p_service_keys) = 0 or col.service_key = any (p_service_keys))
     -- A selected project excludes the *other* projects' corpora and keeps the tenant-wide corpus
     -- (§8.1 step 3: bindings plus accessible tenant-wide knowledge; never the reverse).
     and (p_project_id is null or col.project_id is null or col.project_id = p_project_id)
), candidates as (
  -- Everything the caller may read, published, and not revoked — before the effective-date cut. The
  -- joins are policy-bound because this function is SECURITY INVOKER: `chunk_is_readable` (RLS) already
  -- requires an active membership, this transaction's organization and the project audience, and the
  -- predicates below only narrow further (§6.2's effective read predicate).
  select c.id as chunk_id,
         c.organisation_id,
         c.source_version_id,
         c.chunk_index,
         c.locator,
         c.body_text,
         c.search_vector,
         c.data_class,
         s.id as source_id,
         col.id as collection_id,
         col.project_id,
         col.service_key,
         v.content_hash,
         v.published_at,
         v.authority,
         case when s.kind = 'note' then coalesce(v.payload ->> 'kind' in ('answer', 'correction'), false) else false end as saved_answer,
         -- The deterministic-lookup signal of §8.1 step 4: the question appears verbatim in this chunk.
         (strpos(lower(c.body_text), lower(p_query_text)) > 0) as exact_match
    from public.knowledge_chunks c
    join readable_versions v on v.id = c.source_version_id
    join readable_sources s on s.id = v.source_id
    join readable_collections col on col.id = v.collection_id
   where c.organisation_id = v_scope
), visible as (
  -- #161 (D), with the supervisor's time-zone precision: `p_effective_on` names a UTC calendar day.
  -- `p_effective_on + 1` is a date; `::timestamp` makes it midnight with no zone attached; `at time
  -- zone 'UTC'` says that midnight *is* UTC, so the boundary is the first instant of the next UTC day
  -- and `<` keeps the whole asked day, 23:30 UTC included. The first cut here was
  -- `cast(published_at as date) <= p_effective_on`, which compares in the *session's* TimeZone and so
  -- lets the venue decide the answer; the ruling replaces it for exactly that reason.
  select * from candidates
   where p_effective_on is null
      or published_at < ((p_effective_on + 1)::timestamp at time zone 'UTC')
), lexical as (
  -- #899: one question word is enough, and a passage with more *different* question words ranks higher;
  -- `ts_rank` and the older tie-breaks only decide between equals. When the question names identifiers,
  -- a passage must hold at least one of them, whatever else it holds.
  select chunk_id,
         row_number() over (order by words_matched desc, lexical_score desc, exact_match desc, chunk_id) as lane_rank
    from (
      select chunk_id, exact_match,
             -- The number of `v_words` the passage holds: what `ts_delete` takes away.
             length(words) - length(ts_delete(words, v_words)) + identifiers_matched as words_matched,
             ts_rank(words, v_query) as lexical_score
        from visible
        -- The stored vector of a long passage is compressed. This unpacks it once per matching passage
        -- instead of once per identifier (`offset 0` keeps the planner from undoing that).
        cross join lateral (select search_vector || ''::tsvector as words offset 0) unpacked
        cross join lateral (
          select count(*)::int as identifiers_matched
            from unnest(v_identifiers) as i(identifier)
           where words @@ i.identifier
        ) named
       where search_vector @@ v_query
         and (cardinality(v_identifiers) = 0 or identifiers_matched > 0)
       order by words_matched desc, lexical_score desc, exact_match desc, chunk_id
       limit v_budget
    ) matched
), vector_lane as (
  -- The metric comes from the pinned row, never from a default: cosine here because that is what this
  -- generation's row says (§12.4). No ANN index yet, so this is the exact scan of §8.3's baseline.
  select chunk_id,
         row_number() over (order by distance asc, chunk_id) as lane_rank
    from (
      select ce.chunk_id,
             -- The metric comes from the pinned row, never from a default, and the function names are
             -- the ones pgvector actually exposes at SQL level: `l2_distance`, `cosine_distance` and
             -- `vector_negative_inner_product`, which are exactly what the operators <->, <=> and <#>
             -- resolve to. There is no `vector_l2_distance` or `vector_cosine_distance` function: the
             -- first cut of this line asked for those and CI's database job answered `function
             -- extensions.vector_l2_distance(extensions.vector, extensions.vector) does not exist`,
             -- which is also why the calls are schema-qualified - this function pins its search_path
             -- to public, pg_temp (§4.3), so an unqualified pgvector name would not resolve either.
             case v_index_metric
               when 'l2' then extensions.l2_distance(ce.embedding, p_query_embedding)
               when 'ip' then extensions.vector_negative_inner_product(ce.embedding, p_query_embedding)
               else extensions.cosine_distance(ce.embedding, p_query_embedding)
             end as distance
        from public.chunk_embeddings ce
        join visible vv on vv.chunk_id = ce.chunk_id
       where v_vector_lane
         and ce.index_id = p_embedding_index_id
       order by distance asc, chunk_id
       limit v_budget
    ) nearest
), fused as (
  select f.chunk_id, f.organisation_id, f.source_version_id, f.chunk_index, f.locator, f.body_text,
         f.data_class, f.source_id, f.collection_id, f.project_id, f.service_key, f.content_hash,
         f.published_at, f.authority, f.saved_answer, f.exact_match,
         l.lane_rank as lexical_rank,
         e.lane_rank as vector_rank,
         coalesce(1.0 / (60 + l.lane_rank), 0.0) + coalesce(1.0 / (60 + e.lane_rank), 0.0) as rrf_score,
         case when l.lane_rank is not null and e.lane_rank is not null then 'both'
              when l.lane_rank is not null then 'lexical'
              else 'vector' end as lane
    from visible f
    left join lexical l on l.chunk_id = f.chunk_id
    left join vector_lane e on e.chunk_id = f.chunk_id
    -- A chunk joins the answer only if a lane actually ranked it. `visible` is the corpus the caller
    -- may read, not a candidate set: leaving the unmatched rows in would emit every readable chunk with
    -- an rrf of zero beside the real hits, so a search that matched nothing would still "find" rows and
    -- the empty-versus-failure split of §8.2 would collapse (037 assertions 20, 21, 63).
    where l.lane_rank is not null or e.lane_rank is not null
), ranked_rows as (
  -- `exact_match` breaks a tie between the lanes: a deterministic hit outranks a semantic neighbour at
  -- the same fused score, which is §8.1 step 4 read literally, and the tie-break has to be written down
  -- somewhere or it is a coin flip that changes between runs.
  select f.*,
         row_number() over (order by f.rrf_score desc, f.exact_match desc,
                            f.lexical_rank nulls last, f.vector_rank nulls last, f.chunk_id) as out_rank
    from fused f
   order by f.rrf_score desc, f.exact_match desc,
            f.lexical_rank nulls last, f.vector_rank nulls last, f.chunk_id
   limit v_limit
), scope_stats as (
  -- #161 (D): `historical_gap` is the distance between the asked day and the corpus that exists now —
  -- readable versions published **after** that day. It is written as the exact negation of the
  -- `visible` cut (`>=` the first instant of the next UTC day) so a version can never fall into neither
  -- bucket and make the flag quietly wrong. Counted by *version*: the claim is about what was published
  -- later, not about how many chunks a later version happened to be split into.
  select count(distinct source_version_id) filter (
           where p_effective_on is not null
             and published_at >= ((p_effective_on + 1)::timestamp at time zone 'UTC')
         ) as later_versions
    from candidates
), coverage as (
  select count(*)::int as chunks_visible,
         count(distinct collection_id)::int as collections_visible,
         count(distinct source_version_id)::int as versions_visible,
         max(public.data_class_rank(data_class))::int as max_class_rank
    from visible
), embedded as (
  select count(*)::int as chunks_with_vectors
    from public.chunk_embeddings ce
    join visible vv on vv.chunk_id = ce.chunk_id
   where p_embedding_index_id is not null
     and ce.index_id = p_embedding_index_id
), outcome as (
  -- Which kind of empty this is (§8.2). Nothing readable and published in scope is a coverage claim;
  -- something readable that did not match is an evidence claim. Neither is an error.
  select case
           when exists (select 1 from ranked_rows) then 'ok'
           when (select chunks_visible from coverage) = 0 then 'coverage_unknown'
           else 'no_accessible_evidence'
         end as code
), diagnostics as (
  select jsonb_build_object(
    'schema_version', 1,
    'result_status', (select code from outcome),
    'retrieval_mode', case when v_vector_lane then 'hybrid' else 'lexical_only' end,
    'fusion', jsonb_build_object('method', 'reciprocal_rank', 'k', 60,
                                 'lanes', case when v_vector_lane then 2 else 1 end),
    'lanes', jsonb_build_object(
      'lexical', jsonb_build_object('queried', true,
                                    'matched', (select count(*)::int from lexical),
                                    'candidate_budget', v_budget),
      'vector', jsonb_build_object('queried', v_vector_lane,
                                   'matched', (select count(*)::int from vector_lane),
                                   'candidate_budget', v_budget,
                                   'index_id', p_embedding_index_id,
                                   'index_key', v_index_key,
                                   -- No 'model' key since the #298 ruling: provider identity is tenant-admin-only (§9.3),
                                   -- and this caller-rights function cannot read the column anyway (FAQ-0028).
                                   -- The client never parsed it (search-corpus.ts DiagnosticsJson is loose).
                                   'dimensions', v_index_dimensions,
                                   'metric', v_index_metric,
                                   'generation', v_index_generation)
    ),
    'coverage', jsonb_build_object(
      'collections_visible', (select collections_visible from coverage),
      'source_versions_visible', (select versions_visible from coverage),
      'chunks_visible', (select chunks_visible from coverage),
      'chunks_with_vectors', (select chunks_with_vectors from embedded)
    ),
    'filters', jsonb_build_object(
      'service_keys', p_service_keys,
      'collections_narrowed', p_collection_ids is not null,
      'project_applied', p_project_id is not null,
      'effective_on', p_effective_on,
      'authority_filters_applied', coalesce(cardinality(p_authority_filters), 0) > 0
    ),
    'limits', jsonb_build_object('limit', v_limit,
                                 'returned', (select count(*)::int from ranked_rows),
                                 'truncated', (select count(*) from fused) > v_limit),
    'signals', jsonb_build_object(
      'coverage_unknown', (select chunks_visible from coverage) = 0,
      'historical_gap', (select later_versions from scope_stats) > 0,
      'index_unavailable', not v_vector_lane,
      'max_data_class', case
        when (select max_class_rank from coverage) is null then null
        else (select d.class
                from unnest(array['public', 'internal', 'client_confidential', 'restricted']) d(class)
               where public.data_class_rank(d.class) = (select max_class_rank from coverage)
                limit 1)
      end
    )
  ) as body
)
select (select code from outcome)::text,
       'chunk'::text,
       r.organisation_id,
       r.collection_id,
       r.project_id,
       r.source_id,
       r.source_version_id,
       r.chunk_id,
       r.chunk_index,
       r.body_text,
       r.locator,
       r.data_class,
       r.content_hash,
       r.published_at,
       r.service_key,
       r.authority,
       r.saved_answer,
       case when v_vector_lane then v_index_generation end::integer,
       r.lane::text,
       r.out_rank::integer,
       r.lexical_rank::integer,
       r.vector_rank::integer,
       r.exact_match,
       r.rrf_score::numeric,
       d.body
  from ranked_rows r
  cross join diagnostics d
union all
-- Zero evidence rows still answers exactly one row, so an empty result set is never confused with a
-- failure by the caller (§8.2; 037 asserts both halves of that).
select (select code from outcome)::text,
       'diagnostics'::text,
       null::uuid, null::uuid, null::uuid, null::uuid, null::uuid, null::uuid,
       null::integer, null::text, null::jsonb, null::text, null::text, null::timestamptz,
       null::text, null::text, null::boolean, null::integer, null::text, 1::integer, null::integer, null::integer,
       null::boolean, null::numeric,
       d.body
  from diagnostics d
 where not exists (select 1 from ranked_rows);
end;
$$;
comment on function public.search_corpus_v1(uuid, text[], uuid, uuid[], text, extensions.vector, uuid, date, text[], integer) is
  'T-114 hybrid reader (plan §8.2): full-text and vector candidates fused by reciprocal rank, under the querying role''s RLS (SECURITY INVOKER, #136). Tenant: the first statement is perform public.set_tenant_scope(p_organisation_id) (#163, FAQ-0011, plan §4.3:245-247), so the scope is established inside this call under the caller''s own identity — p_organisation_id selects one of the tenants auth.uid() is an active member of and confers nothing by itself, and a transaction already scoped to a different organisation is refused (28000, the same class set_tenant_scope uses; 42501 is reserved here for foreign project or index ids). The function is volatile because set_config is volatile. Filters narrow (collections, services, project); an invalid project raises. p_effective_on is a UTC calendar day — the cut is published_at < the first instant of the next UTC day, never a session-time-zone date cast — with historical_gap when readable versions were published later and coverage_unknown when nothing qualifies at that date; p_authority_filters narrows to versions with one of the stated authorities, accepts NULL or ''{}'' as no filter and refuses an unknown value (22023), and filters.authority_filters_applied says whether there was one (#161, #708); authority never ranks. o_saved_answer is true for a passage of a saved answer or correction (#1102, ADR-0030) and never ranks either. The index identity is resolved and pinned, never assumed; with no query vector the labelled lexical_only lane answers. Reads only: no write path here (T-113 owns chunk writes and the publish switch). Output columns: o_body_text is the chunk body as stored — ADR-0008 rule 4 means this function returns text and never an offset, so the Worker derives the citation span from it; o_evidence_kind is ''chunk'' for an evidence row and ''diagnostics'' for the single row emitted when there is no evidence, so "empty" and "failed" cannot be confused (§8.2); o_diagnostics is bounded coverage reporting (counts, flags, the resolved index identity, the applied filters) and never an id or title of a row the caller may not read.';
revoke all on function public.search_corpus_v1(uuid, text[], uuid, uuid[], text, extensions.vector, uuid, date, text[], integer) from public, anon, authenticated, service_role;
grant execute on function public.search_corpus_v1(uuid, text[], uuid, uuid[], text, extensions.vector, uuid, date, text[], integer) to authenticated;

create function public.exact_lookup_v1(
  p_organisation_id uuid,
  p_service_keys text[],
  p_project_id uuid,
  p_collection_ids uuid[],
  p_identifier text,
  p_limit integer
) returns table (
  o_organisation_id uuid,
  o_collection_id uuid,
  o_project_id uuid,
  o_source_id uuid,
  o_source_version_id uuid,
  o_chunk_id uuid,
  o_chunk_index integer,
  o_body_text text,
  o_locator jsonb,
  o_data_class text,
  o_content_hash text,
  o_published_at timestamptz,
  o_service_key text,
  o_authority text,
  o_saved_answer boolean,
  o_match_kind text,
  o_rank integer
)
language plpgsql volatile security invoker set search_path = public, pg_temp as $$
declare
  v_arrived_scope uuid := public.current_organisation_id();
  v_scope uuid;
  v_user uuid := auth.uid();
  v_limit integer := 12;
  v_needle text;
begin
  perform public.set_tenant_scope(p_organisation_id);

  if v_arrived_scope is not null and v_arrived_scope <> p_organisation_id then
    raise exception 'exact_lookup_v1: this transaction is already scoped to organization %, so it cannot look up %: the scope is not an argument to override (§4.1, #163)',
      v_arrived_scope, p_organisation_id using errcode = '28000';
  end if;

  v_scope := p_organisation_id;

  if v_user is null then
    raise exception 'exact_lookup_v1: no authenticated user' using errcode = '28000';
  end if;
  if not public.is_active_member(v_scope) then
    raise exception 'exact_lookup_v1: not an active member of this organization (§4.2)'
      using errcode = '28000';
  end if;

  if p_identifier is null or btrim(p_identifier) = '' then
    raise exception 'exact_lookup_v1: p_identifier must not be blank'
      using errcode = '22023';
  end if;
  if char_length(p_identifier) > 200 then
    raise exception 'exact_lookup_v1: p_identifier exceeds the 200-character bound'
      using errcode = '22023';
  end if;
  if p_service_keys is null then
    raise exception 'exact_lookup_v1: p_service_keys must be stated; an empty array means the tenant-wide corpus (§8.2)'
      using errcode = '22023';
  end if;
  if p_limit is not null and (p_limit < 1 or p_limit > 25) then
    raise exception 'exact_lookup_v1: p_limit must be between 1 and 25'
      using errcode = '22023';
  end if;
  v_limit := coalesce(p_limit, 12);
  v_needle := lower(btrim(p_identifier));

  if p_project_id is not null then
    if not exists (select 1 from public.projects pr
                    where pr.id = p_project_id and pr.organisation_id = v_scope) then
      raise exception 'exact_lookup_v1: project % is not readable in this scope (§4.2)', p_project_id
        using errcode = '42501';
    end if;
  end if;

  return query
  with visible as (
    select c.id as chunk_id,
           c.organisation_id,
           c.source_version_id,
           c.chunk_index,
           c.locator,
           c.body_text,
           c.data_class,
           s.id as source_id,
           col.id as collection_id,
           col.project_id,
           col.service_key,
           v.content_hash,
           v.published_at,
           v.payload,
           v.authority,
           case when s.kind = 'note' then coalesce(v.payload ->> 'kind' in ('answer', 'correction'), false) else false end as saved_answer,
           case
             when strpos(lower(c.body_text), v_needle) > 0 then 'body_phrase'
             when lower(coalesce(v.payload ->> 'filename', '')) = v_needle then 'filename'
             else null
           end as match_kind
      from public.knowledge_chunks c
      join public.source_versions v
        on v.id = c.source_version_id and v.organisation_id = c.organisation_id
      join public.knowledge_sources s
        on s.id = v.source_id and s.organisation_id = v.organisation_id
      join public.knowledge_collections col
        on col.id = v.collection_id and col.organisation_id = v.organisation_id
     where c.organisation_id = v_scope
       and v.state = 'published'
       and v.published_at is not null
       and s.lifecycle_state = 'active'
       and (p_collection_ids is null or col.id = any (p_collection_ids))
       and (cardinality(p_service_keys) = 0 or col.service_key = any (p_service_keys))
       and (p_project_id is null or col.project_id is null or col.project_id = p_project_id)
  ), matched as (
    -- Body-phrase: every chunk that carries the identifier. Filename: one row per version — the
    -- lowest chunk_index, which is the document carrier (ADR-0008 returns text, not an offset).
    select * from visible where match_kind = 'body_phrase'
    union all
    select distinct on (source_version_id) *
      from visible
     where match_kind = 'filename'
     order by source_version_id, chunk_index, chunk_id
  ), ranked as (
    select m.*,
           row_number() over (
             order by case m.match_kind when 'filename' then 0 else 1 end,
                      m.chunk_index, m.chunk_id
           )::integer as out_rank
      from matched m
  )
  select r.organisation_id,
         r.collection_id,
         r.project_id,
         r.source_id,
         r.source_version_id,
         r.chunk_id,
         r.chunk_index,
         r.body_text,
         r.locator,
         r.data_class,
         r.content_hash,
         r.published_at,
         r.service_key,
         r.authority,
         r.saved_answer,
         r.match_kind,
         r.out_rank
    from ranked r
   where r.out_rank <= v_limit
   order by r.out_rank;
end;
$$;
comment on function public.exact_lookup_v1(uuid, text[], uuid, uuid[], text, integer) is
  'T-216 deterministic identifier lookup (plan §8.1 step 4): verbatim body phrase or payload filename under the querying role''s RLS (SECURITY INVOKER). First statement set_tenant_scope(p_organisation_id) (FAQ-0011). Returns text, locator, source authority (#708) and whether the source is a saved answer (#1102), never character offsets (ADR-0008). Another tenant''s id yields zero rows.';
revoke all on function public.exact_lookup_v1(uuid, text[], uuid, uuid[], text, integer) from public, anon, authenticated, service_role;
grant execute on function public.exact_lookup_v1(uuid, text[], uuid, uuid[], text, integer) to authenticated;

commit;
