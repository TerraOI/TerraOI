# ADR-0024 Eval runs keep their own audit sink, and each eval result names the tier that answered

Status: **accepted** by the owner ([decision on #854](https://github.com/TerraOI/TerraOI/pull/854#issuecomment-8013726026), 2026-12-23), after the ruling on [#832](https://github.com/TerraOI/TerraOI/issues/832) option 1 · Date: 2026-12-23 · Deciders: the repository owner; Lane 2 (implementation, T-312)
Plan refs: §6.2, §9.3, §12.3, §14.1; F22, F35, F36
Related: [ADR-0016](0016-eval-case-source-readability.md) (who may read an eval case)

## Context

The durable run-audit store refuses any run that has no `agent_runs` row. Eval runs have none, so an eval call wired to that store ends as `audit_persist_failed`. No persisted per-case record said which tier answered an eval case (#475).

## Decision

1. Eval runs use their own gateway wiring (`wireEvalGateway`) with a separate eval audit sink. The sink replaces whatever `runAudit` the supplied `GatewayDeps` carries, so eval calls never reach the production store.
2. The production chat bundle keeps its one strict store. That store goes on refusing any run that has no `agent_runs` row. Eval cases get no `agent_runs` row.
3. Eval calls are recorded with the eval run: `record_eval_run_v1` writes `eval_audit_attempts` in the same transaction as the eval run.
4. The eval audit and `eval_results` store only the chain position and the capability tier label (`small`, `medium`, `large`) of the tier that answered, never a provider key, model or provider display name (§9.3, #475).
5. An eval audit attempt carries the highest data class among its inputs and is never below its case's class (§6.2).
6. `eval_audit_attempts` is tenant-scoped with the same RLS as `eval_results`.

## Consequences

- Eval traffic stays out of conversations and history. Only the run audit is swapped today. The budget meter and provider health still come from the caller, and `ops_metrics.budget_reservation_failure` counts every reservation. That must be settled before the live asker is connected (#474).
- Per-tier quality and fallback share can be measured from `eval_results`.
- The live nightly asker still waits on T-116 PR-5b's staging `GatewayDeps`; `LIVE_ASKER_WIRED` stays false.

## Alternatives considered

- Give each eval case an `agent_runs` row: rejected by #832.
- Let the production store accept runs with no `agent_runs` row: rejected by #832.
