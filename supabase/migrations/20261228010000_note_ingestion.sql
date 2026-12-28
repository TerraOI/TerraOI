-- T-113 / #535, second half (owner decision, 2026-12-23: forms first, then notes): an approved note is processed.
--
-- An approval stores a version and its capture event, and until now the dispatcher left that event alone. The
-- three conditions for taking it are merged: the note has the class of its collection (#537), an approval checks
-- the cited sources again (#673), and a note is found only by a reader who can read everything it cites (#938).
--
-- The dispatcher, the lease and the outbox metrics read this list, so one row is the whole change: a note takes
-- the path of a submitted form (20261225160000). It gets one index job at its collection's class, and waits
-- while there is no active corpus index. publish_version_v1 is unchanged: a note is published without a second
-- review only in a collection with auto_publish, at public or internal class. Any other waits for a reviewer.
--
-- Notes approved before this migration are taken by the next dispatches, oldest first.
-- pgTAP: 197_note_ingestion; 160 for the events that still wait.

begin;

create or replace view job_api.dispatched_events (event_type, finished_stage, next_stage, source_kind) as
  values ('knowledge.ingestion_job.extract_succeeded'::text, 'extract'::text, 'index'::text, null::text),
         ('knowledge.ingestion_job.index_succeeded', 'index', 'publish', null),
         ('knowledge.source_version.received', null, 'index', 'form_submission'),
         ('knowledge.source_version.received', null, 'index', 'note');

comment on function job_api.dispatch_outbox_v1(text, integer) is
  'Cloud-worker outbox dispatcher (T-211 / T-113, #99, #535): takes the pending events of job_api.dispatched_events for the credential''s tenants, enqueues the next stage under the stage key (on conflict do nothing) and marks them processed. A submitted form and an approved note each get one index job; with no active corpus index their event waits. A duplicate delivery or a revoked version is a skip, not an error. Capture events of uploads are marked processed and not counted.';

commit;
