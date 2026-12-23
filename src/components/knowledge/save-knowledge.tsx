"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";

import { LiveStatus } from "@/components/a11y/live-status";
import type { Answer } from "@/contracts/answer";
import { isIngestibleInM1 } from "@/contracts/provider-route";

import { SubmissionReview, type AudienceOption, type CitedSource, type SubmissionOutcome } from "./submission-review";
import styles from "./submission-review.module.css";

/**
 * T-302 "Save as knowledge" (plan §7.4, F15): opens the save form under one answered or partial answer.
 *
 * Opening it asks the server which audiences this run allows, by run id only; a submit posts to
 * T-302b's route. Neither carries a tenant or a citation list: the server derives the citations from
 * the run (FAQ-0025) and decides the audience again on submit (FAQ-0018). A refused submit is followed
 * by a fresh read, so the form shows what is allowed now, not what was allowed when it was opened.
 *
 * `contextDataClass` is required by ADR-0013's request. It is the class the server put on this answer,
 * and only ever a floor: the server raises it to the run's and the cited sources' class (D-62), so a
 * changed value cannot lower what is stored.
 */

export const AUDIENCES_ENDPOINT = "/knowledge/submissions/audiences";
export const SUBMISSIONS_ENDPOINT = "/api/knowledge/submissions";

/** Fixed sentences: a server's own error text is never shown. */
export const SAVE_MESSAGE = {
  loading: "Checking who may read this...",
  ready: "Check the text and choose who may read it.",
  cannotSave: "This answer cannot be saved. The form below says why.",
  saved: "Submitted. A reviewer will look at it.",
  savedEarlier: "Your earlier text was submitted. That does not include your latest changes.",
  audiencesUnavailable: "The audiences for this answer could not be loaded. Please try again.",
  sourcesLost:
    "This answer cannot be saved: you may no longer be able to read every source it cites, or your access has changed.",
  audienceRefused:
    "This was not saved: that audience is not allowed for this answer now. Its sources or data class may rule it out. Choose another one.",
  notAccepted:
    "This was not saved: that audience did not accept it. Its collection may not be cleared for this answer's data class. Choose another one.",
  invalid: "This was not saved. Check the text, or shorten it, and try again.",
  refusedUnexplained:
    "This was not saved: the service refused it, and the reason could not be checked. Your text is still here. Please try again.",
  signedOutOnOpen: "You are signed out. Sign in again to save this answer.",
  signedOut: "This was not saved because you are signed out. Copy your text, then sign in again.",
  unconfirmed:
    "The service did not confirm this, so it may not have been saved. Your text is still here. If you try again with the same text and audience, it is the same save.",
  uncheckedEvidence:
    "This answer also rests on records or form fields. Who may read those cannot be checked yet, so it cannot be saved.",
  restricted: "This answer is in the restricted class, which cannot be saved as knowledge.",
} as const;

/**
 * The chat answer's own words for a partial answer and for what it does not cover (`chat-panel.tsx`).
 * A test compares them with the rendered answer, so a change there fails until it is made here too.
 */
const PARTIAL_LABEL = "Partly answered — some of it was withheld";
const NOT_COVERED_LABEL = "What this answer does not cover";

/**
 * The proposed text, in the order the chat answer shows it: the summary, each claim with its own
 * limitations straight after it, then everything the answer says it does not cover. A reviewer cannot
 * open the run, so a caveat left out here, or cut loose from its claim, is lost to them.
 *
 * Every claim is written, even when its words also appear in the summary: the summary may be denying
 * them ("It is not true that ..."). Nothing is deduplicated, since limited claims share one sentence
 * and each must keep its own. It is never cut to fit: the form refuses text that is too long.
 */
export function submissionDraft(answer: Answer): string {
  const claims = answer.claims.flatMap((claim) => [
    claim.text,
    ...claim.limitations.map((limitation) => `Limitation: ${limitation}`),
  ]);
  // Never compared with the summary: the same words there may say what the answer does cover.
  const notCovered = [
    ...answer.unknowns,
    ...answer.conflicts.map((conflict) => `Possible conflict: ${conflict}`),
    ...answer.truncation.map((part) => `Left out: ${part}`),
  ];
  return [
    ...(answer.status === "partial" ? [PARTIAL_LABEL] : []),
    answer.summary,
    ...claims,
    ...(notCovered.length > 0 ? [`${NOT_COVERED_LABEL}:`, ...notCovered] : []),
  ].join("\n");
}

const QUOTE_MAX = 200;

/** The cited passages as the evidence panel shows them; no source or chunk id reaches the page. */
function citedSources(answer: Answer): CitedSource[] {
  const found = new Map<string, CitedSource>();
  for (const evidence of answer.claims.flatMap((claim) => claim.evidence)) {
    if (evidence.kind !== "chunk") continue;
    const letters = Array.from(evidence.quotedText);
    const quote = letters.length > QUOTE_MAX ? `${letters.slice(0, QUOTE_MAX).join("")}…` : evidence.quotedText;
    const locator = `characters ${evidence.span.startChar}–${evidence.span.endChar}`;
    found.set(`${quote}\u0000${locator}`, { title: `“${quote}”`, locator });
  }
  return [...found.values()];
}

/** A reason this answer can never be saved, whatever the audience. Containment covers documents only. */
function blocked(answer: Answer): string | undefined {
  if (!isIngestibleInM1(answer.dataClass)) return SAVE_MESSAGE.restricted;
  const unchecked = answer.claims.some((claim) => claim.evidence.some((evidence) => evidence.kind !== "chunk"));
  return unchecked ? SAVE_MESSAGE.uncheckedEvidence : undefined;
}

type Audiences = { audiences: AudienceOption[]; refusal?: string };
type AudienceRead = ({ ok: true } & Audiences) | { ok: false; reason: "lost" | "signed_out" | "unavailable" };

/**
 * Unconfirmed save attempts of one answer (#835, ADR-0020): the retry id of each save whose outcome
 * the form has not seen confirmed, keyed by the save itself. Kept in this tab's session storage so a
 * retry after a lost reply, including after the page is loaded again, is the same save. A confirmed
 * save drops its attempt, so a later deliberate save is a new attempt.
 */
const RETRY_STORAGE_PREFIX = "terraoi.submission-retry.";
const UUID_TEXT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type PendingAttempts = Record<string, string>;

function newRetryId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function readPending(runId: string): PendingAttempts {
  try {
    const raw = sessionStorage.getItem(RETRY_STORAGE_PREFIX + runId);
    if (raw === null) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    const pending: PendingAttempts = {};
    for (const [payload, retryId] of Object.entries(parsed)) {
      if (typeof retryId === "string" && UUID_TEXT.test(retryId)) pending[payload] = retryId;
    }
    return pending;
  } catch {
    return {};
  }
}

function writePending(runId: string, pending: PendingAttempts): void {
  try {
    if (Object.keys(pending).length === 0) sessionStorage.removeItem(RETRY_STORAGE_PREFIX + runId);
    else sessionStorage.setItem(RETRY_STORAGE_PREFIX + runId, JSON.stringify(pending));
  } catch {
    // Storage may be unavailable; the in-memory copy still covers a retry on this page.
  }
}

function post(url: string, body: Record<string, unknown>): Promise<Response> {
  return fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
  });
}

function isOption(value: unknown): value is AudienceOption {
  const option = value as Partial<AudienceOption> | null;
  return typeof option?.id === "string" && typeof option.label === "string" && typeof option.allowed === "boolean";
}

async function readAudiences(runId: string): Promise<AudienceRead> {
  try {
    const response = await post(AUDIENCES_ENDPOINT, { runId });
    const body = (await response.json().catch(() => null)) as
      | { ok?: unknown; error?: unknown; audiences?: unknown; refusal?: unknown }
      | null;
    if (response.status === 401) return { ok: false, reason: "signed_out" };
    if (body?.error === "refused") return { ok: false, reason: "lost" };
    if (!response.ok || body?.ok !== true || !Array.isArray(body.audiences) || !body.audiences.every(isOption)) {
      return { ok: false, reason: "unavailable" };
    }
    return { ok: true, audiences: body.audiences, ...(typeof body.refusal === "string" ? { refusal: body.refusal } : {}) };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

type Load = { kind: "loading" } | ({ kind: "ready" } & Audiences) | { kind: "failed"; message: string };

export interface SaveKnowledgeProps {
  answer: Answer;
  /** The proposed text. The parent keeps it, so closing the form or a failure never loses it. */
  draft: string;
  onDraftChange: (text: string) => void;
}

export function SaveKnowledge({ answer, draft, onDraftChange }: SaveKnowledgeProps) {
  const [open, setOpen] = useState(false);
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [submitting, setSubmitting] = useState(false);
  // The last completed submit. An object, so submitting the same text again is still a new outcome.
  const [saved, setSaved] = useState<{ draft: string } | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const savedNote = useRef<HTMLParagraphElement>(null);
  const latestRead = useRef(0);
  // The draft when the last submit completed, while that is still news: a later draft or opening the
  // form again ends it, and the note then stays out of the live region.
  const [news, setNews] = useState<string | null>(null);
  const latestDraft = useRef(draft);
  // #835: one retry id per unconfirmed save attempt of this answer.
  const pendingRetries = useRef<PendingAttempts | null>(null);
  const sources = citedSources(answer);
  // The same text is not offered twice; a correction changes the draft and brings the button back.
  const offered = open || saved === null || saved.draft !== draft;
  const refusal = blocked(answer) ?? (load.kind === "ready" ? load.refusal : undefined);

  useEffect(() => {
    if (open) heading.current?.focus();
  }, [open]);

  useLayoutEffect(() => {
    latestDraft.current = draft;
  }, [draft]);

  // Saving removes the form, and focus that was in it falls to the body: it goes to the outcome. Focus
  // anywhere else is left alone, since the employee may be typing a correction.
  useLayoutEffect(() => {
    const active = document.activeElement;
    if (saved !== null && (active === null || active === document.body)) savedNote.current?.focus();
  }, [saved]);

  async function read(): Promise<void> {
    const mine = ++latestRead.current;
    setLoad({ kind: "loading" });
    const result = await readAudiences(answer.runId);
    if (mine !== latestRead.current) return; // closed and opened again since
    if (result.ok) setLoad({ kind: "ready", audiences: result.audiences, refusal: result.refusal });
    else if (result.reason === "lost") setLoad({ kind: "ready", audiences: [], refusal: SAVE_MESSAGE.sourcesLost });
    else setLoad({ kind: "failed", message: result.reason === "signed_out" ? SAVE_MESSAGE.signedOutOnOpen : SAVE_MESSAGE.audiencesUnavailable });
  }

  /** What a refused submit means now: the read is repeated and the form shows its answer. */
  async function explainRefusal(audienceId: string): Promise<string> {
    const result = await readAudiences(answer.runId);
    if (result.ok) {
      setLoad({ kind: "ready", audiences: result.audiences, refusal: result.refusal });
      const still = result.audiences.some((option) => option.id === audienceId && option.allowed);
      return still ? SAVE_MESSAGE.notAccepted : SAVE_MESSAGE.audienceRefused;
    }
    if (result.reason === "lost") {
      setLoad({ kind: "ready", audiences: [] });
      return SAVE_MESSAGE.sourcesLost;
    }
    return result.reason === "signed_out" ? SAVE_MESSAGE.signedOut : SAVE_MESSAGE.refusedUnexplained;
  }

  /** The retry id of this save attempt: the same one again while that save is unconfirmed. */
  function retryIdFor(payload: string): string {
    const pending = pendingRetries.current ?? readPending(answer.runId);
    const existing = pending[payload];
    if (existing !== undefined) {
      pendingRetries.current = pending;
      return existing;
    }
    const retryId = newRetryId();
    pending[payload] = retryId;
    pendingRetries.current = pending;
    writePending(answer.runId, pending);
    return retryId;
  }

  function settleRetry(payload: string): void {
    const pending = { ...(pendingRetries.current ?? readPending(answer.runId)) };
    delete pending[payload];
    pendingRetries.current = pending;
    writePending(answer.runId, pending);
  }

  async function send(audienceId: string, text: string): Promise<SubmissionOutcome> {
    const save = {
      collectionId: audienceId,
      // Text that is no longer the answer's own is the employee's correction of it.
      // The browser decides this and the server does not compare the text with the run, so `answer`
      // is a label for the reviewer, never proof that the text is the verified answer (#744 N2).
      kind: text === submissionDraft(answer).trim() ? "answer" : "correction",
      proposedText: text,
      contextDataClass: answer.dataClass,
      agentRunId: answer.runId,
    };
    const payload = JSON.stringify(save);
    const retryId = retryIdFor(payload);
    let response: Response;
    let body: { submissionId?: unknown } | null;
    try {
      response = await post(SUBMISSIONS_ENDPOINT, { ...save, retryId });
      body = (await response.json().catch(() => null)) as { submissionId?: unknown } | null;
    } catch {
      return { ok: false, message: SAVE_MESSAGE.unconfirmed };
    }
    if (response.ok && typeof body?.submissionId === "string") {
      settleRetry(payload);
      return { ok: true };
    }
    if (response.status === 401) return { ok: false, message: SAVE_MESSAGE.signedOut };
    if (response.status === 403 || response.status === 409) return { ok: false, message: await explainRefusal(audienceId) };
    if (response.status >= 400 && response.status < 500) return { ok: false, message: SAVE_MESSAGE.invalid };
    return { ok: false, message: SAVE_MESSAGE.unconfirmed };
  }

  async function submit(audienceId: string): Promise<SubmissionOutcome> {
    setSubmitting(true);
    const submitted = draft;
    try {
      const outcome = await send(audienceId, submitted.trim());
      if (outcome.ok) {
        setSaved({ draft: submitted });
        setNews(latestDraft.current);
        setOpen(false);
      }
      return outcome;
    } finally {
      setSubmitting(false);
    }
  }

  const savedMessage =
    saved !== null && !open ? (
      <p ref={savedNote} tabIndex={-1} className={styles.note}>
        {saved.draft === draft ? SAVE_MESSAGE.saved : SAVE_MESSAGE.savedEarlier}
      </p>
    ) : null;
  const canSave = refusal === undefined && sources.length > 0;

  return (
    <div className={styles.root} data-save-knowledge="">
      {offered ? (
        <button
          type="button"
          className={styles.button}
          aria-expanded={open}
          disabled={submitting}
          onClick={() => {
            setNews(null);
            if (!open) void read();
            setOpen(!open);
          }}
        >
          Save as knowledge
        </button>
      ) : null}
      <LiveStatus>
        {open && load.kind === "loading" ? <p className={styles.note}>{SAVE_MESSAGE.loading}</p> : null}
        {open && load.kind === "ready" ? (
          <p className={styles.note}>
            {canSave && load.audiences.some((option) => option.allowed) ? SAVE_MESSAGE.ready : SAVE_MESSAGE.cannotSave}
          </p>
        ) : null}
        {news === draft ? savedMessage : null}
      </LiveStatus>
      {news === draft ? null : savedMessage}
      {open ? (
        <>
          <h3 ref={heading} tabIndex={-1}>
            Save as knowledge
          </h3>
          {load.kind === "failed" ? (
            <>
              <p role="alert" className={styles.note}>
                {load.message}
              </p>
              <button
                type="button"
                className={styles.button}
                onClick={() => {
                  heading.current?.focus(); // this button goes away with the message
                  void read();
                }}
              >
                Try again
              </button>
            </>
          ) : null}
          {load.kind === "ready" ? (
            <SubmissionReview
              sources={sources}
              audiences={load.audiences}
              refusal={refusal}
              proposedText={draft}
              onProposedTextChange={onDraftChange}
              onSubmit={({ audienceId }) => submit(audienceId)}
            />
          ) : null}
        </>
      ) : null}
    </div>
  );
}
