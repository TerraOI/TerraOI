# docs/

| Path | What it is | Read it when |
|---|---|---|
| [plan/TerraOI-plan-v1.3.md](plan/TerraOI-plan-v1.3.md) | Architecture, M1 scope, agent build plan (§20) | Before any task; cited by every packet |
| [plan/archive/](plan/archive/) | Superseded plans (v1, v1.1, v1.2), frozen | Only for history |
| [COORDINATION.md](COORDINATION.md) | How builders, their agents and the supervisor coordinate | Before claiming a task |
| [FAQ.md](FAQ.md) | Answered questions (search before asking) | Before opening a `question` issue |
| [REPO-STRUCTURE.md](REPO-STRUCTURE.md) | Where things go; naming and hygiene rules | Before creating a file or folder |
| [WORKTREES.md](WORKTREES.md) | Where git worktrees live and when one may be removed | Before creating or removing a worktree |
| [BACKLOG.md](BACKLOG.md) | Register of unowned or blocked work: one row per item, each linking its issue | When what you need has no owner, or before proposing a new packet |
| [tasks/](tasks/) | Task packets `T-NNN-*.md` and the template | To pick up or write work |
| [decisions/](decisions/) | Implementation ADRs (platform ADRs are in plan §18.1) | Before changing a contract |
| [status/](status/) | Weekly evidence register `YYYY-Www.md` | To see what is observed vs planned |
| [evidence/](evidence/) | Captures a packet's Done evidence names, one folder per packet with a README saying how they were taken | To see a screenshot a packet or PR cites |
| [runbooks/](runbooks/) | Operator procedures: T-404 release/restore/rollback/incident (§17.1–§17.2), T-406 pilot onboarding/support/feedback/week-one, T-313 [budget-ledger-hyperdrive.md](runbooks/budget-ledger-hyperdrive.md) (#134), T-314 [box-offline-drill.md](runbooks/box-offline-drill.md) (#74), T-405 [observability.md](runbooks/observability.md) (§17.1 metrics and alert rules), and T-004 [staging-bring-up.md](runbooks/staging-bring-up.md) (the owner's ordered staging setup and the environment inventory), and T-407 [erasure.md](runbooks/erasure.md) (erasing stored data) — every human line marked `OWNER` | Before a release, a restore, a rollback, an incident, a pilot rehearsal, the week-3 box-offline drill, setting up dashboards and alerts, or setting up staging |
| [contracts/](contracts/) | Prose contracts that complement `src/contracts/` (added by T-002) | When implementing an interface |
