"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";

import styles from "./submission-review.module.css";
import { LiveStatus } from "@/components/a11y/live-status";

/**
 * T-302 "Save as knowledge" review form (plan §7.4, F15).
 *
 * Props-driven: it shows the answer's cited sources (title and locator only, never internal ids) and
 * the proposed text, which the caller holds so that a failure or a closed form never loses it. It asks
 * the employee to pick and confirm an audience, then calls the injected `onSubmit`. It does no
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
  /** What identifies the source to a reader: its title, or the cited passage where no title is known. */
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

/** `message`: a safe, fixed sentence for this failure; the default one is shown without it. */
export type SubmissionOutcome = { ok: true } | { ok: false; message?: string };

/** `CreateKnowledgeSubmissionRequest.proposedText`'s limit. */
export const PROPOSED_TEXT_MAX = 200_000;

/** The submit route caps the whole body at 220,000 bytes; this leaves room for the other fields. */
const PROPOSED_TEXT_MAX_BYTES = 219_000;

/** The longest this text may be, in characters: lower when its characters take several bytes each. */
function textLimit(text: string): number {
  // No character takes more than six bytes in JSON, so shorter text needs no measuring.
  if (text.length * 6 <= PROPOSED_TEXT_MAX_BYTES) return PROPOSED_TEXT_MAX;
  const bytes = new TextEncoder().encode(JSON.stringify(text)).length - 2; // without the quotes
  if (bytes <= PROPOSED_TEXT_MAX_BYTES) return PROPOSED_TEXT_MAX;
  return Math.min(PROPOSED_TEXT_MAX, Math.floor((text.length * PROPOSED_TEXT_MAX_BYTES) / bytes));
}

export const SUBMISSION_FAILED_MESSAGE = "This could not be saved as knowledge. Please try again.";
export const NO_AUDIENCE_MESSAGE = "No audience can be chosen for this answer, so it cannot be saved.";

/** Why the submit button cannot be used yet. Shown under it and tied to it, so it is read with the button. */
export const SUBMIT_HINT = {
  cannotSave: "This answer cannot be submitted. The form above says why.",
  noText: "Enter the text to save before you submit.",
  tooLong: "Shorten the text before you submit.",
  chooseAudience: "Choose who may read this before you submit.",
  confirmAudience: "Confirm the audience before you submit.",
} as const;

export interface SubmissionReviewProps {
  sources: readonly CitedSource[];
  audiences: readonly AudienceOption[];
  proposedText: string;
  onProposedTextChange: (text: string) => void;
  onSubmit: (input: SubmissionInput) => Promise<SubmissionOutcome>;
  /** Safe, human-readable reason from the server when no audience can be justified (FAQ-0018). */
  refusal?: string;
  disabled?: boolean;
}

type Status = "idle" | "pending" | "failed" | "saved";

const confirmationOf = (option: AudienceOption) => `${option.id}\u0000${option.label}`;

export function SubmissionReview({
  sources,
  audiences,
  proposedText,
  onProposedTextChange,
  onSubmit,
  refusal,
  disabled = false,
}: SubmissionReviewProps) {
  const [audienceId, setAudienceId] = useState<string | null>(null);
  // What was confirmed, not just that something was: if a re-read gives the chosen audience another
  // meaning, the confirmation no longer counts.
  const [confirmedAudience, setConfirmedAudience] = useState<string | null>(null);
  const [status, setStatus] = useState<Status>("idle");
  const [failure, setFailure] = useState(SUBMISSION_FAILED_MESSAGE);
  const textId = useId();
  const tooLongId = useId();
  const hintId = useId();
  const alert = useRef<HTMLParagraphElement>(null);
  const inFlight = useRef(false);

  // The submit button is disabled while pending and loses focus. The error takes that focus only
  // when it is still on the page body, so someone who moved on keeps it (#836, #849 B1).
  useLayoutEffect(() => {
    if (status !== "failed") return;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    alert.current?.focus();
  }, [status]);

  // Fail closed: a server refusal, no cited sources, or an `allowed` that is not exactly `true` refuses.
  const refused = refusal !== undefined || sources.length === 0;
  const isAllowed = (option: AudienceOption) => !refused && option.allowed === true;
  const noneAllowed = !audiences.some(isAllowed);
  const chosen = audiences.find((option) => option.id === audienceId);
  const confirmed = chosen !== undefined && confirmedAudience === confirmationOf(chosen);
  const length = proposedText.trim().length;
  const limit = textLimit(proposedText.trim());
  const tooLong = length > limit;
  const pending = status === "pending";
  const locked = disabled || pending || status === "saved";
  const canSubmit = !locked && chosen !== undefined && isAllowed(chosen) && confirmed && length > 0 && !tooLong;

  // The first thing still missing. Nothing while the form is locked: the status line speaks then.
  const hint = locked || canSubmit
    ? undefined
    : refused || noneAllowed
      ? SUBMIT_HINT.cannotSave
      : length === 0
        ? SUBMIT_HINT.noText
        : tooLong
          ? SUBMIT_HINT.tooLong
          : chosen === undefined || !isAllowed(chosen)
            ? SUBMIT_HINT.chooseAudience
            : SUBMIT_HINT.confirmAudience;

  async function submit(): Promise<void> {
    // The ref covers a second submit that arrives before the pending state has rendered.
    if (!canSubmit || chosen === undefined || inFlight.current) return;
    inFlight.current = true;
    setStatus("pending");
    try {
      const outcome = await onSubmit({ audienceId: chosen.id });
      if (!outcome.ok) setFailure(outcome.message ?? SUBMISSION_FAILED_MESSAGE);
      setStatus(outcome.ok ? "saved" : "failed");
    } catch {
      setFailure(SUBMISSION_FAILED_MESSAGE);
      setStatus("failed");
    } finally {
      inFlight.current = false;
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
        <h4>Sources this answer cites</h4>
        {sources.length === 0 ? (
          <p className={styles.note}>{refusal ?? "This answer cites no sources, so it cannot be saved."}</p>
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

      <div className={styles.field}>
        <label htmlFor={textId}>Text to save</label>
        <textarea
          id={textId}
          className={styles.textarea}
          value={proposedText}
          readOnly={locked}
          aria-invalid={tooLong || undefined}
          aria-describedby={tooLong ? tooLongId : undefined}
          onChange={(event) => onProposedTextChange(event.target.value)}
        />
        {tooLong ? (
          <p id={tooLongId} role="alert" className={styles.note}>
            {limit === PROPOSED_TEXT_MAX
              ? `Keep the text to ${PROPOSED_TEXT_MAX} characters or fewer.`
              : `This text is too large to submit. Shorten it to about ${limit} characters.`}
          </p>
        ) : null}
      </div>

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
                setConfirmedAudience(null);
              }}
            />{" "}
            {option.label}
            {isAllowed(option) ? "" : ` (${option.refusedReason ?? "not allowed for this answer"})`}
          </label>
        ))}
        <label>
          <input
            type="checkbox"
            checked={confirmed}
            disabled={chosen === undefined}
            onChange={(event) => setConfirmedAudience(event.target.checked && chosen ? confirmationOf(chosen) : null)}
          />{" "}
          I confirm this audience{chosen ? `: ${chosen.label}` : ""}
        </label>
      </fieldset>

      <button type="submit" className={styles.button} disabled={!canSubmit} aria-describedby={hint ? hintId : undefined}>
        Submit for review
      </button>
      {hint ? (
        <p id={hintId} className={styles.note}>
          {hint}
        </p>
      ) : null}

      <LiveStatus>
        {pending ? <p className={styles.note}>Submitting...</p> : null}
        {!pending && status === "saved" ? <p className={styles.note}>Submitted. A reviewer will look at it.</p> : null}
      </LiveStatus>
      {status === "failed" ? (
        <p ref={alert} tabIndex={-1} role="alert" className={styles.note}>
          {failure}
        </p>
      ) : null}
    </form>
  );
}
