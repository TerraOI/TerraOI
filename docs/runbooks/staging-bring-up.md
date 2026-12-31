# Staging bring-up (T-004)

**Status: prepared 2026-12-22, never executed.** The whole procedure is `OWNER` work (plan §20.8): it needs account access, secrets or DNS, and agents must not run it. It puts every open [T-004](../tasks/T-004-infrastructure.md) item in dependency order. For production, use [production-release.md](production-release.md).

Placeholders are `<LIKE_THIS>`. Real refs, ids, passwords, keys and connection strings never go in this file, a status row, an issue or an agent chat (AGENTS §4.6).

## Rules for every step

- Run commands from the repository root of an up-to-date `main`, in Bash or zsh, signed in to the right Cloudflare account (`pnpm exec wrangler whoami`).
- **A secret is typed at a prompt, never on a command line.** `wrangler secret put` asks `Enter a secret value:` and hides it, or reads stdin. It strips trailing whitespace.
- Every Worker command names `--env staging`. Without it, the command targets the `-dev` Worker. The extraction Worker also needs `--config workers/wrangler.jsonc`.
- **Do not set Worker variables or bindings in the Cloudflare dashboard.** The file is the source of truth: the help text of `wrangler deploy` says that without `--keep-vars` it "will delete all vars before setting those found in the Wrangler configuration", and neither config sets `keep_vars`. Every push to `main` deploys, so a dashboard var lasts until the next merge. The same help says "secrets are never deleted by deployments". (Checked against the installed wrangler 4.157.0.)
- Store each generated value in the password manager before you type it anywhere else.

## Order at a glance

| Step | What | Needs | State |
|---|---|---|---|
| [1](#step-1-restore-the-cloudflare-zone) | Cloudflare zone and first green deploy | – | **Start here** ([#396](https://github.com/TerraOI/TerraOI/issues/396)) |
| [2](#step-2-supabase-project-settings) | Supabase API and redirect settings | – | Ready |
| [3](#step-3-database-logins) | Database logins | – | Ready |
| [4](#step-4-hyperdrive-configs-and-bindings) | Hyperdrive configs and bindings | 1, 3 | Ready |
| [5](#step-5-app-worker-identity-values) | App Worker identity values | 1 | Ready |
| [6](#step-6-sign-in-rate-limiter) | Sign-in rate limiter | owner | namespace ids ([#547](https://github.com/TerraOI/TerraOI/issues/547)) |
| [7](#step-7-pilot-inquiry-form) | Pilot inquiry form | 4 | Ready |
| [8](#step-8-synthetic-tenants) | Synthetic tenants | 3 | Ready; activation with `--activate` ([ADR-0025](../decisions/0025-tenant-activation-and-first-admin.md)) |
| [9](#step-9-worker-credentials-and-the-storage-key) | Worker credentials and storage key | 4, 8 | Ready |
| [10](#step-10-extraction-worker-supabase-url) | Extraction Worker Supabase URL | owner | Worker secret ([#656](https://github.com/TerraOI/TerraOI/issues/656)) |
| [11](#step-11-microsoft-entra) | Microsoft Entra | 2 | Ready |
| [12](#step-12-email) | Email | 1 | Ready; the app sends invitations once its three values are set |
| [13](#step-13-local-box) | Local box | 4, 9 | Part ready |
| [14](#step-14-claude-key) | Claude key | code | Account ready; secret name fixed, not read by a route yet |
| [15](#step-15-github-protections) | GitHub protections | – | Ready, independent |
| [16](#step-16-record-the-evidence) | Record the evidence | all above | – |

**Sign-in on staging needs steps 1–6 and an active tenant with a member (step 8).** Finishing the ready steps alone does not make it work.

## Step 1: restore the Cloudflare zone

**Why.** Every app deploy since 2026-12-03 fails with "Could not find zone for `terraoi.app`", so no merged app change reaches staging.

**Until a deploy works, chat cannot save a "nothing found" answer on staging.** Deploys apply migrations before the Workers, and `20261224100000_answer_commit_proof.sql` stores an answer without a run-audit commit only when it is a claim-free `unavailable` ([#628](https://github.com/TerraOI/TerraOI/issues/628)). Staging has no `RUN_AUDIT_DB`, so an app Worker from before [#935](https://github.com/TerraOI/TerraOI/pull/935) has its `refused` answer rejected. The current Worker answers `unavailable` there, which is stored.

**What is known** (2026-12-22, public checks). `terraoi.app` still uses Cloudflare nameservers. All three staging hosts resolve to Cloudflare and answer HTTP 523. So a zone exists somewhere and proxies those names, but no Worker route serves them. Wrangler searches for the zone **by name inside the account in `CLOUDFLARE_ACCOUNT_ID`**, using the deploy token. A zone in another account, or a token that cannot read it, gives this same error.

**Where.** Cloudflare dashboard, then GitHub.

1. In the account named by `CLOUDFLARE_ACCOUNT_ID`, open **Websites / Domains**. `terraoi.app` must be listed as **Active**. If it is missing, find the account that holds it. Move it, or change the account secret and token together.
2. Open the API token used for deploys. It needs account **Workers Scripts: Edit**, and on `terraoi.app` **Zone: Read** and **Workers Routes: Edit** (#396).
3. In **DNS → Records**, confirm one **proxied** `AAAA` record with content `100::` for each of `staging`, `company1-staging` and `company2-staging`. Any proxied record works; the Worker route answers before an origin is contacted. The routes themselves are already in `wrangler.jsonc` `env.staging`.
4. If the token changed, replace the secret. Each command prompts for the value:

   ```bash
   gh secret set CLOUDFLARE_API_TOKEN --env staging
   gh secret set CLOUDFLARE_ACCOUNT_ID --env staging   # only if the account changed
   ```

5. Deploy the current `main`:

   ```bash
   gh workflow run deploy-staging.yml --ref main
   gh run list --workflow deploy-staging.yml --limit 1
   ```

**Check.** The run is green, and the landing page answers `200`:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://staging.terraoi.app/
```

**Closes** T-004 "Cloudflare: proxied DNS", and #396.

## Step 2: Supabase project settings

**Why.** `supabase/config.toml` configures only the local stack. The hosted project has its own settings.

**Where.** Supabase dashboard, project TerraOI-Staging.

1. **API settings → exposed schemas:** only `public` and `graphql_public`. None of `intake`, `toi_identity`, `job_api`, `toi_control`, `budget_ledger`, `gateway_config` or `ops_metrics` may be listed (ADR-0002, ADR-0005 §9).
2. **Authentication → URL configuration → redirect URLs:** add the two patterns below, exactly as written.
   - `https://company1-staging.terraoi.app/auth/callback\?state=*`
   - `https://company2-staging.terraoi.app/auth/callback\?state=*`

   All three flows (sign-in link, password reset, Microsoft) send `https://<tenant host>/auth/callback?state=<nonce>`. [Supabase Auth](https://github.com/supabase/auth/blob/master/internal/utilities/request.go) removes only a `#fragment` before it matches, so an entry that stops at `/auth/callback` does not match. The user would then land on the Site URL with no state, and sign-in would fail. In a pattern, an unescaped `?` stands for any one character, so `\?` means a real question mark. `*` covers the nonce, which holds no `.` or `/`. **Unverified:** this comes from the source, not a live project. If the dashboard refuses the backslash, leave it out; the pattern still matches, a little more loosely.

**Check.** Reload both pages and compare the saved values, including `\?state=*`. That does not prove a match. The proof is the first delivered link (step 12): it must open `/auth/callback` on the tenant host with a `state` in the address, not the Site URL.

**Closes** T-004 "Supabase staging settings".

## Step 3: database logins

**Why.** Each server path connects as its own login, which can only do what one `NOLOGIN` role allows (#134). The migrations create the roles; the logins are yours.

**Where.** `psql` on your machine, as `postgres`. It prompts for the project password. `<DB_HOST>` is the **direct connection** host in the Supabase **Connect** dialog. If your network cannot reach it, use the session-pooler details from the same dialog.

**First get the CA certificate.** In the Supabase dashboard, open **Database Settings → SSL Configuration** and download the certificate. It is not a secret. `<CA_FILE>` is its path on your machine. Supabase signs its database certificates with its own CA, so without this file nothing can check that the server is really Supabase. If a connection is refused because of the certificate, stop and find out why. Do not lower `verify-full`.

```bash
psql "host=<DB_HOST> port=5432 dbname=postgres user=postgres sslmode=verify-full sslrootcert=<CA_FILE>"
```

```sql
create role session_worker_login  login in role toi_session_worker;
create role job_api_login         login in role toi_job_api;
create role gateway_config_login  login in role toi_gateway_config;
create role budget_ledger_login   login in role toi_budget_ledger;
create role run_audit_login       login in role toi_run_audit;
create role inquiry_writer_login  login in role inquiry_writer;
create role control_plane_login   login in role toi_control_plane;
create role ops_metrics_login     login in role toi_ops_metrics;
```

Then set a separate generated password for each. `\password` prompts for it and sends only a hash, so the clear text reaches no history or log. Letters and digits only avoid percent-encoding in a connection string.

```text
\password session_worker_login
```

Repeat for the other seven. Only `inquiry_writer_login` is a name the repository fixes (T-130); you may rename the others.

**Check.** Eight rows, each login with exactly one role:

```sql
select m.rolname as login, string_agg(g.rolname, ', ') as member_of
  from pg_auth_members a
  join pg_roles m on m.oid = a.member
  join pg_roles g on g.oid = a.roleid
 where m.rolname like '%\_login' and m.rolcanlogin
   and g.rolname in ('toi_session_worker','toi_job_api','toi_gateway_config','toi_budget_ledger',
                     'toi_run_audit','inquiry_writer','toi_control_plane','toi_ops_metrics')
 group by m.rolname order by 1;
```

If `create role` is refused for lack of privilege, stop and record the error. Do not grant broader rights.

**Closes** T-004 "Control-plane login" (the password stays in the password manager and is rotated after each provisioning session) and the login half of "Ops metrics reader", whose binding waits for the dashboard choice. The other six close in step 4 or 7.

## Step 4: Hyperdrive configs and bindings

**Why.** The Workers reach Postgres only through these bindings, and each path fails closed without its own.

**Where.** Cloudflare dashboard → **Hyperdrive → Create configuration**. Use the dashboard, not `wrangler hyperdrive create`: that command takes the password as an argument.

1. Create six configs with the direct connection details from step 3 (port 5432, database `postgres`):

   | Suggested name | Login | Binding | Worker |
   |---|---|---|---|
   | `staging-session-db` | `session_worker_login` | `SESSION_DB` | app |
   | `staging-job-db` | `job_api_login` | `JOB_DB` | app **and** extraction |
   | `staging-config-db` | `gateway_config_login` | `CONFIG_DB` | app |
   | `staging-budget-db` | `budget_ledger_login` | `BUDGET_DB` | app |
   | `staging-run-audit-db` | `run_audit_login` | `RUN_AUDIT_DB` | app |
   | `staging-inquiry-db` | `inquiry_writer_login` | `INQUIRY_DB` | app |

2. Turn query caching off on each one. Hyperdrive caches eligible reads for 60 seconds by default. Its docs exclude queries that use `STABLE` or `VOLATILE` functions, but do not say whether that covers our own functions. A cached session read could outlive a sign-out, and a cached switch read on `CONFIG_DB` could deliver an answer from an expert or provider that was just switched off (#811).

   ```bash
   pnpm exec wrangler hyperdrive list
   pnpm exec wrangler hyperdrive update <HYPERDRIVE_ID> --caching-disabled
   pnpm exec wrangler hyperdrive get <HYPERDRIVE_ID>
   ```

3. Bind them in a pull request, all six at once: the preflight refuses a partial list for the app Worker. Both files are read by the preflight, which accepts real staging ids. The owner accepted on 2026-12-22 that the ids are committed: an id is not a credential. **This repository is public**, so the ids will be too.

   ```jsonc
   // wrangler.jsonc → env.staging
   "hyperdrive": [
     { "binding": "SESSION_DB", "id": "<STAGING_SESSION_DB_HYPERDRIVE_ID>" },
     { "binding": "JOB_DB", "id": "<STAGING_JOB_DB_HYPERDRIVE_ID>" },
     { "binding": "CONFIG_DB", "id": "<STAGING_CONFIG_DB_HYPERDRIVE_ID>" },
     { "binding": "BUDGET_DB", "id": "<STAGING_BUDGET_DB_HYPERDRIVE_ID>" },
     { "binding": "RUN_AUDIT_DB", "id": "<STAGING_RUN_AUDIT_DB_HYPERDRIVE_ID>" },
     { "binding": "INQUIRY_DB", "id": "<STAGING_INQUIRY_DB_HYPERDRIVE_ID>" }
   ]
   // workers/wrangler.jsonc → env.staging
   "hyperdrive": [{ "binding": "JOB_DB", "id": "<STAGING_JOB_DB_HYPERDRIVE_ID>" }]
   ```

   ```bash
   node scripts/check-release-preflight.mjs --env staging
   node scripts/check-release-preflight.mjs --env staging --config workers/wrangler.jsonc
   ```

   **After that merge,** ask an agent for a follow-up that moves the six names into staging's required list in `scripts/release-preflight.mjs`. Until then, deleting the whole list would still pass the preflight and deploy a Worker with no database.

**Check.** After the merge, the deploy log lists each binding. This answers `401` when `JOB_DB` is bound and `503` when it is not:

```bash
curl -sS -o /dev/null -w '%{http_code}\n' -X POST https://company1-staging.terraoi.app/api/jobs/lease
```

If the deploy is refused for lack of permission on Hyperdrive, the deploy token needs that permission too (not verified). For the ledger, also run the smoke in [budget-ledger-hyperdrive.md](budget-ledger-hyperdrive.md).

**Closes** T-004 "Budget ledger", "Job API database path", "Gateway configuration database path" and the staging half of "Run audit database path".

## Step 5: app Worker identity values

**Why.** Every sign-in, tenant lookup and tenant page reads these. Before this runbook, no document told you to set `SUPABASE_URL` or `SUPABASE_ANON_KEY`.

**Where.** Your terminal. Set all four as secrets. The two Supabase values are not confidential, but a secret survives a deploy, and the preflight refuses a project URL in the config (`project-ref-in-config`). `wrangler.jsonc` declares neither name, so nothing conflicts.

| Name | What to enter |
|---|---|
| `SUPABASE_URL` | The project root, `https://<STAGING_PROJECT_REF>.supabase.co`, with no path |
| `SUPABASE_ANON_KEY` | The **publishable** (anon) key from **Settings → API Keys**. The code treats a key starting `sb_secret_`, or a JWT whose role is not `anon`, as missing |
| `IDENTITY_SESSION_KEY` | At least 32 characters, any encoding (used as text, not decoded). Generate 43 or more random characters |
| `SESSION_TOKEN_KEY` | The same rule, but a **different** value. Keep it in the password manager: a rotation needs the old one |

```bash
pnpm exec wrangler secret put SUPABASE_URL --env staging
pnpm exec wrangler secret put SUPABASE_ANON_KEY --env staging
pnpm exec wrangler secret put IDENTITY_SESSION_KEY --env staging
pnpm exec wrangler secret put SESSION_TOKEN_KEY --env staging
```

Leave `SESSION_TOKEN_KEY_PREVIOUS` and `POSTGREST_BASE_URL` unset.

**Unverified:** the code sends the publishable key as `apikey` and also as `Authorization: Bearer`. Supabase says new-format `sb_publishable_…` keys do not belong in the second. If the check below fails with one, try the legacy `anon` key and record which worked.

**Check.** The list shows four names and no values:

```bash
pnpm exec wrangler secret list --env staging
curl -sS -o /dev/null -w '%{http_code}\n' https://company1-staging.terraoi.app/auth/callback
```

The second command answers `303` while the host lookup fails (value missing, wrong or refused), and `404` once it works but the tenant is not active yet. Once a tenant is active, it answers `303` again. Then run the gateway check in [#366](https://github.com/TerraOI/TerraOI/issues/366) when you have a signed-in user.

**Closes** T-004 "Supabase connection for the app Worker". With `SESSION_DB` from step 4, it also closes "Session store".

## Step 6: sign-in rate limiter

Ruled in [#547](https://github.com/TerraOI/TerraOI/issues/547). `wrangler.jsonc` declares three bindings in the top level, `env.staging` and `env.production`. Each counts sign-in requests per 60 seconds, and they are checked in this order:

1. `IDENTITY_IP_RATE_LIMITER`: 120 per client IP (`CF-Connecting-IP`).
2. `IDENTITY_RATE_LIMITER`: 5 per email and sign-in method from one client IP.
3. `IDENTITY_EMAIL_RATE_LIMITER`: 30 per email across all client IPs and sign-in methods.

IPv6 clients are grouped by their /64 network. A request that one limit refuses is not counted by the next. Someone using many addresses can block one person's sign-in for a short time; the owner accepted that. Every sign-in request is refused while any of the three is missing.

The owner confirms the namespace ids. A `namespace_id` is an integer you choose, unique in the account. `1001` and `1002` are the inquiry limiter's. The proposed sign-in ids are `1101`, `1102` and `1105` at the top level, and `1103`, `1104` and `1106` in `env.staging`. Production's three ids are placeholders until the owner fills them.

**Closes** T-004 "Sign-in rate-limit namespace ids".

## Step 7: pilot inquiry form

**Why.** The form on `staging.terraoi.app` needs the Turnstile pair, the IP key and `INQUIRY_DB`. Its rate limiter is already declared.

1. Cloudflare dashboard → **Turnstile → Add widget**, with hostname `staging.terraoi.app` (and `terraoi.app` for later).
2. The **site key** is public and goes in `wrangler.jsonc` → `env.staging.vars.TURNSTILE_SITE_KEY`, by pull request (T-130). It is not a secret: the file declares that name as a var.
3. Set the other two. For `INQUIRY_IP_HMAC_KEY`, enter 32 random bytes in any text encoding. The code checks only that it is not empty.

   ```bash
   pnpm exec wrangler secret put TURNSTILE_SECRET --env staging
   pnpm exec wrangler secret put INQUIRY_IP_HMAC_KEY --env staging
   ```

4. Read and approve the text on `/privacy` (T-130 step 5).

**Check.** Submit a synthetic inquiry. Then, as `postgres`, `select count(*) from intake.pilot_inquiries;` goes up by one.

**Closes** T-004 "Pilot inquiry writer".

## Step 8: synthetic tenants

**Why.** Migrations reach staging, the seed never does, so the staging hosts have no tenant unless you made one. Worker credentials (step 9) need the tenants' ids.

**Where.** Your terminal, as `control_plane_login`. First check what exists, as `postgres`: `select id, slug, status from public.organisations;`

```bash
printf 'Control-plane connection string: ' >&2; IFS= read -rs CONTROL_PLANE_DB; echo
export CONTROL_PLANE_DB
export SUPABASE_DB_CA_FILE="<CA_FILE>"
node scripts/provision-tenant.mjs --slug company1 --host company1-staging.terraoi.app \
  --name "<SYNTHETIC_NAME>" --reason "<WHY>" --requested-by "<WHO>"
node scripts/provision-tenant.mjs --slug company2 --host company2-staging.terraoi.app \
  --name "<SYNTHETIC_NAME>" --reason "<WHY>" --requested-by "<WHO>"
node scripts/provision-tenant.mjs --activate --slug company1 --admin-email "<SYNTHETIC_ADMIN_1>" \
  --reason "<WHY>" --requested-by "<WHO>"
node scripts/provision-tenant.mjs --activate --slug company2 --admin-email "<SYNTHETIC_ADMIN_2>" \
  --reason "<WHY>" --requested-by "<WHO>"
unset CONTROL_PLANE_DB
```

The string is `postgresql://control_plane_login:<PASSWORD>@<DB_HOST>:5432/postgres`. The script always verifies the server against the CA file from step 3, whatever `sslmode` the string has, and refuses to connect without that file. Rotate the password afterwards with `\password`.

**Check.** Each provisioning run exits 0 and reports status `provisioning`. Each `--activate` run exits 0 and reports status `active`, a pending admin invitation and no members.

**The first admin.** Use a synthetic address whose inbox you can open. The script sends no email. It prints an invitation link once ([#558](https://github.com/TerraOI/TerraOI/issues/558)): do not paste it into a chat, an issue or a log. The person opens it within 7 days and signs in on that page's host, in the same browser, with exactly that address; that makes them the admin. If the link was lost, the address was wrong or the invitation expired, run `--activate` again: it prints a new link and the old one stops working. It refuses once anyone has joined the tenant.

**After the first sign-in,** open the member list and check that it shows exactly the expected person, before anyone loads a document. If it does not, suspend the tenant.

**Between sessions, disable the login:** as `postgres`, run `alter role control_plane_login nologin;`, and `alter role control_plane_login login;` before the next use.

**To cancel an invitation,** first run `--activate` with an address you control, which revokes the earlier one, and then suspend the tenant. Suspending alone is not enough: a pending invitation can still be redeemed while the tenant is suspended.

## Step 9: worker credentials and the storage key

**Why.** The extraction Worker and the box each prove who they are to the job API with their own token (#134). Only the extraction Worker may hold the storage key (#146, ADR-0011).

1. Issue one credential per executor. Without `OWNER_DB_URL`, the script writes nothing (with it, `SUPABASE_DB_CA_FILE` from step 8 is needed too) and prints the SQL and the token once. Run the SQL as `postgres`, and store the token in the password manager.

   ```bash
   node scripts/worker-credential.mjs issue --label staging-cloud-worker --executor cloud_worker --org <COMPANY1_ID>,<COMPANY2_ID>
   node scripts/worker-credential.mjs issue --label staging-box-company1 --executor local_box --org <COMPANY1_ID>
   ```

2. Set the **cloud** token and the storage key on the extraction Worker, and nowhere else:

   ```bash
   pnpm exec wrangler secret put TOI_WORKER_TOKEN --config workers/wrangler.jsonc --env staging
   pnpm exec wrangler secret put TOI_STORAGE_SERVICE_ROLE_KEY --config workers/wrangler.jsonc --env staging
   ```

   A token is 43 base64url characters. The storage key is the project's service-role key from **Settings → API Keys**. **Unverified:** the code sends it only as `Authorization: Bearer`, so use the legacy `service_role` JWT. Supabase says `sb_secret_…` keys do not belong in that header.

**Check.** `secret list` shows both names. The cron runs every minute. Within two minutes the tail shows a run, and no `job_db_unbound`, `worker_token_missing` or `dispatch_refused`. An idle run writes no `outbox_dispatch` line ([#648](https://github.com/TerraOI/TerraOI/issues/648)). An `index_embed_unwired` line is expected today.

```bash
pnpm exec wrangler secret list --config workers/wrangler.jsonc --env staging
pnpm exec wrangler tail --config workers/wrangler.jsonc --env staging
```

**Closes** T-004 "Worker credentials" and "Extraction Worker storage key".

**Later, for index embeddings:** the extraction Worker calls the gateway since [#694](https://github.com/TerraOI/TerraOI/pull/694). It needs its own `CONFIG_DB` and `BUDGET_DB` bindings (the configs from step 4), `TOI_WORKERS_AI_ACCOUNT_ID` and `TOI_WORKERS_AI_TOKEN`. Until all four are set, index jobs wait and no new document is published. First do the checks in the "Index-stage embedding" row of [production-release.md](production-release.md), for staging. Create a separate Cloudflare token limited to Workers AI on one account; do not reuse the deploy token.

**Later, for the provider health check** ([#1036](https://github.com/TerraOI/TerraOI/issues/1036)): every minute the extraction Worker asks each AI provider and the local box whether it answers, and stores one row for each in `public.provider_health`. It needs:

- its own `CONFIG_DB` binding, as for index embeddings;
- a row in `public.model_providers` for each provider, because a health row must name one. Nothing in the repository adds these rows;
- the providers' credentials. Use `wrangler secret put <NAME> --config workers/wrangler.jsonc --env staging` for each of `TOI_LOCAL_BOX_BASE_URL`, `TOI_LOCAL_BOX_ACCESS_CLIENT_ID`, `TOI_LOCAL_BOX_ACCESS_CLIENT_SECRET`, `TOI_CLAUDE_API_KEY`, `TOI_DEEPSEEK_API_KEY` and `TOI_OPENROUTER_API_KEY` that is in use. `TOI_WORKERS_AI_ACCOUNT_ID` and `TOI_WORKERS_AI_TOKEN` are the ones above.

The box's address is a secret here because the repository is public, and a deploy removes a var that the config does not declare. A provider with a missing value is not checked. The Worker's log names it once a minute as `providers_not_configured`. `provider_health_write_failed` in the log most often means that the provider has no row in `model_providers`.

## Step 10: extraction Worker Supabase URL

Ruled in [#656](https://github.com/TerraOI/TerraOI/issues/656): `TOI_SUPABASE_URL` is a Worker secret. `workers/wrangler.jsonc` no longer declares it as a var. Until it has a value, no upload can be read.

Set it only after the deploy that removes the var has finished. While a deployed config still declares `TOI_SUPABASE_URL` as a var, the next `deploy-staging.yml` deploy of that config replaces a secret of the same name with the empty var.

```bash
pnpm exec wrangler secret put TOI_SUPABASE_URL --config workers/wrangler.jsonc --env staging
pnpm exec wrangler secret put TOI_SUPABASE_URL --config workers/wrangler.jsonc --env production
```

**Closes** T-004 "Extraction Worker Supabase URL".

## Step 11: Microsoft Entra

**Where.** Microsoft Entra admin center, then Supabase.

1. **App registrations → New registration.** Platform **Web**. The redirect URI is Supabase's, not a tenant host: `https://<STAGING_PROJECT_REF>.supabase.co/auth/v1/callback`.
2. Add the optional claim `xms_edov` in the manifest, as the [Supabase Azure guide](https://supabase.com/docs/guides/auth/social-login/auth-azure) shows. The code links only a verified address.
3. Create a client secret. Copy its **Value** and note the expiry.
4. Supabase → **Authentication → Providers → Azure**: enable it, and enter the application (client) id, the secret and, for a single organization, the tenant URL.

**Check.** The provider shows as enabled. A real sign-in needs steps 6 and 8.

**Closes** T-004 "Entra (Microsoft) app registration". No Worker holds this secret.

## Step 12: email

**Ready now:** choose the sending domain, verify it with the provider, and publish SPF, DKIM and DMARC records in the `terraoi.app` zone. The merged adapter is for Postmark. Keep its server token in the password manager. The app Worker reads three values to send invitations ([#558](https://github.com/TerraOI/TerraOI/issues/558)): the secret `POSTMARK_SERVER_TOKEN`, and `EMAIL_FROM_ADDRESS` and `EMAIL_SENDING_DOMAIN`. The address must be on that domain. Set the token with `wrangler secret put` once the domain is verified. Until all three are set, an invitation is recorded and the page says that the email was not sent.

**Inviting fails on staging until the new app Worker is deployed.** Migration `20261224060000_invitation_token.sql` replaces `invite_member_v1` with a version that needs the token hash, and a deploy applies migrations before it deploys the Workers. That Worker deploy is blocked by the missing zone ([#396](https://github.com/TerraOI/TerraOI/issues/396), [step 1](#step-1-restore-the-cloudflare-zone)). Until it succeeds, the old Worker cannot invite a member, and no invitation can be claimed. Signing in still works for existing members.

**Who sends sign-in email (owner, 2026-12-22):** for now, Supabase Auth sends the sign-in link and the password reset, through your own SMTP. The merged code already asks it to (`/auth/v1/otp`, `/auth/v1/recover`). The app itself sends only invitations. This is an interim exception to the [#64](https://github.com/TerraOI/TerraOI/issues/64) ruling that the app sends every email.

**Then set up SMTP:** in Supabase, open the **Authentication** email settings, enable custom SMTP, and enter the provider's SMTP host, port and credentials and a sender address on the verified domain. Type them into the dashboard only. Without custom SMTP, Supabase's built-in sender reaches only members of the project's team, two messages an hour.

**Check.** The domain shows as verified at the provider. One link to a team address is enough for the delivery check in [#528](https://github.com/TerraOI/TerraOI/issues/528), once steps 6 and 8 allow a sign-in request.

**Part of** T-004 "Email transport"; the box stays open until a Worker reads the key.

## Step 13: local box

The box has two separate jobs (plan §13).

- **OCR worker, outbound only.** Set `TOI_JOB_API_BASE_URL` to `https://company1-staging.terraoi.app`, `TOI_WORKER_TOKEN` to the **box** token from step 9, `OCR_COMMAND` to the installed engine, and `TOI_OBJECT_ORIGIN` to the staging Supabase project's address (`https://<project-ref>.supabase.co`, no path), all in the box's own secret store. `TOI_OBJECT_ORIGIN` must be the origin of the extraction Worker's `TOI_SUPABASE_URL`: the box downloads documents from nowhere else ([#645](https://github.com/TerraOI/TerraOI/issues/645)). See [localbox/README.md](../../localbox/README.md). Its run command needs `tsx`, which this repository does not install. Do not put Cloudflare Access in front of the staging host: the client sends no Access headers.
- **Model server, inbound.** Create a Cloudflare Tunnel to it, and an Access application with a **service token** for staging. Record both in the password manager. The app Worker reads them as `TOI_LOCAL_BOX_BASE_URL` (the tunnel address, `https` only), `TOI_LOCAL_BOX_ACCESS_CLIENT_ID` and `TOI_LOCAL_BOX_ACCESS_CLIENT_SECRET`. No route uses them until T-117 PR-6a, so they can wait until then.

**Check.** With `--once` and an empty queue, the worker prints a `no_work` line and exits 0; a missing token, `OCR_COMMAND` or `TOI_OBJECT_ORIGIN` exits 1. A **wrong** token also looks like an empty queue, and a wrong `TOI_OBJECT_ORIGIN` shows only as `object_url_refused` on a job, so the real proof is one completed job. For the tunnel, a request to its health path is refused without the service token.

**Closes** T-004 "Local box".

## Step 14: Claude key

Create the Anthropic account with a spend limit, and a key for staging only. Keep it in the password manager. The app Worker reads it as `TOI_CLAUDE_API_KEY` ([D-7](../tasks/T-117-chat-composition.md)). No route uses it until T-117 PR-6a, so it can wait until then.

**Check.** This names each expected provider secret the app Worker still lacks, from steps 13 and 14 and the other providers. It prints no value, and a missing one does not fail it ([production-release.md](production-release.md) step 2 explains the output).

```bash
pnpm exec wrangler secret list --env staging | node scripts/check-release-preflight.mjs --env staging --secrets -
```

**Part of** T-004 "Claude verifier"; the box stays open until the secret is set.

## Step 15: GitHub protections

**The owner decided on 2026-12-22** that this repository stays **public** until the build and the proof of concept are complete, and then becomes private.

**Now, while it is public.** Rulesets work on the Free plan. The owner created `protect-main` on 2026-12-25, as T-004 describes. Everything pushed, and every issue, pull request and Actions log, is readable by anyone. AGENTS §4 rules 6 and 7 (no secrets, no real client documents) are therefore the only barrier.

**Later, when it goes private.** Do these in order, because GitHub [ignores environment secrets and protection rules](https://docs.github.com/en/actions/how-tos/deploy/configure-and-manage-deployments/manage-environments) in a private repository on the Free plan. All five staging secrets are environment secrets, so `deploy-staging.yml` would skip the deploy without failing.

1. Upgrade the organization to GitHub Team.
2. As an admin: **Settings → Danger Zone → Change visibility → Make private**, through the last confirmation.
3. Check it: signed out, `https://github.com/TerraOI/TerraOI` answers 404 (the settings page always does, so it proves nothing). The command below prints `private`.
4. Confirm the `staging` environment still lists its five secrets, the ruleset is still active, and a `Deploy staging` run deploys and does not skip.
5. Replace the Cloudflare and Supabase deploy credentials. Copies made while it was public stay out there.

```bash
gh api repos/TerraOI/TerraOI --jq .visibility
```

**Check.** The first command lists the ruleset; the second prints `true`.

```bash
gh api repos/TerraOI/TerraOI/rulesets --jq '.[].name'
gh api repos/TerraOI/TerraOI/branches/main --jq .protected
```

**Closes** T-004 "Branch protection" now, and "Make the repository private" later. "Check environment support" is answered while the repository is public (the `staging` environment holds the five secrets and admits only `main`) and is checked again at step 4 above.

## Step 16: record the evidence

Add a row to the current `docs/status/YYYY-Www.md`: which names exist (never values or ids), the green `Deploy staging` run, and each check's result. Tick the T-004 boxes in the same pull request. The owed staging runs at the top of T-004 can then start.

## Environment inventory

Every name that non-test code in `src/`, `workers/` and `localbox/` reads. `scripts/env-inventory.test.mjs` fails when a name is missing here, when a row names something no code reads, or when "Where" omits a Worker whose production config declares the name. It follows an environment object through a renamed variable, but not through a function argument or an object of another name. "App" is `terraoi-web-staging`, "extraction" is `terraoi-extraction-staging`, "box" is the OCR process.

| Name | Where | Kind | Required | Read in | When unset |
|---|---|---|---|---|---|
| `SUPABASE_URL` | App | Secret (step 5) | Yes | [identity/adapters.ts](../../src/platform/identity/adapters.ts), [brand-source.ts](../../src/platform/branding/brand-source.ts), [postgrest-base.ts](../../src/platform/chat/postgrest-base.ts) | Host lookup throws: sign-in is `unavailable`, tenant pages fail, branding falls back to TerraOI's |
| `SUPABASE_ANON_KEY` | App | Secret (step 5) | Yes | [identity/adapters.ts](../../src/platform/identity/adapters.ts), [brand-source.ts](../../src/platform/branding/brand-source.ts), [chat/adapters.ts](../../src/platform/chat/adapters.ts) | As above; tenant RPCs refuse as `not_configured`. A privileged key counts as unset |
| `IDENTITY_SESSION_KEY` | App | Secret, ≥ 32 characters | Yes | [identity/adapters.ts](../../src/platform/identity/adapters.ts) | Sign-in is `unavailable`: no CSRF token or login state can be signed |
| `SESSION_TOKEN_KEY` | App | Secret, ≥ 32 characters | Yes | [identity/adapters.ts](../../src/platform/identity/adapters.ts) | No token cipher: the login page shows `unavailable` and no form |
| `SESSION_TOKEN_KEY_PREVIOUS` | App | Secret, ≥ 32 characters | No, rotation only | [identity/adapters.ts](../../src/platform/identity/adapters.ts) | Normal. During a rotation, sessions sealed with the old key cannot be read, so keep it set for at least 8 hours ([ADR-0003 §6a](../decisions/0003-session-and-identity-carrier.md)) |
| `SESSION_DB` | App | Hyperdrive | Yes | [identity/adapters.ts](../../src/platform/identity/adapters.ts) | No session store: nobody is signed in, and the login page shows `unavailable` |
| `IDENTITY_RATE_LIMITER` | App | Rate limiter, declared: 5 per 60 s per email from one client IP ([#547](https://github.com/TerraOI/TerraOI/issues/547)) | Yes | [identity/adapters.ts](../../src/platform/identity/adapters.ts) | The limiter call throws and every sign-in request is `unavailable` |
| `IDENTITY_IP_RATE_LIMITER` | App | Rate limiter, declared: 120 per 60 s per `CF-Connecting-IP`, checked first ([#547](https://github.com/TerraOI/TerraOI/issues/547)) | Yes | [identity/adapters.ts](../../src/platform/identity/adapters.ts) | The limiter call throws and every sign-in request is `unavailable` |
| `IDENTITY_EMAIL_RATE_LIMITER` | App | Rate limiter, declared: 30 per 60 s per email across all client IPs, checked last ([#547](https://github.com/TerraOI/TerraOI/issues/547)) | Yes | [identity/adapters.ts](../../src/platform/identity/adapters.ts) | The limiter call throws and every sign-in request is `unavailable` |
| `POSTGREST_BASE_URL` | App | Var | No, leave unset | [admin-adapters.ts](../../src/platform/tenancy/admin-adapters.ts), [forms/adapters.ts](../../src/platform/forms/adapters.ts) | Admin and forms use `SUPABASE_URL` + `/rest/v1`. When set, it receives users' access tokens |
| `POSTMARK_SERVER_TOKEN` | App | Secret (step 12) | To email invitations | [invitation-email.ts](../../src/platform/tenancy/invitation-email.ts) | An invitation is recorded and the admin sees that the email was not sent |
| `EMAIL_FROM_ADDRESS` | App | Var, **not declared**; an address on the sending domain | To email invitations | [invitation-email.ts](../../src/platform/tenancy/invitation-email.ts) | As above |
| `EMAIL_SENDING_DOMAIN` | App | Var, **not declared**; the domain verified with the provider | To email invitations | [invitation-email.ts](../../src/platform/tenancy/invitation-email.ts) | As above |
| `JOB_DB` | App and extraction | Hyperdrive | Yes | [job-adapters.ts](../../workers/job-adapters.ts), [mint-object-url.ts](../../workers/mint-object-url.ts), [scheduled.ts](../../workers/scheduled.ts) | App: `/api/jobs/*` answers 503. Extraction: the cron skips with `job_db_unbound`, no object URL is minted, and `/api/jobs/object-url` answers 503 |
| `OBJECT_URL_MINT` | App | Service binding, declared | Yes | [job-adapters.ts](../../workers/job-adapters.ts) | `/api/jobs/object-url` answers 503, so the box cannot fetch a document |
| `CONFIG_DB` | App and extraction | Hyperdrive | Extraction: for index embeddings and the provider health check (step 9). App: not yet, no route calls it | [gateway/bundle.ts](../../src/platform/gateway/bundle.ts) | No provider is checked (`config_db_unbound`). The provider-switch and expert-release readers, which take the same binding, refuse |
| `BUDGET_DB` | App and extraction | Hyperdrive | Extraction: for index embeddings (step 9). App: not yet, no route calls it | [ledger-sql.ts](../../src/platform/budgets/ledger-sql.ts) | No meter: every metered model call is refused |
| `RUN_AUDIT_DB` | App | Hyperdrive | For chat; chat also commits its runs here when no gateway is bound (#810 E3) | [production-bundle.ts](../../src/platform/gateway/production-bundle.ts), [chat/adapters.ts](../../src/platform/chat/adapters.ts) | No gateway bundle: chat answers `unavailable` (#831). The only answer the database stores without a run-audit commit is a claim-free `unavailable` (#628) |
| `INQUIRY_DB` | App | Hyperdrive | For the pilot form | [site/adapters.ts](../../src/platform/site/adapters.ts) | The form answers a generic 503 |
| `INQUIRY_RATE_LIMITER` | App | Rate limiter, declared | For the pilot form | [site/adapters.ts](../../src/platform/site/adapters.ts) | The form answers a generic 503 |
| `INQUIRY_IP_HMAC_KEY` | App | Secret, not empty | For the pilot form | [site/adapters.ts](../../src/platform/site/adapters.ts) | The form answers a generic 503 |
| `TURNSTILE_SECRET` | App | Secret | For the pilot form | [site/adapters.ts](../../src/platform/site/adapters.ts) | Every submission is refused with 400 "Verification failed" |
| `TURNSTILE_SITE_KEY` | App | Var, declared empty | For the pilot form | [page.tsx](../../src/app/page.tsx) | The widget fails, so the form cannot be sent |
| `TOI_WORKER_TOKEN` | Extraction and box, **different tokens** | Secret; box environment | Yes | [scheduled.ts](../../workers/scheduled.ts), [cli.ts](../../localbox/cli.ts), [localbox/ocr-pull.ts](../../localbox/ocr-pull.ts) | Extraction: outbox and publish skip with `worker_token_missing`. Box: exits 1 |
| `TOI_STORAGE_SERVICE_ROLE_KEY` | Extraction **only** | Secret | Yes | [object-signing.ts](../../workers/object-signing.ts) | URL signing answers `not_configured`: no document can be read |
| `TOI_SUPABASE_URL` | Extraction | Secret ([#656](https://github.com/TerraOI/TerraOI/issues/656)) | Yes | [object-signing.ts](../../workers/object-signing.ts) | As above; an empty string counts as unset |
| `TOI_STORAGE_BUCKET` | Extraction | Var, declared `knowledge` | Yes | [object-signing.ts](../../workers/object-signing.ts) | As above |
| `TOI_WORKERS_AI_ACCOUNT_ID` | App and extraction | Var | Extraction: for index embeddings (step 9). App: not yet, no route calls it until T-117 PR-6a | [gateway/embed.ts](../../src/platform/gateway/embed.ts), [production-bundle.ts](../../src/platform/gateway/production-bundle.ts) | No embedder is built, so index jobs wait. App: chat skips Workers AI |
| `TOI_WORKERS_AI_TOKEN` | App and extraction | Secret, limited to Workers AI on one account | Extraction: for index embeddings (step 9). App: not yet, as above | [gateway/embed.ts](../../src/platform/gateway/embed.ts), [production-bundle.ts](../../src/platform/gateway/production-bundle.ts) | As above |
| `TOI_LOCAL_BOX_BASE_URL` | App and extraction | Var, `https` only; on the extraction Worker set it as a secret | Extraction: for the health check (step 9). App: not yet, no route calls it until T-117 PR-6a | [production-bundle.ts](../../src/platform/gateway/production-bundle.ts), [provider-probes.ts](../../src/platform/gateway/provider-probes.ts) | Chat skips the box, so restricted content is `unavailable`. Extraction: this provider is not checked |
| `TOI_LOCAL_BOX_ACCESS_CLIENT_ID` | App and extraction | Secret | Extraction: for the health check (step 9). App: not yet, no route calls it until T-117 PR-6a | [production-bundle.ts](../../src/platform/gateway/production-bundle.ts), [provider-probes.ts](../../src/platform/gateway/provider-probes.ts) | As above. Extraction: this provider is not checked |
| `TOI_LOCAL_BOX_ACCESS_CLIENT_SECRET` | App and extraction | Secret | Extraction: for the health check (step 9). App: not yet, no route calls it until T-117 PR-6a | [production-bundle.ts](../../src/platform/gateway/production-bundle.ts), [provider-probes.ts](../../src/platform/gateway/provider-probes.ts) | As above. Extraction: this provider is not checked |
| `TOI_CLAUDE_API_KEY` | App and extraction | Secret | Extraction: for the health check (step 9). App: not yet, no route calls it until T-117 PR-6a | [production-bundle.ts](../../src/platform/gateway/production-bundle.ts), [provider-probes.ts](../../src/platform/gateway/provider-probes.ts) | Chat skips Claude, the first verifier. Extraction: this provider is not checked |
| `TOI_DEEPSEEK_API_KEY` | App and extraction | Secret | Extraction: for the health check (step 9). App: not yet, no route calls it until T-117 PR-6a | [production-bundle.ts](../../src/platform/gateway/production-bundle.ts), [provider-probes.ts](../../src/platform/gateway/provider-probes.ts) | Chat skips DeepSeek (public content only). Extraction: this provider is not checked |
| `TOI_OPENROUTER_API_KEY` | App and extraction | Secret | Extraction: for the health check (step 9). App: not yet, no route calls it until T-117 PR-6a | [production-bundle.ts](../../src/platform/gateway/production-bundle.ts), [provider-probes.ts](../../src/platform/gateway/provider-probes.ts) | Chat skips OpenRouter (public content only). Extraction: this provider is not checked |
| `TOI_JOB_API_BASE_URL` | Box | Environment | Yes | [cli.ts](../../localbox/cli.ts), [localbox/ocr-pull.ts](../../localbox/ocr-pull.ts) | Exits 1 before any connection |
| `OCR_COMMAND` | Box | Environment | Yes | [cli.ts](../../localbox/cli.ts), [box-extractor.ts](../../localbox/box-extractor.ts) | Exits 1 before any connection |
| `TOI_OBJECT_ORIGIN` | Box | Environment, an `https` origin with no path | Yes | [cli.ts](../../localbox/cli.ts), [localbox/ocr-pull.ts](../../localbox/ocr-pull.ts) | Exits 1 before any connection, also when badly formed |

Not in the table, on purpose: `NODE_ENV` and `TERRAOI_DEV_HOST` matter only to `next dev`; `ASSETS` and `WORKER_SELF_REFERENCE` are declared for the OpenNext adapter; `CONTROL_PLANE_DB` and `OWNER_DB_URL` are read only by owner scripts and are never bound to a Worker.
