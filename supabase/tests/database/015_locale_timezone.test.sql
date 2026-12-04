-- #67: the organisations.locale and organisations.timezone CHECKs, widened by
-- `20261203210000_locale_timezone_checks.sql` to the regexes the supervisor ruled on #67 (2026-11-09).
--   * locale:   ^[a-z]{2,3}(-([A-Z]{2}|[0-9]{3}))?$  (a documented BCP-47 subset; script subtags such
--               as zh-Hant are out of scope for M1);
--   * timezone: ^[A-Za-z][A-Za-z0-9_+-]*(/[A-Za-z0-9_+-]+){0,2}$ and char_length <= 64 (a coarse IANA
--               shape that admits three levels, not a zone database).
-- The database CHECK is the floor; the application validates real values with Intl and may be
-- stricter, never looser (docs/contracts/tenancy-and-context.md).
--
-- Slot 015, the tenancy range the #67 ruling assigned (010 tenancy … 014 identity session, 016, 017).
-- Every positive and negative the ruling lists is one assertion below, plus the 64-character boundary
-- on both sides and one three-letter language for the {2,3} half of the locale rule. The negatives
-- after those pin each upper bound and character class of the ruled shape (four-letter language,
-- three-letter or one-letter region, two-digit region, four levels, a dot in either segment class, a
-- non-letter first character, a space or a backslash), so a loosened regex fails here rather than in
-- review.
--
-- Fixtures are synthetic rows inserted inside this transaction, which rolls back (AGENTS.md §4.7);
-- supabase/seed.sql is not touched.
begin;
create extension if not exists pgtap with schema extensions;

select plan(37);

-- Helpers report an error as its SQLSTATE instead of aborting the test transaction, the pattern
-- 010_tenancy.test.sql established. Each call inserts a fresh synthetic tenant, so the only column
-- that can make the insert fail is the one under test.
create function pg_temp.try_org(p_locale text, p_timezone text) returns text
language plpgsql security invoker as $fn$
begin
  begin
    insert into public.organisations (id, slug, display_name, locale, timezone)
    values (gen_random_uuid(), 'i67-' || substr(md5(random()::text), 1, 12), 'Locale Probe',
            p_locale, p_timezone);
    return 'ok';
  exception when others then
    return sqlstate::text;
  end;
end;
$fn$;

create function pg_temp.check_count(p_column text) returns integer
language sql security invoker as $fn$
  select count(*)::int
    from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
   where c.conrelid = 'public.organisations'::regclass
     and c.contype = 'c'
     and a.attname = p_column;
$fn$;

-- ---------------------------------------------------------------- shape: one rule per column
select is(pg_temp.check_count('locale'), 1,
  '1 organisations.locale carries exactly one CHECK: the #67 rule replaced the old one, not joined it');
select is(pg_temp.check_count('timezone'), 1,
  '2 organisations.timezone carries exactly one CHECK: the #67 rule replaced the old one, not joined it');

-- ---------------------------------------------------------------- locale: accepted
select is(pg_temp.try_org('en', 'UTC'), 'ok', '3 locale en (the column default) is accepted');
select is(pg_temp.try_org('en-GB', 'UTC'), 'ok',
  '4 locale en-GB is accepted: Company1 is a UK tenant (#67)');
select is(pg_temp.try_org('pt-BR', 'UTC'), 'ok', '5 locale pt-BR is accepted');
select is(pg_temp.try_org('es-419', 'UTC'), 'ok', '6 locale es-419 (numeric region) is accepted');
select is(pg_temp.try_org('fil', 'UTC'), 'ok', '7 locale fil (three-letter language) is accepted');

-- ---------------------------------------------------------------- locale: refused
select is(pg_temp.try_org('EN', 'UTC'), '23514', '8 locale EN is refused (language is lowercase)');
select is(pg_temp.try_org('en-gb', 'UTC'), '23514', '9 locale en-gb is refused (region is uppercase)');
select is(pg_temp.try_org('en-Gbr', 'UTC'), '23514',
  '10 locale en-Gbr is refused: the old CHECK accepted it (#67)');
select is(pg_temp.try_org('en--GB', 'UTC'), '23514', '11 locale en--GB is refused');
select is(pg_temp.try_org('en_US', 'UTC'), '23514', '12 locale en_US is refused (underscore is not BCP-47)');
select is(pg_temp.try_org('e', 'UTC'), '23514', '13 locale e is refused (too short)');
select is(pg_temp.try_org('engl', 'UTC'), '23514',
  '14 locale engl is refused (the language is two or three letters)');
select is(pg_temp.try_org('en-GBR', 'UTC'), '23514',
  '15 locale en-GBR is refused (an alphabetic region is exactly two capitals)');
select is(pg_temp.try_org('es-41', 'UTC'), '23514',
  '16 locale es-41 is refused (a numeric region is exactly three digits)');
select is(pg_temp.try_org('en-G', 'UTC'), '23514',
  '17 locale en-G is refused (an alphabetic region is exactly two capitals, not one)');

-- ---------------------------------------------------------------- timezone: accepted
select is(pg_temp.try_org('en', 'UTC'), 'ok', '18 timezone UTC (the column default) is accepted');
select is(pg_temp.try_org('en', 'Europe/London'), 'ok', '19 timezone Europe/London is accepted');
select is(pg_temp.try_org('en', 'Etc/GMT+6'), 'ok', '20 timezone Etc/GMT+6 is accepted');
select is(pg_temp.try_org('en', 'America/Argentina/Buenos_Aires'), 'ok',
  '21 timezone America/Argentina/Buenos_Aires (two slashes) is accepted: the old CHECK allowed one (#67)');
select is(pg_temp.try_org('en', 'A' || repeat('b', 63)), 'ok',
  '22 a 64-character timezone is accepted (the length ceiling is inclusive)');

-- ---------------------------------------------------------------- timezone: refused
select is(pg_temp.try_org('en', '../etc'), '23514', '23 timezone ../etc is refused (path-shaped)');
select is(pg_temp.try_org('en', 'Europe//London'), '23514', '24 timezone Europe//London is refused');
select is(pg_temp.try_org('en', '/Europe/London'), '23514', '25 a timezone with a leading slash is refused');
select is(pg_temp.try_org('en', 'A' || repeat('b', 64)), '23514',
  '26 a 65-character timezone is refused even though it matches the pattern (char_length <= 64)');
select is(pg_temp.try_org('en', 'America/A/B/C'), '23514',
  '27 timezone America/A/B/C is refused (four levels; the rule admits three)');
select is(pg_temp.try_org('en', 'Europe/../etc'), '23514',
  '28 timezone Europe/../etc is refused (a later segment admits no dot either, so no path hides there)');
select is(pg_temp.try_org('en', 'Europe.London'), '23514',
  '29 timezone Europe.London is refused (no dot in the first segment)');
select is(pg_temp.try_org('en', '+UTC'), '23514',
  '30 timezone +UTC is refused (the first character must be a letter)');
select is(pg_temp.try_org('en', '-UTC'), '23514',
  '31 timezone -UTC is refused (the first character must be a letter)');
select is(pg_temp.try_org('en', '_UTC'), '23514',
  '32 timezone _UTC is refused (the first character must be a letter)');
select is(pg_temp.try_org('en', '0UTC'), '23514',
  '33 timezone 0UTC is refused (the first character must be a letter)');
select is(pg_temp.try_org('en', 'Europe/New York'), '23514',
  '34 timezone Europe/New York is refused (no space in a segment; IANA writes New_York)');
select is(pg_temp.try_org('en', 'Europe\London'), '23514',
  '35 timezone Europe\London is refused (a backslash is neither a separator nor a segment character)');

-- ---------------------------------------------------------------- validated, not NOT VALID
select is((select bool_and(c.convalidated)
             from pg_constraint c
             join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
            where c.conrelid = 'public.organisations'::regclass
              and c.contype = 'c'
              and a.attname in ('locale', 'timezone')), true,
  '36 both CHECKs are validated, so existing rows were checked when the migration ran (no NOT VALID)');
select is(pg_temp.try_org('en-GB', 'America/Argentina/Buenos_Aires'), 'ok',
  '37 a UK-style locale and a three-level zone are accepted together');

select * from finish();
rollback;
