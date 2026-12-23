"use client";

import { useRef, useState } from "react";

import styles from "./submission-review.module.css";
import { LiveStatus } from "@/components/a11y/live-status";
import { useRestoreFocus } from "@/components/a11y/use-restore-focus";

/**
 * T-302 "Save as knowledge" review form (plan §7.4, F15).
 *
 * Props-driven: it shows the answer's cited sources (title and locator only, never internal ids),
 * asks the employee to pick and confirm an audience, then calls the injected `onSubmit`. It does no
 * fetch and carries no tenant: the caller supplies the options and the server decides (AGENTS.md §4.1).
 *
 * Which audiences are allowed is the server's decision, by containment (FAQ-0018): tenant-wide only if
 * every cited source is tenant-wide, project P only if every project-scoped cited source is P, and none
 * if the sources span two projects. This component never computes that; it only renders each option's
 * `allowed` flag, fail-closed (anything but `allowed === true` is not allowed), and the server's
 * `refusal` when no audience can be justified. This is a display-only guard, not a security boundary:
 * `submit_employee_knowledge_v1` re-checks the chosen audience server-side (FAQ-0018, migrations
 * `20261203216000_submission_audience_containment` and `20261203219000_submission_derived_citations`).
 */

export interface CitedSource {
  title: string;
  /** Page, section or similar position inside the source. */
  locator: string;
}

export interface AudienceOption {
  id: string;
  label: string;
  /** Server's containment decision (FAQ-0018). Only `true` allows the option; anything else refuses it. */
  allowed: boolean;
  /** Safe, human-readable reason from the server when the option is refused. */
  refusedReason?: string;
}

export interface SubmissionInput {
  audienceId: string;
}

export type SubmissionOutcome = { ok: true } | { ok: false };

export const SUBMISSION_FAILED_MESSAGE = "This could not be saved as knowledge. Please try again.";
export const NO_AUDIENCE_MESSAGE = "No audience can be chosen for this answer, so it cannot be saved.";

export interface SubmissionReviewProps {
  sources: readonly CitedSource[];
  audiences: readonly AudienceOption[];
  onSubmit: (input: SubmissionInput) => Promise<SubmissionOutcome>;
  /** Safe, human-readable reason from the server when no audience can be justified (FAQ-0018). */
  refusal?: string;
  disabled?: boolean;
}

type Status = "idle" | "pending" | "failed" | "saved";

export function SubmissionReview({
  sources,
  audiences,
  onSubmit,
  refusal,
  disabled = false,
}: SubmissionReviewProps) {
  const [audienceId, setAudienceId] = useState<string | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [status, setStatus] = useState<Status>("idle");
  const form = useRef<HTMLFormElement>(null);
  // A submit disables the controls, and a browser takes focus away from a disabled one (#836).
  const holdFocus = useRestoreFocus(form, status === "pending");

  // Fail closed: a server refusal, no cited sources, or an `allowed` that is not exactly `true` refuses.
  const refused = refusal !== undefined || sources.length === 0;
  const isAllowed = (option: AudienceOption) => !refused && option.allowed === true;
  const noneAllowed = !audiences.some(isAllowed);
  const chosen = audiences.find((option) => option.id === audienceId);
  const pending = status === "pending";
  const locked = disabled || pending || status === "saved";
  const canSubmit = !locked && chosen !== undefined && isAllowed(chosen) && confirmed;

  async function submit(): Promise<void> {
    if (!canSubmit || chosen === undefined) return;
    holdFocus();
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
      ref={form}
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
        {sources.length > 0 && noneAllowed ? <p className={styles.note}>{refusal ?? NO_AUDIENCE_MESSAGE}</p> : null}
        {audiences.map((option) => (
          <label key={option.id}>
            {/* No `value` attribute: the audience id stays out of the DOM; the choice lives in state. */}
            <input
              type="radio"
              name="audience"
              checked={audienceId === option.id}
              disabled={!isAllowed(option)}
              onChange={() => {
                setAudienceId(option.id);
                setConfirmed(false);
              }}
            />{" "}
            {option.label}
            {isAllowed(option) ? "" : ` (${option.refusedReason ?? "not allowed for these sources"})`}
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

      <LiveStatus>
        {pending ? <p className={styles.note}>Submitting...</p> : null}
        {!pending && status === "saved" ? <p className={styles.note}>Submitted. A reviewer will look at it.</p> : null}
      </LiveStatus>
      {status === "failed" ? (
        <p role="alert" className={styles.note}>
          {SUBMISSION_FAILED_MESSAGE}
        </p>
      ) : null}
    </form>
  );
}
