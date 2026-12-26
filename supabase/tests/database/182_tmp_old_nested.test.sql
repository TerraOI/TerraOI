-- T-302 / #938 (a): an approved note is found, shown or cited only while the reader can read every version it
-- cites, and while the note's class is no lower than theirs. Slot 142 (COORDINATION.md §6b).
-- Every fixture row is synthetic.
vacuum (analyze) public.knowledge_submissions;
vacuum (analyze) public.source_versions;
vacuum (analyze) public.knowledge_sources;
vacuum (analyze) public.knowledge_chunks;
vacuum (analyze) public.knowledge_collections;
begin;
create extension if not exists pgtap with schema extensions;

select plan(29);
create or replace function public.search_corpus_v1(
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
  if p_authority_filters is not null and coalesce(array_length(p_authority_filters, 1), 0) > 0 then
    raise exception 'search_corpus_v1: authority filters cannot be evaluated by this corpus yet (§7.1); pass NULL or an empty array rather than a filter this RPC would drop (§8.2)'
      using errcode = '22023';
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
with candidates as (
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
         -- The deterministic-lookup signal of §8.1 step 4: the question appears verbatim in this chunk.
         (strpos(lower(c.body_text), lower(p_query_text)) > 0) as exact_match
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
     -- A selected project excludes the *other* projects' corpora and keeps the tenant-wide corpus
     -- (§8.1 step 3: bindings plus accessible tenant-wide knowledge; never the reverse).
     and (p_project_id is null or col.project_id is null or col.project_id = p_project_id)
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
         f.published_at, f.exact_match,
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
      -- #161 (A), literally and always: this flag is a constant `false`, never a function of what the
      -- caller passed. A non-empty `p_authority_filters` already raised 22023 before this row could be
      -- built, and a caller that passed `NULL` or `'{}'` asked for no filter — so the only answer this
      -- field can honestly give is "no authority filter was applied". Deriving it from the argument is
      -- how a dropped filter starts reading as a satisfied constraint. It stays `false` when an empty
      -- array is accepted (037:68-69 pin both halves), and the PR that first stores an authority value
      -- changes it in a *new* migration.
      'authority_filters_applied', false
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
       null::text, null::integer, null::text, 1::integer, null::integer, null::integer,
       null::boolean, null::numeric,
       d.body
  from diagnostics d
 where not exists (select 1 from ranked_rows);
end;
$$;
set local enable_hashjoin = off;
set local enable_mergejoin = off;
set local enable_memoize = off;
set local enable_material = off;
set local enable_indexscan = off;
set local enable_bitmapscan = off;

create temporary table fx (name text primary key, submission_id uuid, source_id uuid, version_id uuid, chunk_id uuid,
                                  object_ref text)
  on commit drop;
grant select on fx to authenticated;

-- What the caller gets of one note or document, by every read path. `all` is every one of them, `-` is none.
create function pg_temp.seen(p_name text) returns text
language plpgsql volatile security invoker as $fn$
declare
  c_org constant uuid := '11111111-1111-4111-8111-111111111111';
  v_fx pg_temp.fx%rowtype;
  v_seen text := '';
begin
  select * into v_fx from pg_temp.fx where name = p_name;
  if exists (select 1 from public.search_corpus_v1(c_org, array['uav-compliance'], null, null, p_name,
                                                   null, null, null, null, 25) r
              where r.o_source_version_id = v_fx.version_id) then
    v_seen := v_seen || ' search';
  end if;
  if exists (select 1 from public.cite_source_object_v1(c_org, v_fx.chunk_id)) then v_seen := v_seen || ' cite'; end if;
  if exists (select 1 from public.knowledge_sources where id = v_fx.source_id) then v_seen := v_seen || ' source'; end if;
  if exists (select 1 from public.source_versions where id = v_fx.version_id) then v_seen := v_seen || ' version'; end if;
  if exists (select 1 from public.knowledge_chunks where id = v_fx.chunk_id) then v_seen := v_seen || ' passage'; end if;
  if public.source_version_is_readable(v_fx.version_id) then v_seen := v_seen || ' predicate'; end if;
  perform public.clear_tenant_scope();
  if public.user_may_read_knowledge_object(v_fx.object_ref) then v_seen := v_seen || ' object'; end if;
  return case v_seen when ' search cite source version passage predicate object' then 'all' when '' then '-'
              else btrim(v_seen) end;
end;
$fn$;
create function pg_temp.seen_by(p_user text, p_name text) returns text
language plpgsql volatile as $fn$
declare
  v_out text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000' || p_user, true);
  set local role authenticated;
  v_out := pg_temp.seen(p_name);
  reset role;
  return v_out;
exception when insufficient_privilege or invalid_authorization_specification then
  return sqlstate;
end;
$fn$;

-- A published document with one passage, in a tenant-wide collection.
create function pg_temp.document(p_name text, p_collection uuid) returns void
language plpgsql as $fn$
declare
  v_source uuid := gen_random_uuid();
  v_version uuid := gen_random_uuid();
  v_chunk uuid := gen_random_uuid();
  v_class text := (select data_class from public.knowledge_collections where id = p_collection);
begin
  insert into public.knowledge_sources (id, organisation_id, collection_id, kind)
  values (v_source, '11111111-1111-4111-8111-111111111111', p_collection, 'upload');
  insert into public.source_versions (id, organisation_id, source_id, collection_id, version_number, uploaded_by,
                                      data_class, content_hash, object_ref, state, published_at, parser_generation,
                                      body_text)
  values (v_version, '11111111-1111-4111-8111-111111111111', v_source, p_collection, 1,
          '00000000-0000-4000-8000-0000000000a1', v_class, encode(extensions.digest(p_name, 'sha256'), 'hex'),
          'knowledge/938/' || v_source || '.pdf', 'published', now(), 'v1', 'Synthetic 938 document.');
  insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
  values (v_chunk, '11111111-1111-4111-8111-111111111111', v_version, 0, '{"page": 1}',
          'Synthetic kestrelnine document ' || p_name || '.', v_class);
  insert into fx values (p_name, null, v_source, v_version, v_chunk, 'knowledge/938/' || v_source || '.pdf');
end;
$fn$;

-- A note submitted by a4 and approved by a1 through the RPCs, then indexed and published by the owner.
create function pg_temp.note(p_name text, p_cited text[],
                             p_collection uuid default '51000000-0000-4000-8000-000000000001') returns void
language plpgsql as $fn$
declare
  c_org constant uuid := '11111111-1111-4111-8111-111111111111';
  v_cited uuid[] := (select coalesce(array_agg(f.version_id), '{}') from pg_temp.fx f where f.name = any (p_cited));
  v_submission uuid;
  v_chunk uuid := gen_random_uuid();
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a4', true);
  set local role authenticated;
  v_submission := public.submit_employee_knowledge_v1(c_org, p_collection, 'note',
    'Synthetic kestrelnine note ' || p_name || '.', 'public', v_cited, null, null);
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  perform public.review_knowledge_submission_v1(c_org, v_submission, 'approve', null);
  reset role;
  insert into fx select p_name, s.id, s.source_id, s.source_version_id, v_chunk, v.object_ref
    from public.knowledge_submissions s join public.source_versions v on v.id = s.source_version_id where s.id = v_submission;
  insert into public.knowledge_chunks (id, organisation_id, source_version_id, chunk_index, locator, body_text, data_class)
  select v_chunk, c_org, v.id, 0, '{"page": 1}', v.body_text, v.data_class
    from public.source_versions v join fx f on f.version_id = v.id where f.name = p_name;
  update public.source_versions set state = 'published', published_at = now()
   where id = (select version_id from fx where name = p_name);
end;
$fn$;

-- Seed people: a1 tenant admin, may review, in Site A. a2 contributor, not in Site A. a4 member in Site A, the
-- author of every note. 51..01 is tenant-wide and public. d7 holds sources whose class is raised below.
insert into public.knowledge_collections (id, organisation_id, key, service_key, project_id, name, data_class) values
  ('e9380000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111', 'raised-938',
   'uav-compliance', null, 'Raised later 938 (synthetic)', 'public'),
  ('e9380000-0000-4000-8000-000000000002', '11111111-1111-4111-8111-111111111111', 'notes-938',
   'uav-compliance', null, 'Notes 938 (synthetic)', 'public');
do $$
begin
  perform pg_temp.document(n, '51000000-0000-4000-8000-000000000001')
     from unnest(array['limited', 'revoked-version', 'revoked-source', 'superseded', 'kept']) as n;
  perform pg_temp.document('raised', 'e9380000-0000-4000-8000-000000000001');
  perform pg_temp.note('plain', '{}');
  perform pg_temp.note('cites-kept', '{kept}');
  perform pg_temp.note('cites-limited', '{kept,limited}');
  perform pg_temp.note('cites-revoked-version', '{kept,revoked-version}');
  perform pg_temp.note('cites-revoked-source', '{revoked-source}');
  perform pg_temp.note('cites-superseded', '{superseded}');
  perform pg_temp.note('cites-raised', '{raised}', 'e9380000-0000-4000-8000-000000000002');
  perform pg_temp.note('cites-raised-note', '{cites-raised}');
  -- A note that cites a note, so the revoked document is two steps away.
  perform pg_temp.note('cites-the-note', '{cites-revoked-version}');
end;
$$;

-- A stored answer of a4 that cites the note, not the document behind it.
insert into public.conversations (id, organisation_id, user_id, expert_key) values
  ('938a0000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '00000000-0000-4000-8000-0000000000a4', 'uav-doc-expert');
insert into public.agent_runs (id, organisation_id, conversation_id, requested_by, idempotency_key, expert_key,
                               status, data_class, policy_revision, answer_status, answer_json, completed_at) values
  ('938b0000-0000-4000-8000-000000000001', '11111111-1111-4111-8111-111111111111',
   '938a0000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-0000000000a4', 'idem-938-1', 'uav-doc-expert',
   'answered', 'public', 1, 'answered', '{"summary":"Synthetic answer.","claims":[],"unknowns":[]}', now());
insert into public.agent_run_evidence (organisation_id, run_id, claim_id, evidence_kind, source_version_id, chunk_id,
                                       span_start_char, span_end_char, quoted_text,
                                       data_class)
select '11111111-1111-4111-8111-111111111111', '938b0000-0000-4000-8000-000000000001', 'claim-1', 'chunk',
       f.version_id, f.chunk_id::text, 0, 9, 'Synthetic', 'public'
  from fx f where f.name = 'cites-revoked-version';
create function pg_temp.answer_withheld() returns boolean
language plpgsql volatile as $fn$
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a4', true);
  perform public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
  return public.chat_run_answer_withheld('938b0000-0000-4000-8000-000000000001');
end;
$fn$;

-- ---------------------------------------------------------------- 1-3 while every source is readable
select is((select string_agg(f.name || ' ' || pg_temp.seen_by('a2', f.name), ', ' order by f.name)
             from fx f where f.submission_id is not null),
  'cites-kept all, cites-limited all, cites-raised all, cites-raised-note all, cites-revoked-source all, cites-revoked-version all, '
  || 'cites-superseded all, cites-the-note all, plain all',
  '1 a member finds, reads and cites every note while its sources are readable');
select is(pg_temp.seen_by('b1', 'plain'), '28000', '2 another tenant''s member is refused before any of it');
select is(pg_temp.answer_withheld(), false, '3 an answer that cites the note is shown');

-- ---------------------------------------------------------------- 4-6 a source limited to a project
insert into public.source_acl_bindings (organisation_id, source_id, project_id)
select '11111111-1111-4111-8111-111111111111', f.source_id, '41000000-0000-4000-8000-000000000001'
  from fx f where f.name = 'limited';
select is(pg_temp.seen_by('a2', 'cites-limited'), '-',
  '4 a member outside the project no longer gets the note by any path');
select is(pg_temp.seen_by('a4', 'cites-limited'), 'all', '5 a member of the project still does');
select is(pg_temp.seen_by('a2', 'cites-kept') || ' ' || pg_temp.seen_by('a2', 'kept'), 'all all',
  '6 the other source of that note, and another note that cites it, are untouched');

-- ---------------------------------------------------------------- 7-13 a revoked source
update public.source_versions set state = 'revoked'
 where id = (select version_id from fx where name = 'revoked-version');
select is(pg_temp.seen_by('a2', 'cites-revoked-version') || ' ' || pg_temp.seen_by('a1', 'cites-revoked-version'),
  '- -', '7 a note is hidden once a cited version is revoked, from a reviewer too');
select is(pg_temp.seen_by('a1', 'cites-the-note'), '-', '8 and so is a note that cites that note');
select is(pg_temp.answer_withheld(), true, '9 an answer that cites the note is withheld');
create function pg_temp.revoke_as_reviewer(p_name text) returns text
language plpgsql volatile as $fn$
declare
  v_source uuid := (select source_id from pg_temp.fx where name = p_name);
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  set local role authenticated;
  perform public.revoke_source_v1('11111111-1111-4111-8111-111111111111', v_source, 'Synthetic 938 reason.');
  reset role;
  return 'ok';
exception when others then
  return sqlstate || ' ' || sqlerrm;
end;
$fn$;
select is(pg_temp.revoke_as_reviewer('revoked-source') || ' ' || pg_temp.seen_by('a2', 'cites-revoked-source'),
  'ok -', '10 revoking the whole source through the RPC hides its note in the same way');
create function pg_temp.cite_in_new_note(p_name text) returns text
language plpgsql volatile as $fn$
declare
  v_version uuid := (select version_id from pg_temp.fx where name = p_name);
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a4', true);
  set local role authenticated;
  perform public.submit_employee_knowledge_v1('11111111-1111-4111-8111-111111111111',
    '51000000-0000-4000-8000-000000000001', 'note', 'Synthetic 938 new note on ' || p_name || '.', 'public',
    array[v_version], null, null);
  reset role;
  return 'ok';
exception when others then
  return sqlstate;
end;
$fn$;
select is(pg_temp.cite_in_new_note('cites-kept') || ' ' || pg_temp.cite_in_new_note('cites-revoked-version'),
  'ok 42501', '11 a hidden note cannot be cited in a new one');
select is(pg_temp.revoke_as_reviewer('cites-revoked-version'), 'ok', '12 a reviewer can still revoke a hidden note');
select is((select state || ' ' || body_text from public.source_versions
            where id = (select version_id from fx where name = 'cites-the-note')),
  'published Synthetic kestrelnine note cites-the-note.', '13 hiding a note rewrites nothing');

-- ---------------------------------------------------------------- 14-17 a source raised above its note
create function pg_temp.raise_class(p_collection uuid) returns text
language plpgsql volatile as $fn$
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a1', true);
  set local role authenticated;
  perform public.review_reclass_v1('11111111-1111-4111-8111-111111111111', p_collection, 'internal');
  reset role;
  return 'ok';
end;
$fn$;
select is(pg_temp.raise_class('e9380000-0000-4000-8000-000000000001'), 'ok', '14 the source is raised to internal');
select is(pg_temp.seen_by('a2', 'cites-raised') || ' ' || pg_temp.seen_by('a2', 'raised'), '- all',
  '15 the note, still public, is hidden from a member who can read the raised source');
select is(pg_temp.seen_by('a2', 'cites-raised-note'), '-', '15a and so is a note that cites that note');
select is(pg_temp.raise_class('e9380000-0000-4000-8000-000000000002'), 'ok', '16 the note''s collection is raised too');
select is(pg_temp.seen_by('a2', 'cites-raised'), 'all', '17 and the note is found again at the higher class');
select is(pg_temp.seen_by('a2', 'cites-raised-note'), '-', '17a but not the public note that cites it');

-- ---------------------------------------------------------------- 18-20 what does not hide a note
update public.source_versions set state = 'superseded'
 where id = (select version_id from fx where name = 'superseded');
select is(pg_temp.seen_by('a2', 'cites-superseded'), 'all', '18 a superseded source does not hide its note');
select is(pg_temp.revoke_as_reviewer('superseded') || ' ' || pg_temp.seen_by('a2', 'cites-superseded'), 'ok -',
  '18a until that source is revoked, which leaves the version superseded');
select is(pg_temp.seen_by('a2', 'plain'), 'all', '19 a note that cites nothing is always shown to its audience');
create function pg_temp.own_text(p_name text) returns text
language plpgsql volatile as $fn$
declare
  v_id uuid := (select submission_id from pg_temp.fx where name = p_name);
  v_out text;
begin
  perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a4', true);
  set local role authenticated;
  perform public.set_tenant_scope('11111111-1111-4111-8111-111111111111');
  select proposed_text into v_out from public.knowledge_submissions where id = v_id;
  reset role;
  return v_out;
end;
$fn$;
select is(pg_temp.own_text('cites-the-note'), 'Synthetic kestrelnine note cites-the-note.',
  '20 the author still sees their own submission of a hidden note (ADR-0017 decision 7)');


do $say$ begin raise warning 'PROBE old_nested tests 1-20 done at % s', round(extract(epoch from clock_timestamp() - now())::numeric, 1); end $say$;
-- ---- 21-22 many notes that cite each other
-- Each of 24 notes cites all the earlier ones. A check that walks every path visits 2^23 of them.
do $$
declare
  v_names text[] := '{kept}';
begin
  for i in 1..24 loop
    perform pg_temp.note('chain-' || i, v_names);
    v_names := v_names || ('chain-' || i);
  end loop;
end;
$$;

do $say$ begin raise warning 'PROBE old_nested chain built at % s', round(extract(epoch from clock_timestamp() - now())::numeric, 1); end $say$;
do $e$ declare l text; begin perform set_config('request.jwt.claim.sub', '00000000-0000-4000-8000-0000000000a2', true); perform public.set_tenant_scope('11111111-1111-4111-8111-111111111111'); set local role authenticated;
 for l in execute $q$explain select c.id from public.knowledge_chunks c join public.source_versions v on v.id = c.source_version_id and v.organisation_id = c.organisation_id join public.knowledge_sources s on s.id = v.source_id and s.organisation_id = v.organisation_id join public.knowledge_collections col on col.id = v.collection_id and col.organisation_id = v.organisation_id where c.organisation_id = '11111111-1111-4111-8111-111111111111' and v.state = 'published' and v.published_at is not null and s.lifecycle_state = 'active' and col.service_key = any (array['uav-compliance'])$q$ loop if l ~ 'Loop|Join|Scan|Material' then raise warning 'PROBE old_nested PLAN %', left(l, 130); end if; end loop; reset role; perform public.clear_tenant_scope(); end $e$;
set local statement_timeout = '30s';
select is(pg_temp.seen_by('a2', 'chain-24'), 'all', '21 notes that cite each other are checked once each');
set local statement_timeout = 0;
do $say$ begin raise warning 'PROBE old_nested test 21 done at % s', round(extract(epoch from clock_timestamp() - now())::numeric, 1); end $say$;

update public.source_versions set state = 'revoked' where id = (select version_id from fx where name = 'kept');
select is(pg_temp.seen_by('a2', 'chain-24'), '-', '22 and the last one is hidden with the one document behind them');

-- ---------------------------------------------------------------- 23-24 the check itself
delete from public.knowledge_submissions where id = (select submission_id from fx where name = 'plain');
select is(pg_temp.seen_by('a2', 'plain'), '-', '23 a note whose submission is gone is hidden, not shown unchecked');
do $$
begin
  perform pg_temp.note('inner', '{}');
  perform pg_temp.note('outer', '{inner}');
  perform pg_temp.note('cites-missing', '{}');
end;
$$;
delete from public.knowledge_submissions where id = (select submission_id from fx where name = 'inner');
select is(pg_temp.seen_by('a2', 'outer'), '-', '23a nor is a note that cites such a note');
update public.knowledge_submissions set cited_source_version_ids = array['e9380000-0000-4000-8000-0000000000ff'::uuid]
 where id = (select submission_id from fx where name = 'cites-missing');
select is(pg_temp.seen_by('a2', 'cites-missing'), '-', '23b nor one that cites a version that does not exist');
select is((select count(*)::int
             from unnest(array['anon', 'authenticated', 'service_role']) as r(role_name)
            where has_function_privilege(r.role_name, to_regprocedure('public.approved_note_is_readable(uuid, uuid)'), 'execute')
               or to_regprocedure('public.approved_note_is_readable(uuid, uuid)') is null),
  0, '24 no request role can call the check directly');

select * from finish();
rollback;
