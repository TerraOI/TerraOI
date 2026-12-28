import Link from "next/link";

import type { EvalCaseQueueItem } from "@/platform/evals/eval-case-review";
import { dataClassLabel } from "@/platform/forms/template-schema";

import styles from "../forms/forms.module.css";
import { ORIGIN_LABEL, SOURCE_STATE_LABEL } from "./labels";

const HEADING = "Review eval cases";

/** The page when there is no case to show: a refusal, an outage or a case that is not available. */
export function CaseNotice({ message }: { message: string }) {
  return (
    <section className={styles.container}>
      <h1 className={styles.title}>{HEADING}</h1>
      <p role="status">{message}</p>
    </section>
  );
}

/** Every case the review read returned, drafts first. It returns none without the permission too. */
export function CaseList({ cases, userId }: { cases: ReadonlyArray<EvalCaseQueueItem>; userId: string }) {
  if (cases.length === 0) {
    return <CaseNotice message="No cases to show. Either none are waiting, or you do not have permission to review them." />;
  }
  const groups = [
    { title: "Not approved", cases: cases.filter((item) => item.status === "drafted") },
    { title: "Approved", cases: cases.filter((item) => item.status === "approved") },
  ];
  return (
    <section className={styles.container} aria-labelledby="eval-cases-heading">
      <header className={styles.header}>
        <h1 id="eval-cases-heading" className={styles.title}>
          {HEADING}
        </h1>
        <p className={styles.subtitle}>
          Open a case to read it and decide. Rejected cases stay under Not approved. A case whose source was revoked or
          replaced, or whose evidence does not hold now, returns there too. If its source
          was revoked, it can only be rejected. Rejecting a case is final.
        </p>
      </header>
      {groups.map((group) =>
        group.cases.length === 0 ? null : (
          <section key={group.title}>
            <h2 className={styles.cardTitle}>{group.title}</h2>
            <ul className={styles.list}>
              {group.cases.map((item) => (
                <li key={item.id} className={styles.card}>
                  <Link href={`/evals/${item.id}`}>
                    {item.caseKey}: {item.question}
                  </Link>
                  <div className={styles.metaRow}>
                    <span className={styles.badge}>{item.expertKey}</span>
                    <span className={styles.badge}>{item.caseType.replaceAll("_", " ")}</span>
                    <span className={styles.badge}>{ORIGIN_LABEL[item.origin]}</span>
                    <span className={styles.badge}>{dataClassLabel(item.dataClass)}</span>
                    <span className={styles.badge}>{SOURCE_STATE_LABEL[item.sourceState]}</span>
                    {item.createdBy === userId ? <span className={styles.badge}>Drafted by you</span> : null}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ),
      )}
    </section>
  );
}
