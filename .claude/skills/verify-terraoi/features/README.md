# Feature map

What a user can reach in TerraOI, and what proves each part works. Update a file in the PR that changes its feature.

| Feature | File | Journey | Host |
|---|---|---|---|
| Public site and workspace finder | [landing.md](landing.md) | `landing` | `terraoi.app` |
| Pilot inquiry form | [pilot-inquiry.md](pilot-inquiry.md) | `pilot-inquiry` | `terraoi.app` |
| Tenant sign-in and branding | [sign-in.md](sign-in.md) | `sign-in` | `company1.terraoi.app` |
| Signed-out access to workspace pages | [workspace-access.md](workspace-access.md) | `workspace-access` | `company1.terraoi.app` |
| Script policy | see below | `script-policy` | `company1.terraoi.app` |
| Chat page | [chat.md](chat.md) | `chat` | `company1.terraoi.app` |

**Script policy (#900):** a page runs its own scripts and none that someone else put into it. Every journey fails if the policy blocks anything. `script-policy` puts scripts into the sign-in page and proves that none runs. In development the policy also allows `eval`; a production build does not.

**Not mapped, because they start after sign-in:** forms, document upload and review, knowledge submissions, eval review, member, project and collection admin, set password. Only their signed-out redirect is covered.
