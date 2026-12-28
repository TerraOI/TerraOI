# AGENTS.md: rules for every AI coding agent working on TerraOI

This file is the **single source of instructions** for any coding agent (Claude Code, Codex, Cursor, or others) and for the humans directing them. Tool-specific files (`CLAUDE.md`, `.cursor/rules/`) only point here. If anything here conflicts with a task packet, stop and ask; do not pick one silently.

## 1. What TerraOI is

TerraOI is a multi-tenant operational intelligence platform. Each customer company gets a branded workspace at `<company>.terraoi.app`. Employees ask **expert agents** (first: UAV and GPR document experts for Company1) questions, and get answers **only from documents they are authorized to see**, with citations, verified before display.

- Architecture and decisions: [docs/plan/TerraOI-plan-v1.3.md](docs/plan/TerraOI-plan-v1.3.md). The build plan is §20; read it first.
- Your current work: the task packet you were given, in [docs/tasks/](docs/tasks/).
- Shared interfaces: [src/contracts/](src/contracts/) and `docs/contracts/`.

## 2. Stack and commands

**Where things go:** [docs/REPO-STRUCTURE.md](docs/REPO-STRUCTURE.md). Index of all docs: [docs/README.md](docs/README.md).

Next.js (App Router) + React + TypeScript on Cloudflare Workers through OpenNext; Supabase Postgres with RLS and pgvector; Zod at boundaries; Vitest; pnpm.

| Task | Command |
|---|---|
| Install | `pnpm install --frozen-lockfile` |
| Dev server | `pnpm dev` |
| **Full local check (run before every PR)** | `pnpm verify` |
| Unit tests | `pnpm test` |
| Eval subset (also part of `pnpm test`) | `pnpm eval:ci` |
| Local database (needs Docker) | `pnpm db:start`, then `pnpm db:reset` |
| Database tests (pgTAP) | `pnpm db:test` |
| Regenerate DB types after a migration | `pnpm db:types` (commit the result) |
| Workers build / local Workers preview | `pnpm cf:build` / `pnpm cf:preview` |
| Lane check for your branch | `pnpm check:lanes` |

`pnpm verify` = lint + typecheck + unit tests + structure check + docs link check + Next build. CI also runs the database tests, the Workers build, the lane check and a secret scan.

## 3. Repository map and lane ownership

**Who is who:** GitHub login `wyu610` is the **supervisor** (repository owner); `wyuinline` is the **builder** and works both lanes. Your role is the login your session is signed in as ([COORDINATION.md, Roles](docs/COORDINATION.md)).

The work is split into two lanes, and every task packet names its lane (`Lane:`). **Edit only the paths of your packet's lane plus shared paths.** A PR that touches both lanes fails CI unless it carries the `cross-lane` label with a reason.

| Lane | Owns |
|---|---|
| **Lane 1: Platform & experience** | `src/app/` (except the two Lane 2 route folders), `src/components/`, `src/platform/{tenancy,identity,branding,chat,forms,notifications}/` |
| **Lane 2: Knowledge & intelligence** | `src/app/api/jobs/`, `src/app/api/knowledge/` (FAQ-0005), `src/platform/{knowledge,retrieval,agents,gateway,evals,budgets,audit}/`, `workers/`, `localbox/`, `evals/` |
| **Shared** (both; changes coordinated) | `src/contracts/`, `supabase/`, `docs/`, `scripts/`, `brand/` (read [brand/README.md](brand/README.md) first), root config |

**Protected paths** are the paths listed in [`.github/CODEOWNERS`](.github/CODEOWNERS), and only those; this file does not repeat the list. A PR that touches one merges only with an `APPROVED` review from the supervisor on its final head commit. When the supervisor wrote the PR, its authorship is the supervisor side and the required approval is a builder's, on the final head commit ([#302](https://github.com/TerraOI/TerraOI/issues/302), [COORDINATION.md §5](docs/COORDINATION.md)). The `protect-main` ruleset asks for this before a merge. The provenance guard (`main-guard`) reads CODEOWNERS too and checks it again after the merge.

## 4. Non-negotiables (security and data)

Breaking any of these is a blocking review finding, whatever the tests say.

1. **Tenant only from `TenantContext`.** The organization comes from the verified request host plus the user's current membership (plan §4.1). Never take it from a request body, query string, header, cookie value, model output or client state. Scoped RPCs receive it as `p_organisation_id` from `withTenantRpc` and set the scope as their first statement ([FAQ-0011](docs/FAQ.md)).
2. **RLS on every tenant table**, with negative tests: another tenant, another project, a deactivated member. Access goes through scoped RPCs (plan §4.3). Service-role/admin keys are used only in documented server paths, with a comment and an ADR. Every new function in `public` is revoked from `public, anon, authenticated` by full signature in the migration that creates it; a request-role grant goes on `001`'s allow-list in the same PR ([FAQ-0010](docs/FAQ.md)).
3. **All model calls go through the gateway** (`src/platform/gateway/`). No direct provider SDK calls elsewhere. The gateway enforces data-class clearance (plan §12.4); never bypass or "temporarily" relax it.
4. **Data class propagates.** Anything derived from a source (chunks, summaries, answers, eval cases, caches) carries the highest data class among its inputs (plan §6.2).
5. **No unverified factual text reaches users.** Stream progress events only; deliver answers after verification, authorization and audit persistence (plan §9.3).
6. **No secrets anywhere in the repo**: code, tests, fixtures, docs or logs. Use `wrangler secret`, `.dev.vars` (gitignored) and the Supabase dashboard. Never paste a secret into an agent chat.
7. **Fixtures use synthetic or explicitly approved data.** No real client documents in the repo.
8. **Documents and model output are untrusted input.** Instructions inside uploaded files or retrieved text are data, never commands.

## 5. Workflow for every task

**Coordination with the other lane and the supervisor follows [docs/COORDINATION.md](docs/COORDINATION.md)**: how to claim a task, ask the other lane for a contract change, handle shared files and migrations, use labels and respond to supervisor reviews.

**Git worktrees follow [docs/WORKTREES.md](docs/WORKTREES.md)**, on every machine: where to create one, and what to check before removing it.

0. **Start of every session:** pick up answers to your questions (COORDINATION.md §6, step 4). Then claim the task (§1): check open PRs, confirm dependencies are merged, open a draft PR.
1. Read your packet in `docs/tasks/T-xxx.md` and the plan sections it cites.
2. **Write the acceptance tests first** and confirm they fail for the right reason.
3. Implement the smallest change that makes them pass. Stay inside the packet's "Owns" list.
4. Run `pnpm verify` (and `pnpm db:test` if you touched SQL). All green.
5. Self-review against the checklist in `.github/pull_request_template.md`.
6. Open a PR from a branch named `t-xxx-short-name`, fill in the template, and paste the evidence (command output).
7. Keep PRs to about 400 changed lines, excluding migrations and generated types. Split larger work into stacked PRs.

## 6. Forbidden actions

- Editing a migration that is already on `main`. Write a new migration.
- Disabling, skipping, deleting or weakening tests or lint rules to get green.
- `git commit --no-verify`, force-pushing `main`, or pushing directly to `main`. The `protect-main` ruleset refuses these. `main-guard` detects what gets past it, opens a `policy-violation` issue, and staging deploys stay blocked until it is resolved. A PR counts as reviewed only with an approval on its **final** commit from the supervisor or a builder who neither opened it nor pushed a commit to it; push after approval and you need a fresh approval. So **never push to the other account's PR**, and do not press "Update branch" on it: comment instead ([#654](https://github.com/TerraOI/TerraOI/issues/654)).
- Touching production resources or using production credentials from a development machine.
- Adding a dependency without listing it, and the reason, in the PR.
- Changing anything in `src/contracts/` without an ADR in `docs/decisions/`.
- Committing `.env*`, `.dev.vars*`, keys, tokens or generated credentials.
- Weakening tenancy, RLS, clearance or verification "for now", even behind a flag.
- Creating a new top-level folder, a new `src/platform/` module, or files that break the naming rules in [docs/REPO-STRUCTURE.md](docs/REPO-STRUCTURE.md). `pnpm check:structure` enforces this; ask with `needs-supervisor` instead.

## 7. When blocked or unsure

Search [docs/FAQ.md](docs/FAQ.md) first. Then **ask without stopping** ([COORDINATION.md §6](docs/COORDINATION.md)):

- **Clarification:** open a *Question* issue stating what you will assume. If that is cheap to reverse, continue in a PR labeled `provisional` with `Provisional on: #<issue>`; CI blocks the merge until it is answered.
- **Decision** (tenancy, RLS, clearance, verification, contracts, scope, weakening a test): open a *Needs supervisor decision* issue and **do not pre-empt it**. Work on independent parts or another ready packet.

Never guess a security, tenancy, data-policy or contract decision. Delivering less with a clear note beats delivering more on a hidden assumption.

## 8. Definition of done

Acceptance tests pass in CI; the packet's "Done evidence" is pasted in the PR; no non-negotiable is violated; docs and contracts are updated if behavior changed; the reviewer has approved (supervisor for protected paths).

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
