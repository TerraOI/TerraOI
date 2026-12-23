"use client";

import { useId, useRef, useState } from "react";
import { z } from "zod";

import { DataClass } from "@/contracts/data-class";
import type { ReviewText } from "@/platform/knowledge/review-text";

import formStyles from "../forms/forms.module.css";
import styles from "./document-pages.module.css";

/**
 * #848 / ADR-0022: the full extracted text of a waiting document, one reading page at a time. The
 * server decides who may read it. The uploaded file is not offered here.
 */

const FAILURE: Record<string, string> = {
  unauthorized: "Your session has ended. Sign in again in another tab, then try again here.",
  forbidden: "You do not have permission to review this document.",
  tenancy: "You do not have permission to review this document.",
  not_found: "This document is no longer waiting for your review.",
  origin_mismatch: "This request could not be verified. Reload the page and try again.",
  invalid_request: "This page of the text could not be read. Reload the page and try again.",
};
const OUTAGE = "The full text could not be read because the service is unavailable. Please try again.";

const ReviewTextAnswer = z.strictObject({
  readingPage: z.int().min(0),
  readingPageCount: z.int().min(1),
  dataClass: DataClass,
  textSource: z.enum(["artifacts", "passages", "version_text", "none"]),
  lowConfidencePages: z.array(
    z.strictObject({ readingPage: z.int().min(0).nullable(), page: z.int().min(0).nullable() }),
  ),
  units: z.array(
    z.strictObject({
      unitIndex: z.int().min(0),
      page: z.int().min(0).nullable(),
      section: z.string().nullable(),
      table: z.string().nullable(),
      text: z.string(),
      lowOcrConfidence: z.boolean(),
    }),
  ),
});

function labelOf(page: number | null, readingPage: number): string {
  return page === null ? `part ${readingPage + 1}` : `page ${page}`;
}

function lowSummary(text: ReviewText): string | null {
  if (text.lowConfidencePages.length === 0) return null;
  const names = text.lowConfidencePages.map((p) =>
    p.readingPage === null ? "an unlocated part" : labelOf(p.page, p.readingPage),
  );
  if (names.length === 1) return `Low OCR confidence on ${names[0]}.`;
  return `Low OCR confidence on ${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}.`;
}

export function DocumentReviewText({ sourceVersionId, name }: { sourceVersionId: string; name: string }) {
  const id = useId();
  const busy = useRef(false);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [shown, setShown] = useState<ReviewText | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  async function load(readingPage: number): Promise<void> {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    setFailure(null);
    try {
      const response = await fetch("/api/knowledge/review/text", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sourceVersionId, readingPage }),
      });
      const answer = (await response.json()) as unknown;
      if (!response.ok) {
        const code = String((answer as { error?: { code?: unknown } } | null)?.error?.code);
        setFailure(FAILURE[code] ?? OUTAGE);
        return;
      }
      const parsed = ReviewTextAnswer.safeParse(answer);
      if (!parsed.success || parsed.data.readingPage !== readingPage) {
        setFailure(OUTAGE);
        return;
      }
      setShown(parsed.data);
      setOpen(true);
    } catch {
      setFailure(OUTAGE);
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  if (!open) {
    return (
      <div className={styles.reader}>
        <button
          type="button"
          className={formStyles.secondaryButton}
          aria-disabled={pending}
          aria-label={`Read the full text: ${name}`}
          onClick={() => void load(0)}
        >
          {pending ? "Reading…" : "Read the full text"}
        </button>
        {failure === null ? null : (
          <p className={styles.error} role="alert">
            {failure}
          </p>
        )}
      </div>
    );
  }

  if (shown === null) return null;
  const last = shown.readingPageCount - 1;
  const here = shown.units[0];
  const summary = lowSummary(shown);
  const heading = here === undefined ? "Full text" : `Full text, ${labelOf(here.page, shown.readingPage)}`;
  const lowHere = shown.units.some((unit) => unit.lowOcrConfidence);

  const step = (label: string, target: number, disabled: boolean) => (
    <button
      type="button"
      className={formStyles.secondaryButton}
      aria-disabled={pending || disabled}
      onClick={() => {
        if (!disabled) void load(target);
      }}
    >
      {label}
    </button>
  );

  return (
    <section className={styles.reader} aria-labelledby={`${id}-heading`}>
      <h3 id={`${id}-heading`} className={formStyles.helpText}>
        {heading} ({shown.readingPage + 1} of {shown.readingPageCount})
      </h3>
      {summary === null ? null : <p className={styles.message}>{summary}</p>}
      {shown.lowConfidencePages.some((p) => p.readingPage !== null) ? (
        <div className={formStyles.actions}>
          {shown.lowConfidencePages.map((p, i) =>
            p.readingPage === null ? null : (
              <button
                key={`${p.readingPage}-${i}`}
                type="button"
                className={formStyles.secondaryButton}
                aria-disabled={pending}
                onClick={() => {
                  if (p.readingPage !== null) void load(p.readingPage);
                }}
              >
                {p.page === null ? `Part ${p.readingPage + 1}` : `Page ${p.page}`}
              </button>
            ),
          )}
        </div>
      ) : null}
      {lowHere ? <p className={styles.warning}>This page had low OCR confidence.</p> : null}
      {shown.units.length === 0 ? (
        <p className={styles.message}>No text was extracted.</p>
      ) : (
        <div className={styles.text} role="region" aria-labelledby={`${id}-heading`} tabIndex={0}>
          {shown.units.map((unit) => (
            <div key={unit.unitIndex} className={styles.unit}>
              {unit.section !== null || unit.table !== null ? (
                <p className={formStyles.helpText}>{[unit.section, unit.table].filter((v) => v !== null).join(" · ")}</p>
              ) : null}
              <p className={styles.unitText}>{unit.text}</p>
            </div>
          ))}
        </div>
      )}
      <div className={formStyles.actions}>
        {step("Previous page", shown.readingPage - 1, shown.readingPage === 0)}
        {step("Next page", shown.readingPage + 1, shown.readingPage >= last)}
        <button type="button" className={formStyles.secondaryButton} onClick={() => setOpen(false)}>
          Close the full text
        </button>
      </div>
      {pending ? <p className={styles.message}>Reading…</p> : null}
      {failure === null ? null : (
        <p className={styles.error} role="alert">
          {failure}
        </p>
      )}
    </section>
  );
}
