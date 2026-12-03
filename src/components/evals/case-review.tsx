"use client";

import { useState } from "react";

import styles from "../admin/admin.module.css";

/** One drafted case as the reviewer sees it. No organisation id, expert key or reviewer identity. */
export type CaseReviewCase = {
  /** Opaque handle echoed back to `onDecide`; never rendered. */
  id: string;
  question: string;
  expectedAnswerPoints: ReadonlyArray<string>;
  /** Human label of the expected source version (title and version), not an id. */
  sourceVersion: string;
  locator: string;
  caseType: string;
};

/** Reviewer and time are recorded server-side from the session; the UI never sends them. */
export type CaseReviewDecision =
  | { caseId: string; decision: "approve" }
  | { caseId: string; decision: "reject"; reason: string };

export type CaseReviewOutcome = { ok: true } | { ok: false; message: string };

export type CaseReviewProps = {
  cases: ReadonlyArray<CaseReviewCase>;
  onDecide: (input: CaseReviewDecision) => Promise<CaseReviewOutcome>;
};

const GENERIC_FAILURE = "The decision could not be saved. Please try again.";

export function CaseReview({ cases, onDecide }: CaseReviewProps) {
  if (cases.length === 0) {
    return (
      <section className={styles.container} aria-labelledby="case-review-heading">
        <h1 id="case-review-heading" className={styles.title}>
          Review eval cases
        </h1>
        <p className={styles.subtitle}>No cases are waiting for your review.</p>
      </section>
    );
  }

  return (
    <section className={styles.container} aria-labelledby="case-review-heading">
      <header className={styles.header}>
        <h1 id="case-review-heading" className={styles.title}>
          Review eval cases
        </h1>
        <p className={styles.subtitle}>
          Approve a case only if the question, answer points and cited source are right.
        </p>
      </header>
      <ul style={{ listStyle: "none", margin: 0, padding: 0 }}>
        {cases.map((item) => (
          <CaseCard key={item.id} item={item} onDecide={onDecide} />
        ))}
      </ul>
    </section>
  );
}

type CardState =
  | { kind: "idle" }
  | { kind: "pending" }
  | { kind: "error"; message: string }
  | { kind: "done"; decision: "approve" | "reject" };

function CaseCard({
  item,
  onDecide,
}: {
  item: CaseReviewCase;
  onDecide: CaseReviewProps["onDecide"];
}) {
  const [reason, setReason] = useState("");
  const [state, setState] = useState<CardState>({ kind: "idle" });
  const locked = state.kind === "pending" || state.kind === "done";
  const reasonId = `case-reason-${item.id}`;

  async function decide(input: CaseReviewDecision) {
    setState({ kind: "pending" });
    try {
      const outcome = await onDecide(input);
      setState(
        outcome.ok
          ? { kind: "done", decision: input.decision }
          : { kind: "error", message: outcome.message },
      );
    } catch {
      setState({ kind: "error", message: GENERIC_FAILURE });
    }
  }

  function reject() {
    const trimmed = reason.trim();
    if (trimmed.length === 0) {
      setState({ kind: "error", message: "Give a reason before rejecting this case." });
      return;
    }
    void decide({ caseId: item.id, decision: "reject", reason: trimmed });
  }

  return (
    <li className={styles.form} style={{ marginBottom: 20 }}>
      <h2 className={styles.label}>{item.question}</h2>
      <dl>
        <dt className={styles.hint}>Case type</dt>
        <dd>{item.caseType}</dd>
        <dt className={styles.hint}>Expected answer points</dt>
        <dd>
          <ul>
            {item.expectedAnswerPoints.map((point, index) => (
              <li key={index}>{point}</li>
            ))}
          </ul>
        </dd>
        <dt className={styles.hint}>Expected source</dt>
        <dd>{item.sourceVersion}</dd>
        <dt className={styles.hint}>Locator</dt>
        <dd>{item.locator}</dd>
      </dl>

      {state.kind === "done" ? null : (
        <div className={styles.field}>
          <label className={styles.label} htmlFor={reasonId}>
            Reason for rejecting
          </label>
          <input
            id={reasonId}
            className={styles.input}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            autoComplete="off"
            disabled={locked}
          />
          <p className={styles.hint}>Required to reject; not needed to approve.</p>
        </div>
      )}

      {state.kind === "error" ? (
        <p className={`${styles.status} ${styles.statusError}`} role="alert">
          {state.message}
        </p>
      ) : null}
      {state.kind === "done" ? (
        <p className={`${styles.status} ${styles.statusOk}`} role="status">
          {state.decision === "approve" ? "Approved." : "Rejected."}
        </p>
      ) : null}

      <div className={styles.actions}>
        <button
          className={styles.primaryButton}
          type="button"
          disabled={locked}
          onClick={() => void decide({ caseId: item.id, decision: "approve" })}
        >
          Approve
        </button>
        <button className={styles.primaryButton} type="button" disabled={locked} onClick={reject}>
          Reject
        </button>
      </div>
    </li>
  );
}
