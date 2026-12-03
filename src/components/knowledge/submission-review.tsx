"use client";

import { useState } from "react";

import styles from "./submission-review.module.css";

/**
 * T-302 "Save as knowledge" review form (plan §7.4, F15).
 *
 * Props-driven: it shows the answer's cited sources (title and locator only, never internal ids),
 * asks the employee to pick and confirm an audience, then calls the injected `onSubmit`. It does no
 * fetch and carries no tenant: the caller supplies the options and the server decides (AGENTS.md §4.1).
 * An audience wider than the narrowest cited source is refused here, fail-closed (a breadth that is
 * not a number counts as too wide). This is a UI guard only: `submit_employee_knowledge_v1` does not
 * yet check audience breadth, because how breadth is computed for sources and collections is still
 * open (backlog D-45). Until that lands, the server-side check is tracked there, not assumed here.
 */

export interface CitedSource {
  title: string;
  /** Page, section or similar position inside the source. */
  locator: string;
  /** Larger means a wider audience can read this source. */
  audienceBreadth: number;
}

export interface AudienceOption {
  id: string;
  label: string;
  /** Same scale as `CitedSource.audienceBreadth`. */
  breadth: number;
}

export interface SubmissionInput {
  audienceId: string;
}

export type SubmissionOutcome = { ok: true } | { ok: false };

export const SUBMISSION_FAILED_MESSAGE = "This could not be saved as knowledge. Please try again.";

export interface SubmissionReviewProps {
  sources: readonly CitedSource[];
  audiences: readonly AudienceOption[];
  onSubmit: (input: SubmissionInput) => Promise<SubmissionOutcome>;
  disabled?: boolean;
}

type Status = "idle" | "pending" | "failed" | "saved";

export function SubmissionReview({ sources, audiences, onSubmit, disabled = false }: SubmissionReviewProps) {
  const [audienceId, setAudienceId] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [status, setStatus] = useState<Status>("idle");

  // No cited sources means no audience can be justified, so every option is too wide.
  const ceiling = sources.length === 0 ? -Infinity : Math.min(...sources.map((source) => source.audienceBreadth));
  // Fail closed: `!(a <= b)` is true when either side is NaN, where `a > b` would let it through.
  const tooWide = (option: AudienceOption) => !(option.breadth <= ceiling);
  const chosen = audiences.find((option) => option.id === audienceId);
  const pending = status === "pending";
  const locked = disabled || pending || status === "saved";
  const canSubmit = !locked && chosen !== undefined && !tooWide(chosen) && confirmed;

  async function submit(): Promise<void> {
    if (!canSubmit || chosen === undefined) return;
    setStatus("pending");
    try {
      const outcome = await onSubmit({ audienceId: chosen.id });
      setStatus(outcome.ok ? "saved" : "failed");
    } catch {
      setStatus("failed");
    }
  }

  return (
    <form
      className={styles.root}
      aria-label="Save as knowledge"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <section aria-label="Cited sources">
        <h3>Sources this answer cites</h3>
        {sources.length === 0 ? (
          <p className={styles.note}>This answer cites no sources, so it cannot be saved.</p>
        ) : (
          <ul className={styles.list}>
            {sources.map((source) => (
              <li key={`${source.title}\u0000${source.locator}`}>
                {source.title} ({source.locator})
              </li>
            ))}
          </ul>
        )}
      </section>

      <fieldset className={styles.fieldset} disabled={locked}>
        <legend>Who should be able to read this?</legend>
        {audiences.map((option) => (
          <label key={option.id}>
            <input
              type="radio"
              name="audience"
              value={option.id}
              checked={audienceId === option.id}
              disabled={tooWide(option)}
              onChange={() => {
                setAudienceId(option.id);
                setConfirmed(false);
              }}
            />{" "}
            {option.label}
            {tooWide(option) ? " (wider than the sources allow)" : ""}
          </label>
        ))}
        <label>
          <input
            type="checkbox"
            checked={confirmed}
            disabled={chosen === undefined}
            onChange={(event) => setConfirmed(event.target.checked)}
          />{" "}
          I confirm this audience{chosen ? `: ${chosen.label}` : ""}
        </label>
      </fieldset>

      <button type="submit" className={styles.button} disabled={!canSubmit}>
        Submit for review
      </button>

      {pending ? (
        <p role="status" className={styles.note}>
          Submitting...
        </p>
      ) : null}
      {status === "saved" ? (
        <p role="status" className={styles.note}>
          Submitted. A reviewer will look at it.
        </p>
      ) : null}
      {status === "failed" ? (
        <p role="alert" className={styles.note}>
          {SUBMISSION_FAILED_MESSAGE}
        </p>
      ) : null}
    </form>
  );
}
