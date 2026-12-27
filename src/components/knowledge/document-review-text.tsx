"use client";

import { useEffect, useId, useRef, useState } from "react";
import { z } from "zod";

import { DataClass } from "@/contracts/data-class";
import type { ReviewText } from "@/platform/knowledge/review-text";

import { LiveStatus } from "@/components/a11y/live-status";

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
  textCuts: z.array(
    z.strictObject({
      readingPage: z.int().min(0).nullable(),
      page: z.int().min(0).nullable(),
      certain: z.boolean(),
    }),
  ),
  units: z.array(
    z.strictObject({
      unitIndex: z.int().min(0),
      page: z.int().min(0).nullable(),
      section: z.string().nullable(),
      table: z.string().nullable(),
      text: z.string(),
      lowOcrConfidence: z.boolean(),
      includesHidden: z.boolean(),
    }),
  ),
});

function labelOf(page: number | null, readingPage: number): string {
  return page === null ? `part ${readingPage + 1}` : `page ${page}`;
}

function uniqueNames(pages: ReviewText["lowConfidencePages"]): string[] {
  const seen = new Set<string>();
  const names: string[] = [];
  for (const page of pages) {
    const name = page.readingPage === null ? "an unlocated part" : labelOf(page.page, page.readingPage);
    const key = page.page === null ? name : `page:${page.page}`;
    if (seen.has(key)) continue;
    seen.add(key);
    names.push(name);
  }
  return names;
}

function joined(names: string[]): string {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

function lowSummary(text: ReviewText): string | null {
  const names = uniqueNames(text.lowConfidencePages);
  return names.length === 0 ? null : `Low OCR confidence on ${joined(names)}.`;
}

/** Whether, and where, text of the whole document is missing or may be (#876). */
function cutSummary({ textCuts }: ReviewText, hasFile: boolean): string | null {
  if (textCuts.length === 0) return null;
  const located = (certain: boolean) =>
    joined(uniqueNames(textCuts.filter((cut) => cut.certain === certain && cut.readingPage !== null)));
  const unlocated = (certain: boolean) => textCuts.some((cut) => cut.certain === certain && cut.readingPage === null);
  const cut = located(true);
  const maybe = located(false);
  const missing = textCuts.some((c) => c.certain);
  return [
    missing ? "Some of this document's text is missing." : "Some of this document's text may be missing.",
    cut === "" ? "" : `It was cut on ${cut}.`,
    unlocated(true) ? `It is not recorded where${cut === "" ? "" : " else"} it was cut.` : "",
    maybe === "" ? "" : `It may ${missing ? "also " : ""}have been cut on ${maybe}.`,
    unlocated(false) ? `It is not recorded whether ${cut === "" && maybe === "" ? "it" : "more"} was cut.` : "",
    `${hasFile ? "Open the file" : "Ask for the original"} and compare before you approve.`,
  ]
    .filter((sentence) => sentence !== "")
    .join(" ");
}

type LocatedPage = { readingPage: number; page: number | null };

function uniquePages(pages: ReviewText["lowConfidencePages"]): LocatedPage[] {
  const seen = new Set<string>();
  const located: LocatedPage[] = [];
  for (const page of pages) {
    if (page.readingPage === null) continue;
    const key = page.page === null ? `reading:${page.readingPage}` : `page:${page.page}`;
    if (seen.has(key)) continue;
    seen.add(key);
    located.push({ readingPage: page.readingPage, page: page.page });
  }
  return located;
}

export function DocumentReviewText({ sourceVersionId, name, hasFile }: { sourceVersionId: string; name: string; hasFile: boolean }) {
  const id = useId();
  const busy = useRef(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  const [shown, setShown] = useState<ReviewText | null>(null);
  const [failure, setFailure] = useState<string | null>(null);

  // Opening removes the button that had focus, and closing removes the reader. Put focus on the
  // heading, then back on "Read the full text" (#862 B1).
  useEffect(() => {
    if (open) headingRef.current?.focus();
    else if (wasOpen.current) openButton.current?.focus();
    wasOpen.current = open;
  }, [open]);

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
          ref={openButton}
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
  const cuts = cutSummary(shown, hasFile);
  const cutHere = shown.textCuts.find((cut) => cut.readingPage === shown.readingPage);
  // Cuts first: of a page's several reading pages, its button opens the one that was cut.
  const flaggedPages = uniquePages([...shown.textCuts, ...shown.lowConfidencePages]).sort(
    (a, b) => a.readingPage - b.readingPage,
  );

  const step = (label: string, target: number, disabled: boolean) => (
    <button
      type="button"
      className={formStyles.secondaryButton}
      aria-disabled={pending || disabled}
      aria-label={`${label}: ${name}`}
      onClick={() => {
        if (!disabled) void load(target);
      }}
    >
      {label}
    </button>
  );

  return (
    <section className={styles.reader} aria-labelledby={`${id}-heading`}>
      <h3
        ref={headingRef}
        id={`${id}-heading`}
        className={formStyles.helpText}
        tabIndex={-1}
        aria-describedby={cuts === null ? undefined : `${id}-cuts`}
      >
        {heading} ({shown.readingPage + 1} of {shown.readingPageCount})
      </h3>
      <LiveStatus>
        <p className={styles.visuallyHidden}>
          {heading} ({shown.readingPage + 1} of {shown.readingPageCount})
        </p>
        {cutHere === undefined ? null : (
          <p className={styles.warning}>
            {cutHere.certain ? "The rest of this page is missing." : "The rest of this page may be missing."}
          </p>
        )}
      </LiveStatus>
      {cuts === null ? null : (
        <p id={`${id}-cuts`} className={styles.message}>
          {cuts}
        </p>
      )}
      {summary === null ? null : <p className={styles.message}>{summary}</p>}
      {flaggedPages.length > 0 ? (
        <div className={formStyles.actions}>
          {flaggedPages.map((p) => (
            <button
              key={`${p.readingPage}-${p.page ?? ""}`}
              type="button"
              className={formStyles.secondaryButton}
              aria-disabled={pending}
              onClick={() => void load(p.readingPage)}
            >
              {p.page === null ? `Part ${p.readingPage + 1}` : `Page ${p.page}`}
            </button>
          ))}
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
              {unit.includesHidden ? <p className={styles.warning}>Includes hidden cells</p> : null}
              <p className={styles.unitText}>{unit.text}</p>
            </div>
          ))}
        </div>
      )}
      <div className={formStyles.actions}>
        {step("Previous page", shown.readingPage - 1, shown.readingPage === 0)}
        {step("Next page", shown.readingPage + 1, shown.readingPage >= last)}
        <button
          type="button"
          className={formStyles.secondaryButton}
          aria-label={`Close the full text: ${name}`}
          onClick={() => setOpen(false)}
        >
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
