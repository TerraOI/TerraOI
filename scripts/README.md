# scripts/

Repository policy checks. Each check keeps its rules in a pure, unit-tested module (`*.mjs` + `*.test.mjs`) and a thin CLI (`check-*.mjs`) used by `pnpm` and CI.

| Command | CLI | Rules | Runs in |
|---|---|---|---|
| `pnpm check:structure` | `check-structure.mjs` | `structure.mjs`: layout and naming from docs/REPO-STRUCTURE.md | `pnpm verify`, CI `verify`, weekly hygiene |
| `pnpm check:docs` | `check-docs.mjs` | `doc-links.mjs`: relative Markdown links resolve, a malformed `%` escape is reported by file (archive skipped); `encoding.mjs`: no double-encoded UTF-8 | `pnpm verify`, CI `verify`, weekly hygiene |
| `pnpm check:lanes` | `check-lanes.mjs` | `lanes.mjs`: one build lane per PR unless labeled `cross-lane` | CI `lanes` |
| `pnpm check:migrations` | `check-migrations.mjs` | `migrations.mjs`: one new, later migration per PR; merged ones immutable | CI `migrations` |
| (CI only) | `check-provisional.mjs` | `provisional.mjs`: a PR built on an open question cannot merge | CI `provisional` |
| (CI only) | `check-pr-provenance.mjs` | `provenance.mjs`: commits on `main` came through merged, reviewed PRs | `main-guard`, `deploy-staging` |
| `node scripts/check-release-preflight.mjs --env <name>` | `check-release-preflight.mjs` | `release-preflight.mjs`: no production route, Worker name or service target under `env.staging` and no staging one in production; the bindings the code reads are declared and production has a counterpart for every staging binding and var; no secret-shaped value or project ref in the config (T-404, plan §17.2 step 2) | `deploy-staging` runs it with `--env staging` as the gate before the schema push and both deploys (T-404, #467); `pnpm test` covers the rules |
| `node scripts/workers-rollback.mjs [--worker extraction] --env staging --list` / `--to <version-id> [--execute]` | the same file | `workers-rollback.mjs`: a rollback names the Worker it targets (web by default, or the extraction Worker in `workers/wrangler.jsonc`) and a version wrangler listed, refuses the one already serving, and refuses `production` without an explicit flag | a rehearsal tool run by a person, **never CI** |
| operator-run, never CI | `provision-tenant.mjs` | `provision-tenant.mjs` + `provision-tenant.test.mjs`: F05 tenant provisioning through `toi_control.provision_tenant_v1` (T-304) | an operator's shell, with `CONTROL_PLANE_DB` set |
| (CI only, trusted) | `check-client-names.mjs` | `client-names.mjs`: no `evals/` file names a client on the `EVAL_CLIENT_DENYLIST` deny list; fails closed without it, on unparseable `.json`, and over 200 changed files; CI output is one line, `pass` or `fail: …` (FAQ-0023) | `.github/workflows/client-names.yml` (`pull_request_target` for collaborators only, reading the PR's changed files as data; push to `main`), environment `eval-denylist` |
| owner-run, never CI | `worker-credential.mjs` | `worker-credential.mjs` + `worker-credential.test.mjs`: issue or revoke a job-API worker credential; only the token's SHA-256 digest is stored and the clear-text token is printed once (T-211, #134) | the owner's shell; writes only with `OWNER_DB_URL` set, otherwise prints SQL for the owner to run |
| `prebuild` / `predev` (automatic) | `copy-brand-kit.mjs` | `copy-brand-kit.mjs` + `copy-brand-kit.test.mjs`: copies the kit's `01-identity/{svg,png,favicon}/` into the git-ignored `public/brand/v<kit version>/`, served with `public/_headers` (#118, FAQ-0008); `check:structure` refuses a committed copy | `pnpm build` and `pnpm dev`, so CI's build and `cf:build` |
| `pnpm eval:nightly` | `eval-nightly.mjs` | Reports `unavailable`, naming each missing prerequisite (staging secrets, a live asker, an approved case per expert), and exits 0; once the live asker is wired, `measured` with the §14.1 table, or `failed` (T-312 / #74, #474) | `.github/workflows/eval-nightly.yml` (schedule + workflow_dispatch only) |
| (not wired) | `check-ops-alerts.mjs` | `ops-metrics.mjs`: §17.1's metric set and the eight alert rules (T-405); a metric whose source is not on `main` reads `not_available` and names who owes it, never `0` | its tests run under `pnpm test`; **no CI job and no scheduler**: a job that pages a human needs an owner-set destination and a server-only read path (T-004, §20.8) |

The provisioning row is not a policy check. It is an outward-facing action that ends with a real tenant existing, so it is deliberately in no workflow and in `pnpm test` only as a unit test that never dials a database (the query function is injected). Its validation mirrors the migration's rules, and two of its tests read those rules out of the SQL on disk rather than restating them — a client-side copy of a server-side rule is exactly the kind of second mechanism that drifts, which is also why this script refuses to stop or resume a tenant.

The preflight and rollback rows are release tools, not policy checks on a PR: their CLIs sit with their rules, the preflight only reads the config file, and the rollback helper takes an injected `exec`, so no unit test can deploy. Rollback is deliberately in no workflow; the release preflight is wired into `.github/workflows/deploy-staging.yml`, where a finding stops the job before staging changes, and the preflight and rollback scripts are protected paths in CODEOWNERS.

The ops-alerts row is not a build gate either. It is an operational evaluator: `--dry-run` exit 0 proves only that each rule can fire, and nothing in CI pages anyone.

Change a rule by editing its module and its tests together; the supervisor reviews changes to policy checks.
