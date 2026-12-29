"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import type { FormTemplate } from "@/contracts/form-template";
import type { DraftRef } from "@/platform/forms/forms-rpc";
import {
  dataClassLabel,
  parseFormSubmissionEntries,
  toRawFormInputs,
  validateFormValues,
  type FormFieldSpec,
  type FormValues,
} from "@/platform/forms/template-schema";

import styles from "./forms.module.css";
import { LiveStatus } from "@/components/a11y/live-status";
import { useRestoreFocus } from "@/components/a11y/use-restore-focus";

interface ActionResponse {
  ok: boolean;
  state?: "draft" | "submitted";
  submissionId?: string;
  /** With a saved draft. */
  revision?: number;
  /** With a submit that failed after its draft was saved. */
  draft?: DraftRef;
  code?: string;
  message?: string;
  fieldErrors?: Record<string, string>;
}

function fieldLabel(name: string): string {
  const spaced = name.replaceAll("_", " ").trim();
  return spaced.length === 0 ? name : spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/**
 * Number fields whose text is not a number, such as "12-5". The browser shows that text but reports the
 * value as empty, so without this check an optional field would be saved without it and nobody told.
 */
function unreadableNumbers(form: HTMLFormElement | null, fields: readonly FormFieldSpec[]): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const input of form?.querySelectorAll<HTMLInputElement>('input[type="number"]') ?? []) {
    if (!input.validity.badInput) continue;
    const kind = fields.find((field) => field.name === input.name)?.kind;
    errors[input.name] = kind === "integer" ? "Enter a whole number." : "Enter a valid number.";
  }
  return errors;
}

export function FormRenderer({
  template,
  fields,
  csrfToken,
  supersedesSubmissionId,
  initialValues,
  draft: reopenedDraft,
}: {
  template: FormTemplate;
  fields: readonly FormFieldSpec[];
  csrfToken: string;
  supersedesSubmissionId?: string;
  /** Prefill from a reopened draft or the submission being corrected (#220 N1, N2). */
  initialValues?: FormValues;
  /** A reopened draft (#220 N1): saving and submitting use this draft. */
  draft?: DraftRef;
}) {
  const [rawValues, setRawValues] = useState<Record<string, string | boolean>>(() =>
    toRawFormInputs(fields, initialValues),
  );
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  // #659: element ids come from React and the field's position, never from its property name. A
  // name may hold a space, which splits `aria-describedby`, and `a` + "-help" is the field `a-help`.
  const idBase = useId();
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // The stored draft behind this form. An edit keeps it: the next save or submit writes over it (#677).
  const [draft, setDraft] = useState<DraftRef | null>(reopenedDraft ?? null);
  /** Whether the stored draft holds what is on screen, so that the page may say "Draft saved". */
  const [draftIsCurrent, setDraftIsCurrent] = useState(reopenedDraft !== undefined);
  const [submittedId, setSubmittedId] = useState<string | null>(null);
  const [pending, setPending] = useState<"draft" | "submit" | null>(null);
  // Counts edits. The fields stay editable while a request is in flight, so a response compares
  // this with what it was at send time to know whether its draft still matches the screen.
  const edits = useRef(0);
  const confirmation = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLFormElement>(null);
  // A save disables the buttons, and a browser takes focus away from a disabled one (#836).
  const holdFocus = useRestoreFocus(root, pending !== null);

  // The confirmation replaces the form, and with it the button that had focus. A status region
  // mounted with its text already in it is not reliably announced (WCAG 4.1.3), so focus goes to it.
  // `submittedId` starts null and is set only by a submit, so this never runs on first render.
  useEffect(() => {
    if (submittedId !== null) confirmation.current?.focus();
  }, [submittedId]);

  function updateField(name: string, nextValue: string | boolean) {
    edits.current += 1;
    setRawValues((prev) => ({ ...prev, [name]: nextValue }));
    setFieldErrors((prev) => {
      if (!(name in prev)) return prev;
      const copy = { ...prev };
      delete copy[name];
      return copy;
    });
    setDraftIsCurrent(false);
  }

  async function runAction(action: "draft" | "submit") {
    setErrorMessage(null);
    const coerced = parseFormSubmissionEntries(template, rawValues);
    const checked = validateFormValues(template, template.version, coerced);
    const unreadable = unreadableNumbers(root.current, fields);
    if (!checked.ok) {
      setErrorMessage(checked.message);
      setFieldErrors(checked.code === "validation" ? { ...checked.fieldErrors, ...unreadable } : {});
      return;
    }
    if (Object.keys(unreadable).length > 0) {
      setErrorMessage("Check the highlighted fields and try again.");
      setFieldErrors(unreadable);
      return;
    }

    holdFocus();
    setPending(action);
    const editsAtSend = edits.current;
    const adopt = (stored: DraftRef) => {
      setDraft(stored);
      setDraftIsCurrent(edits.current === editsAtSend);
    };
    /** Null when the answer is not JSON. */
    const send = async (step: "draft" | "submit", named: DraftRef | null): Promise<ActionResponse | null> => {
      const response = await fetch("/forms/submit", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          action: step,
          csrfToken,
          templateId: template.id,
          templateVersion: template.version,
          values: checked.values,
          ...(named === null ? {} : { draft: named }),
          ...(supersedesSubmissionId !== undefined ? { supersedesSubmissionId } : {}),
        }),
      });
      const answer = (await response.json().catch(() => null)) as ActionResponse | null;
      return answer === null ? null : { ...answer, ok: response.ok && answer.ok };
    };
    try {
      // A first submit saves its draft before it submits. If the answer to the submit is then lost, the
      // retry names that draft and is refused, where a submit without one would capture a second record.
      const saveFirst = action === "submit" && draft === null;
      let body = await send(saveFirst ? "draft" : action, draft);
      let savedFirst: DraftRef | undefined;
      if (saveFirst && body?.ok && body.state === "draft" && body.submissionId !== undefined && body.revision !== undefined) {
        savedFirst = { submissionId: body.submissionId, revision: body.revision };
        setDraft(savedFirst);
        body = await send("submit", savedFirst);
      }

      if (body === null) {
        setErrorMessage("The service returned an unreadable response. Please try again.");
        return;
      }

      if (!body.ok) {
        setErrorMessage(body.message ?? "Could not save this form. Please try again.");
        setFieldErrors(body.fieldErrors ?? {});
        const left = body.draft ?? savedFirst;
        if (left !== undefined) adopt(left);
        return;
      }

      setFieldErrors({});
      if (body.state === "draft" && typeof body.submissionId === "string" && typeof body.revision === "number") {
        adopt({ submissionId: body.submissionId, revision: body.revision });
      } else if (body.state === "submitted" && typeof body.submissionId === "string") {
        setSubmittedId(body.submissionId);
      }
    } catch {
      setErrorMessage("Could not reach the server. Please try again.");
    } finally {
      setPending(null);
    }
  }

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    void runAction("submit");
  }

  if (submittedId !== null) {
    return (
      <section className={styles.container} aria-labelledby="form-submitted-heading">
        <Link className={styles.backLink} href="/forms">
          ← Back to forms
        </Link>
        <div ref={confirmation} className={styles.statusBanner} role="status" tabIndex={-1}>
          <h1 id="form-submitted-heading" className={styles.title}>
            Form submitted
          </h1>
          <p className={styles.subtitle}>
            Captured as an immutable knowledge record ({template.version}, submission {submittedId}). Publication
            follows the collection review policy.
          </p>
        </div>
        <div className={styles.actions}>
          <Link className={styles.primaryButton} href={`/forms/${template.id}?supersedes=${submittedId}`}>
            Create correction
          </Link>
          <Link className={styles.secondaryButton} href="/forms">
            Back to forms
          </Link>
        </div>
      </section>
    );
  }

  return (
    <section className={styles.container} aria-labelledby="form-heading">
      <header className={styles.header}>
        <Link className={styles.backLink} href="/forms">
          ← Back to forms
        </Link>
        <h1 id="form-heading" className={styles.title}>
          {template.name}
        </h1>
        {template.description ? <p className={styles.subtitle}>{template.description}</p> : null}
        <div className={styles.metaRow}>
          <span className={styles.badge}>{template.serviceKey}</span>
          <span className={styles.badge}>Version {template.version}</span>
          <span className={styles.badge}>{dataClassLabel(template.dataClass)}</span>
        </div>
      </header>

      <p className={styles.notice}>
        Drafts stay private to you. Submitting captures an immutable record against template version{" "}
        <strong>{template.version}</strong> with data class <strong>{dataClassLabel(template.dataClass)}</strong>.
      </p>

      {supersedesSubmissionId !== undefined ? (
        <p className={styles.notice} role="note">
          Creating a correction linked to submission <code>{supersedesSubmissionId}</code>. The prior submission is
          preserved unchanged.
        </p>
      ) : null}

      <LiveStatus>
        {draft !== null && draftIsCurrent ? (
          <p className={styles.statusBanner}>
            Draft saved (ID <code>{draft.submissionId}</code>). It is private to you until you submit.
          </p>
        ) : null}
      </LiveStatus>

      {errorMessage !== null ? (
        <p className={styles.errorBanner} role="alert">
          {errorMessage}
        </p>
      ) : null}

      <form ref={root} className={styles.form} onSubmit={onSubmit} noValidate>
        <input type="hidden" name="templateVersion" value={template.version} />

        {fields.map((field, index) => {
          const inputId = `${idBase}-field-${index}`;
          const helpId = field.helpText ? `${inputId}-help` : undefined;
          const errorId = fieldErrors[field.name] ? `${inputId}-error` : undefined;
          const describedBy = [helpId, errorId].filter(Boolean).join(" ") || undefined;
          const label = fieldLabel(field.name);
          const value = rawValues[field.name];

          if (field.kind === "boolean") {
            return (
              <div key={field.name} className={styles.field}>
                <label className={styles.checkboxRow} htmlFor={inputId}>
                  <input
                    id={inputId}
                    name={field.name}
                    type="checkbox"
                    checked={value === true}
                    onChange={(event) => updateField(field.name, event.target.checked)}
                    aria-describedby={describedBy}
                  />
                  <span className={styles.label}>{label}</span>
                </label>
                {field.helpText ? (
                  <p id={helpId} className={styles.helpText}>
                    {field.helpText}
                  </p>
                ) : null}
                {fieldErrors[field.name] ? (
                  <p id={errorId} className={styles.fieldError}>
                    {fieldErrors[field.name]}
                  </p>
                ) : null}
              </div>
            );
          }

          // No `maxLength` on either box: a browser cuts a longer paste to fit and says nothing. The check before
          // each save says it instead.
          const useTextarea = field.kind === "string" && (field.maxLength === undefined || field.maxLength > 200);
          const inputType = field.kind === "string" ? "text" : "number";

          return (
            <div key={field.name} className={styles.field}>
              <label className={styles.label} htmlFor={inputId}>
                {label}
                {field.unit ? <span className={styles.unit}> ({field.unit})</span> : null}
                {field.required ? " *" : ""}
              </label>

              {useTextarea ? (
                <textarea
                  id={inputId}
                  name={field.name}
                  className={styles.textarea}
                  value={typeof value === "string" ? value : ""}
                  onChange={(event) => updateField(field.name, event.target.value)}
                  placeholder={field.placeholder}
                  required={field.required}
                  aria-invalid={errorId !== undefined}
                  aria-describedby={describedBy}
                />
              ) : (
                <input
                  id={inputId}
                  name={field.name}
                  className={styles.input}
                  type={inputType}
                  step={field.kind === "integer" ? 1 : field.kind === "number" ? "any" : undefined}
                  inputMode={field.kind === "integer" ? "numeric" : undefined}
                  value={typeof value === "string" ? value : ""}
                  onChange={(event) => updateField(field.name, event.target.value)}
                  placeholder={field.placeholder}
                  required={field.required}
                  aria-invalid={errorId !== undefined}
                  aria-describedby={describedBy}
                />
              )}

              {field.helpText ? (
                <p id={helpId} className={styles.helpText}>
                  {field.helpText}
                </p>
              ) : null}
              {fieldErrors[field.name] ? (
                <p id={errorId} className={styles.fieldError}>
                  {fieldErrors[field.name]}
                </p>
              ) : null}
            </div>
          );
        })}

        <div className={styles.actions}>
          <button
            type="button"
            className={styles.secondaryButton}
            disabled={pending !== null}
            onClick={() => void runAction("draft")}
          >
            {pending === "draft" ? "Saving draft..." : "Save draft"}
          </button>
          <button type="submit" className={styles.primaryButton} disabled={pending !== null}>
            {pending === "submit" ? "Submitting..." : "Submit form"}
          </button>
        </div>
      </form>
    </section>
  );
}
