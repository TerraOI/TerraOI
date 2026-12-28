import type { KnowledgeSubmissionItem } from "@/platform/knowledge/submission-list";
import type { KnowledgeSubmissionNames } from "@/platform/knowledge/submission-names";

import formStyles from "../forms/forms.module.css";
import { SubmissionFacts, submissionTitle } from "./submission-facts";
import styles from "./submission-queue.module.css";
import type { QueueLoad } from "./submission-queue";

const STATE_LABEL: Record<KnowledgeSubmissionItem["state"], string> = {
  submitted: "Waiting for review",
  approved: "Approved",
  rejected: "Rejected",
  withdrawn: "Withdrawn",
};

/** The member's own submissions, read only: `main` has no withdraw route (Lane 2, FAQ-0005). */
export function OwnSubmissions({
  load,
  names,
}: {
  load: QueueLoad;
  names?: readonly KnowledgeSubmissionNames[];
}) {
  const namesById = names === undefined ? undefined : new Map(names.map((entry) => [entry.submissionId, entry]));
  return (
    <section className={styles.section} aria-labelledby="own-submissions-heading">
      <h2 id="own-submissions-heading" className={styles.heading}>
        Your submissions
      </h2>
      {!load.ok ? (
        <p className={styles.message} role="status">
          {load.message}
        </p>
      ) : load.submissions.length === 0 ? (
        <p className={styles.message}>You have no submissions to show.</p>
      ) : (
        <>
          {load.submissions.some((item) => item.state === "approved") ? (
            <p className={styles.message}>
              Chat can use an approved submission once it is processed. In some collections a reviewer also checks
              it as a document first.
            </p>
          ) : null}
          <ul className={formStyles.list}>
            {load.submissions.map((item) => (
              <li key={item.id} className={formStyles.card}>
                <h3 className={formStyles.cardTitle}>{submissionTitle(item)}</h3>
                <span className={formStyles.badge}>{STATE_LABEL[item.state]}</span>
                {item.reviewReason === null ? null : (
                  <p className={styles.message} dir="auto">
                    Review reason: {item.reviewReason}
                  </p>
                )}
                <SubmissionFacts
                  item={item}
                  names={namesById === undefined ? undefined : (namesById.get(item.id) ?? null)}
                />
              </li>
            ))}
          </ul>
          {load.hasMore ? <p className={styles.message}>Older submissions are not shown.</p> : null}
        </>
      )}
    </section>
  );
}
