-- T-103 (#685, owner decision 2026-12-24): support_url and email_reply_to get the app's length limits.
--
-- The app refuses a longer value on read. A long support link hides the whole brand, and a long reply-to
-- address makes reading that address fail. Now the write is refused instead.
-- Bytes are never fewer than the UTF-16 units the app counts, so SQL is never the looser side.
-- A stored value over a limit stops this migration. It is never shortened.

begin;

do $$
declare
  v_support int;
  v_reply int;
begin
  select count(*) filter (where octet_length(support_url) > 400),
         count(*) filter (where octet_length(email_reply_to) > 254)
    into v_support, v_reply
    from public.tenant_brands;
  if v_support > 0 or v_reply > 0 then
    raise exception 'tenant_brands holds % support_url over 400 bytes and % email_reply_to over 254; correct them first',
      v_support, v_reply;
  end if;
end;
$$;

alter table public.tenant_brands
  add constraint tenant_brands_support_url_length check (octet_length(support_url) <= 400),
  add constraint tenant_brands_email_reply_to_length check (octet_length(email_reply_to) <= 254);

commit;
