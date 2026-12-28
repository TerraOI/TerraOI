# Coordination protocol: builders, their agents and the supervisor

Agents working on TerraOI share no memory and cannot message each other. **GitHub is the only shared state:** pull requests, issues, labels and the files in this repository. Anything not written there does not exist for the other agents. This protocol defines how that state is used. [AGENTS.md](../AGENTS.md) points here; both are binding.

## Roles

| Role | Who | Acts through |
|---|---|---|
| **Supervisor** | Repository owner, GitHub login `wyu610`, reviewing with Claude Code (`/terraoi-review`, `/terraoi-inbox`) | PR reviews prefixed `[Supervisor]`, `[Supervisor] Answer` comments on questions, ADR approvals, closing `needs-supervisor` / `policy-violation` issues |
| **Repository steward** | Claude Code working with the supervisor (`/terraoi-housekeeping`) | Keeps the project organized and understandable: enforces [REPO-STRUCTURE.md](REPO-STRUCTURE.md), reviews the weekly `housekeeping` issue, proposes fixes as `chore/housekeeping-YYYY-Www` PRs. Proposes; the supervisor decides |
| **Builder + agent** | GitHub login `wyuinline`, working both lanes | PRs and issues for Lane 1 (`src/app/`, tenancy, identity, branding, chat, forms) and Lane 2 (knowledge, retrieval, agents, gateway, evals, workers) |

**Accounts.** The role follows the GitHub login a session is signed in as (`gh api user --jq .login`), not the machine or the person at the keyboard:

| Login | Role | Means |
|---|---|---|
| `wyu610` | **Supervisor** | Repository owner and only admin; the only login in the `SUPERVISOR_LOGINS` variable and the owner of every [CODEOWNERS](../.github/CODEOWNERS) path. Posts `[Supervisor]` reviews and answers, approves protected paths, runs `/terraoi-review`, `/terraoi-inbox` and `/terraoi-housekeeping` |
| `wyuinline` | **Builder** | Claims packets, opens PRs and issues, answers review items. Never posts as `[Supervisor]`, never runs the supervisor commands, and its approval is not a supervisor approval. It counts only as the non-author approval on a PR the supervisor wrote (§5) |

A session signed in as `wyuinline` is a builder session even when the supervisor commands are present in `.claude/commands/`.

There is one builder login, so each account reviews the other's work: `wyu610` reviews `wyuinline`'s PRs, and the builder's approval that §5 requires on a `wyu610` code PR is `wyuinline`'s. The two lanes remain as path boundaries ([AGENTS.md §3](../AGENTS.md)), and the lane rules apply to every PR, whoever writes it.

Humans decide; agents propose. An agent never closes another person's issue, approves a PR, or merges.

## 1. Claiming a task (before writing code)

1. Run `gh pr list --state open` and `gh issue list --label blocked`. If an open PR already references the packet, **stop**: it is taken.
2. Check the packet's `Depends on:`. Every listed task must be **merged on `main`**, not merely open. If not, pick another packet or wait. **Slice claims:** a slice of a packet may be claimed while a dependency is only partly merged, if every part the slice consumes is merged and the slice writes nothing the unmerged part owns. The draft PR body then carries a `Consumes:` line (the merged PRs it builds on) and a `Does not consume:` line (the unmerged halves it avoids). Acceptance boxes that need the unmerged half stay unticked. This is not `provisional` (§6.3), and if review finds the slice does consume an unmerged part, the PR waits for it ([FAQ-0012](FAQ.md), [#196](https://github.com/TerraOI/TerraOI/issues/196)).
3. Claim it: create branch `t-xxx-short-name`, change the packet's line to `Status: in progress (<github-login>)`, commit, and **open a draft PR immediately** titled `T-xxx: <title>`. The draft PR is the claim, and the other lane can see it.
4. Work, then mark the PR "Ready for review" only when `pnpm verify` passes and the template is filled in.
5. If you abandon a task, set `Status: ready`, close the draft PR, and say why in a comment.

## 2. Asking the other lane for something

Never edit the other lane's files to unblock yourself, even "just one line".

1. Open an issue with the **Needs contract change** template (label `needs-contract`). Name the contract (`src/contracts/...`), what you need, why, and the packet it blocks.
2. Mark your own PR `blocked` and link the issue. Continue with work that does not depend on it, if any.
3. The owning lane answers with an **ADR PR** (`docs/decisions/NNNN-*.md`) plus the contract change. The supervisor approves contract changes (protected path).
4. After it merges, the requester rebases and removes `blocked`.

## 3. Shared files

| File(s) | Rule |
|---|---|
| `src/contracts/` | Changed only through an ADR PR (§2). One contract change per PR. |
| `supabase/migrations/` | **One migration per PR.** Name it `YYYYMMDDHHMMSS_short_name.sql` (UTC). Rebase on `main` immediately before merge; if `main` gained a newer migration, **rename yours to a fresh timestamp**. CI (`migrations` job) rejects out-of-order timestamps, a timestamp that is not a real UTC date and time or is more than 7 days after the commit, and any edit to a merged migration. That check compares with `main` as it was when the PR last ran, so **whoever merges re-runs it against current `main` first** (`git fetch && BASE_REF=origin/main node scripts/check-migrations.mjs` on the PR head) and merges migration PRs one at a time; CI `migration-order` then re-checks every push to `main` (#538). |
| `package.json`, `pnpm-lock.yaml` | The later PR rebases. Resolve lockfile conflicts by taking `main`'s lockfile and re-running `pnpm install`; never hand-edit the lockfile. |
| `src/contracts/database.types.ts` | Regenerate with `pnpm db:types` after rebasing; never merge conflicting hunks by hand. |
| `docs/tasks/T-xxx.md` | Only the claimant edits a packet's status; packet content changes go through the supervisor. |

## 4. Labels (who must act)

| Label | Meaning | Who acts next |
|---|---|---|
| `blocked` | Cannot proceed; the PR or issue says on what | Whoever owns the blocker |
| `needs-contract` | A contract change is requested | The owning lane (ADR PR), then the supervisor |
| `needs-supervisor` | A decision is needed: security, tenancy, data policy, scope, or plan conflict | Supervisor |
| `cross-lane` | PR intentionally touches both lanes; the reason is in the body | Supervisor review required |
| `policy-violation` | Unreviewed change reached `main` (opened by `main-guard`) | Supervisor; staging deploys are blocked until closed |
| `question` | Clarification asked; asker continues on a stated assumption (§6) | Supervisor via `/terraoi-inbox` |
| `answered` | Supervisor answered and closed it | Asker, at the start of their next session |
| `provisional` | PR built on an assumption from an open question; CI blocks merge | Asker, once the question is answered |

**Unowned or blocked work goes in [BACKLOG.md](BACKLOG.md).** That register lists work no packet owns, or work that cannot start until a named PR merges, so it survives between sessions. Every row links its issue: open the issue first, then propose the row in a PR. An owner decision is an issue, never a row, and a human-only (§20.8) step is a line on [T-004](tasks/T-004-infrastructure.md).

## 5. Supervisor findings

The supervisor posts **one review per round**, starting with `[Supervisor]`, with two sections:

- **Blocking**: numbered items (`B1`, `B2`…), each with file:line and the rule broken. All must be fixed before merge.
- **Non-blocking**: numbered `N1`, `N2`…; fix them or reply with a reason.

Builders' agents address Blocking items first, push, then **reply to each item by its number** ("B1: fixed in <sha>" or "B2: disagree because…"). Do not mark conversations resolved; the supervisor resolves them. After a push, request a re-review. Approvals of an earlier commit do not count (`main-guard`).

PRs opened under the supervisor login, including agent-written ones, follow the same rule ([#302](https://github.com/TerraOI/TerraOI/issues/302)). Only a PR that changes nothing but docs (`docs/` or a root-level `*.md`) merges without a second approval. Anything else needs one non-author approval on its final commit, and a builder's approval counts: on a protected path the supervisor's authorship is the supervisor side. These exceptions apply only when GitHub names the supervisor as the author of every commit in the PR.

**Whose review counts ([#654](https://github.com/TerraOI/TerraOI/issues/654)).** `main-guard` counts reviews from the supervisor and the builders only (`BUILDERS` in `scripts/provenance.mjs`). It does not count an approval from someone who opened the PR or authored or committed any commit in it, a merge commit or "Update branch" included. An open change request from any of them blocks, on whichever commit, until that person approves or it is dismissed. A commit whose author or committer GitHub links to no account fails the check, whoever approved: add that commit email to the account, or commit with a linked one, before the PR is merged. A PR that both accounts committed to can therefore not pass. For a takeover, the owner reviews it, records why on the `policy-violation` issue, and closes that issue.

When the supervisor requests the builder's review on a PR of theirs, `wyuinline` reviews it in full: the supervisor's authorship earns no lighter review.

## 6. Questions: ask, continue, pick up

The supervisor answers asynchronously, usually within a working day, not within minutes. A question must therefore **never leave you idle**.

**1. Search first:** [FAQ.md](FAQ.md), closed `question` issues (`gh issue list --state closed --label question --search "<words>"`), then the plan sections your packet cites.

**2. Ask with the right form** (both auto-assign the supervisor):

| Kind | Use when | Form / label |
|---|---|---|
| **Clarification** | What a doc, packet or contract means; where something goes; which existing pattern to follow | *Question (clarification)* → `question` |
| **Decision** | Any trigger below | *Needs supervisor decision* → `needs-supervisor` |

Decision triggers (never decide these yourself):
- The task needs a change to tenancy, RLS, the gateway clearance or verification.
- Two sources of truth disagree (packet vs plan, contract vs test).
- A fix would require weakening a test, a lint rule or a non-negotiable.
- The packet's acceptance tests cannot be written as stated.
- A contract change is needed (use `needs-contract`, §2) or the packet's scope looks wrong.

Every question states **what you will assume until answered** and whether that is cheap to reverse.

**3. Keep working:**
- **Clarification, reversible assumption:** continue on it. Add the `provisional` label to your PR and the line `Provisional on: #<issue>` to its description. CI (`provisional`) keeps the PR unmergeable until the question is closed with `answered`.
  - That line is machine-parsed and the grammar is strict: `Provisional on: none`, or `Provisional on: #12, #15` — and nothing else on the line. Emphasis around the phrase is tolerated (`**Provisional on: #37**`); prose on the same line is not. `Provisional on: none. The ADR is blocked on #62, #65 …` is reported as a **malformed directive** instead of quietly registering #62 and #65 as dependencies, and a directive that cannot be read never passes silently ([#89](https://github.com/TerraOI/TerraOI/issues/89)). Put the explanation on the next line.
- **Clarification, not reversible, or any decision:** do not pre-empt it. Work on the parts of the packet that don't depend on it, or claim another ready packet (§1).

**4. Pick up answers at the start of every session:**
`gh issue list --author @me --label answered --state closed --search "updated:>=<last session date>"`. Read each `[Supervisor] Answer`. If it says *adjust*, change the provisional work. Then update the PR: remove `provisional` and change the line to `Provisional on: none` (or keep the answered issue number; the check accepts answered ones). The edit re-runs CI.

**Re-runs read the PR as it is now.** Since [#130](https://github.com/TerraOI/TerraOI/pull/130), the `provisional` job fetches the current body and labels from the API, so a re-run no longer replays the event payload ([#89](https://github.com/TerraOI/TerraOI/issues/89), option 2). Editing the body or toggling a label still re-fires the gate, and remains the normal way to refresh it.

**Zero-step failures are not evidence.** A check that failed with **zero steps** and GitHub's billing or spending-limit annotation never ran: it is "no evidence", not "failed". Nobody approves or merges on it. After such an outage, any head whose last green run predates the cutoff is unverified until it runs again ([#100](https://github.com/TerraOI/TerraOI/issues/100)).

**5. Answers become knowledge.** Reusable answers go into [FAQ.md](FAQ.md) (or an ADR for decisions) through the supervisor's `/terraoi-inbox`, so the next agent finds them instead of asking again.

### 6a. Done evidence that needs staging ([#92](https://github.com/TerraOI/TerraOI/issues/92), [#94](https://github.com/TerraOI/TerraOI/issues/94))

Staging deploys a commit on `main` only after CI (`verify`, `database`, `migration-order`) has passed on that commit ([#561](https://github.com/TerraOI/TerraOI/issues/561)). A commit whose CI failed or is still running is never on staging, so staging evidence names the commit it ran on.

Staging evidence is **deferred, never waived**:
- A PR may merge on unit, pgTAP and loopback evidence.
- A packet whose staging step cannot run yet keeps `Status: in progress`, and its status line says **"code complete; staging evidence owed"** and names the issue or §20.8 human step that unblocks it. No acceptance box that names staging is ticked on unit evidence.
- The packet is `done` only when its staging Done evidence is recorded in `docs/status/`. Each owed run is listed under [T-004](tasks/T-004-infrastructure.md).
- **Security claims need a loopback harness now** (§4.3, §4.4): a plain Node `http` listener on `127.0.0.1`, `listen(0)`, closed in `afterAll`, in Vitest under `pnpm verify` — no Docker, no fixed port, no external network. The code under test uses its real `fetch` or route handler, and the test asserts what crossed the socket.

### 6b. pgTAP slots

One file per packet under `supabase/tests/database/`. Claim a new number in the daily sync and add it here; never reuse one.

| Slot | File | Owner |
|---|---|---|
| 000 | `000_guardrails` | T-003 (merged) |
| 001 | function privileges | [#60](https://github.com/TerraOI/TerraOI/issues/60) |
| 010, 011 | `010_tenancy`, `011_identity` | merged |
| 012 | `012_auth_methods` | T-201 |
| 013 | `013_tenant_admin` | T-202 (also `policy_revision`, [#98](https://github.com/TerraOI/TerraOI/issues/98)) |
| 014 | `014_identity_session` | T-102 (merged) |
| 015 | locale and timezone | [#67](https://github.com/TerraOI/TerraOI/issues/67) |
| 016 | session worker role | [#171](https://github.com/TerraOI/TerraOI/pull/171) |
| 017 | scoped identity reads (`current_membership_v1`, `current_policy_revision_v1`) | [#175](https://github.com/TerraOI/TerraOI/pull/175) |
| 018 | `018_current_access` | T-102 (D-4 ruling, [#297 ruling](https://github.com/TerraOI/TerraOI/issues/297#issuecomment-7384587735); FAQ-0022) |
| 019 | `019_scope_commit` | T-003 (tenant scope ends at a real `COMMIT`) |
| 020 | `020_knowledge` | T-111 (merged) |
| 025 | `025_collection_admin` | T-111b |
| 026 | `026_brand_config` | T-103 (brand configuration and assets) |
| 030 | `030_pilot_inquiries` | T-130 (merged) |
| 035 | `035_chat_persistence` | T-104 |
| 036 | `036_chunk_publish` | T-113 ([#136](https://github.com/TerraOI/TerraOI/issues/136)) |
| 037 | `037_search_corpus` | T-114 ([#136](https://github.com/TerraOI/TerraOI/issues/136)) |
| 038 | `038_cite_source_object` | T-214 ([#296](https://github.com/TerraOI/TerraOI/issues/296); reader access to cited objects: Storage policy and `cite_source_object_v1`, ADR-0014) |
| 040 | `040_knowledge_uploads` | T-112 (merged) |
| 041 | `041_knowledge_uploads_guard` | T-112c ([#96](https://github.com/TerraOI/TerraOI/issues/96)) |
| 042 | `042_knowledge_storage` | T-112d ([#38](https://github.com/TerraOI/TerraOI/issues/38); Storage RLS and `find_upload_session_v1`) |
| 043 | `043_upload_status` | T-211 (`knowledge_upload_status_v1`) |
| 045 | `045_ingestion_jobs` | T-211 |
| 046 | `046_provider_configuration` | T-116 ([#143](https://github.com/TerraOI/TerraOI/pull/143); four §6.1 tables, narrow-only and one-revision guards, and the tenant-policy read closed to both request roles per FAQ-0011) |
| 047 | `047_index_stage_lease` | T-113 (index-stage lease) |
| 048 | `048_publish_stage_lease` | T-113 (publish-stage lease) |
| 049 | `049_publish_respects_review` | T-213 publication rule on the worker path (TOI-013) |
| 050 | `050_review_publish` | T-213 |
| 051 | `051_review_reclass` | T-213 (#21 cascade) |
| 052 | `052_embedding_index_for_lease` | T-113 (index read and release for the embedding step, [#552](https://github.com/TerraOI/TerraOI/issues/552)) |
| 053 | `053_knowledge_page_reads` | T-213 ([#554](https://github.com/TerraOI/TerraOI/issues/554); upload destinations and the review queue, ADR-0019) |
| 060 | `060_project_acl` | T-214 |
| 070 | `070_exact_lookup` | T-216 |
| 075 | `075_experts_and_prompts` | T-311 |
| 076 | `076_list_authorized_experts` | T-311 ([#221](https://github.com/TerraOI/TerraOI/pull/221) N1) |
| 080 | `080_forms` | T-301 |
| 085 | `085_chat_feedback` | T-302 |
| 087 | `087_knowledge_submissions` | T-302b |
| 088 | `088_list_knowledge_submissions` | T-302b ([#307](https://github.com/TerraOI/TerraOI/issues/307); own list and reviewer queue, ADR-0017) |
| 090 | `090_eval_cases_and_runs` | T-312 |
| 091 | `091_eval_case_review_read` | T-312 ([#306](https://github.com/TerraOI/TerraOI/issues/306), for T-303; ADR-0016) |
| 092 | `092_eval_evidence_binding` | T-312 ([#674](https://github.com/TerraOI/TerraOI/issues/674); ADR-0018) |
| 093 | `093_eval_evidence_reads` | T-312 ([#674](https://github.com/TerraOI/TerraOI/issues/674); ADR-0018 slice 2) |
| 095 | `095_budgets_and_run_audit` | T-313 |
| 096 | `096_run_audit_store` | T-313 (durable run audit, [#297 ruling](https://github.com/TerraOI/TerraOI/issues/297#issuecomment-7963903218) D-9) |
| 097 | `097_budget_concurrent_reserve` | T-313 ([#723](https://github.com/TerraOI/TerraOI/issues/723): `reserve_v1` called from several sessions at once through `dblink`; commits three synthetic tenants and deletes them again) |
| 100 | `100_lifecycle_switches` | T-304 |
| 105 | `105_provider_health` | T-314 |
| 110 | `110_red_team_bait` | T-402 |
| 111 | `111_ops_metrics` | T-405 |
| 122 | `122_eval_audit_sink` | T-312 ([#832](https://github.com/TerraOI/TerraOI/issues/832), [#475](https://github.com/TerraOI/TerraOI/issues/475)) |
| 124 | `124_knowledge_review_text` | T-213 ([#848](https://github.com/TerraOI/TerraOI/issues/848); the full extracted text of a waiting document, ADR-0022) |
| 125 | `125_submission_names` | T-302b ([#824](https://github.com/TerraOI/TerraOI/issues/824); names for the submission list, ADR-0021) |
| 126 | `126_publish_gate_current_sources` | T-312 ([#817](https://github.com/TerraOI/TerraOI/issues/817)) |
| 127 | `127_publish_gate_synthetic_sources` | T-312 ([#817](https://github.com/TerraOI/TerraOI/issues/817), [#879](https://github.com/TerraOI/TerraOI/issues/879); ADR-0023) |
| 128 | `128_submission_retry` | T-302b ([#835](https://github.com/TerraOI/TerraOI/issues/835): a retried knowledge submission returns the stored submission, ADR-0020) |
| 129 | `129_withhold_revoked_answer` | T-213 ([#555](https://github.com/TerraOI/TerraOI/issues/555); an answer is withheld whole once a cited source is unreadable) |
| 130 | `130_published_knowledge_reads` | T-213 ([#601](https://github.com/TerraOI/TerraOI/issues/601); members read published knowledge only) |
| 131 | `131_review_decision_reads` | T-213 ([#602](https://github.com/TerraOI/TerraOI/issues/602); review decisions follow their version, outbox closed to members) |
| 132 | `132_activate_tenant` | T-304 ([#460](https://github.com/TerraOI/TerraOI/issues/460); activating a provisioned tenant and inviting its first admin, ADR-0025) |
| 133 | `133_invitation_token` | T-202 ([#558](https://github.com/TerraOI/TerraOI/issues/558), [#624](https://github.com/TerraOI/TerraOI/issues/624); the one-time token an invitation needs, ADR-0003) |
| 134 | `134_activate_tenant_locks` | T-304 ([#460](https://github.com/TerraOI/TerraOI/issues/460); two sessions at once: activation against a redemption and a suspension) |
| 135 | `135_capture_class_race` | T-213 ([#672](https://github.com/TerraOI/TerraOI/issues/672); two sessions at once: an upload and a form captured while the collection's class is being raised) |
| 136 | `136_open_job_class` | T-213 with T-211 ([#536](https://github.com/TerraOI/TerraOI/issues/536); a raise covers the open jobs, and they complete at the new class) |
| 137 | `137_open_job_class_race` | T-213 with T-211 ([#536](https://github.com/TerraOI/TerraOI/issues/536); two sessions at once: a raise beside a dispatch, a chunk write and a lease call) |
| 138 | `138_note_approval` | T-302 ([#537](https://github.com/TerraOI/TerraOI/issues/537), [#673](https://github.com/TerraOI/TerraOI/issues/673); the class of an approved note, and notes whose cited sources the reviewer cannot read, ADR-0017) |
| 139 | `139_note_approval_race` | T-302 ([#537](https://github.com/TerraOI/TerraOI/issues/537); two sessions at once: a note approved while its collection's class is being raised) |
| 140 | `140_revoke_lock_order` | T-213 ([#688](https://github.com/TerraOI/TerraOI/issues/688); two sessions at once: a revoke beside a chunk write, a publish, a class raise and a dispatch) |
| 141 | `141_same_file_race` | T-213 ([#940](https://github.com/TerraOI/TerraOI/issues/940); two sessions at once: two people upload the same file into one collection) |
| 142 | `142_note_reads` | T-302 ([#938](https://github.com/TerraOI/TerraOI/issues/938); an approved note is read only while its cited sources are) |
| 144 | `144_raise_skips_revoked` | T-213 ([#943](https://github.com/TerraOI/TerraOI/issues/943); a class raise leaves revoked versions as they are and raises the rest) |
| 145 | `145_raise_during_revoke` | T-213 ([#943](https://github.com/TerraOI/TerraOI/issues/943); two sessions at once: a class raise that waits for a revoke) |
| 146 | `146_raise_releases_index` | T-213 with T-211 and T-113 ([#941](https://github.com/TerraOI/TerraOI/issues/941); a class raise during embedding sends the index job back, and the next try stores the new class) |
| 147 | `147_raise_during_index_write` | T-213 with T-211 and T-113 ([#941](https://github.com/TerraOI/TerraOI/issues/941); two sessions at once: a chunk write that waits for a class raise) |
| 149 | `149_review_text_cuts` | T-213 ([#876](https://github.com/TerraOI/TerraOI/issues/876); the full-text read says where text was cut, ADR-0022) |
| 150 | `150_dead_copy_upload` | T-112 with T-211 ([#643](https://github.com/TerraOI/TerraOI/issues/643), [#882](https://github.com/TerraOI/TerraOI/issues/882); a document whose processing ended is marked failed, and a dead copy does not block a new upload) |
| 151 | `151_review_earlier_copy` | T-205 with T-213 ([#643](https://github.com/TerraOI/TerraOI/issues/643); the review queue names an identical file that was rejected or revoked before) |
| 155 | `155_passage_read_policies` | T-114 ([#918](https://github.com/TerraOI/TerraOI/issues/918); the read policies on passages and vectors work out the readable versions once per query, and give the same rows as before) |
| 160 | `160_form_ingestion` | T-113 with T-301 ([#535](https://github.com/TerraOI/TerraOI/issues/535); a submitted form gets one index job and reaches review) |
| 162 | `162_joined_models` | T-114 ([#919](https://github.com/TerraOI/TerraOI/issues/919); a question about one model finds a passage that writes two models joined) |
| 165 | `165_raise_stored_answers` | T-213 ([#938](https://github.com/TerraOI/TerraOI/issues/938); a class raise also raises the stored answers that cite the raised documents) |
| 166 | `166_raise_during_answer` | T-213 ([#938](https://github.com/TerraOI/TerraOI/issues/938); two sessions at once: an answer completed beside a class raise) |
| 167 | `167_citation_limit` | T-302b with T-213 ([#953](https://github.com/TerraOI/TerraOI/issues/953); a submission stores each cited source once and cites at most 64 different ones) |
| 169 | `169_duplicate_note` | T-302 ([#683](https://github.com/TerraOI/TerraOI/issues/683); approving a note that is already in the collection gives its own reason, and a dead copy does not block it; two approvals at once) |
| 170 | `170_template_guard` | T-301 ([#686](https://github.com/TerraOI/TerraOI/issues/686); the database refuses every form template that the app refuses, from one shared list) |
| 171 | `171_note_earlier_copy` | T-302 ([#683](https://github.com/TerraOI/TerraOI/issues/683); the submission queue names an identical note or document that was rejected or revoked before) |
| 172 | `172_own_display_name` | T-201 ([#878](https://github.com/TerraOI/TerraOI/issues/878); a member reads and saves their own display name, and nobody else's) |
| 173 | `173_review_missing_text` | T-205 with T-213 ([#971](https://github.com/TerraOI/TerraOI/issues/971); the review queue says that text or other content of a document is or may be missing, by the full-text read's rule) |
| 174 | `174_review_queue_reads` | T-302b with T-213 ([#983](https://github.com/TerraOI/TerraOI/issues/983); the review queue and its names check each cited source once per query, and every person reads the same notes as before) |
| 178 | `178_eval_scoring` | T-312 ([#548](https://github.com/TerraOI/TerraOI/issues/548) part 2; which asker produced a run, the ranks of the expected passages, and the gate on both) |
| 179 | `179_eval_release_read` | T-312 with T-311 ([#548](https://github.com/TerraOI/TerraOI/issues/548); an eval run reads one release that is not published yet, and chat does not) |
| 180 | `180_eval_marks` | T-312 ([#548](https://github.com/TerraOI/TerraOI/issues/548), [#1009](https://github.com/TerraOI/TerraOI/issues/1009); the lead's marks on eval answers, and the publication gate that reads them) |
| 181 | `181_search_access_checks` | T-114 with T-302 ([#1010](https://github.com/TerraOI/TerraOI/pull/1010); a search checks access once per document, whatever join order Postgres picks) |
| 183 | `183_eval_answers` | T-312 ([#548](https://github.com/TerraOI/TerraOI/issues/548), [#1009](https://github.com/TerraOI/TerraOI/issues/1009); the answers of an eval run, and who may read one) |
| 184 | `184_eval_case_edit` | T-312 ([#674](https://github.com/TerraOI/TerraOI/issues/674); a reviewer's edit of an eval case applies, and a decision names the revision it read) |
| 185 | `185_archived_projects` | T-214 ([#630](https://github.com/TerraOI/TerraOI/issues/630); an archived project is invisible and closed, and opens again when it is restored) |
| 186 | `186_project_member_reads` | T-202 ([#559](https://github.com/TerraOI/TerraOI/issues/559); the scoped reads behind the project members page) |
| 187 | `187_source_opens` | T-214 with T-203 ([#556](https://github.com/TerraOI/TerraOI/issues/556); one record for each time a reader is given a cited file) |
| 188 | `188_owner_tenant_brand` | T-103 ([#560](https://github.com/TerraOI/TerraOI/issues/560); the owner sets a tenant's brand, by the same checks as the tenant's own form) |
| 189 | `189_review_file_open` | T-213 with T-205 ([#848](https://github.com/TerraOI/TerraOI/issues/848); a reviewer opens the uploaded file of a waiting document, and it is recorded) |
| 190 | `190_review_hidden_cells` | T-212 with T-205 ([#463](https://github.com/TerraOI/TerraOI/issues/463); the review page says which text comes from hidden spreadsheet cells) |
| 191 | `191_erase_conversation` | T-407 ([#687](https://github.com/TerraOI/TerraOI/issues/687); the owner erases one conversation) |
| 192 | `192_erase_document` | T-407 ([#687](https://github.com/TerraOI/TerraOI/issues/687); the owner erases one document) |
| 193 | `193_source_authority` | T-217 ([#708](https://github.com/TerraOI/TerraOI/issues/708); how authoritative a source version is, who may say so, and the record of each change) |
| 194 | `194_erase_person` | T-407 ([#687](https://github.com/TerraOI/TerraOI/issues/687); the owner erases one person from one organization) |
| 195 | `195_authority_search` | T-217 ([#708](https://github.com/TerraOI/TerraOI/issues/708); both searches say how authoritative each passage is, and the authority filter works) |
| 196 | `196_erase_organisation` | T-407 ([#687](https://github.com/TerraOI/TerraOI/issues/687); the owner erases one suspended organization) |
| 197 | `197_note_ingestion` | T-113 with T-302 ([#535](https://github.com/TerraOI/TerraOI/issues/535); an approved note is indexed, follows the publication policy and is found in search) |
| 198 | `198_review_authority` | T-217 ([#708](https://github.com/TerraOI/TerraOI/issues/708); a reviewer says how authoritative a source is while deciding on it) |
| 199 | `199_published_sources` | T-217 ([#708](https://github.com/TerraOI/TerraOI/issues/708); a reviewer lists published documents and changes how authoritative one is) |
| 200 | `200_reported_down_providers` | T-314 ([#1036](https://github.com/TerraOI/TerraOI/issues/1036); the providers that the newest scheduled check found down, for the chain) |
| 201 | `201_refusal_reapproval` | T-312 ([#674](https://github.com/TerraOI/TerraOI/issues/674); an eval case that takes no evidence can be approved again after its source changed) |
| 202 | `202_same_question_race` | T-104 ([#1066](https://github.com/TerraOI/TerraOI/issues/1066); the same question sent twice at once starts one run) |
| 203 | `203_eval_result_class` | T-312 ([#603](https://github.com/TerraOI/TerraOI/issues/603); every eval result carries the highest class of its case, its evidence and its answer) |
| 204 | `204_restored_job_revoked` | T-404 ([#1074](https://github.com/TerraOI/TerraOI/pull/1074); an old job or event does not bring a revoked source back) |
| 205 | `205_revoked_source_replay` | T-113 ([#1072](https://github.com/TerraOI/TerraOI/issues/1072); a worker gets nothing of a revoked source, also not of a replaced version) |
| 206 | `206_recall_baseline` | T-114 ([#1082](https://github.com/TerraOI/TerraOI/pull/1082); Recall@10 of the word search on the synthetic documents; generated by `evals/retrieval/recall-suite.ts`) |
| 207 | `207_stored_search_text` | T-216 with T-407 ([#1075](https://github.com/TerraOI/TerraOI/issues/1075); the search text of a follow-up question is stored with its run, nobody reads it, and an erasure removes it) |
| 208 | `208_restore_access_list` | T-404 ([#1073](https://github.com/TerraOI/TerraOI/issues/1073); what was taken away after a backup is taken away again from the restored copy) |

Five pgTAP traps, the first two of which each cost [#149](https://github.com/TerraOI/TerraOI/pull/149) a full CI round, written down so they stop being tribal knowledge:

- **Use the four-argument form.** In this pgTAP build `has_column` resolves its three-argument form as *(unqualified table, column, description)* and quotes the first argument as a single identifier, so `has_column('public.ingestion_jobs', 'lease_fence', …)` matches nothing and the assertion fails on a column that exists. Write `has_column(schema, table, column, description)` — the same shape the merged suites already use for `has_table(schema, table, description)`.
- **Assertion helpers return a TAP line, so never wrap them.** `ok(has_table(…))` asks Postgres for `ok(text, unknown)`, which does not exist; psql stops at the first error, and the run reports `Bad plan. You planned 133 tests but ran 0` instead of the one real failure. Direct calls only; combine two columns into one catalog assertion (`ok((select count(*) = 2 from pg_attribute where …))`) rather than an `and` of helpers.
- **`plan(N)` must equal the assertions that actually run**, and a rule must not assert over an empty set. Count numbered messages and top-level assertion statements in the file before pushing (`001`'s test 40 is the pin that keeps its own schema-wide rule honest); `is(have, want)` is the argument order used here, and seed rows and fixture inserts are not assertions.
- **A statement that prints a value is a phantom test point.** A bare `select <helper>(…)` inside a pgTAP file sends its return value to stdout, and a value of `ok` is parsed by `prove` as a test point: `Tests out of sequence. Found (109) but expected (110)`, then `Bad plan`. Record a fixture outcome into a `pg_temp` scratch table (`INSERT 0 1` is not TAP) and read it back inside a real assertion.
- **Catalog columns lie about their type sometimes.** `pg_policies.permissive` is **text** (`PERMISSIVE` / `RESTRICTIVE`), not boolean: `… and permissive` fails with `argument of AND must be type boolean, not type text` and aborts the file mid-run. Compare it explicitly.

## 7. Daily and weekly rhythm

- **Daily (builders, 15 min):** open PRs, claims, `blocked` and `needs-contract` items, next migration timestamps. Record anything decided in the relevant PR or issue, not only in chat.
- **Each working day (supervisor):** `/terraoi-inbox`; target is decisions within one working day and clarifications within two.
- **Weekly (supervisor):** batch review of merged non-protected PRs, gate progress, `docs/status/YYYY-Www.md` update, packets for the next week.
- **Weekly (steward, Mondays):** the `repo-hygiene` workflow posts findings to the `housekeeping` issue; the supervisor runs `/terraoi-housekeeping` and picks which fixes to make. Builders fix items assigned to their lane before claiming new work.
