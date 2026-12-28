"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";

import { LiveStatus } from "@/components/a11y/live-status";

import styles from "../forms/forms.module.css";
import { MAX_UNSUPPORTED_CLAIMS } from "./mark-limits";

const UNCONFIRMED = "The mark could not be confirmed. Reload this page to see whether it was saved.";

type FormState =
  | { kind: "idle" | "pending" | "done" }
  | { kind: "error"; message: string; field?: "correct" | "claims" };

/** One mark, posted to `/evals/mark`. The server names the lead and the time, and decides who may mark. */
export function MarkForm(props: { runId: string; caseId: string; answerable: boolean; csrfToken: string }) {
  const { runId, caseId, answerable, csrfToken } = props;
  const router = useRouter();
  const [correct, setCorrect] = useState<boolean | null>(null);
  const [claims, setClaims] = useState("");
  const [state, setState] = useState<FormState>({ kind: "idle" });
  const id = useId();
  const correctRef = useRef<HTMLInputElement>(null);
  const claimsRef = useRef<HTMLInputElement>(null);
  const outcomeRef = useRef<HTMLParagraphElement>(null);
  const pending = state.kind === "pending";
  const field = state.kind === "error" ? state.field : undefined;

  // As on the case review page: a field that is missing takes focus. An outcome takes it only when focus has
  // fallen to the page body, so a lead who moved elsewhere keeps it (#836, #849 B1).
  useEffect(() => {
    if (field !== undefined) {
      (field === "correct" ? correctRef : claimsRef).current?.focus();
      return;
    }
    if (state.kind !== "error" && state.kind !== "done") return;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    outcomeRef.current?.focus();
  }, [state, field]);

  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (answerable && correct === null) {
      return setState({ kind: "error", field: "correct", message: "Say whether the answer is correct or not." });
    }
    const unsupportedClaims = Number(claims);
    if (!/^\d+$/.test(claims.trim()) || unsupportedClaims > MAX_UNSUPPORTED_CLAIMS) {
      return setState({ kind: "error", field: "claims", message: `Give a whole number from 0 to ${MAX_UNSUPPORTED_CLAIMS}.` });
    }
    setState({ kind: "pending" });
    try {
      const response = await fetch("/evals/mark", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ csrfToken, runId, caseId, correct: answerable ? correct : null, unsupportedClaims }),
      });
      const body = (await response.json()) as { ok?: unknown; message?: unknown } | null;
      if (!response.ok || body?.ok !== true) {
        return setState({ kind: "error", message: typeof body?.message === "string" ? body.message : UNCONFIRMED });
      }
    } catch {
      return setState({ kind: "error", message: UNCONFIRMED });
    }
    setCorrect(null);
    setClaims("");
    setState({ kind: "done" });
    // Reads the saved mark and the count back from the server.
    router.refresh();
  }

  const invalid = (name: "correct" | "claims") => (field === name ? `${id}-error ` : "");
  return (
    <form className={styles.form} onSubmit={(event) => void save(event)} noValidate>
      {answerable ? (
        <fieldset disabled={pending} aria-describedby={invalid("correct").trim() || undefined}>
          <legend className={styles.label}>Is the answer correct?</legend>
          {[true, false].map((value) => (
            <label key={String(value)} className={styles.checkboxRow}>
              <input
                ref={value ? correctRef : undefined}
                type="radio"
                name={`${id}-correct`}
                checked={correct === value}
                onChange={() => setCorrect(value)}
              />
              {value ? "Correct" : "Not correct"}
            </label>
          ))}
        </fieldset>
      ) : null}
      <div className={styles.field}>
        <label className={styles.label} htmlFor={`${id}-claims`}>
          Unsupported normative claims
        </label>
        <input
          ref={claimsRef}
          id={`${id}-claims`}
          className={styles.input}
          inputMode="numeric"
          autoComplete="off"
          value={claims}
          disabled={pending}
          aria-invalid={field === "claims"}
          aria-describedby={`${invalid("claims")}${id}-hint`}
          onChange={(event) => setClaims(event.target.value)}
        />
        <p id={`${id}-hint`} className={styles.helpText}>
          Count each statement of what must, may or must not be done that its cited passage does not support. Enter 0 if there is none. A
          new mark replaces the one before it.
        </p>
      </div>
      {state.kind === "error" ? (
        <p ref={outcomeRef} id={`${id}-error`} tabIndex={-1} className={styles.fieldError} role="alert">
          {state.message}
        </p>
      ) : null}
      <LiveStatus>
        {state.kind === "done" ? (
          <p ref={outcomeRef} tabIndex={-1}>
            Mark saved.
          </p>
        ) : null}
      </LiveStatus>
      <div className={styles.actions}>
        <button className={styles.primaryButton} type="submit" disabled={pending}>
          Save mark
        </button>
      </div>
    </form>
  );
}
