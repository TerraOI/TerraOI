# Git worktrees and workspace cleanup

Local workspace hygiene for agent sessions and their subagents. It adds to [AGENTS.md](../AGENTS.md) and never overrides it: branch names, claims, lanes and the forbidden actions stay as AGENTS.md and [COORDINATION.md](COORDINATION.md) define them.

**Who it binds.** Every machine, the supervisor's and the builder's, for worktrees created from now on. A worktree that already exists outside the repository root may stay where it is until its normal cleanup; do not move it.

## Where worktrees live

- The primary checkout is the repository root. Never create a worktree as a sibling directory next to it, or anywhere else outside it. The two exceptions are a scratch checkout (below) and the release checkout that [runbooks/production-release.md](runbooks/production-release.md) step 5 creates outside the repository; the operator removes that one when the release is done.
- Create new worktrees in `.worktrees/` at the repository root (gitignored), named `.worktrees/<issue-number>-<short-description>`. Packet work with no issue uses the packet number: `.worktrees/t-212-pdf-object-streams`. The branch inside keeps the AGENTS.md name (`t-xxx-short-name`, `chore/…`, `fix/…`, `docs/…`).
- Worktrees that Claude Code's built-in worktree feature creates under `.claude/worktrees/` stay there, managed by that feature. Do not move or copy them.
- Reuse an existing worktree for the same branch. Do not create one for a simple task that the primary checkout can take.

## Scratch checkouts for reviews and tests

A session may create a throwaway checkout in its own scratch folder to review a PR or run a test: `git worktree add --detach <scratch-path> <commit>`. It has no branch and no PR of its own, so the cleanup checks below do not fit it. Instead:

- Commit nothing in it that is meant to be kept. Work worth keeping goes on a branch in `.worktrees/`.
- The session that made it removes it before the session ends. Because test mutations leave it dirty, that session may use `git worktree remove --force` on it, after `git log <commit>..HEAD` in it shows no new commits.
- No other session removes it.

## Working in them

- Use a separate worktree for parallel development, a feature, a bug fix or independent testing. Parallel agents that write code each get their own.
- Before starting: check `git status`, the current branch and `git worktree list`, then `git fetch` and base the branch on the latest `origin/main`, or on the parent branch for a stacked PR.
- Keep the primary checkout on a branch, not a detached HEAD. If you find it detached, report it; do not switch it without being asked.
- Never switch branches, stash, reset or otherwise change a checkout that another session, agent, terminal or server is using.

## Cleanup after a merge

Remove a worktree only after checking **all** of these. If any check fails or cannot be made, keep the worktree and report why.

1. Its pull request is merged (`gh pr view <n> --json state,mergedAt`).
2. Every commit on its branch is in the target branch (`git log origin/<target>..<branch>` is empty after `git fetch`).
3. `git status --porcelain` in the worktree is empty: nothing uncommitted, nothing untracked.
4. Nothing is unpushed, and there is no stash or other local-only work that belongs to it.
5. `git status --porcelain --ignored` shows no ignored file worth keeping: `.env*`, `.dev.vars*`, local databases, local configuration, anything a person made.
6. No agent, terminal, dev server or other process is using it.
7. It is not locked (`git worktree list --porcelain`).

Then run `git worktree remove <path>`, and `git worktree prune` only to clear metadata for a worktree whose folder is already gone. Outside a session's own scratch checkout, never use `git worktree remove --force`, `rm -rf`, `git clean`, `git reset --hard`, `git branch -D` or any other destructive command to get past a failed check. Never delete the primary checkout, a branch with unique work, or existing work of any kind. A destructive exception needs the user's explicit approval for that specific case.

## Disk space

- Install with `pnpm install --frozen-lockfile` only; pnpm's shared store keeps a second `node_modules` cheap. Do not copy `node_modules` or build caches between worktrees.
- Build output (`.next/`, `.open-next/`, `.wrangler/`, `coverage/`, `*.tsbuildinfo`) may be deleted from a worktree nobody is using.
- Cleanup never deletes environment files, credentials, local databases, configuration files or user-made data.

## End of every development session

Review the worktrees this session created, remove the ones that pass the checks, keep the unfinished, unmerged or in-use ones, and report briefly: worktrees created; removed; retained, with the reason for each; outstanding branches or unpushed changes; recommended follow-ups.

## Several agents

- A parent agent coordinates cleanup for the subagents it started, after their work is finished and checked.
- Never remove a worktree another agent or session is using or created and still owns.
