"use client";

import Link from "next/link";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";

import { ClaimType, RefusalKey } from "@/contracts/answer";
import { CaseType, ExpectedAnswerStatus } from "@/contracts/eval-case";

import adminStyles from "../admin/admin.module.css";
import formStyles from "../forms/forms.module.css";
import styles from "./case-edit.module.css";
import { citationIsAChoice, citationOf, editProblem, editsOf, type CaseDraft, type CaseEditItem } from "./case-edits";
import { MAX_ENTRY_CHARS, MAX_QUESTION_CHARS } from "./edit-limits";

export type { CaseEditItem };

const UNCONFIRMED =
  "The edit could not be confirmed. Your text is still here. Open the case in another tab to see whether it was saved before you try again.";

const words = (value: string) => value.replaceAll("_", " ");
/** `unavailable` belongs to its own status, which sets it. */
const REFUSALS = RefusalKey.options.filter((key) => key !== "unavailable");

/** A reviewer's edit of one eval case (#674). The server names the reviewer, and SQL checks every field again. */
export function CaseEdit({ item, csrfToken }: { item: CaseEditItem; csrfToken: string }) {
  const id = useId();
  const [draft, setDraft] = useState<CaseDraft>({
    question: item.question,
    answerPoints: item.answerPoints ?? [],
    forbiddenClaims: item.forbiddenClaims ?? [],
    claimTypes: item.claimTypes ?? [],
    caseType: item.caseType,
    expectedStatus: item.expectedStatus,
    refusalKey: item.refusalKey,
    citationRequired: item.citationRequired ?? true,
  });
  const [state, setState] = useState<"open" | "sending" | "done">("open");
  const [error, setError] = useState<string | null>(null);
  const [focus, setFocus] = useState<{ field: string } | null>(null);
  const busy = useRef(false);
  const doneHeading = useRef<HTMLHeadingElement>(null);

  const change = (part: Partial<CaseDraft>) => setDraft((now) => ({ ...now, ...part }));

  // A new object each time, so a second problem in the same field takes focus again.
  useEffect(() => {
    if (focus !== null) document.getElementById(`${id}-${focus.field}`)?.focus();
  }, [focus, id]);
  useEffect(() => {
    if (state === "done") doneHeading.current?.focus();
  }, [state]);

  async function send(): Promise<string | null> {
    try {
      const response = await fetch("/evals/decide", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          csrfToken,
          caseId: item.id,
          revision: item.revision,
          decision: "edit",
          edits: editsOf(item, draft),
        }),
      });
      const body = (await response.json()) as { ok?: unknown; message?: unknown } | null;
      if (response.ok && body?.ok === true) return null;
      return typeof body?.message === "string" ? body.message : UNCONFIRMED;
    } catch {
      return UNCONFIRMED;
    }
  }

  async function save(event: FormEvent) {
    event.preventDefault();
    if (busy.current) return;
    const problem = editProblem(item, draft);
    if (problem !== null) {
      setError(problem.message);
      setFocus({ field: problem.field });
      return;
    }
    busy.current = true;
    setError(null);
    setState("sending");
    const refused = await send();
    busy.current = false;
    setError(refused);
    setState(refused === null ? "done" : "open");
  }

  if (state === "done") {
    return (
      <div className={formStyles.container}>
        <h1 ref={doneHeading} className={formStyles.title} tabIndex={-1}>
          Edit saved
        </h1>
        <p>{draft.question}</p>
        <p>The case is waiting for a decision. Approve it as a separate decision, once you have read it again.</p>
        <div className={formStyles.actions}>
          <Link href={`/evals/${item.id}`}>Open the case</Link>
          <Link href="/evals">All eval cases</Link>
        </div>
      </div>
    );
  }

  return (
    <div className={formStyles.container}>
      <Link className={formStyles.backLink} href={`/evals/${item.id}`}>
        Back to the case
      </Link>
      <header className={formStyles.header}>
        <h1 className={formStyles.title}>Edit the case</h1>
        <p className={formStyles.subtitle}>
          The source, the data class and the author stay as they are. To change one of those, draft a new case.
          {item.loses === null ? null : <strong> Saving removes {item.loses}.</strong>}
        </p>
      </header>

      <form className={formStyles.form} onSubmit={(event) => void save(event)} noValidate>
        <fieldset disabled={state === "sending"} style={{ display: "contents" }}>
          <div className={formStyles.field}>
            <label className={formStyles.label} htmlFor={`${id}-question`}>
              Question
            </label>
            <textarea
              id={`${id}-question`}
              className={formStyles.textarea}
              value={draft.question}
              maxLength={MAX_QUESTION_CHARS}
              onChange={(event) => change({ question: event.target.value })}
            />
          </div>
          <Choice
            id={`${id}-case-type`}
            label="Case type"
            value={draft.caseType}
            options={CaseType.options}
            onChange={(caseType) => change({ caseType })}
          />
          <Entries
            id={`${id}-points`}
            legend="Expected answer points"
            entry="Answer point"
            add="Add an answer point"
            texts={draft.answerPoints}
            onChange={(answerPoints) => change({ answerPoints })}
          />
          <Entries
            id={`${id}-claims`}
            legend="Claims that make the answer wrong"
            entry="Claim"
            add="Add a claim"
            texts={draft.forbiddenClaims}
            onChange={(forbiddenClaims) => change({ forbiddenClaims })}
          />
          <fieldset className={styles.group}>
            <legend className={formStyles.label}>Expected claim types</legend>
            {ClaimType.options.map((type, index) => (
              <label key={type} className={formStyles.checkboxRow}>
                <input
                  id={index === 0 ? `${id}-claim-types` : undefined}
                  type="checkbox"
                  checked={draft.claimTypes.includes(type)}
                  onChange={(event) =>
                    change({
                      claimTypes: event.target.checked
                        ? [...draft.claimTypes, type]
                        : draft.claimTypes.filter((chosen) => chosen !== type),
                    })
                  }
                />
                {words(type)}
              </label>
            ))}
          </fieldset>
          <Choice
            id={`${id}-status`}
            label="Expected answer status"
            value={draft.expectedStatus}
            options={ExpectedAnswerStatus.options}
            onChange={(expectedStatus) => change({ expectedStatus })}
          />
          {draft.expectedStatus === "refused" ? (
            <Choice
              id={`${id}-refusal`}
              label="Expected refusal"
              value={draft.refusalKey === "unavailable" ? null : draft.refusalKey}
              options={REFUSALS}
              onChange={(refusalKey) => change({ refusalKey })}
            />
          ) : null}
          {citationIsAChoice(item, draft.expectedStatus) ? (
            <label className={formStyles.checkboxRow}>
              <input
                type="checkbox"
                checked={draft.citationRequired}
                onChange={(event) => change({ citationRequired: event.target.checked })}
              />
              A citation is required
            </label>
          ) : (
            <Citation required={citationOf(item, draft)} />
          )}
        </fieldset>
        {error === null ? null : (
          <p className={formStyles.errorBanner} role="alert">
            {error}
          </p>
        )}
        <div className={formStyles.actions}>
          <button type="submit" className={formStyles.primaryButton} aria-disabled={state === "sending"}>
            {state === "sending" ? "Saving…" : "Save the edit"}
          </button>
        </div>
      </form>
    </div>
  );
}

function Citation({ required }: { required: boolean | null }) {
  if (required === null) return null;
  return (
    <p className={formStyles.helpText}>
      {required
        ? "A citation is required. That can be turned off only by expecting a refused or unavailable answer."
        : "No citation is required, because no answer is expected."}
    </p>
  );
}

function Choice<T extends string>({
  id,
  label,
  value,
  options,
  onChange,
}: {
  id: string;
  label: string;
  value: T | null;
  options: ReadonlyArray<T>;
  onChange: (value: T) => void;
}) {
  return (
    <div className={formStyles.field}>
      <label className={formStyles.label} htmlFor={id}>
        {label}
      </label>
      <select
        id={id}
        className={adminStyles.select}
        value={value ?? ""}
        onChange={(event) => {
          const chosen = options.find((option) => option === event.target.value);
          if (chosen !== undefined) onChange(chosen);
        }}
      >
        {value === null ? <option value="">Not chosen</option> : null}
        {options.map((option) => (
          <option key={option} value={option}>
            {words(option)}
          </option>
        ))}
      </select>
    </div>
  );
}

/** A list of texts. A new entry takes focus; after a removal the Add button does, because the entry is gone. */
function Entries({
  id,
  legend,
  entry,
  add,
  texts,
  onChange,
}: {
  id: string;
  legend: string;
  entry: string;
  add: string;
  texts: ReadonlyArray<string>;
  onChange: (texts: ReadonlyArray<string>) => void;
}) {
  const [focus, setFocus] = useState<{ on: string } | null>(null);
  useEffect(() => {
    if (focus !== null) document.getElementById(`${id}-${focus.on}`)?.focus();
  }, [focus, id]);

  return (
    <fieldset className={styles.group}>
      <legend className={formStyles.label}>{legend}</legend>
      {texts.map((text, index) => (
        <div key={index} className={formStyles.field}>
          <label className={formStyles.helpText} htmlFor={`${id}-${index}`}>
            {entry} {index + 1}
          </label>
          <textarea
            id={`${id}-${index}`}
            className={formStyles.textarea}
            value={text}
            maxLength={MAX_ENTRY_CHARS}
            onChange={(event) => onChange(texts.map((other, i) => (i === index ? event.target.value : other)))}
          />
          <div className={formStyles.actions}>
            <button
              type="button"
              className={formStyles.secondaryButton}
              onClick={() => {
                onChange(texts.filter((_, i) => i !== index));
                setFocus({ on: "add" });
              }}
            >
              Remove {entry.toLowerCase()} {index + 1}
            </button>
          </div>
        </div>
      ))}
      <div className={formStyles.actions}>
        <button
          id={`${id}-add`}
          type="button"
          className={formStyles.secondaryButton}
          onClick={() => {
            onChange([...texts, ""]);
            setFocus({ on: String(texts.length) });
          }}
        >
          {add}
        </button>
      </div>
    </fieldset>
  );
}
