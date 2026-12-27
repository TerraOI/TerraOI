# ADR-0023 Synthetic sources are recorded in the database and left out of the publication gate

Status: **accepted** by the owner ([answer on #860](https://github.com/TerraOI/TerraOI/issues/860#issuecomment-8016779031), 2026-12-23) · Date: 2026-12-23, decision 8 added 2026-12-25 · Deciders: the repository owner; Lane 2 (T-312)
Plan refs: §6.1, §14.1; F36
Related: [#817](https://github.com/TerraOI/TerraOI/issues/817), [#674](https://github.com/TerraOI/TerraOI/issues/674), [ADR-0012](0012-control-plane-role.md), [ADR-0018](0018-eval-case-evidence-binding.md)

## Context

The owner ruled on #674 that approvals based on the synthetic staging documents do not count toward the pilot-entry numbers. Before this, the only marker was `countsTowardPilotEntry: false` in the manifests of #774 and #775. No code read it, and the database did not know which sources were synthetic.

#817 asks for the database to record that a source is synthetic, and for the publication gate to leave out cases that depend on one. How to record it is a design choice for the PR.

## Decision

1. **The marker is a row in `toi_control.synthetic_sources`.** A source with a row there is synthetic. The row is append-only: it cannot be updated or cleared.
2. **The content is registered in `toi_control.synthetic_contents`** by SHA-256. When a `source_versions` row is inserted and its `content_hash` is registered, a trigger marks the source synthetic in the same transaction. Registering a hash also marks sources already loaded with it.
3. **Every manifest document is registered with its `SYNTH-*` label.** `register_synthetic_content_v1` refuses content without one.
4. **Only the database owner writes the marker.** The two operator functions, `toi_control.register_synthetic_content_v1` and `toi_control.mark_synthetic_source_v1`, are revoked from `public, anon, authenticated, service_role, toi_control_plane`. Reviewers and drafters cannot set or clear the marker.
5. **The publication gate leaves out a case that depends on a synthetic source.** Dependence is any source, version or chunk id of a synthetic source in the case payload, any `SYNTH-*` label in the payload, or evidence of the run the case was derived from. A result's evidence is not dependence.
6. **A `SYNTH-*` label counts whether or not its document is registered or exists.** This is how the eight drafts named on #860 are kept out: GPR-E012, E041, E044, E045 and E046, and UAV-E022, E041 and E045. They name documents that were never written, so there is no content to register. The rule does not depend on an operator step or on nobody approving them. A test applies it to every committed draft.
7. **The gate also counts a case only while `eval_case_sources_current` is true.** A stale case's result is dropped.
8. **The approved-case export leaves out the same cases** ([owner's answer on #879](https://github.com/TerraOI/TerraOI/issues/879), 2026-12-24). `export_approved_eval_cases_v1` and the gate both ask `toi_control.eval_case_depends_on_synthetic_v1`, so the two cannot drift apart. pgTAP `127` compares them case by case. Migration: `20261225110000_export_skips_synthetic.sql`.

The operator registers the manifest hashes before loading synthetic documents. The load trigger then marks each such source when the document is loaded.

## Consequences

- Unmarked sources remain ordinary documents. If the operator does not register synthetic content before loading, those sources are unmarked. A case that still names a `SYNTH-*` label is left out even then.
- `SYNTH-*` is reserved for test documents. When a lead binds a draft to an approved company document, the label must be replaced in the case, or the case does not count.
  - **Amended 2026-12-26** (owner's ruling on [#999](https://github.com/TerraOI/TerraOI/issues/999)). The existing draft keeps its sources. The case is written again for the real document, as a new draft with an empty `expectedFixtures`.
- A later version of a synthetic source is synthetic, because the source is already marked. The later version's new hash is not registered, so the same bytes in another tenant stay unmarked.
- The marker cannot be updated or deleted. A wrong mark is corrected only by a later migration written for that case.
- A run made from the export holds no synthetic case. If a source is marked after the run, the gate drops that result and the run must be repeated.
- A synthetic case stays approved in the database and in the review list. It only leaves the export.
- No approved case file can match the export. Only a case bound to synthetic documents may be committed as an approved file ([case format](../contracts/eval-case-format.md), Blank 4), and `crossCheckCommittedCases` would report such a file as `no_approved_row`. No such file exists, and nothing calls that check yet.
  - **Amended 2026-12-25** (owner's ruling on [#963](https://github.com/TerraOI/TerraOI/issues/963)). No approved case file is committed at all, and `crossCheckCommittedCases` is removed. The nightly counts approved cases from the export.
- No role is granted execute on the publication gate, and its two unrecorded facts stay null.

## Alternatives considered

- **Match only labels that were registered.** Built first, then replaced: it missed the eight drafts, whose documents do not exist.
- **Register the eight labels without content.** Rejected: it depends on an operator step, and a new draft that names a missing document would be missed again.
- **A column on `knowledge_sources`.** Rejected for this change: a public column would stale `src/contracts/database.types.ts`, and table-level grants on `knowledge_sources` would have to be rechecked.
- **A flag the uploader sets on `register_source_version_v1`.** Rejected: the uploader could omit it.
- **Granting `toi_control_plane` the marker writers.** Not taken: ADR-0012 lists that role's functions. The owner can run the operator functions as the database owner. Granting `toi_control_plane` is a later amendment if the supervisor wants the operator login to mark sources.
