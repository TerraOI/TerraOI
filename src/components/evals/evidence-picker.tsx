"use client";

import Link from "next/link";
import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent } from "react";
import type { z } from "zod";

import { LiveStatus } from "@/components/a11y/live-status";
import type { DataClass } from "@/contracts/data-class";
import { dataClassLabel } from "@/platform/forms/template-schema";

import formStyles from "../forms/forms.module.css";
import { EvidenceApproval } from "./evidence-approval";
import { MAX_QUOTE_CHARS, MAX_QUOTES } from "./evidence-limits";
import {
  MAX_SEARCH_CHARS,
  PassagesAnswer,
  SearchAnswer,
  type PassagesRequest,
  type PassageStart,
} from "./evidence-passages";
import styles from "./evidence-picker.module.css";

/**
 * ADR-0018 slices 4 and 5: a reviewer finds a passage, reads it in its document, chooses the words that support
 * the case, and approves it with them. The choices live in this component only, and the server checks each one.
 */

export interface EvidencePickerCase {
  id: string;
  revision: number;
  question: string;
  answerPoints: ReadonlyArray<string>;
  expectedSource: string;
  dataClass: DataClass;
}

export interface Quote {
  sourceVersionId: string;
  chunkId: string;
  quotedText: string;
  place: string;
  dataClass: DataClass;
}
interface OpenDocument {
  sourceVersionId: string;
  start: PassageStart;
  /** The places before this one, so that "Previous passages" can go back. */
  trail: ReadonlyArray<PassageStart>;
  answer: PassagesAnswer;
}
type Fault = { at: "search" | "document"; message: string } | null;

const FAILED = "The documents could not be read. Please try again.";

const placeOf = ({ page, section, table }: { page: number | null; section: string | null; table: string | null }) =>
  [page === null ? null : `Page ${page}`, section, table].filter((part) => part !== null).join(" · ") || "Place not recorded";
const nameOf = ({ fileName, versionNumber }: PassagesAnswer) => `${fileName ?? "Document without a file name"}, version ${versionNumber}`;

/**
 * The document's own text between two positions of a text box. The box shows a "\r\n" as one character, and a
 * quote must be an exact piece of the stored text.
 */
export function rawSlice(raw: string, start: number, end: number): string {
  const units = raw.match(/\r\n|[^]/g) ?? [];
  return units.slice(start, end).join("");
}

export function EvidencePicker({ item, csrfToken }: { item: EvidencePickerCase; csrfToken: string }) {
  const id = useId();
  const busy = useRef(false);
  const wordsRef = useRef<HTMLInputElement>(null);
  const documentHeading = useRef<HTMLHeadingElement>(null);
  const doneHeading = useRef<HTMLHeadingElement>(null);
  const quotesHeading = useRef<HTMLHeadingElement>(null);
  const [words, setWords] = useState("");
  const [page, setPage] = useState("");
  const [pending, setPending] = useState<"search" | "document" | null>(null);
  const [fault, setFault] = useState<Fault>(null);
  const [notice, setNotice] = useState("");
  const [found, setFound] = useState<SearchAnswer | null>(null);
  const [opened, setOpened] = useState<OpenDocument | null>(null);
  const [approval, setApproval] = useState<"open" | "sending" | "done">("open");
  const [quotes, setQuotes] = useState<ReadonlyArray<Quote>>([]);

  // Each page of a document replaces the one before it, so focus goes to its heading.
  useEffect(() => {
    if (opened !== null) documentHeading.current?.focus();
  }, [opened]);
  useEffect(() => {
    if (approval === "done") doneHeading.current?.focus();
  }, [approval]);

  async function ask<T>(at: "search" | "document", body: PassagesRequest, answers: z.ZodType<T>): Promise<T | null> {
    if (busy.current) return null;
    busy.current = true;
    setPending(at);
    setFault(null);
    setNotice("");
    try {
      const response = await fetch(`/evals/${item.id}/evidence/passages`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
      });
      const answer = (await response.json()) as { message?: unknown } | null;
      if (response.ok) return answers.parse(answer);
      setFault({ at, message: typeof answer?.message === "string" ? answer.message : FAILED });
    } catch {
      setFault({ at, message: FAILED });
    } finally {
      busy.current = false;
      setPending(null);
    }
    return null;
  }

  async function search(event: FormEvent) {
    event.preventDefault();
    const wanted = words.trim();
    if (wanted === "") {
      setFault({ at: "search", message: "Type the words to look for." });
      wordsRef.current?.focus();
      return;
    }
    const answer = await ask("search", { action: "search", words: wanted }, SearchAnswer);
    if (answer === null) return;
    setFound(answer);
    const count = answer.hits.length;
    if (count === 0) setNotice("No passage found. Try other words, or fewer.");
    else {
      setNotice(
        `${count} ${count === 1 ? "passage" : "passages"} found.${answer.more ? " There may be more. Add words to narrow the search." : ""}`,
      );
    }
  }

  async function open(sourceVersionId: string, start: PassageStart, trail: ReadonlyArray<PassageStart>) {
    const answer = await ask("document", { action: "open", sourceVersionId, start }, PassagesAnswer);
    if (answer !== null) setOpened({ sourceVersionId, start, trail, answer });
  }

  function goToPage(event: FormEvent, from: OpenDocument) {
    event.preventDefault();
    if (!/^[1-9]\d{0,8}$/.test(page.trim())) {
      setFault({ at: "document", message: "Type a page number, such as 12." });
      return;
    }
    void open(from.sourceVersionId, { page: Number(page) }, [...from.trail, from.start]);
  }

  function choose(quote: Quote) {
    if (approval !== "open") return;
    const refuse = (message: string) => {
      setNotice("");
      setFault({ at: "document", message });
    };
    const same = (other: Quote) => other.chunkId === quote.chunkId && other.quotedText === quote.quotedText;
    if (quote.quotedText.trim() === "") return refuse("Select some of the passage's text first.");
    if (quote.quotedText.length > MAX_QUOTE_CHARS) {
      return refuse(`A quote can have at most ${MAX_QUOTE_CHARS.toLocaleString("en-US")} characters. Select a shorter part.`);
    }
    if (quotes.some(same)) return refuse("You have already chosen this quote.");
    if (quotes.length >= MAX_QUOTES) return refuse(`A case can have at most ${MAX_QUOTES} quotes. Remove one first.`);
    setFault(null);
    setQuotes([...quotes, quote]);
    setNotice(`Quote added. ${quotes.length + 1} of ${MAX_QUOTES} chosen.`);
  }

  function remove(index: number) {
    if (approval !== "open") return;
    setQuotes(quotes.filter((_, i) => i !== index));
    setNotice("Quote removed.");
    quotesHeading.current?.focus();
  }

  const faultAt = (at: "search" | "document") =>
    fault?.at === at ? (
      <p id={`${id}-${at}-fault`} className={formStyles.errorBanner} role="alert">
        {fault.message}
      </p>
    ) : null;

  if (approval === "done") {
    return (
      <div className={formStyles.container}>
        <h1 ref={doneHeading} className={formStyles.title} tabIndex={-1}>
          Case approved
        </h1>
        <p>{item.question}</p>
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
        <h1 className={formStyles.title}>Choose evidence</h1>
        <p className={formStyles.subtitle}>
          Find the passages that support this case, choose the exact words, and approve the case with them. Your choices are
          kept only while this page is open.
        </p>
      </header>

      <section className={formStyles.card} aria-labelledby={`${id}-case`}>
        <h2 id={`${id}-case`} className={formStyles.cardTitle}>
          {item.question}
        </h2>
        <p className={formStyles.helpText}>Expected answer points</p>
        {item.answerPoints.length === 0 ? (
          <p>None given.</p>
        ) : (
          <ul>
            {item.answerPoints.map((point, index) => (
              <li key={index}>{point}</li>
            ))}
          </ul>
        )}
        <p className={formStyles.helpText}>Expected source</p>
        <p className={styles.excerpt}>{item.expectedSource}</p>
      </section>

      <div>
        <section className={styles.section} aria-labelledby={`${id}-search`}>
          <h2 id={`${id}-search`} className={formStyles.cardTitle}>
            Find a passage
          </h2>
          <form className={formStyles.form} onSubmit={(event) => void search(event)} noValidate>
            <div className={formStyles.field}>
              <label className={formStyles.label} htmlFor={`${id}-words`}>
                Words to look for
              </label>
              <input
                ref={wordsRef}
                id={`${id}-words`}
                className={formStyles.input}
                value={words}
                maxLength={MAX_SEARCH_CHARS}
                autoComplete="off"
                aria-describedby={fault?.at === "search" ? `${id}-search-fault ${id}-hint` : `${id}-hint`}
                onChange={(event) => setWords(event.target.value)}
              />
              <p id={`${id}-hint`} className={formStyles.helpText}>
                Copy a phrase from the document if you can, or type its file name. Only published documents are searched.
              </p>
            </div>
            {faultAt("search")}
            <div className={formStyles.actions}>
              <button type="submit" className={formStyles.primaryButton} aria-disabled={pending !== null}>
                {pending === "search" ? "Searching…" : "Search"}
              </button>
            </div>
          </form>
          {found === null || found.narrowed ? null : (
            <p className={formStyles.helpText}>
              The service of this case&apos;s expert is not known, so every document you can read was searched.
            </p>
          )}
          <ul className={styles.results}>
            {(found?.hits ?? []).map((hit, index) => (
              <li key={hit.chunkId} className={formStyles.card}>
                <p className={formStyles.helpText}>
                  {hit.byFileName ? "The file name matches. This is the document's first passage." : placeOf(hit)}
                </p>
                <p className={styles.excerpt}>{hit.excerpt}</p>
                <span className={formStyles.badge}>{dataClassLabel(hit.dataClass)}</span>
                <div className={formStyles.actions}>
                  <button
                    type="button"
                    className={formStyles.secondaryButton}
                    aria-disabled={pending !== null}
                    aria-label={`Open passage ${index + 1} in its document`}
                    onClick={() => void open(hit.sourceVersionId, { chunkId: hit.chunkId }, [])}
                  >
                    Open in its document
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </section>

        {opened === null ? null : (
          <section className={styles.section} aria-labelledby={`${id}-document`}>
            <h2 ref={documentHeading} id={`${id}-document`} className={formStyles.cardTitle} tabIndex={-1}>
              {nameOf(opened.answer)}
            </h2>
            <p className={formStyles.helpText}>
              Select the words that support the case, with the mouse or with Shift and the arrow keys. Then choose “Use the
              selected text”.
            </p>
            <DocumentSteps opened={opened} pending={pending !== null} onOpen={open} />
            <form className={styles.pageField} onSubmit={(event) => goToPage(event, opened)} noValidate>
              <label className={formStyles.label} htmlFor={`${id}-page`}>
                Page number
              </label>
              <input
                id={`${id}-page`}
                className={formStyles.input}
                inputMode="numeric"
                autoComplete="off"
                value={page}
                aria-describedby={fault?.at === "document" ? `${id}-document-fault` : undefined}
                onChange={(event) => setPage(event.target.value)}
              />
              <button type="submit" className={formStyles.secondaryButton} aria-disabled={pending !== null}>
                Go to page
              </button>
            </form>
            {pending === "document" ? <p className={formStyles.helpText}>Reading…</p> : null}
            {opened.answer.passages.map((passage, index) => (
              <Passage
                key={passage.chunkId}
                number={index + 1}
                passage={passage}
                onUse={(quotedText) =>
                  choose({
                    sourceVersionId: opened.sourceVersionId,
                    chunkId: passage.chunkId,
                    quotedText,
                    place: `${nameOf(opened.answer)} · ${placeOf(passage)}`,
                    dataClass: passage.dataClass,
                  })
                }
              />
            ))}
          </section>
        )}

        {/* Kept in view: a passage's buttons can be several screens away from either end of the document. Inside
            this block, so that they never cover the Approve button below it. */}
        <div className={styles.messages}>
          {faultAt("document")}
          <LiveStatus>{notice === "" ? null : <p className={formStyles.statusBanner}>{notice}</p>}</LiveStatus>
        </div>
      </div>

      <section className={styles.section} aria-labelledby={`${id}-quotes`}>
        <h2 ref={quotesHeading} id={`${id}-quotes`} className={formStyles.cardTitle} tabIndex={-1}>
          Chosen quotes ({quotes.length} of {MAX_QUOTES})
        </h2>
        {quotes.length === 0 ? <p className={formStyles.helpText}>None yet.</p> : null}
        <ol className={styles.results}>
          {quotes.map((quote, index) => (
            <li key={`${quote.chunkId}:${quote.quotedText}`} className={formStyles.card}>
              <blockquote className={styles.quote}>{quote.quotedText}</blockquote>
              <p className={formStyles.helpText}>{quote.place}</p>
              <div className={formStyles.actions}>
                <button
                  type="button"
                  className={formStyles.secondaryButton}
                  aria-label={`Remove quote ${index + 1}`}
                  onClick={() => remove(index)}
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ol>
      </section>

      <EvidenceApproval item={item} csrfToken={csrfToken} quotes={quotes} sending={approval === "sending"} onChange={setApproval} />
    </div>
  );
}

function DocumentSteps({
  opened: { sourceVersionId, start, trail, answer },
  pending,
  onOpen,
}: {
  opened: OpenDocument;
  pending: boolean;
  onOpen: (sourceVersionId: string, start: PassageStart, trail: ReadonlyArray<PassageStart>) => Promise<void>;
}) {
  const before = trail.at(-1);
  const step = (label: string, target: PassageStart | null, next: ReadonlyArray<PassageStart>) => (
    <button
      type="button"
      className={formStyles.secondaryButton}
      aria-disabled={pending || target === null}
      onClick={() => {
        if (target !== null) void onOpen(sourceVersionId, target, next);
      }}
    >
      {label}
    </button>
  );
  return (
    <div className={formStyles.actions}>
      {step("Start of the document", { fromIndex: 0 }, [...trail, start])}
      {step("Previous passages", before ?? null, trail.slice(0, -1))}
      {step("Next passages", answer.nextIndex === null ? null : { fromIndex: answer.nextIndex }, [...trail, start])}
    </div>
  );
}

/**
 * A text box that takes no edits. It is not marked `readOnly`, because Chrome then gives the keyboard no way
 * to select in it. Instead it refuses each edit before it happens, and React puts back one that cannot be
 * refused, such as text composed with an input method.
 */
function Passage({
  number,
  passage,
  onUse,
}: {
  number: number;
  passage: PassagesAnswer["passages"][number];
  onUse: (quotedText: string) => void;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  // React's own onBeforeInput does not see a deletion. In a layout effect, so the box never takes an edit first.
  useLayoutEffect(() => {
    const element = box.current;
    const refuse = (event: Event) => event.preventDefault();
    element?.addEventListener("beforeinput", refuse);
    return () => element?.removeEventListener("beforeinput", refuse);
  }, []);
  const useSelection = () => {
    const { selectionStart, selectionEnd } = box.current ?? { selectionStart: 0, selectionEnd: 0 };
    onUse(rawSlice(passage.text, selectionStart, selectionEnd));
  };
  return (
    <div className={styles.passage}>
      <div className={formStyles.metaRow}>
        <span className={formStyles.helpText}>{placeOf(passage)}</span>
        <span className={formStyles.badge}>{dataClassLabel(passage.dataClass)}</span>
      </div>
      <textarea
        ref={box}
        className={styles.passageText}
        aria-readonly="true"
        inputMode="none"
        spellCheck={false}
        value={passage.text}
        onChange={() => {}}
        aria-label={`Passage ${number}, ${placeOf(passage)}`}
      />
      <div className={formStyles.actions}>
        <button
          type="button"
          className={formStyles.secondaryButton}
          aria-label={`Use the selected text of passage ${number}`}
          onClick={useSelection}
        >
          Use the selected text
        </button>
        <button
          type="button"
          className={formStyles.secondaryButton}
          aria-label={`Use the whole passage ${number}`}
          onClick={() => onUse(passage.text)}
        >
          Use the whole passage
        </button>
      </div>
    </div>
  );
}
