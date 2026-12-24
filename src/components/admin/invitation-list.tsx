import type { AdminInvitationsView } from "@/platform/tenancy/admin-service";

import styles from "./admin.module.css";

/** `2026-12-04T09:30:00.000Z` → `2026-12-04 09:30 UTC`, as the forms list shows its dates. */
function utcLabel(iso: string): string {
  return `${iso.slice(0, 10)} ${iso.slice(11, 16)} UTC`;
}

/** The owner's wording (#558). Every pending invitation shows it, so it does not reveal a failed or bounced email. */
const RESEND_HINT = "If they haven't received it, check the address and send the invitation again.";

function Invitations({ invitations }: { invitations: AdminInvitationsView }) {
  if (invitations.kind !== "listed") {
    return (
      <p className={`${styles.status} ${styles.statusError}`} role="status">
        {invitations.message}
      </p>
    );
  }
  if (invitations.items.length === 0) {
    return <p className={styles.status}>No pending invitations.</p>;
  }
  return (
    <ul className={styles.invitationList}>
      {invitations.items.map((invitation) => (
        <li key={invitation.id} className={styles.invitation}>
          <div className={styles.invitationHeader}>
            <span className={styles.label}>{invitation.email}</span>
            <span className={invitation.expired ? styles.statusError : styles.statusOk}>
              {invitation.expired ? "Expired" : "Pending"}
            </span>
          </div>
          <p className={styles.hint}>Role id: {invitation.roleId}</p>
          <p className={styles.hint}>
            Invited <time dateTime={invitation.createdAt}>{utcLabel(invitation.createdAt)}</time>
          </p>
          <p className={styles.hint}>
            Valid until <time dateTime={invitation.expiresAt}>{utcLabel(invitation.expiresAt)}</time>
          </p>
          {invitation.expired ? null : <p className={styles.hint}>{RESEND_HINT}</p>}
        </li>
      ))}
    </ul>
  );
}

/** Read only: inviting the same address again in the form above is how to resend (#558). */
export function InvitationList({ invitations }: { invitations: AdminInvitationsView }) {
  return (
    <section className={styles.invitations} aria-labelledby="invitations-heading">
      <h2 id="invitations-heading" className={styles.sectionTitle}>
        Invitations
      </h2>
      <Invitations invitations={invitations} />
    </section>
  );
}
