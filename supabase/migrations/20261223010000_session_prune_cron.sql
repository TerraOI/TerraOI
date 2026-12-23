-- T-102 (#562 ruling, ADR-0003 §5): delete expired and long-revoked sessions daily.
-- The function and its grants are unchanged (20261107024000_session_store.sql,
-- 20261112234000_session_worker_role.sql). pg_cron runs the job as the role that schedules it, the
-- owner. The grace interval is the function's default, 7 days.
-- Same pattern as 20261105080000_pilot_inquiries.sql.

create extension if not exists pg_cron;
select cron.schedule(
  'prune-expired-sessions',
  '37 3 * * *',
  'select toi_identity.prune_expired_sessions_v1(now())'
);
