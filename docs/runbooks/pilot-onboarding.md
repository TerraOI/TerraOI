# Pilot onboarding (plan §20.3 week 4, §20.8)

**Status of this runbook: prepared; never executed against a real person or a production tenant.** Every `OWNER` line below needs a Company1 roster, a provisioned tenant, a verified sender, or a production write — plan §20.8 and AGENTS §6 bar an agent from those. Every `AGENT` line names a command or packet path that exists on `main`, or the missing piece that blocks it. The staging rehearsal this runbook describes is **owed**, not waived ([COORDINATION §6a](../COORDINATION.md)): staging is down ([#396](https://github.com/TerraOI/TerraOI/issues/396), open: the zone exists, but the deploy's Cloudflare account or token cannot see it), and the rehearsal has not been run. Refreshed against `origin/main` at `1e378c7` on 2026-12-22.

**Data rule:** no pilot user's name, email, role list, client project code or document title appears in this file. Synthetic seed identities only (`owner1@company1.test`, `field2@company1.test`, `owner2@company2.test` in [supabase/seed.sql](../../supabase/seed.sql)). Real roster ids stay outside git as opaque `P-01`… mappings (AGENTS §4.7). That mapping is **proposed, not ruled**: the [T-406 packet](../tasks/T-406-pilot-onboarding.md)'s "Assumed, decision owed: How pilot users are referenced in the repository".

Placeholders are `<LIKE_THIS>`. Binding names yes; credentials and connection strings no (AGENTS §4.6).

## What this runbook never does

- Invite a real user, create a real membership, or provision a production tenant.
- Invent a second invite path, a second provisioning script, or hand-run SQL that creates memberships ([T-406](../tasks/T-406-pilot-onboarding.md) Must not edit; plan §13: one durable mechanism per workflow).
- Grant a platform admin operational access to a tenant (F05).

## End-to-end sequence

| # | Step | Who | Precondition (packet / T-004 / open PR) | Today |
|---|---|---|---|---|
| 1 | Add the rehearsal host `company3-staging.terraoi.app` **together** to DNS and `wrangler.jsonc` `env.staging.routes` | `OWNER` (DNS) + supervisor (route PR; `wrangler.jsonc` is protected) | [T-004](../tasks/T-004-infrastructure.md) "Cloudflare: proxied DNS for staging tenant hosts" line; packet ruling S8 | **Planned** — no `company3` route in `wrangler.jsonc`; staging down (#396) |
| 2 | Provision the third synthetic tenant with `scripts/provision-tenant.mjs` (command below) | `AGENT` prepares the call; `OWNER` runs it against staging | [T-304](../tasks/T-304-kill-switch-provisioning.md): `provision_tenant_v1` and the script **merged** ([#193](https://github.com/TerraOI/TerraOI/pull/193)); T-004 "Control-plane login" line | **Ready on main; not run** — needs the owner's `CONTROL_PLANE_DB` and step 1. The tenant it creates stays `provisioning` with no membership (F05; `100_lifecycle_switches` test 79f) until step 2b |
| 2b | Activate the tenant and invite its first synthetic admin with `scripts/provision-tenant.mjs --activate` (command below) | `AGENT` prepares the call; `OWNER` runs it against staging | T-304: `activate_tenant_v1` ([#460](https://github.com/TerraOI/TerraOI/issues/460), [ADR-0025](../decisions/0025-tenant-activation-and-first-admin.md)) | **Not run** — needs step 2. The person becomes the admin only by signing in on the host with that address, within 7 days |
| 3 | Set the tenant's brand with `scripts/set-tenant-brand.mjs` ([steps below](#step-3-the-tenants-brand)) | `AGENT` prepares the brand file; `OWNER` runs it against staging | [T-103](../tasks/T-103-tenant-shell-brand.md): `set_tenant_brand_v1` ([#560](https://github.com/TerraOI/TerraOI/issues/560), [ADR-0012](../decisions/0012-control-plane-role.md)); the brand loader [#150](https://github.com/TerraOI/TerraOI/pull/150) and the tenant shell [#173](https://github.com/TerraOI/TerraOI/pull/173), both **merged** | **Not run**. Needs step 2 only, not a signed-in admin. Set it before step 5, so that the first pages and emails a person gets carry the brand. No tenant admin can set a brand during the pilot |
| 4 | Create one project and one collection the pilot corpus will attach to | `AGENT` via the T-202 / T-111b RPCs | [T-202](../tasks/T-202-tenant-admin.md): `create_project_v1` (`20261120215000_tenant_admin_rpc.sql`, [#179](https://github.com/TerraOI/TerraOI/pull/179) **merged**); [T-111b](../tasks/T-111b-collection-admin-rpc.md): `create_collection_v1` (`20261110120000_collection_admin.sql`) | **Blocked** — both RPCs are on `main`, but each needs an active `company3` member holding `projects.admin` / `knowledge.admin`: the admin from step 2b, after their first sign-in |
| 5 | Invite both synthetic users through T-201's path (never a new one) | `AGENT` | `invite_member_v1` (`20261121190000_tenant_invitations.sql`) is on `main`; [T-201](../tasks/T-201-auth-methods.md) PR-1 [#181](https://github.com/TerraOI/TerraOI/pull/181) **merged**, the invite claim `redeem_invitation_v1` [#510](https://github.com/TerraOI/TerraOI/pull/510) **merged** (it runs at sign-in); email transport [T-105](../tasks/T-105-email-transport.md) ([#139](https://github.com/TerraOI/TerraOI/pull/139) **merged**) + T-004 "Email transport" line | **Blocked** — `invite_member_v1` needs an active `company3` admin (step 2b, after their first sign-in). The app emails the invitation link ([#558](https://github.com/TerraOI/TerraOI/issues/558)); the invitee opens it and signs in with that address, and the claim makes them `active`. No verified sender yet, so the page says that the email was not sent |
| 6 | First sign-in on the **exact** rehearsal host | `AGENT` observes; `OWNER` holds no real roster here | [T-102](../tasks/T-102-magic-link-signin.md) on `main` (login [#172](https://github.com/TerraOI/TerraOI/pull/172) merged); staging evidence still owed | **Blocked** — the app refuses a tenant that is not `active`, so step 2b comes first; the first person to sign in is the admin it invited. Staging is down (#396). Both sign-in limiters are declared in `wrangler.jsonc` ([#547](https://github.com/TerraOI/TerraOI/issues/547)) |
| 7 | Corpus visibility: the tenant answers from its own collection and refuses the other tenant's | `AGENT` | Upload routes wired through `uploadDepsForRequest` (`src/platform/knowledge/upload-adapters.ts:91`); [T-114](../tasks/T-114-search-corpus.md) SQL [#160](https://github.com/TerraOI/TerraOI/pull/160), client [#162](https://github.com/TerraOI/TerraOI/pull/162), chat skeleton [#178](https://github.com/TerraOI/TerraOI/pull/178), job API [#149](https://github.com/TerraOI/TerraOI/pull/149) all **merged** | **Planned** — no corpus on staging ([T-315](../tasks/T-315-staging-corpora-eval-cases.md)); no chat answer ([T-117](../tasks/T-117-chat-composition.md), [#297](https://github.com/TerraOI/TerraOI/issues/297)) |
| 8 | Reviewer accounts for [T-303](../tasks/T-303-eval-review-view.md) | `OWNER` names UAV/GPR reviewers; `AGENT` does not invent people | plan §18.3 "Still open"; §20.8 row 7; packet "The split" row 2 | **Planned** — owner roster |

Step 2, synthetic values only (`OWNER`-run; `CONTROL_PLANE_DB` comes from the owner's password manager and is never pasted into a chat or this repo):

```sh
node scripts/provision-tenant.mjs --slug company3 --host company3-staging.terraoi.app \
  --name <synthetic> --reason <owner-set> --requested-by <owner-set> [--service <service-key>]
```

Step 2b, synthetic values only, with the same credential:

```sh
node scripts/provision-tenant.mjs --activate --slug company3 --admin-email <synthetic-admin-address> \
  --reason <owner-set> --requested-by <owner-set>
```

After step 2b, follow the first-admin checks in [staging-bring-up.md](staging-bring-up.md#step-8-synthetic-tenants): disable the login, and check the member list after the first sign-in, before any document is loaded.

Re-read `node scripts/provision-tenant.mjs --help` before running it: [#434](https://github.com/TerraOI/TerraOI/pull/434) (merged) refuses a wrongly cased `--timezone` (e.g. `europe/london`) and rewords the locale error; its flags are unchanged.

### Step 3: the tenant's brand

The owner sets the brand, with the same credential as steps 2 and 2b (owner decision on [#560](https://github.com/TerraOI/TerraOI/issues/560)). `put_tenant_brand_v1` is not for this: it needs a member with `brand.admin`, no provisioned role has that, and it is granted to nobody.

1. In a folder **outside this repository**, put the logo, the favicon if there is one, and a file `brand.json`. For the rehearsal every value is synthetic. A real client's brand is client data and never enters the repository (AGENTS §4.7).

   ```json
   {
     "mode": "customer",
     "displayName": "Company3 Surveys",
     "legalName": "Company3 Surveys Ltd",
     "descriptor": "Operational Intelligence",
     "tagline": "",
     "reportOwner": "Company3 Surveys",
     "emailSenderName": "Company3 Surveys",
     "emailReplyTo": "help@company3.example",
     "documentPrefix": "CO3",
     "supportLabel": "Contact your workspace administrator",
     "supportUrl": "https://support.company3.example/",
     "primary": "#183B66",
     "onPrimary": "#FFFFFF",
     "accent": "#637D99",
     "logo": "logo.svg",
     "favicon": "favicon.ico"
   }
   ```

   `mode` is `customer`, or `powered` to show the TerraOI attribution. `legalName`, `emailReplyTo`, `supportUrl`, `logo` and `favicon` may be left out. The rest is required.

   Use a PNG logo if it must appear in emails. Outlook does not show SVG, and Gmail not reliably, so with an SVG logo the emails carry the client's name only.
2. Check it. Without `--apply` nothing is sent and no credential is needed:

   ```sh
   node scripts/set-tenant-brand.mjs --slug company3 --brand <folder>/brand.json \
     --reason <owner-set> --requested-by <owner-set>
   ```

   It refuses any brand that the app's pages or emails would refuse and names every problem it finds. Otherwise it shows each value, and each file's size and SHA-256.
3. Compare what it shows with what the client approved.
4. Set `CONTROL_PLANE_DB` and `SUPABASE_DB_CA_FILE` as for step 2, and run the same command with `--apply`. It prints the new brand version. If the database refuses, the earlier brand is unchanged.
5. Once the tenant is active (step 2b), open its sign-in page and check the name, the colors and the logo. If the page shows TerraOI's own brand, the app did not accept the tenant's: stop, and file it against T-103.

To correct a brand, change the file and repeat from 2. Each run replaces the whole brand and makes a new version, so keep the file. Each run also leaves a record of the login, the requester, the reason and the version, which `postgres` can read in `toi_control.tenant_brand_events`.

## Owner-step table (named blockers)

| Owner step | Blocker | What "done" looks like |
|---|---|---|
| Company1 pilot roster + initial projects | plan §18.3 "Still open"; packet "The split" row 1 | Opaque `P-01`… list held outside git; project codes never committed |
| Named UAV / GPR eval reviewers | plan §18.3 "Still open"; §20.8 row 7; packet "The split" row 2 | Accounts exist on the rehearsal tenant; T-303 can grant without inventing names |
| Real invites only after M1-PILOT sign-off | packet ruling S8; plan §15.2 | Gate row in `docs/status/`; no soft pre-gate unless recorded as a deviation |
| `company3` DNS + route, together | T-004 DNS line (owner) + a supervisor route PR (S8) | `company3-staging.terraoi.app` resolves and routes to the staging Worker |
| Provisioning credential | T-004 "Control-plane login" line | The owner can run steps 2, 2b and 3 |
| Verified sender + SPF/DKIM/DMARC | T-004 "Email transport ([#64](https://github.com/TerraOI/TerraOI/issues/64), T-105)" line | The app sends invitations through T-105 once the sender is configured (#558); bounces are checked by the owner in Postmark ([support-path.md](support-path.md#an-invitation-that-did-not-arrive)) |
| Sign-in rate limit and its bindings | [#547](https://github.com/TerraOI/TerraOI/issues/547) | `wrangler.jsonc` declares `IDENTITY_IP_RATE_LIMITER` (120 per 60 s per client IP), `IDENTITY_RATE_LIMITER` (5 per 60 s per email from one client IP) and `IDENTITY_EMAIL_RATE_LIMITER` (30 per 60 s per email across all IPs); the owner confirms the namespace ids |
| Staging deploy usable again | [#396](https://github.com/TerraOI/TerraOI/issues/396) (open) | A green `deploy-staging` run of this tree |
| Production tenant (never this rehearsal) | AGENTS §6; plan §20.8; packet "What this packet never does" | Out of this runbook's scope; listed so nobody confuses the two |

## Stop conditions

- Any step would require a real email address, person name or client document title in the repository → **stop** (AGENTS §4.7).
- `provision_tenant_v1` is being aimed at production → **stop** (AGENTS §6).
- The invited membership is `invited` or `removed` and the surface shows anything other than the generic no-access page → file against T-102/T-201; do not weaken the check.
- The platform admin who provisioned the tenant resolves a tenant context → file against T-304; that is the F05 regression this sequence exists to catch.

## What is still missing before this runbook is executable

1. The owner's activation run (step 2b). `toi_control.activate_tenant_v1` exists ([#460](https://github.com/TerraOI/TerraOI/issues/460)), and it has not been run on staging. Hand-run SQL is never a substitute.
2. A green staging deploy (#396), the sign-in rate limiter binding (#547), and the verified sender with its three Worker values ([staging-bring-up.md](staging-bring-up.md#step-12-email) step 12): an invitee needs the emailed link to join (#558).
3. The `company3` route and DNS (S8), and the owner's control-plane login.
4. A staging corpus (T-315) and a chat answer (T-117, #297) for step 7.
5. The owner's roster and reviewers (plan §18.3) before any non-synthetic invite is contemplated (S8, §15.2).
