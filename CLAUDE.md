# CLAUDE.md

All project instructions live in [AGENTS.md](AGENTS.md). Read and follow it before doing anything else.

Roles: GitHub login `wyu610` is the supervisor (repository owner); `wyuinline` is a builder. Check yours with `gh api user --jq .login`.

Supervisor commands (`wyu610` only): `/terraoi-review <PR number>` for PR reviews, `/terraoi-inbox` to answer builders' questions, and `/terraoi-housekeeping` for the weekly organization review (see `.claude/commands/`). Builders' agents, including any session signed in as `wyuinline`, do not run these.

Worktrees and workspace cleanup: follow [docs/WORKTREES.md](docs/WORKTREES.md).
