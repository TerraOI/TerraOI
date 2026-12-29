-- #1120 (T-114, T-212): a question about m2 finds a passage that writes m².
--
-- The extractor stores a superscript of digits and signs in Unicode. PostgreSQL's parser reads such a character
-- as a space: `20 m²` was stored as `20` and `m`, so `m2` did not find it, and before #1120 it did. The plain
-- form of a unit is now stored beside the passage's own words. `search_corpus_v1` does not change.
--
-- Only a word that ends in a Latin letter or a micro sign before the superscript gets a plain form: m2, kg/m3
-- (as m3), s-1. `10⁶` never becomes 106: a question with 10^6 finds it through 10.
--
-- Size: a tsvector holds 1 MB. These letters take one or two bytes, so the plain forms cannot take a passage of
-- 100,000 characters past that limit (215: 9).
--
-- Cost: as for 20261225170000, `set expression` rewrites `knowledge_chunks` and rebuilds its indexes under an
-- ACCESS EXCLUSIVE lock.

create or replace function public.knowledge_chunk_search_vector(p_body_text text)
returns tsvector language sql immutable strict parallel safe set search_path = pg_catalog, pg_temp as $$
  -- `||` puts the parts after the last position, so the passage's own entries keep theirs.
  select to_tsvector('simple'::regconfig, p_body_text)
      || to_tsvector('simple'::regconfig, coalesce(string_agg(part.words[1], ' ' order by entry.ord, part.ord), ''))
      || to_tsvector('simple'::regconfig, coalesce((
           select string_agg(translate(unit.words[1], '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻', '0123456789+-'), ' ' order by unit.ord)
             from regexp_matches(p_body_text, '[0-9A-Za-zµμ]*[A-Za-zµμ][⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻]+', 'g') with ordinality as unit(words, ord)
         ), ''))
    from ts_parse('default', p_body_text) with ordinality as entry(tokid, token, ord)
    cross join lateral regexp_matches(entry.token,
      '[[:alnum:]]+(?:(?:[-_]|\.(?=[[:digit:]]))[[:alnum:]]+)*', 'g') with ordinality as part(words, ord)
   where entry.tokid = 19 -- 'file' in ts_token_type('default')
     and part.words[1] <> entry.token
     and part.words[1] ~ '[[:alpha:]]' and part.words[1] ~ '[[:digit:]]'
$$;

comment on function public.knowledge_chunk_search_vector(text) is
  'What the word search stores for a passage: the simple analyzer''s entries, plus the parts of joined identifiers such as M300/M350 (#919) and the plain form of units such as m² (#1120). The generated column knowledge_chunks.search_vector calls it: a change here does not rewrite stored rows, so set the column''s expression again.';

alter table public.knowledge_chunks
  alter column search_vector set expression as (public.knowledge_chunk_search_vector(body_text));
