# T-004 Staging infrastructure (human-only)

Lane: n/a · Week: 0 · Protected: n/a · Depends on: none · Status: ready
Plan refs: §4.1, §13, §17.2, §20.8

Agents must not perform these steps; they need account access and secrets. **Do them in the order of [staging-bring-up.md](../runbooks/staging-bring-up.md)**, which has the exact action and check for each open staging item, and an inventory of every environment name the code reads.

## Supervisor rulings to apply (2026-11-09)
These supersede anything below that disagrees.
- **Owed staging runs** ([#92](https://github.com/TerraOI/TerraOI/issues/92), [#94](https://github.com/TerraOI/TerraOI/issues/94)): T-115's external-mock probe on the staging Worker (with T-314's box-offline drill); T-102's sign-in demo after T-105 and the `SESSION_DB` step above. Each is recorded in `docs/status/` when run.
- **Server-path database roles** ([#134](https://github.com/TerraOI/TerraOI/issues/134)): one `NOLOGIN` role per server path, each granted `IN ROLE` to its own login user and reached through its own Hyperdrive binding (staging first): `toi_job_api` over **`JOB_DB`** (T-211), `toi_gateway_config` over **`CONFIG_DB`** (T-116), and `toi_budget_ledger` over **`BUDGET_DB`** (T-313). The owner creates each login user and password, the Hyperdrive config and its `wrangler.jsonc` binding.
- **Worker credentials** ([#134](https://github.com/TerraOI/TerraOI/issues/134)): one per executor (each box, and the cloud worker). The owner issues each token through T-211's reviewed owner script, which stores only the hash; the box token goes on the box, the cloud token in a `wrangler secret`. Never in the repository.
- **Storage signing key** ([#146](https://github.com/TerraOI/TerraOI/issues/146)): the owner sets the Supabase service-role key as a `wrangler secret` on the `workers/` (job API) deployment only — never on the app Worker, in `.dev.vars` of the app, or in CI — and rotates it on any suspected leak.
- **`workers/` deployment** ([#152](https://github.com/TerraOI/TerraOI/issues/152)): the owner creates the second Worker (staging first), deploys it from T-211's wrangler config, and adds the service binding from the app Worker to it. The signing key above goes on this Worker only.

## Steps
- [x] Supabase **staging** project; note its project ref (TerraOI-Staging, separate from production; W45 register)
- [ ] Cloudflare: proxied DNS for staging tenant hosts, in a `terraoi.app` zone the deploy token can read. The staging `routes` are already in `wrangler.jsonc` `env.staging`. Open: the deploy cannot find the zone ([#396](https://github.com/TerraOI/TerraOI/issues/396)), and on 2026-12-22 the three hosts resolve to Cloudflare but answer 523
- [x] Cloudflare API token (Workers deploy only) and account id (W45 register)
- [x] GitHub → Settings → Environments → `staging`: add secrets `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`, `SUPABASE_ACCESS_TOKEN`, `SUPABASE_STAGING_PROJECT_REF`, `SUPABASE_STAGING_DB_PASSWORD`; restrict the environment to `main`
- [ ] Local box: Cloudflare Tunnel + Access service token (staging), recorded in a password manager, not the repo
- [ ] Entra (Microsoft) app registration for staging callbacks
- [ ] Branch protection on `main`: a **private** repository needs GitHub Team for this. On 2026-12-22 GitHub reports this repository as **public**, where rulesets work on Free and none exists yet. The owner confirms the intended visibility first. Then create ruleset `protect-main`: require PR, 1 approval, code-owner review, dismiss stale approvals, status checks `verify`, `database`, `lanes`, `migrations`, `provisional`, `secrets` (`repo-hygiene` is scheduled, not a PR check), block force-push and deletion. After it is active, remove `.github/workflows/main-guard.yml` and the provenance step in `deploy-staging.yml`
- [x] Disconnect Cloudflare Workers Builds from this repo (owner, 2026-11-04); one deploy path only (plan §13, §17.2)
- [x] Before merging PR #1: Settings → Secrets and variables → Actions → **Variables** → `SUPERVISOR_LOGINS` = `wyu610` (set 2026-11-05; comma-separated). Without it, the supervisor's own merges have no second approver and are flagged as violations
- [ ] Check environment support: protected environments (and environment secrets) for **private** repos need a paid plan. On GitHub Free, staging secrets may have to be **repository** secrets, which any workflow on any branch can read, including one edited in a PR. Treat that as one more reason for GitHub Team before real staging credentials are added. Observed 2026-12-22: the repository is public, and the `staging` environment holds the five secrets and admits only `main`; whether that lasts depends on the visibility answer above

- [ ] Budget ledger ([#134](https://github.com/TerraOI/TerraOI/issues/134), T-313): login role `IN ROLE toi_budget_ledger`, Hyperdrive config **`BUDGET_DB`** bound in `wrangler.jsonc` `env.staging`; runbook [`docs/runbooks/budget-ledger-hyperdrive.md`](../runbooks/budget-ledger-hyperdrive.md). No table grants; smoke is OWNER-only
- [ ] Session store ([#75](https://github.com/TerraOI/TerraOI/issues/75), ADR-0003 amendment): login role `IN ROLE toi_session_worker` with its password set in the dashboard, Hyperdrive config `SESSION_DB` bound in `wrangler.jsonc` `env.staging`, and two different Worker secrets of at least 32 characters: `SESSION_TOKEN_KEY` (encrypts stored tokens) and `IDENTITY_SESSION_KEY` (signs CSRF and login state)
- [ ] Control-plane login ([#193 ruling](https://github.com/TerraOI/TerraOI/pull/193#issuecomment-6986200996), ADR-0012, T-304): one login role per environment `IN ROLE toi_control_plane`, password kept in the owner's password manager only and rotated after each provisioning session; SSL required. **Not** bound to any Worker, Hyperdrive config or CI secret: the owner passes `CONTROL_PLANE_DB` to `scripts/provision-tenant.mjs` locally
- [ ] Ops metrics reader (T-405, [S6 ruling](https://github.com/TerraOI/TerraOI/pull/190#issuecomment-6986310396), [#134](https://github.com/TerraOI/TerraOI/issues/134)): login role `IN ROLE toi_ops_metrics` for the dashboard product's server path, password set by the owner (staging first). No table grants and no request role; the binding follows the dashboard-product choice
- [ ] Pilot inquiry writer (ADR-0002): login role `IN ROLE inquiry_writer`, Hyperdrive config `INQUIRY_DB`, `TURNSTILE_SECRET` and `INQUIRY_IP_HMAC_KEY` as Worker secrets. The public site key is not a secret: it goes in the `TURNSTILE_SITE_KEY` var in `wrangler.jsonc` ([T-130](./T-130-landing-pilot-inquiry.md) human step 1)
- [ ] Email transport ([#64](https://github.com/TerraOI/TerraOI/issues/64), T-105): choose the provider, verify the sending domain, publish SPF, DKIM and DMARC records, and set the API key as a Worker secret (staging first)
- [ ] Claude verifier ([#46](https://github.com/TerraOI/TerraOI/issues/46), T-115f): Anthropic account with a spend limit, and the API key as a Worker secret (staging first)
- [ ] Supabase staging settings: only `public` and `graphql_public` are exposed API schemas (ADR-0002, ADR-0005 §9), and each staging tenant's `/auth/callback` is an allowed redirect URL
- [ ] Supabase connection for the app Worker: `SUPABASE_URL` (project root) and `SUPABASE_ANON_KEY` (the publishable key, never a secret or service-role key; FAQ-0027). Every sign-in, tenant page and brand read needs both
- [ ] Sign-in rate limiter: `IDENTITY_RATE_LIMITER` in `wrangler.jsonc`. **Blocked** on the ruling in [#547](https://github.com/TerraOI/TerraOI/issues/547); every sign-in is refused without it
- [ ] Job API database path ([#134](https://github.com/TerraOI/TerraOI/issues/134), T-211): login role `IN ROLE toi_job_api`, one Hyperdrive config bound as `JOB_DB` in `env.staging` of **both** `wrangler.jsonc` and `workers/wrangler.jsonc`
- [ ] Gateway configuration database path ([#134](https://github.com/TerraOI/TerraOI/issues/134), T-116): login role `IN ROLE toi_gateway_config`, Hyperdrive config `CONFIG_DB` bound in `wrangler.jsonc` `env.staging`
- [ ] Worker credentials ([#134](https://github.com/TerraOI/TerraOI/issues/134)): one token per executor from `scripts/worker-credential.mjs`; the cloud token is `TOI_WORKER_TOKEN` on the extraction Worker, the box token stays on the box
- [ ] Extraction Worker storage key ([#146](https://github.com/TerraOI/TerraOI/issues/146)): secret `TOI_STORAGE_SERVICE_ROLE_KEY` on `terraoi-extraction-staging` only
- [ ] Extraction Worker Supabase URL: `TOI_SUPABASE_URL`, declared empty today. **Blocked** on the ruling in [#656](https://github.com/TerraOI/TerraOI/issues/656); no upload can be read without it
- [ ] Index embeddings on the extraction Worker ([#552](https://github.com/TerraOI/TerraOI/issues/552), after [#694](https://github.com/TerraOI/TerraOI/pull/694)): `CONFIG_DB` bound in `workers/wrangler.jsonc` `env.staging`, `TOI_WORKERS_AI_ACCOUNT_ID`, and the secret `TOI_WORKERS_AI_TOKEN`, limited to Workers AI on one account

## Done evidence
`docs/status/` entry listing what exists (no secret values) and a successful `Deploy staging` run.
