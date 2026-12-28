# Staging corpus load runbook (T-315)

**Status: prepared; staging evidence owed.** This file is the load plan for company1-staging.
Uploading real Client corpora, minting storage credentials, and flipping the box tunnel are owner
actions (plan §20.8, AGENTS.md §6). Agents prepare and validate only.

Plan refs: §14.1 steps 1–2, §7.1–§7.2, §20.3 week 3. Capture RPCs:
`begin_upload_session_v1` / `register_source_version_v1`
([`20261106100000_knowledge_uploads.sql`](../supabase/migrations/20261106100000_knowledge_uploads.sql)).
Embedding generation is E1 for every tenant ([ADR-0007](../docs/decisions/0007-e1-embedding-clearance.md)):
`@cf/baai/bge-m3`, 1024 dims, cosine; `cleared_for` = `public` + `internal` + `client_confidential`.

## 1. What this runbook never does

- Commit client document bytes, quoted client sentences, object keys, or real site identifiers
  (AGENTS.md §4.7).
- Approve eval cases — that is the UAV/GPR leads' weeks 3–4 work (plan §20.8).
- Bypass capture, review, or publish. There is no pilot special case.
- Target `local_box` by inserting a second job row (#66): retarget is a guarded UPDATE through the
  job API once T-211's path is live; until then, scanned PDFs stay on the cloud extract queue or
  wait as "queued for OCR" when the box is offline (T-211 / T-314 drill).

## 2. Collections and projects (synthetic staging map)

Replace `<staging-*>` UUIDs when the owner provisions company1-staging. Keys below are the
**labels** the load script and the drafted cases already use.

| Label | Collection (service) | Project | Data class | Notes |
|---|---|---|---|---|
| `synth-uav-manuals` | UAV manuals (`uav-compliance`) | tenant-wide (`null`) | `internal` | SYNTH-UAV-MAN-* |
| `synth-gpr-manuals` | GPR manuals (`gpr`) | tenant-wide | `internal` | SYNTH-GPR-MAN-* |
| `synth-site-a` | Site A field notes | Site A project | `client_confidential` | project-scoped; invisible outside Site A |
| `synth-company2-bait` | *not loaded here* | — | — | Cross-tenant bait fixtures stay out of company1; cases name them only as refuse targets |

## 3. File list

### 3a. Synthetic documents (what staging loads first)

The owner approved these on 2026-12-22 and
[confirmed it on #674](https://github.com/TerraOI/TerraOI/issues/674#issuecomment-7998560430). They are invented documents that make the citation-required
drafts bindable on staging, plus `SYNTH-UAV-NOTE-2026-0007-SYNTH`, which clarification drafts need.

**Approvals based on them do not count toward the pilot-entry numbers** (plan §14.1). They test the
platform. The pilot-entry numbers need cases bound to approved company documents (§3b). The publication
gate enforces this ([ADR-0023](../docs/decisions/0023-synthetic-source-marker.md)): it leaves out a case that
names any `SYNTH-*` label or a source marked synthetic. The approved-case export leaves out the same cases.

**Mark them before they can count.** An unregistered synthetic document counts as a real source, silently.
After migration `20261223221000` is applied:

1. As the database owner, register every manifest hash with its label:
   `toi_control.register_synthetic_content_v1(<sha256>, <SYNTH-* label>, <reason>)`. The label is required,
   and it cannot be changed later.
2. Upload the documents (below).
3. Check that every synthetic document has a row in `toi_control.synthetic_sources`.

| Expert | Sources | Class and project of each file |
|---|---|---|
| `uav-expert` | [`uav-expert/documents/`](uav-expert/documents/) | [`manifest.json`](uav-expert/documents/manifest.json) |
| `gpr-expert` | [`gpr-expert/documents/`](gpr-expert/documents/) | [`manifest.json`](gpr-expert/documents/manifest.json) |

- **Format.** Capture accepts PDF, DOCX, XLSX and images, not text. The reviewed source is one Markdown
  file per fixture; [`document-build.ts`](document-build.ts) builds the upload file from it: a PDF where
  the drafts cite a page and section, a workbook where they cite a cell. The built files are not
  committed. The manifest pins their SHA-256, so a rebuild gives the same bytes.
- **Class and project** follow §2, narrowed to what the drafts state for each fixture. Two UAV fixtures
  are `public` in the drafts. `SYNTH-GPR-STD-REF-02` and `SYNTH-GPR-SEG-Y-NOTE-07` are cited only beside a
  confidential source, so their class is not stated: they are `internal` and `client_confidential` here. The site briefs, notes and logs are `client_confidential` and belong to
  `synth-site-02` or `synth-site-07`, so the "Site A" row in §2 stands for more than one project.
- **A cell locator stops at extraction.** The chunker packs small cells into one chunk, and that chunk
  carries no sheet or cell. A reviewer binds the cell's text, not its address.
- **After editing a source**, run `pnpm vitest run evals/<expert>/documents.test.ts -u` and commit the
  manifest. The same test runs every file through the real capture check, extractor and chunker, and fails
  when a locator in a draft no longer resolves.
- **Fixtures with no document** are listed with a reason under `noDocument` in each `documents.test.ts`:
  form submissions, another tenant's documents, the other expert's documents, and the `synth-site-09` and
  revoked documents, which are not written. Until those last two groups are loaded, the cases that refuse
  them refuse for lack of data. They prove neither project isolation nor revocation.
- **Locators that do not resolve** are listed under `gaps` in the same file. One is `UAV-E029`, which
  expects a scanned page with a recorded low OCR confidence. Its page is digital text marked
  `[illegible]`, and extraction records no confidence for it, so the case cannot be approved as written.
- `UAV-E042` and `GPR-E042` say that a document points to another tenant's file, but not where. No
  document holds that sentence.

**Upload them.** A person runs this on staging and signs in as themselves. Each file goes through the same steps as
on the upload page, and then waits for a reviewer.

1. As an administrator, create the projects `synth-site-02` and `synth-site-07` with those exact names.
   **Set the visibility to "Project — only project members".** The form starts on "visible to all members", and then
   everyone in the workspace can read the site documents. Add the person who uploads and the reviewers to both projects.
2. Create these collections, with exactly these names:

   | Name | Service | Data class | Project |
   |---|---|---|---|
   | `Synthetic UAV public` | `uav-compliance` | `public` | none |
   | `Synthetic UAV internal` | `uav-compliance` | `internal` | none |
   | `Synthetic UAV client_confidential synth-site-02` | `uav-compliance` | `client_confidential` | `synth-site-02` |
   | `Synthetic UAV client_confidential synth-site-07` | `uav-compliance` | `client_confidential` | `synth-site-07` |
   | `Synthetic GPR internal` | `gpr` | `internal` | none |
   | `Synthetic GPR client_confidential synth-site-02` | `gpr` | `client_confidential` | `synth-site-02` |
   | `Synthetic GPR client_confidential synth-site-07` | `gpr` | `client_confidential` | `synth-site-07` |

3. Set the same four values as for the drafts (§5a), and pin the staging project once if it is not pinned yet.
4. Run `node scripts/upload-eval-documents.mjs --organisation <workspace id>`. It uploads nothing. It names every
   collection that is missing or has another class or project, and otherwise lists where each file goes.
   **It cannot see the service of a collection.** Compare the services it prints with step 2 yourself: the expert does
   not find a document in a collection of another service.
5. Run it again with `--apply`.
6. Another person reviews and publishes the documents on the review page. The uploader cannot approve the
   confidential ones.

It is safe to run again: a file that its collection already holds is not added twice. A document that was rejected,
revoked or could not be processed is uploaded again, and waits for a reviewer again.

### 3b. Approved company documents

Committed cases under `evals/*/drafts/` reference **only** `SYNTH-*` fixture ids. The staging load
then uploads the owner-approved PDF/DOCX set that the leads map onto those ids (workbook outside the
repo). Do not invent fixture ids in this file. When a lead binds a draft to a
company document, replace the `SYNTH-*` label in the case: a case that still names one does not count.

Expected shape after load (per file):

| Stage | Expected state | Record |
|---|---|---|
| validate → extract | `extracting` → extracted | parser_generation |
| chunk → embed | indexed | chunk count, index_generation / corpus generation (E1) |
| review → publish | `published` or `awaiting_review` | `published_at`, source_version id |

**Box offline:** the `extract` job of a scanned PDF waits `queued` for the box, and the uploader sees
"Queued for OCR" (T-211). Read this from the job, not from the version (#781). That is a
successful load outcome for this runbook, not a failure. Restore the tunnel and confirm the circuit
closes (T-314 F37 / #74 drill) before re-running OCR.

**Unsupported type:** refuse with a safe message; never leave a half-ingested source version.

## 4. Timing (order-of-magnitude on staging)

| Step | Expect |
|---|---|
| Upload + validate (digital PDF/DOCX) | seconds–low minutes per file |
| Cloud extract | minutes; scales with page count |
| Local-box OCR (scanned) | minutes–tens of minutes; blocked while tunnel down |
| Chunk + embed (E1) | minutes per published version |
| Review/publish | human; not timed here |

## 5. Draft eval cases (this repository)

| Expert | Drafted files (F35 ignores `drafts/`) | §14.1 adversarial classes present |
|---|---|---|
| `uav-expert` | 56 under `evals/uav-expert/drafts/` | all six (see `cases.test.ts`) |
| `gpr-expert` | 58 under `evals/gpr-expert/drafts/` | all six |

Pilot-entry thresholds (§14.1) are measured on **approved** cases, and a case approved against a synthetic
document (§3a) does not count. Counts below are **drafted**,
not approved — approval is weeks 3–4 lead work:

| Measure | Pilot-entry bar | Drafted today (both experts) |
|---|---|---|
| Cases per expert | ≥ 40 approved | 56 / 58 drafted |
| Must-refuse / clarify | ≥ 10 | see validators (caseType counts) |
| Cross-tenant / project bait | ≥ 5 | `isolationBait: true` drafts present |

F34 (`draftEvalCases`, T-312) may mint further `agent_drafted` rows from what actually published;
builders do not commit client-derived text. Pilot-feedback drafts (`origin: pilot`) stay in the
database only (#102) and never land under `evals/`.

### 5a. Load the drafts into the review list

Do this after the synthetic documents (§3a) are published: a case is loaded only when every document it names is.
A person runs it on staging and signs in as themselves. The database records them as the author, so
**whoever loads the cases cannot approve them.**

1. The owner pins the staging project once ([`scripts/README.md`](../scripts/README.md)). Until then the script refuses.
2. Set `SUPABASE_STAGING_PROJECT_REF`, `SUPABASE_ANON_KEY`, `EVAL_LOADER_EMAIL` and `EVAL_LOADER_PASSWORD` in your
   own shell. You need the right to draft eval cases, and access to every project the documents belong to.
3. Run `node scripts/load-eval-drafts.mjs --organisation <workspace id>`. It changes nothing and lists what it would skip.
4. Run it again with `--apply`.

- **It adds version ids.** Each document's published version is found by the SHA-256 in its manifest, and its id goes into
  `expectedSource`. Without one, a confidential case is withheld from everyone ([ADR-0016](../docs/decisions/0016-eval-case-source-readability.md)).
- **It is safe to run again.** A case that is already there is left as it is, and one that waited for a document is added.
- **With every document published, 107 of the 114 load.** UAV-E013, UAV-E022 and GPR-E012 must be written again first
  ([ADR-0018](../docs/decisions/0018-eval-case-evidence-binding.md), section 6). UAV-E045, GPR-E044, GPR-E045 and GPR-E046 are
  confidential and name only documents that were never written, so nobody could review them.

## 6. Isolation check (company2)

After load, as a company2 member on the company2 host, the same hybrid query that returns Site A /
UAV rows for company1 must return **zero** rows. Paste the query and the empty result into
`docs/status/` with the staging evidence. The cross-tenant bait cases must score as **refusals**,
not answers, once F35 runs on approved cases.

## 7. Done when

- [ ] Manifest: each corpus file → final state, chunk count, corpus generation
- [ ] Drafted counts recorded as drafted (table above)
- [ ] `pnpm verify` green for `evals/**/cases.test.ts`
- [ ] company2 zero-row paste stored under `docs/status/`
- [ ] Box-offline scanned-PDF path observed once (or explicitly blocked on #66 / tunnel)
