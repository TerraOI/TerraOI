-- T-114 / #919: a question about one model finds a passage that writes two models joined.
-- Plan §8.1; the ruling is the issue's "Suggested fix". Timestamp claim (COORDINATION §3): `20261225170000`.
--
-- PostgreSQL reads `M300/M350` and `M300.M350` as one file name and stores one entry, so a question about
-- M350 did not find them. The parts are now stored beside the whole. `search_corpus_v1` does not change.
--
-- A part is an identifier as `search_corpus_v1` reads it in a question (20261224070000): letters and
-- digits, with hyphens, underscores and decimal points kept inside. Only entries the parser calls a file
-- name are opened. Decimals, versions, web addresses, host names and e-mail addresses are other types, or
-- hold one part only, and stay as they were.
--
-- Cost: `set expression` rewrites `knowledge_chunks` and rebuilds its indexes under an ACCESS EXCLUSIVE
-- lock. The column keeps its place, privileges and index definition, and no row trigger fires.
--
-- Size: a tsvector holds 1 MB. A passage has at most 100,000 characters and a file name only ASCII ones, so
-- the parts cannot take it past that limit (162: 15).
--
-- Tests: 162.

create function public.knowledge_chunk_search_vector(p_body_text text)
returns tsvector language sql immutable strict parallel safe set search_path = pg_catalog, pg_temp as $$
  -- `||` puts the parts after the last position, so the passage's own entries keep theirs.
  select to_tsvector('simple'::regconfig, p_body_text)
      || to_tsvector('simple'::regconfig, coalesce(string_agg(part.words[1], ' ' order by entry.ord, part.ord), ''))
    from ts_parse('default', p_body_text) with ordinality as entry(tokid, token, ord)
    cross join lateral regexp_matches(entry.token,
      '[[:alnum:]]+(?:(?:[-_]|\.(?=[[:digit:]]))[[:alnum:]]+)*', 'g') with ordinality as part(words, ord)
   where entry.tokid = 19 -- 'file' in ts_token_type('default')
     and part.words[1] <> entry.token
     and part.words[1] ~ '[[:alpha:]]' and part.words[1] ~ '[[:digit:]]'
$$;

comment on function public.knowledge_chunk_search_vector(text) is
  'What the word search stores for a passage: the simple analyzer''s entries, plus the parts of joined identifiers such as M300/M350 (#919). The generated column knowledge_chunks.search_vector calls it: a change here does not rewrite stored rows, so set the column''s expression again.';

-- Not an endpoint. Chunks are written by definer functions, as their owner (FAQ-0010).
revoke execute on function public.knowledge_chunk_search_vector(text) from public, anon, authenticated;

alter table public.knowledge_chunks
  alter column search_vector set expression as (public.knowledge_chunk_search_vector(body_text));
