"use client";

import Link from "next/link";
import { Fragment, useEffect, useId, useRef, useState } from "react";

import type { DataClass } from "@/contracts/data-class";
import type { CaseType, EvalCaseOrigin } from "@/contracts/eval-case";
import { dataClassLabel } from "@/platform/forms/template-schema";

import styles from "../admin/admin.module.css";
import formStyles from "../forms/forms.module.css";
import { LiveStatus } from "@/components/a11y/live-status";

import { CurrentSources, type CurrentSource } from "./current-sources";
import { MAX_REASON_CHARS } from "./decision-limits";
import { ORIGIN_LABEL } from "./labels";

export type CaseReviewDetail = { label: string; values: ReadonlyArray<string> };

/** One drafted case as the reviewer sees it. No organisation id or reviewer identity. */
export type CaseReviewCase = {
  /** Opaque handle echoed back to `onDecide`; never rendered, except inside the two links below. */
  id: string;
  /** The version of the case shown here. A decision sends it back, so one on an older version is refused. */
  revision: number;
  question: string;
  expectedAnswerPoints: ReadonlyArray<string>;
  /** The expected source version. The review read gives only its id (#306), so the page shows that. */
  sourceVersion: string;
  /** Whether that source is still current, in words. */
  sourceState?: string;
  locator: string;
  /** Bound evidence, one line each: the version, the place in it and the quote stay together. */
  evidence?: ReadonlyArray<{ locator: string; quote?: string }>;
  caseType: CaseType;
  /** Shown on every case; pilot drafts carry the highest class of their inputs (#102). */
  dataClass: DataClass;
  origin: EvalCaseOrigin;
  expectedStatus?: string;
  /** Any other stored content the reviewer is approving. */
  details?: ReadonlyArray<CaseReviewDetail>;
  /** Null when the case was never reviewed. `reviewedAt` is an ISO time in UTC. */
  latestReview?: { summary: string; reviewedAt: string; reason?: string; note?: string } | null;
  /** Why this case cannot be decided; it replaces the controls. */
  decisionBlocked?: string;
  /** Why this case cannot be approved, only rejected; it replaces the Approve button. */
  approvalBlocked?: string;
  /** The versions of its source published now. An approval names them, so it is refused if they change (ADR-0018). */
  currentSources?: ReadonlyArray<CurrentSource>;
  /** The page where evidence for this case is chosen and the case approved with it. */
  evidenceHref?: string;
  /** The page where the case is corrected. An approved case has it too. */
  editHref?: string;
};

/** Reviewer and time are recorded server-side from the session; the UI never sends them. */
export type CaseReviewDecision =
  | { caseId: string; revision: number; decision: "approve"; sourceVersionIds?: ReadonlyArray<string> }
  | { caseId: string; revision: number; decision: "reject"; reason: string };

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
  | { kind: "error"; message: string; field?: "reason" }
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
  // useId, not the case id: the case id must never reach the DOM.
  const reasonId = useId();
  const hintId = useId();
  const errorId = useId();
  const reasonRef = useRef<HTMLInputElement>(null);
  const outcomeRef = useRef<HTMLParagraphElement>(null);
  const reasonRefused = state.kind === "error" && state.field === "reason";

  // A reason that is missing or too long always takes focus. After a decision, the outcome takes it only when focus
  // has fallen to the page body, so a reviewer who moved elsewhere keeps that focus (#836, #849 B1).
  useEffect(() => {
    if (reasonRefused) {
      reasonRef.current?.focus();
      return;
    }
    if (state.kind !== "error" && state.kind !== "done") return;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    outcomeRef.current?.focus();
  }, [state, reasonRefused]);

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

  function approve() {
    const versions = item.currentSources?.map(({ sourceVersionId }) => sourceVersionId);
    void decide({
      caseId: item.id,
      revision: item.revision,
      decision: "approve",
      ...(versions === undefined ? {} : { sourceVersionIds: versions }),
    });
  }

  function reject() {
    const trimmed = reason.trim();
    if (trimmed.length === 0) {
      setState({ kind: "error", message: "Give a reason before rejecting this case.", field: "reason" });
      return;
    }
    if (trimmed.length > MAX_REASON_CHARS) {
      setState({
        kind: "error",
        message: `Shorten the reason to at most ${MAX_REASON_CHARS.toLocaleString("en-US")} characters.`,
        field: "reason",
      });
      return;
    }
    void decide({ caseId: item.id, revision: item.revision, decision: "reject", reason: trimmed });
  }

  return (
    <li className={styles.form} style={{ marginBottom: 20 }}>
      <h2 className={styles.label}>{item.question}</h2>
      <dl>
        <dt className={styles.hint}>Data class</dt>
        <dd>
          <span className={formStyles.badge}>{dataClassLabel(item.dataClass)}</span>
        </dd>
        <dt className={styles.hint}>Origin</dt>
        <dd>
          <span className={formStyles.badge}>{ORIGIN_LABEL[item.origin]}</span>
        </dd>
        <dt className={styles.hint}>Case type</dt>
        <dd>{item.caseType.replaceAll("_", " ")}</dd>
        <dt className={styles.hint}>Expected answer points</dt>
        <dd>
          {item.expectedAnswerPoints.length === 0 ? (
            "None given."
          ) : (
            <ul>
              {item.expectedAnswerPoints.map((point, index) => (
                <li key={index}>{point}</li>
              ))}
            </ul>
          )}
        </dd>
        {item.expectedStatus === undefined ? null : (
          <>
            <dt className={styles.hint}>Expected answer status</dt>
            <dd>{item.expectedStatus}</dd>
          </>
        )}
        <dt className={styles.hint}>Expected source version</dt>
        <dd>{item.sourceVersion}</dd>
        {item.sourceState === undefined ? null : (
          <>
            <dt className={styles.hint}>Source state</dt>
            <dd>{item.sourceState}</dd>
          </>
        )}
        <dt className={styles.hint}>Locator</dt>
        <dd>{item.locator}</dd>
        {(item.evidence ?? []).length === 0 ? null : (
          <>
            <dt className={styles.hint}>Evidence</dt>
            <dd>
              <ul>
                {item.evidence?.map((entry, index) => (
                  <li key={index}>
                    {entry.locator}
                    {entry.quote === undefined ? null : <blockquote>{entry.quote}</blockquote>}
                  </li>
                ))}
              </ul>
            </dd>
          </>
        )}
        {(item.details ?? []).map((detail) => (
          <Fragment key={detail.label}>
            <dt className={styles.hint}>{detail.label}</dt>
            {detail.values.map((value, index) => (
              <dd key={index}>{value}</dd>
            ))}
          </Fragment>
        ))}
        {/* The review on this page is out of date once a decision is saved. */}
        {item.latestReview === undefined || state.kind === "done" ? null : (
          <>
            <dt className={styles.hint}>Latest review</dt>
            {item.latestReview === null ? (
              <dd>Not reviewed yet.</dd>
            ) : (
              <dd>
                {item.latestReview.summary},{" "}
                <time dateTime={item.latestReview.reviewedAt}>
                  {item.latestReview.reviewedAt.slice(0, 16).replace("T", " ")} UTC
                </time>
                {item.latestReview.reason === undefined ? null : <p>Reason: {item.latestReview.reason}</p>}
                {item.latestReview.note === undefined ? null : <p>{item.latestReview.note}</p>}
              </dd>
            )}
          </>
        )}
      </dl>

      {item.decisionBlocked === undefined ? null : <p className={styles.status}>{item.decisionBlocked}</p>}

      {item.approvalBlocked === undefined || item.decisionBlocked !== undefined || state.kind === "done" ? null : (
        <p className={styles.status}>{item.approvalBlocked}</p>
      )}

      {item.currentSources === undefined || state.kind === "done" ? null : (
        <CurrentSources caseId={item.id} sources={item.currentSources} />
      )}

      {state.kind === "done" || item.decisionBlocked !== undefined ? null : (
        <div className={styles.field}>
          <label className={styles.label} htmlFor={reasonId}>
            Reason for rejecting
          </label>
          <input
            ref={reasonRef}
            id={reasonId}
            aria-invalid={reasonRefused}
            aria-describedby={reasonRefused ? `${errorId} ${hintId}` : hintId}
            className={styles.input}
            value={reason}
            onChange={(event) => setReason(event.target.value)}
            autoComplete="off"
            disabled={locked}
          />
          <p id={hintId} className={styles.hint}>
            Required to reject; not needed to approve. A rejection is final.
            {item.editHref === undefined ? null : " To correct the case, edit it instead."}
          </p>
        </div>
      )}

      {state.kind === "error" ? (
        <p
          ref={outcomeRef}
          id={errorId}
          tabIndex={-1}
          className={`${styles.status} ${styles.statusError}`}
          role="alert"
        >
          {state.message}
        </p>
      ) : null}
      <LiveStatus>
        {state.kind === "done" ? (
          <p ref={outcomeRef} tabIndex={-1} className={`${styles.status} ${styles.statusOk}`}>
            {state.decision === "approve" ? "Approved." : "Rejected."}
          </p>
        ) : null}
      </LiveStatus>

      <div className={styles.actions}>
        {item.editHref === undefined || locked ? null : (
          <Link className={formStyles.secondaryButton} href={item.editHref}>
            Edit the case
          </Link>
        )}
        {item.evidenceHref === undefined || locked ? null : (
          <Link className={formStyles.secondaryButton} href={item.evidenceHref}>
            Choose evidence
          </Link>
        )}
        {item.decisionBlocked !== undefined || item.approvalBlocked !== undefined ? null : (
          <button
            className={styles.primaryButton}
            type="button"
            disabled={locked}
            onClick={approve}
          >
            Approve
          </button>
        )}
        {item.decisionBlocked !== undefined ? null : (
          <button className={styles.primaryButton} type="button" disabled={locked} onClick={reject}>
            Reject
          </button>
        )}
      </div>
    </li>
  );
}
