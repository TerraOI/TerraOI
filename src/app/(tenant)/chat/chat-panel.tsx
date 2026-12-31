"use client";

import { useCallback, useId, useMemo, useRef, useState } from "react";

import { AnswerActions } from "@/components/chat/answer-actions";
import { SAVED_ANSWER_LABEL } from "@/components/knowledge/saved-answer-label";
import type { Answer } from "@/contracts/answer";
import type { ProgressEvent } from "@/contracts/chat";
import { formatCharacters, questionLength, questionTooLongMessage } from "@/platform/chat/question-limit";
import { readChatStream } from "@/platform/chat/stream";
import type { Turn } from "@/platform/chat/transcript";

import styles from "./chat.module.css";
import { LiveStatus } from "@/components/a11y/live-status";

/**
 * The client half of F21 (plan §9.1): a question box, typed progress, and an answer that arrives whole.
 *
 * What this component deliberately cannot do, and why a reviewer should look for exactly this:
 *
 * - **It sends no identity.** The body carries a conversation id, a client message id, an idempotency
 *   key, an expert key and the question. There is no `organisationId`, `userId`, `role`, `host`, model
 *   or provider field to send, and the server refuses the request outright if one appears
 *   (`src/platform/chat/envelope.ts`).
 * - **It renders no answer of its own.** Nothing is shown as a finding until an `answer` frame arrives;
 *   the only text before that is one of five fixed progress labels, chosen from a closed set the
 *   contract defines (§9.3). The server never streams a candidate.
 * - **It keeps no history authority.** On reload the transcript is rebuilt by the server from stored
 *   rows; the browser's own list is a view, not the source (F17). So a reload starts empty and the
 *   employee can open a conversation from the server's copy — which is what makes a pasted fake
 *   assistant turn in the request body pointless.
 */

export interface ChatPanelProps {
  /** The experts this employee may use, resolved server-side from their grants. */
  experts: readonly { key: string; label: string }[];
  /** A server-generated notice when the surface is not available (a tenancy or configuration answer). */
  notice?: string;
  /**
   * A conversation the server loaded from its own stored rows (F17, T-203): the panel continues it
   * under the same id. Never built in the browser; a reload re-reads it from the server.
   */
  initial?: { conversationId: string; expertKey: string; turns: readonly Turn[] };
  /**
   * Called once per delivered answer frame (#659): the run and its conversation are stored by then,
   * so the workspace can ask the server to render the history list again.
   */
  onAnswerDelivered?: () => void;
  /**
   * The longest question search accepts (#681), sent by the page because the constant's module is
   * server code. Without it the panel applies no limit of its own and the route alone refuses.
   */
  maxQuestionChars?: number;
}

const PROGRESS_LABEL: Record<ProgressEvent["type"], string> = {
  routing: "Choosing the expert…",
  searching: "Searching the documents you are allowed to read…",
  reading_records: "Reading the records this expert may use…",
  verifying: "Checking the answer against its sources…",
  tier_changed: "Trying another route for this question…",
};

/**
 * Progress wording. `searching` in the lexical-only lane is stated as reduced search quality (§8.1),
 * and a tier change says only that another route is being tried, never which provider (§9.3).
 */
function progressLabel(event: ProgressEvent): string {
  if (event.type === "searching" && event.retrievalMode === "lexical_only") {
    return "Searching the documents you are allowed to read (reduced search quality: keyword search only)…";
  }
  return PROGRESS_LABEL[event.type];
}

function reducedSearch(progress: readonly ProgressEvent[]): boolean {
  return progress.some((event) => event.type === "searching" && event.retrievalMode === "lexical_only");
}

/**
 * What the employee is told when the connection stops, by what the browser knows at that moment.
 *
 * A stream that opened proves the server stored the conversation, the question and the run first
 * (`http.ts` step 4), so the run can be read back. Where a reload shows it depends on the address:
 * a conversation opened from history has its id there, a new one on `/chat` does not and comes back
 * as the newest entry in the list. With no response at all, the browser cannot know whether the
 * question arrived, so it does not say anything was kept.
 */
function connectionLostMessage(confirmed: boolean, inAddress: boolean): string {
  if (confirmed) {
    return inAddress
      ? "The connection stopped. The answer is still being kept — reload this page to see it."
      : 'The connection stopped. The answer is still being kept — reload this page to see it: open the newest entry under "Your conversations".';
  }
  return inAddress
    ? "The connection stopped before the assistant confirmed your question. Reload this page: if your question is not shown, ask it again."
    : 'The connection stopped before the assistant confirmed your question. Reload this page and open the newest entry under "Your conversations": if your question is not there, ask it again.';
}

/** Announced when a reply arrives: fixed words for its kind, never the reply's own text. */
const ARRIVAL: Record<Answer["status"], string> = {
  answered: "The answer has arrived.",
  partial: "A partial answer has arrived.",
  refused: "A reply has arrived, without an answer.",
  unavailable: "A reply has arrived: the assistant is not available just now.",
};

function newId(): string {
  return crypto.randomUUID();
}

export function ChatPanel({ experts, notice, initial, onAnswerDelivered, maxQuestionChars = Infinity }: ChatPanelProps) {
  const [expertKey, setExpertKey] = useState<string>(initial?.expertKey ?? experts[0]?.key ?? "");
  const [question, setQuestion] = useState("");
  const [turns, setTurns] = useState<Turn[]>(() => [...(initial?.turns ?? [])]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The one line assistive technology is told about without a focus change (WCAG 2.1 SC 4.1.3): the
  // latest progress step, then that a reply arrived. Errors are not repeated here; they have their own
  // status message below.
  const [announcement, setAnnouncement] = useState("");
  // One conversation per panel: the server pins it to this tenant and this employee on insert, so a
  // reused id across tenants is refused rather than adopted.
  const conversationId = useRef<string>(initial?.conversationId ?? newId());
  const limitId = useId();
  const expertNoteId = useId();
  // The expert of a stored conversation, or one chosen before a refresh, may no longer be offered. A
  // select with a value it has no option for shows its first option, which is not what would be sent.
  const selectedExpert = experts.some((expert) => expert.key === expertKey) ? expertKey : "";
  const chooseExpert = selectedExpert === "" && experts.length > 0;
  const length = questionLength(question);
  const tooLong = length > maxQuestionChars;

  const ask = useCallback(async () => {
    const typed = question;
    const text = typed.trim();
    if (text.length === 0 || tooLong || busy) return;
    setBusy(true);
    setError(null);
    // Emptied first, so the same words for the next reply are a change and are announced again.
    setAnnouncement("");
    // Set once the stream opens: from then on the server has stored this conversation and its run.
    let confirmed = false;
    setTurns((current) => [...current, { role: "user", text }, { role: "assistant", answer: null, progress: [] }]);

    // A fresh key for every ask. The panel has no retry of its own, so no key is ever reused here:
    // asking again, even with the same text, is a new question to the server (plan §9.2).
    const idempotencyKey = newId();
    const clientMessageId = newId();
    setQuestion("");
    // Until the stream opens the panel cannot tell whether the question was kept (the server stores
    // it before starting the run, so a later 503 may leave it saved), so every failure before that
    // hands the employee's words back rather than making them retype a long question. The
    // box is disabled while busy, so nothing newer can be overwritten.
    const giveBack = () => setQuestion(typed);

    try {
      const response = await fetch("/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "text/event-stream" },
        body: JSON.stringify({
          conversationId: conversationId.current,
          clientMessageId,
          idempotencyKey,
          expertKey: selectedExpert,
          messages: [{ id: clientMessageId, role: "user", parts: [{ type: "text", text }] }],
        }),
      });

      if (!response.headers.get("content-type")?.includes("text/event-stream")) {
        const payload = (await response.json().catch(() => null)) as { message?: string } | null;
        // The server's safe sentence, not a guess: it already avoids naming a tenant, a table or a
        // provider (plan §8.2), so the panel adds none of its own.
        setError(payload?.message ?? "The assistant could not answer just now.");
        setTurns((current) => current.slice(0, -2));
        giveBack();
        return;
      }
      if (!response.ok) {
        setError("The assistant could not answer just now.");
        // #659 item 4: no stream will fill the pending turn, and the question is handed back to the
        // box, so both turns go, as on the JSON path above; asking again does not list it twice.
        setTurns((current) => current.slice(0, -2));
        giveBack();
        return;
      }

      const read = readChatStream(response);
      if (!read.ok) {
        setError("The assistant could not answer just now.");
        setTurns((current) => current.slice(0, -2));
        giveBack();
        return;
      }
      confirmed = true;
      let delivered = false;
      for await (const frame of read.frames) {
        if (frame.kind === "progress") {
          setAnnouncement(`Progress: ${progressLabel(frame.event)}`);
          setTurns((current) => {
            const next = [...current];
            const last = next[next.length - 1];
            if (last !== undefined && last.role === "assistant") {
              next[next.length - 1] = { ...last, progress: [...last.progress, frame.event] };
            }
            return next;
          });
          continue;
        }

        delivered = true;
        setAnnouncement(ARRIVAL[frame.answer.status]);
        setTurns((current) => {
          const next = [...current];
          const last = next[next.length - 1];
          if (last !== undefined && last.role === "assistant") {
            next[next.length - 1] = { role: "assistant", answer: frame.answer, progress: last.progress, ...(frame.persisted ? {} : { unsaved: true as const }) };
          }
          return next;
        });
        onAnswerDelivered?.();
      }
      if (!delivered) {
        // The stream ended without an answer frame. That is a fact about the connection, not about the
        // run: the server keeps what it wrote, so the panel says where to look rather than guessing at
        // an outcome it never saw.
        setError(connectionLostMessage(true, initial !== undefined));
        setAnnouncement("");
      }
    } catch {
      // A dropped connection or an unreadable frame is not something to interpret either. Once the
      // stream had opened, the run is stored server-side and a reload reads it back, so the employee
      // is told where to look instead of being shown a partial answer. Before that, nothing is known.
      setError(connectionLostMessage(confirmed, initial !== undefined));
      setAnnouncement("");
      if (!confirmed) {
        // No stream ever opened, so both turns go and the words go back to the box, as on every
        // other failure before the stream (#659 item 4). Whether the server kept the question is not
        // known; the conversation's stored history shows it on reload if it did.
        setTurns((current) => current.slice(0, -2));
        giveBack();
      }
    } finally {
      setBusy(false);
    }
  }, [busy, initial, onAnswerDelivered, question, selectedExpert, tooLong]);

  const canAsk = useMemo(() => selectedExpert.length > 0 && length > 0 && !tooLong && !busy, [busy, length, selectedExpert, tooLong]);

  return (
    <section className={styles.panel} aria-label="Ask an expert">
      <form
        className={styles.ask}
        onSubmit={(event) => {
          event.preventDefault();
          void ask();
        }}
      >
        <label className={styles.field}>
          <span className={styles.label}>Expert</span>
          <select
            value={selectedExpert}
            onChange={(event) => setExpertKey(event.target.value)}
            disabled={busy}
            aria-describedby={chooseExpert ? expertNoteId : undefined}
          >
            {chooseExpert && (
              <option value="" disabled>
                Choose an expert
              </option>
            )}
            {experts.map((expert) => (
              <option key={expert.key} value={expert.key}>
                {expert.label}
              </option>
            ))}
          </select>
        </label>
        {chooseExpert && (
          <p id={expertNoteId} className={styles.notice}>
            The expert used here is not available to you now. Choose another expert to continue.
          </p>
        )}
        <label className={styles.field}>
          <span className={styles.label}>Question</span>
          {/* No `maxLength`: the browser would cut a long paste without saying so (#681). */}
          <textarea
            value={question}
            onChange={(event) => setQuestion(event.target.value)}
            rows={3}
            placeholder="Ask about the documents you have access to."
            disabled={busy}
            aria-invalid={tooLong || undefined}
            aria-describedby={tooLong ? `${limitId}-message ${limitId}-count` : undefined}
          />
        </label>
        {/* The count changes with every key, so it is not in a live region. The fixed sentence in the
            status region below is announced once, when the limit is passed. */}
        {tooLong && (
          <p id={`${limitId}-count`} className={styles.error}>
            {formatCharacters(length)} of {formatCharacters(maxQuestionChars)} characters
          </p>
        )}
        <button type="submit" disabled={!canAsk}>
          {busy ? "Working…" : "Ask"}
        </button>
        {notice !== undefined && <p className={styles.notice}>{notice}</p>}
        {/* #659: mounted before any error. Errors are kept out of the polite announcer below, so a
            region inserted with its text could leave a failed ask unannounced. */}
        <LiveStatus>
          {tooLong && (
            <p id={`${limitId}-message`} className={styles.error}>
              {questionTooLongMessage(maxQuestionChars)}
            </p>
          )}
          {error !== null ? <p className={styles.error}>{error}</p> : null}
        </LiveStatus>
      </form>

      <p className={styles.announcer} aria-live="polite" aria-atomic="true">
        {announcement}
      </p>

      <ol className={styles.turns}>
        {turns.map((turn, index) => (
          <li key={`${index}-${turn.role}`} className={turn.role === "user" ? styles.userTurn : styles.assistantTurn}>
            {turn.role === "user" ? (
              <p className={styles.question}>{turn.text}</p>
            ) : (
              <>
                {turn.answer === null && turn.notice === undefined && (
                  <ul className={styles.progress} aria-label="Progress">
                    {turn.progress.map((event, position) => (
                      <li key={`${event.type}-${position}`}>{progressLabel(event)}</li>
                    ))}
                  </ul>
                )}
                {turn.answer === null && turn.notice !== undefined && (
                  <div className={styles.answer} data-status={turn.notice}>
                    <p className={styles.meta} role="note">
                      {turn.notice === "withheld"
                        ? "This answer is no longer available to you because its sources are no longer readable to you."
                        : "No answer is available yet. Reload this page later, or ask again."}
                    </p>
                  </div>
                )}
                {turn.answer !== null && <AnswerBlock answer={turn.answer} reducedSearch={reducedSearch(turn.progress)} saved={turn.unsaved !== true} />}
              </>
            )}
          </li>
        ))}
      </ol>
    </section>
  );
}

/**
 * One delivered answer and its evidence panel (T-203, plan §9.1, §12.1): the summary, status, data
 * class and freshness; each claim with the passage it rests on, its locator and its own limitations;
 * and the answer's unknowns, conflicts and truncation. Only the platform-derived span is shown, never a
 * chunk, record or run id. "Open source" is a button, not a link, for the same reason: the address holds
 * the chunk id. The server checks access again on every click (F24, #296).
 *
 * An `answered` or `partial` answer also carries T-302's rating controls (plan §7.4). They post the
 * run id to `/chat/feedback` and never touch the answer shown here. A `refused` answer offers only
 * Incorrect and Suggest correction, so a wrongful refusal can be reported (#446, FAQ-0030). An
 * `unavailable` answer is an outage and is not rated, and a withheld, unavailable or in-flight turn
 * never reaches this block. A resumed turn starts unrated: no read of the stored rating exists yet.
 * An `answered` or `partial` answer also offers "Save as knowledge" (FAQ-0030).
 */
function AnswerBlock({ answer, reducedSearch: reduced, saved }: { answer: Answer; reducedSearch: boolean; saved: boolean }) {
  // rate_answer_v1 rates only a finished, saved run, and never an outage (#446, #682).
  const rateable = saved && answer.status !== "unavailable";
  return (
    <div className={styles.answer} data-status={answer.status}>
      <p className={styles.summary}>{answer.summary}</p>
      <p className={styles.meta}>
        <span>{answerStatusLabel(answer.status)}</span>
        <span> · class {answer.dataClass}</span>
        <span> · as of {formatAsOf(answer.asOf)}</span>
        {reduced && <span> · reduced search quality (keyword search only)</span>}
      </p>
      {answer.claims.length > 0 && (
        <section className={styles.evidence} aria-label="Evidence">
          <h3 className={styles.evidenceHeading}>Evidence</h3>
          <ol className={styles.claims}>
            {answer.claims.map((claim, claimIndex) => (
              <li key={claim.id}>
                <p>{claim.text}</p>
                <ul className={styles.citations}>
                  {claim.evidence.map((evidence, position) => (
                    <li key={`${claim.id}-${position}`}>
                      <span className={styles.citationMarker}>
                        [{claimIndex + 1}.{position + 1}]
                      </span>{" "}
                      {evidence.kind === "chunk"
                        ? `“${evidence.quotedText}”`
                        : evidence.kind === "record"
                          ? `Record ${evidence.recordType} v${evidence.recordVersion}`
                          : `Form field ${evidence.fieldPath}`}
                      {evidence.kind === "chunk" && (
                        <span className={styles.locator}>
                          {" "}
                          · characters {evidence.span.startChar}–{evidence.span.endChar}
                          {evidence.savedAnswer === true && ` · ${SAVED_ANSWER_LABEL}`}
                        </span>
                      )}
                      {evidence.kind === "chunk" && (
                        <>
                          {" "}
                          <button
                            type="button"
                            className={styles.openSource}
                            aria-label={`Open source ${claimIndex + 1}.${position + 1} in a new tab`}
                            onClick={() => window.open(`/api/evidence/${encodeURIComponent(evidence.chunkId)}`, "_blank", "noopener")}
                          >
                            Open source
                          </button>
                        </>
                      )}
                    </li>
                  ))}
                </ul>
                {claim.limitations.length > 0 && (
                  <ul className={styles.limitations} aria-label="Limitations">
                    {claim.limitations.map((limitation, position) => (
                      <li key={`${claim.id}-limitation-${position}`}>Limitation: {limitation}</li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
      {(answer.unknowns.length > 0 || answer.conflicts.length > 0 || answer.truncation.length > 0) && (
        <details className={styles.unknowns}>
          <summary>What this answer does not cover</summary>
          <ul>
            {answer.unknowns.map((unknown, position) => (
              <li key={`unknown-${position}`}>{unknown}</li>
            ))}
            {answer.conflicts.map((conflict, position) => (
              <li key={`conflict-${position}`}>Possible conflict: {conflict}</li>
            ))}
            {answer.truncation.map((part, position) => (
              <li key={`truncation-${position}`}>Left out: {part}</li>
            ))}
          </ul>
        </details>
      )}
      {rateable && <AnswerActions answer={answer} />}
    </div>
  );
}

function formatAsOf(iso: string): string {
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? "unknown" : `${parsed.toISOString().slice(0, 16).replace("T", " ")} UTC`;
}

/** The four statuses of the merged contract, in words an employee can act on. */
function answerStatusLabel(status: Answer["status"]): string {
  switch (status) {
    case "answered":
      return "Answered from your documents";
    case "partial":
      return "Partly answered: see the notes below";
    case "refused":
      return "No answer that could be verified";
    case "unavailable":
      return "Not available just now";
  }
}
