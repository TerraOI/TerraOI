# Rollback (plan §17.2 step 5, §16 Operations row)

**Status: the tool exists and is unit-tested; no rollback has ever been executed anywhere.** `deploy-staging.yml` last deployed the staging web Worker in [run 45855095944](https://github.com/TerraOI/TerraOI/actions/runs/45855095944) (2026-11-26). Every deploy since 2026-12-03 has failed at that step because its Cloudflare account and token cannot see the `terraoi.app` zone ([#396](https://github.com/TerraOI/TerraOI/issues/396): the zone exists; an owner step on T-004; for example [run 51152204092](https://github.com/TerraOI/TerraOI/actions/runs/51152204092), where the extraction Worker did deploy), so a new deploy A / deploy B pair cannot be made for the web Worker. Production is not reachable from a builder machine by design (plan §20.8). What is proved today is the *decision logic*, in `scripts/workers-rollback.test.mjs`; what is owed is the run.

**The listing parser has not met a real listing.** The test fixture is hand-written to the wrangler 4.157 `deployments list --json` shape, not captured from an account. Until one real listing is recorded in the register, treat a parse refusal on first use as a fixture gap to fix, not as an empty account.

## The rule this enforces

§17.2 and [T-404](../tasks/T-404-production-readiness.md): **rollback is an app artifact plus an index generation, never "the last deploy."** So a rollback names two things — the `wrangler` version id and the pinned `embedding_indexes` generation — and both are written down before the command is typed. In M1 only the app artifact is switched; the generation is recorded, and a bad one is rebuilt (step 4). "We rolled back" is not evidence; a pair of ids is.

## Which Worker, and in which order

Two Workers deploy (see [production-release.md](production-release.md)), and every rollback names the one it targets. The helper defaults to the web Worker and takes `--worker extraction` for the other; run it from the repository root.

| `--worker` | Config | Staging | Production |
|---|---|---|---|
| `web` (default) | `wrangler.jsonc` | `terraoi-web-staging` | `terraoi-web` (`env.production`, owner-only) |
| `extraction` | `workers/wrangler.jsonc` | `terraoi-extraction-staging` | `terraoi-extraction` (`env.production` since [#466](https://github.com/TerraOI/TerraOI/issues/466)), still refused by the helper, which has not been extended to it. An owner rollback there is `pnpm exec wrangler rollback <VERSION_ID> --config workers/wrangler.jsonc --env production --message "<WHY>"` by hand. Never omit `--env`: the top level of that config is the non-production `terraoi-extraction-dev` |

**Rolling back both: the web Worker first, then the extraction Worker**, the reverse of the deploy order. The older web version is then briefly served by the newer extraction Worker, a newer server under an older caller, which is the forward-compatible direction this runbook already relies on for schema. The other order puts the newer web Worker in front of an older extraction Worker that may not have the `ObjectUrlMint` method it calls. Before rolling the extraction Worker back at all, check that the target version still exports `ObjectUrlMint` with the call the serving web version makes; if only the web Worker regressed, roll back only the web Worker and record that the extraction Worker stayed.

## Step 1 — see what is actually available · `AGENT`

```bash
node scripts/workers-rollback.mjs --env staging --list
node scripts/workers-rollback.mjs --worker extraction --env staging --list
```

Prints the retained versions newest-first: version id, deployment timestamp, traffic percentage (from `wrangler deployments list --json`, wrangler 4.157). The helper runs `node_modules/wrangler/bin/wrangler.js` with Node, without a shell ([#574](https://github.com/TerraOI/TerraOI/pull/574)), so a bare PATH is not required; `pnpm exec wrangler …` is equivalent for hand runs. The default depth is three, which is the retention T-404 proposes; it is a default in the script, not a configured retention setting. `--depth N` overrides it for the rehearsal.

The helper refuses, before any rollback command runs:

- an environment the config does not declare (`stageing` is a typo, not an empty environment);
- a version id that is not on the listing — including `latest` and `current`, which is exactly the "last deploy" thinking the rule is against;
- the version that is **already serving**, because that deploy would be read as a fix;
- a rollback (`--to`, dry run included) of **production**, unless the caller passes `--allow-production` (`--list` is not refused) — and that flag is the owner's to type, not an agent's (§20.8).

## Step 2 — dry-run, then execute · `AGENT` on staging, `OWNER` on production

```bash
node scripts/workers-rollback.mjs --env staging --to <VERSION_ID>            # prints the command, changes nothing
node scripts/workers-rollback.mjs --env staging --to <VERSION_ID> --execute  # the rehearsal step
# the extraction Worker: the same lines with --worker extraction, run after the web Worker's
```

Dry-run is the default. The command is built as an argument array, never a shell string, and the tests assert it carries no token, secret or URL material (AGENTS §4.6).

## Step 3 — check the schema is still compatible · `AGENT`

A rolled-back app must still work against the **current** schema. That is why the migration rule matters: `scripts/migrations.mjs` allows one new, later-timestamped migration per PR and forbids editing a merged one, and the rollback rule that follows is that **a migration which breaks the previous app version is a cutover, not an upgrade**. A cutover needs the owner's decision and a frozen artifact pair — old app *and* old generation — or the rollback lands on a schema it cannot speak to.

Check, in order:

```bash
node scripts/check-migrations.mjs      # what this release added to the sequence
git log --oneline <OLD_TAG>..<TAG> -- supabase/migrations/
```

If a migration in that range is not forward-compatible, **stop**: the rollback is a cutover and the owner decides it.

**The oldest web version to roll back to is one built from `50ff4981` or later** (checked 2026-12-28 at `6dc57637`). An older one fails in these ways:

| The older version | What breaks | Since |
|---|---|---|
| calls `chat_ensure_conversation_v1`, which is dropped | sending a chat message | [#1104](https://github.com/TerraOI/TerraOI/pull/1104) |
| calls `review_eval_case_v1`, which is dropped | deciding on an eval case | [#1101](https://github.com/TerraOI/TerraOI/pull/1101) |
| does not know the field `savedAnswer` | reading a stored answer that cites a saved answer | [#1105](https://github.com/TerraOI/TerraOI/pull/1105), [ADR-0030](../decisions/0030-saved-answer-label.md) |

The last web version deployed to staging (2026-11-26) is older than that. So it is no rollback target, and the rehearsal needs two new deploys. Add a row here in the PR that drops a function an earlier version calls, or that stores a value it cannot read.

## Step 4 — the index generation half · rebuild in M1

**In M1, recovery from a bad index generation means rebuilding it** ([#720](https://github.com/TerraOI/TerraOI/issues/720), owner decision 2026-12-24). There is no switch back, and none is rehearsed. Chat uses word search only ([#297](https://github.com/TerraOI/TerraOI/issues/297) D-10), so the active `embedding_indexes` generation affects no answer, and nothing on `main` builds a second generation.

T-113's pointer switch (`job_api.publish_version_v1` in `20261120217000_chunk_publish.sql`, pgTAP `036`) is about one source's version, not the generation, and it only moves forward: it refuses to re-point a source at an older version ("cannot replace active version").

**This changes before either of these happens, whichever comes first:** chat sends query vectors, or any tenant gets a second generation. [T-113](../tasks/T-113-chunk-embed-publish.md) then builds the switch and the switch-back: one transaction, which refuses a generation that lacks vectors for any published passage, and which is rehearsed on staging. The retention T-404 proposes, the last two published generations, applies from then.

## Step 5 — record it

In the week's `docs/status/YYYY-Www.md`: which Worker(s) were rolled back and in which order, the before/after `wrangler deployments list` pair for each, the generation pinned before and after, the preflight line, and **what the rollback did not undo** — §17.2 is explicit that an app or DNS rollback does not undo database, published-source or external-action changes, and a runbook that implies otherwise causes the next incident.

## Failure behaviour, written as rules

| Situation | Required behaviour |
|---|---|
| The rollback command fails partway | The previous version keeps serving; nothing is described as "half rolled back" |
| The listing shows only the current version | There is nothing to roll back to — escalate as an incident, do not redeploy an old tag blind (the build may not reproduce the artifact) |
| The schema moved incompatibly since the target | Stop; it is a cutover, and the owner decides |
| The index generation is bad | Rebuild it; M1 has no switch back (step 4) |
| An interrupted migration run | The environment stays on the previous compatible version and the sequence position is written down (§17.2) |

## What has not been rehearsed, and what would unblock each

| Item | Why not | Human step that unblocks it |
|---|---|---|
| Deploy A, deploy B, roll back to B→A on staging | the web Worker cannot be deployed (its account or token cannot see the zone, run 51152204092) | #396: give the deploy's account and token access to the existing `terraoi.app` zone, then two green `deploy-staging` runs |
| The same pair for the extraction Worker, then both in order | it does deploy, but no rollback of it has been run, and both in order waits on the web Worker | the same, plus the extraction Worker's `JOB_DB` binding and secrets (T-004) |
| Index-generation switch and revert | not part of M1 ([#720](https://github.com/TerraOI/TerraOI/issues/720), step 4): no operation on `main` switches or reverts the active `embedding_indexes` generation | none for M1; T-113 builds and rehearses it under the condition in step 4 |
| A production rollback | production does not exist, and the tool refuses it without an owner flag | T-004's production provisioning + the owner's `--allow-production` |
