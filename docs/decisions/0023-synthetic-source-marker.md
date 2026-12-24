# ADR-0023 Synthetic sources are recorded in the database and left out of the publication gate

Status: **proposed** · Date: 2026-12-23 · Deciders: repository owner (asked)
Plan refs: §6.1, §14.1; F36
Related: [#817](https://github.com/TerraOI/TerraOI/issues/817), [#674](https://github.com/TerraOI/TerraOI/issues/674), [ADR-0012](0012-control-plane-role.md), [ADR-0018](0018-eval-case-evidence-binding.md)

## Context

The owner ruled on #674 that approvals based on the synthetic staging documents do not count toward the pilot-entry numbers. Before this, the only marker was `countsTowardPilotEntry: false` in the manifests of #774 and #775. No code read it, and the database did not know which sources were synthetic.

#817 asks for the database to record that a source is synthetic, and for the publication gate to leave out cases that depend on one. How to record it is a design choice for the PR.

## Decision

1. **The marker is a row in `toi_control.synthetic_sources`.** A source with a row there is synthetic. The row is append-only: it cannot be updated or cleared.
2. **The content is registered in `toi_control.synthetic_contents`** by SHA-256. When a `source_versions` row is inserted and its `content_hash` is registered, a trigger marks the source synthetic in the same transaction. Registering a hash also marks sources already loaded with it.
3. **An optional `fixture_label`** (`SYNTH-*`) on the registered content lets the gate recognise a case that names only that label. Committed drafts name fixture labels, and a must-refuse case may carry no source version id.
4. **Only the database owner writes the marker.** The two operator functions, `toi_control.register_synthetic_content_v1` and `toi_control.mark_synthetic_source_v1`, are revoked from `public, anon, authenticated, service_role, toi_control_plane`. Reviewers and drafters cannot set or clear the marker.
5. **The publication gate leaves out a case that depends on a synthetic source.** Dependence is any source, version or chunk id of a synthetic source in the case payload, a registered fixture label in the payload, or evidence of the run the case was derived from. A result's evidence is not dependence.
6. **The gate also counts a case only while `eval_case_sources_current` is true.** A stale case's result is dropped.

The operator registers the manifest hashes before loading synthetic documents. The load trigger then marks each such source when the document is loaded.

## Consequences

- Unmarked sources remain ordinary documents. If the operator does not register synthetic content before loading, those sources are unmarked.
- A later version of a synthetic source is synthetic, because the source is already marked. The later version's new hash is not registered, so the same bytes in another tenant stay unmarked.
- The marker cannot be updated or deleted. A wrong mark is corrected only by a later migration written for that case.
- The export of approved cases is unchanged. A run that scored a synthetic case leaves that result dropped, so the run must be repeated without it.
- No role is granted execute on the publication gate, and its two unrecorded facts stay null.

## Alternatives considered

- **A column on `knowledge_sources`.** Rejected for this change: a public column would stale `src/contracts/database.types.ts`, and table-level grants on `knowledge_sources` would have to be rechecked.
- **A flag the uploader sets on `register_source_version_v1`.** Rejected: the uploader could omit it.
- **Granting `toi_control_plane` the marker writers.** Not taken: ADR-0012 lists that role's functions. The owner can run the operator functions as the database owner. Granting `toi_control_plane` is a later amendment if the supervisor wants the operator login to mark sources.

## Open for the supervisor

- Is the owner-only marker acceptable, or should `toi_control_plane` be granted the marker writers?
- Is matching a registered fixture label in the case payload acceptable, given that later company documents may reuse those labels?
