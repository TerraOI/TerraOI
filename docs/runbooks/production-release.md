# Production release (plan §17.2)

**Status of this runbook: prepared, never executed against staging or production.** Every `OWNER` line below needs account access, a secret, DNS or a production write, and plan §20.8 says agents do not perform those. Every `AGENT` line is a command that exists in this repository and is covered by unit tests (and is dry-runnable); the staging rehearsals themselves are still **owed**. The last `deploy-staging.yml` run that deployed the staging web Worker is [run 45855095944](https://github.com/TerraOI/TerraOI/actions/runs/45855095944) (2026-11-26, `3e2d8e7`). Deploys have failed since 2026-12-03: in [run 51152204092](https://github.com/TerraOI/TerraOI/actions/runs/51152204092) (2026-12-22, `1e378c7`) the migrations applied and the extraction Worker deployed, then the web Worker step failed with "Could not find zone for `terraoi.app`" ([#396](https://github.com/TerraOI/TerraOI/issues/396): the zone exists, so the likely cause is the Cloudflare account or the deploy token's scope; [staging-bring-up.md](staging-bring-up.md#step-1-restore-the-cloudflare-zone) step 1). Nothing in this file has ever touched production, because production does not exist yet: [T-004](../tasks/T-004-infrastructure.md)'s production checkboxes are still open, and there is no production job in `.github/workflows/` (the job is **proposed** in T-404 ([packet](../tasks/T-404-production-readiness.md)) and lands with the supervisor, who owns that path).

Placeholders are `<LIKE_THIS>`. A real value never goes in this file (AGENTS §4.6): binding names yes, credentials and connection strings no.

## Two Workers, deployed in a fixed order

A release deploys **two** Workers, and always in this order, the same one `deploy-staging.yml` uses since [#294](https://github.com/TerraOI/TerraOI/pull/294):

| Order | Worker | Config | Production name | Staging name |
|---|---|---|---|---|
| 1 | extraction (object-URL mint, cron pulls; ADR-0011) | `workers/wrangler.jsonc` | `terraoi-extraction` (`env.production`) | `terraoi-extraction-staging` |
| 2 | web (the app) | `wrangler.jsonc` | `terraoi-web` (`env.production`) | `terraoi-web-staging` |

The web Worker's `OBJECT_URL_MINT` service binding targets the extraction Worker's `ObjectUrlMint` entrypoint, and Cloudflare rejects a binding to a Worker that does not exist (code 10143), so the extraction Worker must exist first. A release that deploys only the web Worker leaves the mint on the previous extraction version: say so in the register row rather than implying both moved.

## The two artifacts a release pairs

A release is a **pair**, and a rollback restores the pair, not one half of it:

1. the app artifact: a tagged commit (`git tag -a v<SEMVER> -m "…"`) plus the `wrangler` **version id** each Worker's deployment produced: one for the web Worker (`node scripts/workers-rollback.mjs --env <env> --list`) and one for the extraction Worker (the same command with `--worker extraction`);
2. the data generation: the pinned `embedding_indexes` generation for that corpus, per [ADR-0007](../decisions/0007-e1-embedding-clearance.md) and [T-113](../tasks/T-113-chunk-embed-publish.md)'s pointer switch.

§17.2: "App/DNS rollback does not undo database, published-source or external-action changes." So the tag and the version id are recorded together **in the register row for the release**, and a release whose generation is not recorded cannot be rolled back safely.

## Step 1 — confirm what is being released · `AGENT` (the checklist) + `OWNER` (the numbers)

```bash
git fetch origin && git log --oneline origin/main -20
node scripts/check-migrations.mjs          # one new, later migration per PR; merged ones immutable
node scripts/check-release-preflight.mjs --env staging                                   # web Worker
node scripts/check-release-preflight.mjs --env staging --config workers/wrangler.jsonc  # extraction Worker
```

Confirm, in writing, in the week's `docs/status/YYYY-Www.md`: the target commit, which lane owns each changed area, the migration sequence the release applies, and the processor policies. **`OWNER`:** the numeric thresholds (§17.1 and §18.3 leave them owner-set). Each preflight run checks one Worker, the one its config names, so a release of both needs both runs. Confirm too that CI is green on the target commit: `deploy-staging.yml` deploys only such a commit ([#593](https://github.com/TerraOI/TerraOI/pull/593)), and nothing enforces it for a hand-run production deploy.

The preflight for `production` refuses both Workers today. That is the guard working, not a defect: production routes and resource ids arrive with T-004. The two staging runs above pass.

## Step 2 — isolated environments, checked rather than assumed · `OWNER` creates, `AGENT` checks

Staging must be isolated from production in database, storage, keys and budget. The machine-checkable half is the preflight:

```bash
node scripts/check-release-preflight.mjs --env production
node scripts/check-release-preflight.mjs --env production --config workers/wrangler.jsonc
```

On `main` today both exit 1:

```text
Release preflight refused "production" (terraoi-web, 7 finding(s)); no deploy step runs:
- no-routes-declared: production declares 0 routes, so nothing new would be reachable
- placeholder-in-target: namespace_id is still <PROD_INQUIRY_RATE_LIMIT_NS>
- placeholder-in-target: id is still <PROD_SESSION_DB_HYPERDRIVE_ID>
- placeholder-in-target: id is still <PROD_CONFIG_DB_HYPERDRIVE_ID>
- placeholder-in-target: id is still <PROD_JOB_DB_HYPERDRIVE_ID>
- placeholder-in-target: id is still <PROD_INQUIRY_DB_HYPERDRIVE_ID>
- placeholder-in-target: id is still <PROD_BUDGET_DB_HYPERDRIVE_ID>
Release preflight refused "production" (terraoi-extraction, 4 finding(s)); no deploy step runs:
- placeholder-in-target: TOI_WORKERS_AI_ACCOUNT_ID is still <PROD_WORKERS_AI_ACCOUNT_ID>
- placeholder-in-target: id is still <PROD_JOB_DB_HYPERDRIVE_ID>
- placeholder-in-target: id is still <PROD_CONFIG_DB_HYPERDRIVE_ID>
- placeholder-in-target: id is still <PROD_BUDGET_DB_HYPERDRIVE_ID>
```

Its rules are in `scripts/release-preflight.mjs` and each has a test: no production route, Worker name, service target or resource id under `env.staging` (any service target without the staging marker counts, including `OBJECT_URL_MINT` → `terraoi-extraction`); no staging one in production; no `<PLACEHOLDER>` left in the environment being deployed; the bindings and vars its `WORKERS` table requires must be declared, `OBJECT_URL_MINT`, production's `BUDGET_DB`, and the sign-in limiters `IDENTITY_IP_RATE_LIMITER`, `IDENTITY_RATE_LIMITER` and `IDENTITY_EMAIL_RATE_LIMITER` ([#547](https://github.com/TerraOI/TerraOI/issues/547)) included; the extraction Worker declares no routes, and `TOI_SUPABASE_URL` is a Worker secret rather than a var ([#656](https://github.com/TerraOI/TerraOI/issues/656)); every binding and var name `env.staging` declares must have a production counterpart, with the same service entrypoint; no secret-shaped value and no project ref in the config. A staging value inherited into production is the failure this step exists to prevent — wrangler replaces arrays rather than merging them, which is why `env.staging` and `env.production` each spell out their own `services` and `ratelimits`.

Without `--config` the preflight reads `wrangler.jsonc` (the web Worker). `--config workers/wrangler.jsonc` checks the extraction Worker against its own, shorter list ([#553](https://github.com/TerraOI/TerraOI/pull/553)). It reads config files only: it cannot see a secret such as `TOI_SUPABASE_URL` ([#656](https://github.com/TerraOI/TerraOI/issues/656)) or the account, and an empty var such as `TOI_STORAGE_BUCKET` passes.

It also reports each expected **provider secret** that is missing ([#297](https://github.com/TerraOI/TerraOI/issues/297) D-7), when it is given the names that `wrangler secret list` prints. `OWNER` for production, because the list needs the account:

```bash
pnpm exec wrangler secret list --env production | node scripts/check-release-preflight.mjs --env production --secrets -
pnpm exec wrangler secret list --config workers/wrangler.jsonc --env production | node scripts/check-release-preflight.mjs --env production --config workers/wrangler.jsonc --secrets -
```

The list holds names, never values. A missing provider secret is allowed and does not change the exit code: that provider is not used. Read the line, and stop if a provider this release needs is on it. `could not check` means the list was absent or unreadable, not that nothing is missing. Use the same Worker and environment on both sides of the pipe, because the list does not say which Worker it came from. The report covers provider secrets only, not the other secrets in step 4 or the plain vars `TOI_LOCAL_BOX_BASE_URL` and `TOI_WORKERS_AI_ACCOUNT_ID`.

**Email confirmation in the hosted project** ([#624](https://github.com/TerraOI/TerraOI/issues/624), [ADR-0003](../decisions/0003-session-and-identity-carrier.md) §3c) · `OWNER`. In the production Supabase project, **Authentication → Sign In / Providers → Email → Confirm email** must be on: an invitation claim trusts the confirmed address, and the invitation token does not replace that. `--hosted-auth` makes the preflight read that setting from the project's public `/auth/v1/settings`. It takes `SUPABASE_URL` and `SUPABASE_ANON_KEY` (the publishable key only) from the environment and prints neither; step 5 has the commands. If the project auto-confirms, the run exits 1. If the setting cannot be read, it exits 2. Both stop the release. A run without the flag says `NOT checked`. The preflight cannot tell which project the URL names, so take both values from the **production** project.

## Step 3 — rehearse before releasing · `AGENT` on staging, `OWNER` for production

Run [restore-rehearsal.md](restore-rehearsal.md) and [rollback.md](rollback.md). Both are blocked today: the staging web Worker cannot be deployed, because the account and token `deploy-staging.yml` uses cannot see the `terraoi.app` zone ([#396](https://github.com/TerraOI/TerraOI/issues/396), an owner step on T-004), so the rehearsals are **owed, not waived** ([COORDINATION §6a](../COORDINATION.md)).

## Step 4 — DNS, routes, bindings and secrets **before traffic** · `OWNER` (§20.8 rows 1–2, 5)

Names the owner creates, in this order, each cross-referenced to a [T-004](../tasks/T-004-infrastructure.md) checkbox:

| What | Name the code reads | T-004 step |
|---|---|---|
| Hyperdrive configs and their login roles (web Worker) | `SESSION_DB`, `CONFIG_DB`, `JOB_DB`, `INQUIRY_DB` | provisioning |
| Worker secrets (`wrangler secret put <NAME> --env production`, web Worker) | `SESSION_TOKEN_KEY`, `IDENTITY_SESSION_KEY`, `TURNSTILE_SECRET`, `INQUIRY_IP_HMAC_KEY`, `POSTMARK_SERVER_TOKEN` (invitation email, with the vars `EMAIL_FROM_ADDRESS` and `EMAIL_SENDING_DOMAIN`), and the model keys `TOI_CLAUDE_API_KEY`, `TOI_WORKERS_AI_TOKEN` (with `TOI_WORKERS_AI_ACCOUNT_ID`), `TOI_DEEPSEEK_API_KEY` and `TOI_OPENROUTER_API_KEY`, one per provider in use; the preflight reports a missing one when given the secret names (step 2) | provisioning |
| Supabase connection (web Worker) | `SUPABASE_URL` and `SUPABASE_ANON_KEY` (the publishable key only, FAQ-0027); read by `src/platform/identity/adapters.ts` and `src/platform/branding/brand-source.ts`. Without both, sign-in and tenant pages fail closed. Declared in no config; [staging-bring-up.md](staging-bring-up.md#step-5-app-worker-identity-values) step 5 has the shape of each value | provisioning |
| Budget ledger Hyperdrive (web Worker; [budget-ledger-hyperdrive.md](budget-ledger-hyperdrive.md)) | `BUDGET_DB` (login `IN ROLE toi_budget_ledger`); read by `src/platform/budgets/ledger-sql.ts`, which fails closed when unbound. `env.production` declares it with a placeholder id; `env.staging` does not declare it | provisioning |
| Run-audit Hyperdrive (web Worker) | `RUN_AUDIT_DB` (login `IN ROLE toi_run_audit`); read by `src/platform/gateway/production-bundle.ts`, which returns no bundle when unbound. Not declared in `wrangler.jsonc` yet | provisioning |
| Sign-in rate limiters (web Worker) | `IDENTITY_IP_RATE_LIMITER` (120 per 60 s per client IP, checked first), `IDENTITY_RATE_LIMITER` (5 per 60 s per email from one client IP) and `IDENTITY_EMAIL_RATE_LIMITER` (30 per 60 s per email across all IPs, checked last); IPv6 clients count by /64. Read by `src/platform/identity/adapters.ts`, which throws when any is unbound. Declared in `wrangler.jsonc` for staging and production ([#547](https://github.com/TerraOI/TerraOI/issues/547)). The owner confirms the namespace ids | provisioning |
| Extraction Worker binding, var and secrets (`--config workers/wrangler.jsonc --env production`) | Hyperdrive `JOB_DB` (login `IN ROLE toi_job_api`), var `TOI_STORAGE_BUCKET`, secrets `TOI_SUPABASE_URL` ([#656](https://github.com/TerraOI/TerraOI/issues/656)), `TOI_STORAGE_SERVICE_ROLE_KEY` and `TOI_WORKER_TOKEN` | provisioning |
| Index-stage embedding on the same Worker ([#552](https://github.com/TerraOI/TerraOI/issues/552)) | Hyperdrive `CONFIG_DB` (login `IN ROLE toi_gateway_config`, for the provider kill switch) and `BUDGET_DB` (login `IN ROLE toi_budget_ledger`, which books every request; [#703](https://github.com/TerraOI/TerraOI/issues/703)), var `TOI_WORKERS_AI_ACCOUNT_ID`, secret `TOI_WORKERS_AI_TOKEN` (limited to Workers AI on one account). While any is missing, index jobs wait in the queue and nothing new is published. **Before setting them, check that each organization's active `embedding_indexes` row exists** ([ADR-0007](../decisions/0007-e1-embedding-clearance.md)): with no active row, documents publish with text search only. **Give each organization a budget account too** ([budget-ledger-hyperdrive.md](budget-ledger-hyperdrive.md)): without one its documents wait, and nothing of it is published. **Also register `workers_ai` in `public.model_providers` first, and check that its switch turns off and on** ([incident-notes.md](incident-notes.md)): without that row the kill switch is refused, and nothing in the repository adds it. `CONFIG_DB`, `BUDGET_DB` and the var are placeholders in `env.production` of `workers/wrangler.jsonc`, and the preflight refuses them until they are filled; it reports the secret as missing when given the secret names (step 2) | provisioning |
| Production routes | exact hosts; a `*.terraoi.app/*` wildcard is an explicit owner decision, and the exact staging hosts must be listed alongside it | DNS verified, then routes |
| Local-box access (only when the chain uses it) | `TOI_LOCAL_BOX_BASE_URL`, `TOI_LOCAL_BOX_ACCESS_CLIENT_ID`, `TOI_LOCAL_BOX_ACCESS_CLIENT_SECRET` (the Access service token), and the model server's own credential | §13 topology |

Then re-run both production preflights, with the secret names piped in as in step 2: neither may report a finding. Filling `routes` in `wrangler.jsonc` is the last config edit, never the first.

**Create and push the release tag last** · `OWNER`. Step 5 checks out and builds the tag, so it must point at a commit on `main` that already holds every config edit above, with CI green on it. If that commit is newer than the one confirmed in step 1, repeat step 1 for it.

```bash
git fetch origin
git merge-base --is-ancestor <TARGET_COMMIT> origin/main && echo "on main"   # stop if this prints nothing
git tag -a v<SEMVER> <TARGET_COMMIT> -m "<RELEASE_SUMMARY>"
git push origin v<SEMVER>
```

Never move or reuse a tag that has been pushed: a rollback names it. If the commit is wrong, make a new version.

## Step 5 — deploy schema, then the two Workers, then cut over · `AGENT` prepares, `OWNER` runs and decides the cutover

The production commands, in order. Each is an `OWNER` line (§20.8), and each stops the release if it fails. The preflight is the gate, once per Worker: nothing is deployed until both report no findings. The web bundle is built **before** the schema changes, so a build that fails leaves production untouched.

Run all of it in a fresh checkout of the release tag, never in a working folder. `wrangler.jsonc` deploys `.open-next/worker.js`, which is git-ignored and which `wrangler deploy` does not build. In a working folder it can be a leftover from another commit, and that old app would ship under the new release's name. `pnpm cf:build` also copies the values of any `.env*` file it finds into the bundle, and a fresh checkout has none. Build on Linux or macOS with the Node version in `.nvmrc`, as CI does: on Windows without symlink rights `pnpm cf:build` stops with `EPERM`.

```bash
# 1. a fresh checkout of the release tag. Both lines must print the commit tagged in step 4.
git fetch origin --tags
git worktree add --detach <RELEASE_DIR> v<SEMVER>     # <RELEASE_DIR>: a new path outside this repository
cd <RELEASE_DIR>
git rev-parse HEAD
git rev-parse "v<SEMVER>^{commit}"
pnpm install --frozen-lockfile
# 2. the gate, before the build and any deploy step: both must pass. --hosted-auth also asks the
#    production Supabase project whether it requires email confirmation (step 2, #624).
printf 'Production project URL: ' >&2; IFS= read -r SUPABASE_URL
printf 'Production publishable (anon) key: ' >&2; IFS= read -rs SUPABASE_ANON_KEY; echo
export SUPABASE_URL SUPABASE_ANON_KEY
node scripts/check-release-preflight.mjs --env production --hosted-auth
unset SUPABASE_URL SUPABASE_ANON_KEY
node scripts/check-release-preflight.mjs --env production --config workers/wrangler.jsonc
# 3. the web bundle. It writes .open-next/; stop here if it fails, nothing has been deployed yet
pnpm cf:build
# 4. schema (compatible changes first, as deploy-staging.yml does for staging).
#    The password never goes on the command line: read it without echo into the variable the
#    Supabase CLI reads, so it stays out of shell history and the process list (AGENTS §4).
#    printf + `IFS= read -rs` works in bash and zsh (zsh's `read -p` reads a coprocess instead).
printf 'Production DB password: ' >&2; IFS= read -rs SUPABASE_DB_PASSWORD; echo
export SUPABASE_DB_PASSWORD
#    `--remote` means the project this checkout is linked to, which may still be staging. Link
#    production by its ref, then read the dry run: it must list only this release's migrations.
#    Stop if it lists anything else. Run these three lines one at a time. The push has no `--yes`, so
#    it lists the migrations, names the project and asks: answer yes only if both are right.
pnpm exec supabase link --project-ref <PRODUCTION_PROJECT_REF>
pnpm exec supabase db push --remote --dry-run
pnpm exec supabase db push --remote
unset SUPABASE_DB_PASSWORD
# 5. the extraction Worker, FIRST: the web Worker's OBJECT_URL_MINT binding needs it to exist
pnpm exec wrangler deploy --config workers/wrangler.jsonc --env production
# 6. the web Worker: deploys the .open-next/ built in 3
pnpm exec wrangler deploy --env production
```

Every command after `cd` runs in `<RELEASE_DIR>`; if the shell is closed part-way, go back there before continuing. Remove it with `git worktree remove` once the register row is written.

Record both version ids `wrangler` prints (one per Worker) in the register row. Every production command names `--env production`, including `wrangler secret put`. Since [#466](https://github.com/TerraOI/TerraOI/issues/466) the top level of both configs is a non-production `-dev` Worker (`terraoi-web-dev`, `terraoi-extraction-dev`) with no routes, so a command that forgets `--env` lands there and never on production. `scripts/wrangler-configs.test.mjs` fails if either top-level name becomes a production name, or if a deploy, rollback or `secret put` command in a workflow or runbook omits `--env`.

Forward-compatible migrations only: an app rollback must not require a schema rollback. A migration that breaks the previous app version is a **cutover**, and a cutover needs the owner's decision plus a frozen artifact pair (old app + old generation). The corpus/prompt/model cutovers are separate deploys from the schema deploy — §17.2 says so precisely because doing them together removes the ability to roll back one without the other.

## Step 6 — observe, and record the pair · `OWNER` (the thresholds) + `AGENT` (the row)

The register row for a release carries: the tag, the version id, the migration files applied in order, the generation pinned, both preflight output lines, and the alert thresholds being watched ([T-405](../tasks/T-405-dashboards-and-alerts.md)'s rules are in [observability.md](observability.md); their thresholds are `<owner-set>` and no alert destination exists yet, and "one active scheduler per logical job" is checked by hand).

## Stop conditions

- The checkout is not the target commit, or `pnpm install` or `pnpm cf:build` fails → **stop**. Nothing has been deployed and the schema has not changed. Never deploy a `.open-next/` built from another commit.
- The extraction Worker deploy fails → **stop**; the web Worker is not deployed, because its `OBJECT_URL_MINT` binding would point at a Worker that is missing or one version behind.
- Either preflight run reports a finding → **stop**, no deploy step runs (they run before the build and every deploy command of step 5 for that reason). That is the rule, not advice (`scripts/check-release-preflight.mjs` exits 1; a mis-typed environment name, or a hosted email setting that cannot be read, exits 2, which is a different fact and should be read as one; it stops the release too).
- A migration in the sequence fails → the environment stays on the previous compatible version and the sequence is recorded in the register, per §17.2.
- `pg_prove` is not green after the schema deploy → stop; the app deploy does not proceed. pgTAP runs only in CI's `database` job here (FAQ-0009: no Docker on a builder machine).
- Nobody can name the previous artifact pair in one line → stop and write it down first.

## What is still missing before this runbook is executable

1. a production job in `.github/workflows/` (the supervisor's; proposed in T-404 and deliberately not written by an agent);
2. a `production` GitHub environment with approval requirements — and the plan-level question behind it ([T-004](../tasks/T-004-infrastructure.md)'s "Check environment support" checkbox: on the current subscription, repository secrets are readable by any workflow on any branch, including one edited in a PR);
3. T-004's production provisioning checkboxes;
4. branch protection on `main`, which the `main-guard` stopgap stands in for today;
5. the production namespace ids of `IDENTITY_IP_RATE_LIMITER`, `IDENTITY_RATE_LIMITER` and `IDENTITY_EMAIL_RATE_LIMITER` in `wrangler.jsonc` (step 4, [#547](https://github.com/TerraOI/TerraOI/issues/547)): all three bindings are declared and required by the preflight, and production's namespace ids are still placeholders;
6. `SUPABASE_URL` and `SUPABASE_ANON_KEY` for the web Worker (step 4): code on `main` reads both (`src/platform/identity/adapters.ts`), but no config declares them and the preflight does not require them, so a deploy that passes the preflight can still lack them.
