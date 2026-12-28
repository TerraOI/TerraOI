import Link from "next/link";

import type { Answer, ClaimType } from "@/contracts/answer";
import type { ReviewedEvalCasePayload } from "@/platform/evals/eval-case-review";
import type { EvalMarkingCase } from "@/platform/evals/eval-marking";
import { dataClassLabel } from "@/platform/forms/template-schema";

import styles from "../forms/forms.module.css";
import { SAVED_ANSWER_LABEL } from "../knowledge/saved-answer-label";
import { MarkForm } from "./mark-form";
import { stillToMark, unmarkedIn, utc } from "./marking-parts";

const STATUS_LABEL: Record<Answer["status"], string> = {
  answered: "Answered",
  partial: "Partly answered",
  refused: "Refused",
  unavailable: "Unavailable",
};

const CLAIM_LABEL: Record<ClaimType, string> = {
  source_fact: "Fact from a source",
  requirement: "Requirement",
  record_fact: "Fact from a record",
  inference: "Inference",
};

/**
 * A stored eval answer as the lead reads it: everything the chat page shows of an answer, plus the kind of
 * each claim and the source version of each passage. All of it is text from outside, never markup.
 */
function MarkedAnswer({ answer }: { answer: Answer }) {
  const notes = [
    ...answer.unknowns,
    ...answer.conflicts.map((conflict) => `Possible conflict: ${conflict}`),
    ...answer.truncation.map((part) => `Left out: ${part}`),
  ];
  return (
    <section aria-labelledby="answer-heading">
      <h2 id="answer-heading" className={styles.cardTitle}>
        Answer
      </h2>
      <p>{answer.summary}</p>
      <div className={styles.metaRow}>
        <span className={styles.badge}>{STATUS_LABEL[answer.status]}</span>
        <span className={styles.badge}>{dataClassLabel(answer.dataClass)}</span>
      </div>
      {answer.claims.length === 0 ? null : (
        <>
          <h3 className={styles.label}>Claims and their citations</h3>
          <ol>
            {answer.claims.map((claim) => (
              <li key={claim.id}>
                <p>
                  {claim.text} <span className={styles.badge}>{CLAIM_LABEL[claim.type]}</span>
                </p>
                {claim.evidence.map((entry, index) =>
                  // The database stores chunk citations only (#1009).
                  entry.kind !== "chunk" ? null : (
                    <blockquote key={index}>
                      “{entry.quotedText}”
                      <footer className={styles.helpText}>
                        Source version {entry.sourceVersionId}, characters {entry.span.startChar} to {entry.span.endChar}
                        {entry.savedAnswer === true && ` · ${SAVED_ANSWER_LABEL}`}
                      </footer>
                    </blockquote>
                  ),
                )}
                {claim.limitations.map((limitation, index) => (
                  <p key={index} className={styles.helpText}>
                    Limitation: {limitation}
                  </p>
                ))}
              </li>
            ))}
          </ol>
        </>
      )}
      {notes.length === 0 ? null : (
        <>
          <h3 className={styles.label}>What this answer does not cover</h3>
          <ul>
            {notes.map((note, index) => (
              <li key={index}>{note}</li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

/** The same sentence for every reason: withheld, past its time or never stored (#1009). */
const HIDDEN_ANSWER = "This answer cannot be shown to you, so you cannot mark it.";

function savedMark(mark: EvalMarkingCase["mark"]): string {
  if (mark === null) return "None yet.";
  const { correct, unsupportedClaims: count } = mark;
  const verdict = correct === null ? "" : correct ? "Correct, " : "Not correct, ";
  const author = mark.markedByCaller ? "you" : "another lead";
  return `${verdict}${count} unsupported ${count === 1 ? "claim" : "claims"}, by ${author}, ${utc(mark.markedAt)}`;
}

/** One answer of a run beside its question and expected points, and the lead's mark. */
export function MarkAnswer(props: {
  runId: string;
  item: EvalMarkingCase;
  /** Every case of the run that this member may mark. */
  cases: readonly EvalMarkingCase[];
  question: string;
  expected: ReviewedEvalCasePayload;
  /** Null when this member may not read it. */
  answer: Answer | null;
  csrfToken: string;
}) {
  const { runId, item, cases, question, expected, answer, csrfToken } = props;
  const next = cases.find((entry) => entry.mark === null && entry.caseId !== item.caseId);
  const { expectedAnswerPoints: points = [], expectedAnswerStatus } = expected;
  return (
    <section className={styles.container} aria-labelledby="marking-heading">
      <header className={styles.header}>
        <Link className={styles.backLink} href={`/evals/marking/${runId}`}>
          Back to this run
        </Link>
        <h1 id="marking-heading" className={styles.title}>
          Mark answer {item.caseKey}
        </h1>
        <p className={styles.subtitle}>
          {stillToMark(unmarkedIn(cases), cases.length)}.
          {next === undefined ? null : (
            <>
              {" "}
              <Link href={`/evals/marking/${runId}/${next.caseId}`}>Go to the next answer without a mark</Link>
            </>
          )}
        </p>
      </header>
      <h2 className={styles.cardTitle}>Question</h2>
      <p>{question}</p>
      <h2 className={styles.cardTitle}>Expected</h2>
      <p>
        Case type: {item.caseType.replaceAll("_", " ")}. Expected status: {expectedAnswerStatus ?? "not given"}.
      </p>
      {points.length === 0 ? (
        <p>No expected answer points.</p>
      ) : (
        <ul>
          {points.map((point, index) => (
            <li key={index}>{point}</li>
          ))}
        </ul>
      )}
      {answer === null ? <p>{HIDDEN_ANSWER}</p> : <MarkedAnswer answer={answer} />}
      <h2 className={styles.cardTitle}>Saved mark</h2>
      <p>{savedMark(item.mark)}</p>
      {answer === null ? null : (
        // Keyed by case, so moving to the next answer never carries a typed mark across.
        <MarkForm key={item.caseId} runId={runId} caseId={item.caseId} answerable={item.caseType === "answerable"} csrfToken={csrfToken} />
      )}
    </section>
  );
}
