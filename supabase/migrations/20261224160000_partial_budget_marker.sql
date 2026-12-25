-- T-313 (#922 owner decision, 2026-12-25): a `partial` run can be recorded as refused for budget.
--
-- When the budget ledger refuses the verifier's call, the run can still deliver exact quotes as `partial`.
-- The old constraint allowed a marker only on `refused` and `unavailable`, so ops_metrics.budget_refused_runs
-- missed that run. One more pair is allowed: `budget_exhausted` on `partial`, when the run has at least one
-- attempt. Every other marker stays refused on `partial`, and every marker on `answered`.
--
-- Deploy: this migration first, then the app Worker. An old Worker never sends the new pair. A new Worker on
-- the old constraint would have such a commit refused, and the turn would end as `unavailable`.
-- pgTAP: 096 tests 104-108, 111 test 61.

begin;

alter table public.run_audit_commits
  drop constraint run_audit_commits_marker_is_a_refusal,
  add constraint run_audit_commits_marker_fits_status
    check (refusal_marker is null
           or answer_status in ('refused', 'unavailable')
           or (answer_status = 'partial' and refusal_marker = 'budget_exhausted' and attempt_count > 0));

comment on column public.run_audit_commits.refusal_marker is
  'Why the run ended without a full answer. budget_exhausted means that budget refused a call of this run, not that the run was refused: it can sit on a delivered partial answer (#922). Every other marker sits only on refused or unavailable.';

commit;
