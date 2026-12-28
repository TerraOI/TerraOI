import Link from "next/link";

import type { EvalMarkingCase, EvalMarkingRun } from "@/platform/evals/eval-marking";

import styles from "../forms/forms.module.css";
import { MARKING_HEADING, MarkingNotice, stillToMark, unmarkedIn, utc } from "./marking-parts";

export function MarkingRunList({ runs }: { runs: readonly EvalMarkingRun[] }) {
  if (runs.length === 0) {
    return <MarkingNotice message="No runs to show. Either no run of the answer pipeline has finished, or you do not have permission to mark answers." />;
  }
  return (
    <section className={styles.container} aria-labelledby="marking-heading">
      <header className={styles.header}>
        <Link className={styles.backLink} href="/evals">
          Back to all eval cases
        </Link>
        <h1 id="marking-heading" className={styles.title}>
          {MARKING_HEADING}
        </h1>
        <p className={styles.subtitle}>
          Choose a finished run and mark its answers. A release can be published only when every answer of its run has a mark. The numbers
          count the cases that you may read and that have not changed since the run.
        </p>
      </header>
      <ul className={styles.list}>
        {runs.map((run) => (
          <li key={run.runId} className={styles.card}>
            <Link href={`/evals/marking/${run.runId}`}>
              {run.expertKey} {run.expertVersion}, finished {utc(run.finishedAt)}
            </Link>
            <div className={styles.metaRow}>
              <span className={styles.badge}>{stillToMark(run.unmarkedCount, run.caseCount)}</span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function MarkingCaseList({ runId, cases }: { runId: string; cases: readonly EvalMarkingCase[] }) {
  return (
    <section className={styles.container} aria-labelledby="marking-heading">
      <header className={styles.header}>
        <Link className={styles.backLink} href="/evals/marking">
          Back to all runs
        </Link>
        <h1 id="marking-heading" className={styles.title}>
          {MARKING_HEADING}
        </h1>
        <p className={styles.subtitle}>
          {stillToMark(unmarkedIn(cases), cases.length)}. Cases that you may not read, or that changed since the run, are not listed.
        </p>
      </header>
      <ul className={styles.list}>
        {cases.map((item) => (
          <li key={item.caseId} className={styles.card}>
            <Link href={`/evals/marking/${runId}/${item.caseId}`}>
              {item.caseKey}: {item.question}
            </Link>
            <div className={styles.metaRow}>
              <span className={styles.badge}>{item.caseType.replaceAll("_", " ")}</span>
              <span className={styles.badge}>{item.mark === null ? "Needs a mark" : "Marked"}</span>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
