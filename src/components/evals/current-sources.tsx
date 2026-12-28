"use client";

import { useEffect, useId, useRef, useState } from "react";

import type { DataClass } from "@/contracts/data-class";
import { dataClassLabel } from "@/platform/forms/template-schema";

import formStyles from "../forms/forms.module.css";
import { PassagesAnswer, type PassagesRequest } from "./evidence-passages";
import styles from "./evidence-picker.module.css";

/** A version of the case's source that is published now, for the reviewer to read before approving again. */
export interface CurrentSource {
  sourceVersionId: string;
  name: string;
  dataClass: DataClass;
}

const FAILED = "The document could not be read. Please try again.";

/** The current documents of a case that takes no evidence (ADR-0018 section 4). Their text is shown as text only. */
export function CurrentSources({ caseId, sources }: { caseId: string; sources: ReadonlyArray<CurrentSource> }) {
  const id = useId();
  const busy = useRef(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [opened, setOpened] = useState<{ source: CurrentSource; answer: PassagesAnswer } | null>(null);

  // Each part of a document replaces the one before it, so focus goes to its heading.
  useEffect(() => {
    if (opened !== null) heading.current?.focus();
  }, [opened]);

  async function read(source: CurrentSource, fromIndex: number) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setMessage(null);
    const body: PassagesRequest = { action: "open", sourceVersionId: source.sourceVersionId, start: { fromIndex } };
    try {
      const response = await fetch(`/evals/${caseId}/evidence/passages`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
      });
      const answer = (await response.json()) as { message?: unknown } | null;
      if (response.ok) setOpened({ source, answer: PassagesAnswer.parse(answer) });
      else setMessage(typeof answer?.message === "string" ? answer.message : FAILED);
    } catch {
      setMessage(FAILED);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  const next = opened?.answer.nextIndex ?? null;
  return (
    <section aria-labelledby={`${id}-sources`}>
      <h3 id={`${id}-sources`} className={formStyles.cardTitle}>
        The source as it is now
      </h3>
      <p>
        The source of this case changed. Read it, and approve the case only if the expected answer is still right. The case
        then names the version shown here and takes its data class if that is higher.
      </p>
      <ul className={styles.results}>
        {sources.map((source) => (
          <li key={source.sourceVersionId}>
            {source.name} <span className={formStyles.badge}>{dataClassLabel(source.dataClass)}</span>
            <div className={formStyles.actions}>
              <button
                type="button"
                className={formStyles.secondaryButton}
                aria-disabled={pending}
                aria-label={`Read ${source.name}`}
                onClick={() => void read(source, 0)}
              >
                Read the document
              </button>
            </div>
          </li>
        ))}
      </ul>
      {message === null ? null : (
        <p className={formStyles.errorBanner} role="alert">
          {message}
        </p>
      )}
      {opened === null ? null : (
        <section aria-labelledby={`${id}-text`}>
          <h4 ref={heading} id={`${id}-text`} tabIndex={-1}>
            {opened.source.name}
          </h4>
          {opened.answer.passages.map((passage) => (
            <div key={passage.chunkId}>
              {passage.page === null ? null : <p className={formStyles.helpText}>Page {passage.page}</p>}
              <p className={styles.excerpt}>{passage.text}</p>
            </div>
          ))}
          {next === null ? (
            <p className={formStyles.helpText}>End of the document.</p>
          ) : (
            <button
              type="button"
              className={formStyles.secondaryButton}
              aria-disabled={pending}
              onClick={() => void read(opened.source, next)}
            >
              Next part
            </button>
          )}
        </section>
      )}
    </section>
  );
}
