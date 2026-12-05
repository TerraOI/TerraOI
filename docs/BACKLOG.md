# BACKLOG: unowned or blocked work

A register of work the plan asks for that **no packet owns**, or that a packet owns but **cannot start until a named PR merges**. It exists so that such work is not forgotten between sessions. Rows are pointers, not arguments: the argument belongs in the issue the row links. Adopted by the supervisor's S1 ruling on [#190](https://github.com/TerraOI/TerraOI/pull/190#issuecomment-6986310396).

Rules that keep this file honest:

- **Every row links its issue.** A row with no issue is not added.
- **What does not belong here:** an owner decision is an issue (`needs-supervisor`, [COORDINATION §6](COORDINATION.md)); a human-only step (plan §20.8) is a line on [T-004](tasks/T-004-infrastructure.md); an answered question is a [FAQ.md](FAQ.md) entry; a contract change is a `needs-contract` issue and an ADR ([COORDINATION §2](COORDINATION.md)).
- **A row never replaces the issue, label or packet edit it points to, and authorizes nothing.** Nothing here lets an agent touch production, a secret, another lane's files or another packet's body ([FAQ-0007](FAQ.md)).
- **The file is the supervisor's** ([REPO-STRUCTURE.md](REPO-STRUCTURE.md), `docs/` row). Builders propose a row in a PR; the supervisor prunes the file in the weekly housekeeping review. A row is deleted when its issue closes or its PR merges; a stale row is worse than no row.
- **Read the board live before acting on a row:** `gh pr list --repo TerraOI/TerraOI --state open`, `gh issue list --repo TerraOI/TerraOI --state open`, `git log --oneline origin/main`. The commands are the authority, not this file.

## U — unowned or blocked work

| Id | The work, in one line | What it blocks | Who can pick it up | Issue |
|---|---|---|---|---|

No open rows. Re-read against `origin/main` at `b581586` on 2026-12-05: every row of the drafts on #190 was settled, owned by a packet, or had no issue, so none qualified. The ids used there (U-1 to U-18, D-1 to D-11) are retired and are not reused; a new row takes the next id, starting at U-19.
