-- T-102 (#562 ruling, ADR-0003 §5): delete expired and long-revoked sessions daily.
-- The function is unchanged (20261107024000_session_store.sql) and stays owner-only: pg_cron runs the
-- job as the role that schedules it, which is the owner. The grace interval is its default, 7 days.
-- Same pattern as 20261105080000_pilot_inquiries.sql.

create extension if not exists pg_cron;
select cron.schedule(
  'prune-expired-sessions',
  '37 3 * * *',
  'select toi_identity.prune_expired_sessions_v1(now())'
);
