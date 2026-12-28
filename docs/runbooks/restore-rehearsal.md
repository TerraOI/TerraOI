# Staging restore rehearsal (plan §16 Operations row, §17.2 step 3)

**Status: prepared, not run — owed, not waived.** Two things block every run today, and both are named rather than worked around:

1. Staging is not fully up. `deploy-staging.yml` last deployed the staging web Worker in [run 45855095944](https://github.com/TerraOI/TerraOI/actions/runs/45855095944) (2026-11-26); since 2026-12-03 that step fails with "Could not find zone for `terraoi.app`" ([#396](https://github.com/TerraOI/TerraOI/issues/396): the zone exists, so the likely cause is the Cloudflare account or the token's scope, an owner step on T-004; for example [run 51152204092](https://github.com/TerraOI/TerraOI/actions/runs/51152204092), 2026-12-22), so there is no current staging app to restore behind ([COORDINATION §6a](../COORDINATION.md): a rehearsal that could not run is recorded as owed).
2. There is no realistic corpus to restore. The upload path on `main` is no longer the `null` seam this line first named (`src/platform/knowledge/upload-adapters.ts` now wires Supabase Storage under the user's token), but no document has been recorded as ingested into staging ([T-315](../tasks/T-315-staging-corpora-eval-cases.md)'s upload is owed). A rehearsal now would exercise rows and auth only, and would report a coverage it does not have.

pgTAP and `pg_dump`/`psql` against a real Postgres also do not run on this machine — no Docker, so CI's `database` job is the only venue (FAQ-0009). Everything below is the procedure the owner runs, with the exact commands, plus the assertions that make the run mean something.

## Why a restore rehearsal rather than a backup check

A backup proves bytes exist. This rehearsal proves four things the plan cares about: the migration sequence replays in order, auth dependencies come back with the rows, object references still resolve, and **permission state and tenancy survive the round trip**. §16's row is "restore to an isolated environment"; the isolation is what makes it safe to run at all.

## Credentials: never on the command line · `OWNER`

No command below carries a password or a connection string that holds one: a value typed into a command lands in shell history and in the process list (AGENTS §4). The connection details live in a `pg_service.conf` with **no password in it**, and each password is read without echo into a variable that only the one command sees:

```ini
# <WORK>/pg_service.conf — hosts, ports, databases and users only; no `password=` line
[toi_staging_owner]
host=<STAGING_DB_HOST>
port=<STAGING_DB_PORT>
dbname=postgres
user=<STAGING_DB_OWNER_USER>
sslmode=verify-full
sslrootcert=<STAGING_CA_FILE>

[toi_rehearsal]
host=<REHEARSAL_DB_HOST>
port=<REHEARSAL_DB_PORT>
dbname=postgres
user=<REHEARSAL_DB_OWNER_USER>
sslmode=verify-full
sslrootcert=<REHEARSAL_CA_FILE>
```

```bash
export PGSERVICEFILE=<WORK>/pg_service.conf
# printf + `IFS= read -rs` works in bash and zsh (zsh's `read -p` reads a coprocess instead)
printf 'Staging owner DB password: ' >&2; IFS= read -rs STAGING_PW; echo
printf 'Rehearsal DB password: ' >&2; IFS= read -rs REHEARSAL_PW; echo
```

`<STAGING_CA_FILE>` and `<REHEARSAL_CA_FILE>` are the CA certificates of the two projects ([staging-bring-up.md](staging-bring-up.md) step 3 says where to get one). With `verify-full`, `psql` checks the server's certificate and host name before it sends the login. Do not lower it to `require` to get past an error.

`toi_staging_owner` is the staging project's direct owner connection (not the Hyperdrive `SESSION_DB` login — `toi_session_worker` cannot dump the full schema); `toi_rehearsal` is the isolated project's owner connection. Both are owner connections, never Hyperdrive worker roles. The passwords live in the password manager, never in this file, a shell history file, `pg_service.conf`, or a log (AGENTS §4.6). A `PGPASSFILE` (mode `0600`, outside the repository, deleted after the run) is an acceptable alternative to the two variables. Run `unset STAGING_PW REHEARSAL_PW` when the rehearsal ends.

## Step 0 — write down who has access now · `OWNER`

A restore brings back everything that was taken away after the backup: a revoked document, an erased person, a removed member ([#1073](https://github.com/TerraOI/TerraOI/issues/1073)). The list made here is what takes it away again.

**Do this before the restore, on the database that is given up.** First stop everything that writes to it, so that nothing changes after the list.

```bash
PGPASSWORD="$STAGING_PW" psql -X -v ON_ERROR_STOP=1 -At -d "service=toi_staging_owner" \
  -c "select toi_control.export_access_list_v1()" > <WORK>/access-list.json
```

The list holds ids, keys and times, and no name or text. Keep it with the dump, and delete it with the dump.

**If that database cannot be read, the restore stays closed until the owner decides.** Without the list nobody knows what was revoked or erased after the backup.

## Step 1 — capture · `OWNER` (credentials) + `AGENT` (the command)

```bash
PGPASSWORD="$STAGING_PW" pg_dump --format=custom \
  --file=<WORK>/staging-$(date -u +%Y%m%dT%H%M%SZ).dump "service=toi_staging_owner"
```

Record the dump's sha256, the `wrangler` version id then serving staging, and the pinned `embedding_indexes` generation. Those three are the artifact set the restore is judged against.

## Step 2 — replay into an isolated environment, twice · `OWNER` runs, `AGENT` wrote the check

Two different replays, because they prove different things (§17.2 step 3: "an empty replay and a realistic upgrade"):

```bash
# (a) empty replay: use an isolated Supabase project (or `supabase db reset` against a local
# stack) so auth schema and extensions exist — a bare createdb is not enough.
# Connections and passwords come from the "Credentials" section above, never from this line.
git ls-files 'supabase/migrations/*.sql' | sort | while read -r f; do
  PGPASSWORD="$REHEARSAL_PW" psql -v ON_ERROR_STOP=1 -d "service=toi_rehearsal" -f "$f" || break
done
PGPASSWORD="$REHEARSAL_PW" pg_dump --schema-only -d "service=toi_rehearsal" > <WORK>/built.sql
PGPASSWORD="$STAGING_PW" pg_dump --schema-only -d "service=toi_staging_owner" > <WORK>/live.sql
diff -u <WORK>/live.sql <WORK>/built.sql     # empty diff, or the drift is written down as a finding
```

`git ls-files | sort` is the same order `supabase/migrations/` implies and the same order CI applies; `scripts/migrations.mjs` enforces that no merged file is edited and that each new one sorts later, so a diff here means the sequence itself is wrong, not the dump.

```bash
# (b) realistic upgrade: restore the capture, then apply the migrations added since it was taken
PGPASSWORD="$REHEARSAL_PW" pg_restore -d "service=toi_rehearsal" --exit-on-error <WORK>/staging-<STAMP>.dump
```

A migration that fails partway is reported as **failed**, with the sequence position recorded — never as half-restored-and-serving. That is §17.2's failure rule, and it is the reason the environment is isolated: a broken replay must not be reachable by a user.

### (c) take away again what was taken away since · `OWNER`

**Stop. The restored database serves nobody until this step ends with an empty answer.** Apply all migrations first: the functions below come with them.

Look before you change anything. This shows what the copy still allows and the list does not:

```bash
PGPASSWORD="$REHEARSAL_PW" psql -X -v ON_ERROR_STOP=1 -d "service=toi_rehearsal" <<'SQL'
\set list `cat <WORK>/access-list.json`
select o_kind, count(*) from toi_control.access_list_open_v1(:'list'::jsonb) group by 1 order by 1;
SQL
```

Do the numbers fit the time since the backup? If they are far too high, stop: it may be the wrong list. Then apply it, with your own name as the operator:

```bash
PGPASSWORD="$REHEARSAL_PW" psql -X -v ON_ERROR_STOP=1 -d "service=toi_rehearsal" <<'SQL'
\set list `cat <WORK>/access-list.json`
select * from toi_control.apply_access_list_v1(:'list'::jsonb, '<operator>');
SQL
```

The answer is what is still open. An `erase_document` or `erase_organisation` row means that files are left: delete them as [erasure.md](erasure.md) says, and run the same call again. It can run as often as needed. Everybody is signed out by it.

| Error | Meaning |
|---|---|
| `22023` | The list is damaged or comes from another database, or the operator is missing. Nothing was changed |
| `55000` | This database was used after the list was made. It is not the restored copy |
| any other | Nothing was changed. The copy stays closed. Tell the builders |

**Compare by hand,** because the list does not hold it: users who were banned in the dashboard, rows of `tenant_provider_policy`, and lowered budgets.

What was **given** after the backup is gone as well: new members, roles and documents. The list does not bring them back. If the only admin was erased and their successor is newer than the backup, the organization has no admin until the owner names one.

## Step 3 — the assertions that make the run mean something · `AGENT` specifies, `OWNER` approves the result

After a restore, all of these are checked, and the register row carries each answer:

- **Tenancy still holds.** The company1/company2 isolation check: a company1 session reads its own rows and nothing else — the same pair the pgTAP suites under `supabase/tests/database/` pin (`010_tenancy`, `020_knowledge` and the rest).
- **Revoked sources stay revoked.** A source revoked before the capture is not retrievable after the restore. This is T-213's revoke (`public.revoke_source_v1`, `20261124130000_review_publish.sql`) and T-214's read decision (`public.authorize_source_access_v1`, `20261124140000_project_acl.sql`), both on `main`; **until a rehearsal has run them against restored rows, this assertion is reported as not run**, never as passed (T-404 acceptance test 6).
- **A stale ingestion job cannot resurrect a revoked source.** Requeue a job whose source row was revoked before the capture, and assert it ends in a refusal with a recorded reason (the closed reason vocabulary in [#99](https://github.com/TerraOI/TerraOI/issues/99)).
- **No signed URL survives in any row** ([#10](https://github.com/TerraOI/TerraOI/issues/10)): a `select` over every column that could hold one returns nothing but opaque object keys.
- **What was taken away after the capture is gone again** ([#1073](https://github.com/TerraOI/TerraOI/issues/1073)). In a rehearsal the capture (step 1) comes first. Then the owner revokes one synthetic source and erases one synthetic person on staging, and makes the list (step 0). After step 2 (c) neither can be found in the copy, and `access_list_open_v1` answers with no row.
- **Auth dependencies came back**: the tenant's users, their membership rows and their role grants; a login that worked before the capture still resolves to the same tenant.
- **Object references resolve**: every stored document key still names an object that exists in the restored bucket, with the same access policy.

## Step 4 — timings, and what they mean · `OWNER` owns the targets

Record wall-clock for capture, empty replay, upgrade replay and each assertion. §18.3 sets RPO/RTO as owner numbers, so the runbook reports **measured** durations and names the target as `<owner-set>`. A rehearsal without timings is a story.

## What this rehearsal does *not* prove

- It does not prove production can be restored — production does not exist yet, and only the owner runs a production restore (§20.8).
- It does not prove the connector or external-action paths; those actions are not reversible by a restore, which is why §17.2 separates them.
- If the owner decides the rehearsal may not run against a copy containing Company1 corpora, it runs on synthetic fixtures instead, and that keeps the auth-dependency half weaker — the runbook says so in its own register row rather than letting the substitution disappear.

## Register row shape

`docs/status/YYYY-Www.md`: **Observed** only if the run happened here or was read from a CI job id; the row names the dump sha256, the three replays' durations, each assertion's answer, and every assertion that could not be run with the human step that would unblock it.
