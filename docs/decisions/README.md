# Architecture decisions

Platform-level decisions TOI-ADR-01 to 18 are recorded in [plan §18.1](../plan/TerraOI-plan-v1.3.md). Implementation-level decisions (contract changes, service-role use, cache overrides, new dependencies with security impact) are recorded here as `NNNN-title.md` using [the template](0000-template.md). Contract changes in `src/contracts/` require an ADR approved by the supervisor before dependent work merges.

Accepted by the owner on [#306](https://github.com/TerraOI/TerraOI/issues/306#issuecomment-7998558569), 2026-12-23: [ADR-0016](0016-eval-case-source-readability.md) (who may read an eval case).

Accepted by the owner on [#674](https://github.com/TerraOI/TerraOI/issues/674#issuecomment-7998560430), 2026-12-23: [ADR-0018](0018-eval-case-evidence-binding.md) (attaching evidence to an eval case at approval).

Accepted: [ADR-0023](0023-synthetic-source-marker.md) (synthetic sources and the publication gate, [#817](https://github.com/TerraOI/TerraOI/issues/817)).

- [ADR-0021](0021-submission-names-read.md): names for the knowledge submission list (#824).
- [ADR-0026](0026-extraction-memory-limits.md): what document extraction may hold in memory (#614).
- [ADR-0027](0027-eval-answer-storage.md): eval answers stored for the lead who marks them, for 90 days.
- [ADR-0028](0028-reviewer-opens-the-uploaded-file.md): a reviewer opens the uploaded file of a waiting document (#848).
- [ADR-0029](0029-erasure.md): how stored data is erased (#687). Proposed.
- [ADR-0030](0030-saved-answer-label.md): a citation says when its passage comes from a saved answer (#1102).
