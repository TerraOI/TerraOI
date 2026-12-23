"use client";

import { useEffect, useId, useRef, useState } from "react";

import styles from "./feedback.module.css";
import { LiveStatus } from "@/components/a11y/live-status";

/**
 * T-302 answer rating controls: Useful, Incorrect, Suggest correction (plan §7.4).
 *
 * The component only reports a rating for `runId` to the same-origin endpoint. It owns no answer text,
 * never receives it and never re-renders it, and the correction text travels in the request body only.
 * The tenant is not sent: the server takes it from the verified host and session (AGENTS.md §4.1).
 * "Save as knowledge" is a separate control (`answer-actions.tsx`); a saved correction is handed to it
 * through `onCorrectionSaved`.
 */

export type FeedbackKind = "useful" | "incorrect" | "suggest_correction";

export const CORRECTION_MAX = 4000;
export const FEEDBACK_ENDPOINT = "/chat/feedback";
export const FEEDBACK_FAILED_MESSAGE = "Your feedback could not be saved. Please try again.";

export interface AnswerFeedbackProps {
  runId: string;
  /** Same-origin POST endpoint; defaults to the route this PR adds. */
  endpoint?: string;
  /** The rating already stored for this run, when the page knows it. */
  initialRating?: FeedbackKind | null;
  disabled?: boolean;
  /** The answer is a refusal: there is nothing useful to praise, so "Useful" is not offered (#446). */
  refused?: boolean;
  /** Called with the correction's text once it is saved, so the submission draft can start from it. */
  onCorrectionSaved?: (correctionText: string) => void;
}

type Status = "idle" | "pending" | "failed" | "saved";

const LABEL: Record<FeedbackKind, string> = {
  useful: "Useful",
  incorrect: "Incorrect",
  suggest_correction: "Suggest correction",
};

export function AnswerFeedback({
  runId,
  endpoint = FEEDBACK_ENDPOINT,
  initialRating = null,
  disabled = false,
  refused = false,
  onCorrectionSaved,
}: AnswerFeedbackProps) {
  const [current, setCurrent] = useState<FeedbackKind | null>(initialRating);
  const [status, setStatus] = useState<Status>("idle");
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const fieldId = useId();
  const toggle = useRef<HTMLButtonElement>(null);
  const root = useRef<HTMLDivElement>(null);
  // The control that had focus when a save began. Set only by a save, so closing the editor by hand
  // never moves focus.
  const heldFocus = useRef<HTMLElement | null>(null);
  // A saved correction closes its editor. If that left focus nowhere, it goes back to the toggle.
  const correctionClosed = useRef(false);

  const pending = status === "pending";

  // Saving disables the controls, and a browser takes focus away from a disabled one. Give it back
  // once they are enabled again, or to the toggle when a saved correction removed the editor. Focus
  // the employee has moved elsewhere in the meantime is never taken.
  useEffect(() => {
    if (pending) return;
    const held = heldFocus.current;
    const closed = correctionClosed.current;
    heldFocus.current = null;
    correctionClosed.current = false;
    if (held === null && !closed) return;
    if (closed) {
      // The editor is gone. Focus that fell to the body, or that is still on the save form, goes
      // back to the toggle that opened the editor.
      const active = document.activeElement;
      const lost = active === null || active === document.body;
      const onSaveForm = active instanceof HTMLElement && active.closest("[data-save-knowledge]") !== null;
      if (lost || onSaveForm) {
        toggle.current?.focus();
        return;
      }
      return;
    }
    if (held === null) return;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    (held.isConnected ? held : toggle.current)?.focus();
  }, [pending]);

  const locked = disabled || pending;
  const trimmed = text.trim();
  const tooLong = trimmed.length > CORRECTION_MAX;
  const correctionValid = trimmed.length >= 1 && !tooLong;

  async function send(kind: FeedbackKind, correctionText?: string): Promise<void> {
    if (locked) return;
    const active = document.activeElement;
    heldFocus.current = active instanceof HTMLElement && root.current?.contains(active) ? active : null;
    setStatus("pending");
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(kind === "suggest_correction" ? { runId, kind, correctionText } : { runId, kind }),
      });
      const body = (await response.json().catch(() => null)) as { ok?: unknown } | null;
      if (!response.ok || body === null || body.ok !== true) {
        setStatus("failed");
        return;
      }
      setCurrent(kind);
      setStatus("saved");
      if (kind === "suggest_correction") {
        correctionClosed.current = true;
        setEditing(false);
        setText("");
        if (correctionText !== undefined) onCorrectionSaved?.(correctionText);
      }
    } catch {
      setStatus("failed");
    }
  }

  const rateButton = (kind: "useful" | "incorrect") => (
    <button
      type="button"
      className={styles.button}
      aria-pressed={current === kind}
      disabled={locked}
      onClick={() => void send(kind)}
    >
      {LABEL[kind]}
    </button>
  );

  return (
    <div ref={root} className={styles.root} aria-label="Rate this answer" role="group">
      <div className={styles.row}>
        {refused ? null : rateButton("useful")}
        {rateButton("incorrect")}
        <button
          ref={toggle}
          type="button"
          className={styles.button}
          aria-pressed={current === "suggest_correction"}
          aria-expanded={editing}
          disabled={locked}
          onClick={() => setEditing((open) => !open)}
        >
          {LABEL.suggest_correction}
        </button>
      </div>

      {editing ? (
        <div className={styles.correction}>
          <label htmlFor={fieldId}>Your correction</label>
          <textarea
            id={fieldId}
            className={styles.textarea}
            value={text}
            disabled={locked}
            onChange={(event) => setText(event.target.value)}
          />
          <p className={styles.note}>
            {trimmed.length} / {CORRECTION_MAX}
          </p>
          {tooLong ? (
            <p role="alert" className={styles.note}>
              Keep the correction to {CORRECTION_MAX} characters or fewer.
            </p>
          ) : null}
          <div className={styles.row}>
            <button
              type="button"
              className={styles.button}
              disabled={locked || !correctionValid}
              onClick={() => void send("suggest_correction", trimmed)}
            >
              Send correction
            </button>
          </div>
        </div>
      ) : null}

      <LiveStatus>
        {pending ? <p className={styles.note}>Saving your feedback...</p> : null}
        {!pending && status === "saved" ? <p className={styles.note}>Thanks, your feedback was saved.</p> : null}
      </LiveStatus>
      {status === "failed" ? (
        <p role="alert" className={styles.note}>
          {FEEDBACK_FAILED_MESSAGE}
        </p>
      ) : null}
    </div>
  );
}
