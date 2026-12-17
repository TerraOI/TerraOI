# supabase/

The database: schema, row-level security, RPCs and their tests. Owner: shared between the lanes. `migrations/` is protected (supervisor approval on the final head, [AGENTS.md](../AGENTS.md)).

| Path | What is in it |
|---|---|
| `config.toml` | Local Supabase settings for `supabase start` |
| `migrations/` | One migration per PR, named `YYYYMMDDHHMMSS_snake_name.sql` (UTC). A new one must sort after every migration on `main` **and** in the open PR queue ([COORDINATION.md §3](../docs/COORDINATION.md)). Merged migrations are never edited; `pnpm check:migrations` enforces both. |
| `tests/database/` | pgTAP suites, `NNN_topic.test.sql`. Slot numbers are registered in [COORDINATION.md §6b](../docs/COORDINATION.md). Every new table needs negative tests for another tenant, another project and a deactivated member. |
| `seed.sql` | Synthetic fixtures for local development and staging smoke tests: two tenants, five people, two projects. No real client data or credentials. The pgTAP suites refer to its fixed ids. |

Run the suites with `pnpm db:test` (needs Docker); in CI the `database` job is the authority ([FAQ-0009](../docs/FAQ.md)).
