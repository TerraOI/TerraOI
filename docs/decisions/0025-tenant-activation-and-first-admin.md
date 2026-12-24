# ADR-0025 The owner activates a tenant and names its first admin through one control-plane function

Status: **accepted** by the owner on 2026-12-24, with points 5 and 8 as written below ([decision](https://github.com/TerraOI/TerraOI/pull/897#issuecomment-8040369860)). The owner decided the approach on [#460](https://github.com/TerraOI/TerraOI/issues/460) (2026-12-23). · Date: 2026-12-23 · Deciders: the repository owner; Lane 1 (T-304)
Plan refs: §4.1, §4.2, §13, §15.0; F05, F28
Related: [ADR-0012](0012-control-plane-role.md), [#558](https://github.com/TerraOI/TerraOI/issues/558), [#624](https://github.com/TerraOI/TerraOI/issues/624)

## Context

`provision_tenant_v1` leaves a tenant in `provisioning` with no member. Nothing moved it on: `resume_tenant_v1` refuses that state, and `invite_member_v1` needs an admin who does not exist yet. The onboarding rehearsal stopped there.

The owner decided that one control-plane function, run by the owner, activates the tenant and sets up its first admin.

## Decision

1. **Function:** `toi_control.activate_tenant_v1(p_slug, p_admin_email, p_reason, p_requested_by, p_token_hash)`. Only `toi_control_plane` may execute it. The operator runs it with `scripts/provision-tenant.mjs --activate`.
2. **Owner packet:** T-304, which already owns provisioning, suspend and resume.
3. **One transaction** sets the tenant `active` and writes one *pending* invitation with the tenant's `admin` role, valid for 7 days, the same as `invite_member_v1`. If either part fails, neither happens.
4. **No membership is written (F05).** The person becomes a member only through `redeem_invitation_v1`, with the confirmed address and the token from the link (point 10). The platform admin gets no scope and cannot redeem another address's invitation.
5. **It works only while the tenant has no membership row, in any status.** It also refuses once any invitation of the tenant was accepted, so a tenant whose only admin was deleted cannot be activated again this way. After that, the tenant's own admin invites people.
6. **Until then it can be run again.** The same address gets a renewed invitation and a new link, and the earlier link stops working. A different address replaces the earlier invitation, which is revoked. Without this, one mistyped address would leave the tenant unusable.
7. **It checks that the admin could start work:** the tenant needs an active domain and an `admin` role that can administer members.
8. **`tenant_invitations.invited_by` may now be null.** Null means the control plane wrote the row. Who asked, and why, is in `toi_control.lifecycle_switch_flips`, one row per activation or reissue. That row also records the outcome (`activated` or `reissued`) and the invited address, and `lifecycle_switch_history_v1` returns both. A resume has neither.
9. **`resume_tenant_v1` is unchanged** and still refuses a tenant in `provisioning`.
10. **Lock order:** the pending invitations first, then the organisation row. A redemption takes them in that order, so the two wait for each other instead of ending in a deadlock.
11. **The script prints the invitation link once** ([#558](https://github.com/TerraOI/TerraOI/issues/558), decided 2026-12-24). It makes the one-time token ([ADR-0003 §3c](0003-session-and-identity-carrier.md)), passes only the hash, and builds the link on the tenant's host that the function returns. A lost link cannot be shown again; run `--activate` again for a new one.

## Consequences

- **A leaked control-plane credential can do more than before.** It can invite any address as admin of a tenant that has no member yet, and that person can then redeem the invitation. It still cannot add anyone to a tenant that has, or ever had, a member through an invitation, and it cannot read tenant data beyond this function's own read-back. ADR-0012's threat model is updated, and its rotation rule matters more.
- A tenant suspended before it was activated can become `active` through `resume_tenant_v1` without an admin. This function then writes its first invitation (outcome `reissued`).
- No email is sent on this path. The owner passes the printed link to the person. The link is in the operator's terminal, so treat that output as a credential until the person has joined.
- Whoever holds the link still needs the invited address, confirmed (#624).
- A tenant that loses its only admin has no way back through this function. That needs its own decision.
- The control-plane history now holds an email address. It is deleted with the tenant.
- `src/contracts/database.types.ts` changes: `tenant_invitations.invited_by` is nullable.

## Alternatives considered

- **Let `resume_tenant_v1` accept `provisioning`.** Rejected by the owner's answer: activation is a separate decision, and it would still leave no admin.
- **Write an active membership directly.** Rejected: the control plane would grant tenant access (F05), and the person would never have confirmed anything.
- **Record the platform admin as the inviter.** Rejected: the database sees only the login, not a verified person, and the column would suggest that a tenant member sent it.
