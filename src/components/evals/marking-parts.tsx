import type { EvalMarkingCase } from "@/platform/evals/eval-marking";

import styles from "../forms/forms.module.css";

export const MARKING_HEADING = "Mark eval answers";
export const utc = (iso: string) => `${new Date(iso).toISOString().slice(0, 16).replace("T", " ")} UTC`;
/** Cases withheld from this member, and cases that changed since the run, are in neither number. */
export const stillToMark = (unmarked: number, total: number) => `${unmarked} of ${total} answers still need a mark`;
export const unmarkedIn = (cases: readonly EvalMarkingCase[]) => cases.filter((item) => item.mark === null).length;

/** The page when there is nothing to mark: a refusal, an outage, or a run or case that is not available. */
export function MarkingNotice({ message }: { message: string }) {
  return (
    <section className={styles.container}>
      <h1 className={styles.title}>{MARKING_HEADING}</h1>
      <p role="status">{message}</p>
    </section>
  );
}
