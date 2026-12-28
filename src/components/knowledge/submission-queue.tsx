"use client";

import { useRouter } from "next/navigation";
import { useEffect, useId, useRef, useState } from "react";

import { LiveStatus } from "@/components/a11y/live-status";
import type { KnowledgeSubmissionItem } from "@/platform/knowledge/submission-list";
import type { KnowledgeSubmissionNames } from "@/platform/knowledge/submission-names";

import formStyles from "../forms/forms.module.css";
import { SubmissionFacts, submissionTitle } from "./submission-facts";
import styles from "./submission-queue.module.css";

/**
 * T-302 reviewer queue (plan §7.4, F15). It shows the rows the server returned and posts a decision to
 * T-302b's review route. Who may review, and what, is decided by the server on the read and again on
 * the decision; nothing here filters by eligibility or names a tenant.
 */

export type QueueLoad =
  | { ok: true; submissions: readonly KnowledgeSubmissionItem[]; hasMore: boolean }
  | { ok: false; message: string };

type Decision = "approve" | "reject";
type Failure = "reason_missing" | "reason_too_long" | "signed_out" | "invalid" | "unverified" | "outage" | "no_access" | "not_found" | "duplicate" | "refused";

/** After these the queue on screen may be out of date, so it is read again. */
const STALE: readonly Failure[] = ["no_access", "not_found", "refused"];

/** The limit of `ReviewKnowledgeSubmissionRequest`, which still decides; a test holds the two together. */
const MAX_REASON = 2000;

const FAILURE_BY_CODE: Record<string, Failure> = {
  unauthorized: "signed_out",
  validation: "invalid",
  invalid_request: "invalid",
  payload_too_large: "invalid",
  origin_mismatch: "unverified",
  tenancy: "no_access",
  forbidden: "no_access",
  constraint: "not_found",
  identical_note: "duplicate",
  rejected: "refused",
};

const FAILURE_MESSAGE: Record<Failure, string> = {
  reason_missing: "Give a reason before rejecting this submission.",
  reason_too_long: "Shorten the reason to at most 2,000 characters.",
  signed_out: "Your session has ended. Sign in again in another tab, then try again here.",
  invalid: "The decision was not accepted. Check the reason and try again.",
  unverified: "This request could not be verified. Copy your reason, reload the page and try again.",
  outage: "The decision could not be confirmed because the service is unavailable. Please try again.",
  no_access: "This decision was not applied. You do not have permission to decide this submission.",
  not_found: "This decision was not applied. The submission could not be found.",
  duplicate: "An identical note is already in this collection.",
  refused: "This submission could not be rejected. It may already have been decided or withdrawn.",
};

/**
 * The route gives one code for "already decided", "the collection does not clear the class" and any other
 * refusal, so the message names the likely ones rather than guess. A duplicate has its own code (#683).
 */
const APPROVE_REFUSED =
  "This submission could not be approved. It may already have been decided or withdrawn. If it stays in " +
  "this list, it cannot be added as it is: for example, the collection may not accept its data class. " +
  "You can then reject it.";

const GONE =
  "This submission is no longer in your review queue. It may have been decided (by someone else, or by " +
  "your own earlier attempt) or withdrawn, or you may no longer have access to it.";

/** `null` when the decision was applied. The server's text is not shown: the code picks ours. */
async function postDecision(id: string, decision: Decision, reason: string): Promise<Failure | null> {
  try {
    const response = await fetch(`/api/knowledge/submissions/${encodeURIComponent(id)}/review`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(reason === "" ? { decision } : { decision, reason }),
    });
    if (response.ok) return null;
    const body = (await response.json()) as { error?: { code?: unknown } } | null;
    return FAILURE_BY_CODE[String(body?.error?.code)] ?? "outage";
  } catch {
    return "outage";
  }
}

function without<T>(record: Record<string, T>, id: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([key]) => key !== id));
}

/**
 * Typed reasons, failures and the notice belong to one member of one organisation. `owner` is an
 * opaque key for that pair, or `null` when an outage left it unknown: `null` keeps the state, and the
 * next known owner decides whether it stays. A different owner gets a new queue with nothing in it.
 * `names` is what the names read returned. `undefined` means that read was not available, and the
 * facts keep their ids.
 */
export function SubmissionQueue({
  load,
  owner,
  names,
}: {
  load: QueueLoad;
  owner: string | null;
  names?: readonly KnowledgeSubmissionNames[];
}) {
  const [held, setHeld] = useState({ owner, generation: 0 });
  if (owner !== null && owner !== held.owner) {
    // Set during render, so the new owner never sees a frame of the old state. The first known owner
    // after an outage on arrival keeps the generation: nothing could be typed before it.
    setHeld({ owner, generation: held.owner === null ? held.generation : held.generation + 1 });
  }
  return <OwnedQueue key={held.generation} load={load} names={names} />;
}

function OwnedQueue({ load, names }: { load: QueueLoad; names: readonly KnowledgeSubmissionNames[] | undefined }) {
  const namesById = names === undefined ? undefined : new Map(names.map((entry) => [entry.submissionId, entry]));
  const router = useRouter();
  const heading = useRef<HTMLHeadingElement>(null);
  const cards = useRef(new Map<string, HTMLHeadingElement>());
  // Typed reasons live here, not in a card, so they outlast a re-read that fails or drops the item.
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [failures, setFailures] = useState<Record<string, { failure: Failure; decision: Decision }>>({});
  const [pending, setPending] = useState<Record<string, true>>({});
  const [decided, setDecided] = useState<readonly string[]>([]);
  const [notice, setNotice] = useState("");
  // State lags a second click in the same tick; the ref does not.
  const inFlight = useRef(new Set<string>());

  // A read that fails or recovers replaces the cards, and the focus with them.
  const wasOk = useRef(load.ok);
  useEffect(() => {
    if (wasOk.current !== load.ok && document.activeElement === document.body) heading.current?.focus();
    wasOk.current = load.ok;
  }, [load.ok]);

  const open = load.ok ? load.submissions.filter((item) => !decided.includes(item.id)) : [];
  const touched = new Set([...Object.keys(failures), ...Object.keys(reasons).filter((id) => reasons[id]?.trim())]);
  const gone = load.ok
    ? [...touched].filter((id) => !decided.includes(id) && !load.submissions.some((item) => item.id === id))
    : [];

  function forget(id: string) {
    setReasons((all) => without(all, id));
    setFailures((all) => without(all, id));
  }

  async function decide(id: string, decision: Decision) {
    if (inFlight.current.has(id)) return;
    const reason = (reasons[id] ?? "").trim();
    setNotice("");
    const unsendable: Failure | null =
      decision === "reject" && reason === "" ? "reason_missing" : reason.length > MAX_REASON ? "reason_too_long" : null;
    if (unsendable !== null) {
      setFailures((all) => ({ ...all, [id]: { failure: unsendable, decision } }));
      return;
    }
    inFlight.current.add(id);
    setPending((all) => ({ ...all, [id]: true }));
    setFailures((all) => without(all, id));
    const failure = await postDecision(id, decision, reason);
    inFlight.current.delete(id);
    setPending((all) => without(all, id));
    if (failure !== null) {
      setFailures((all) => ({ ...all, [id]: { failure, decision } }));
      if (STALE.includes(failure)) router.refresh();
      return;
    }
    // Move on to the next item, unless the reviewer is already working somewhere else.
    const active = document.activeElement;
    const card = cards.current.get(id)?.closest("li");
    if (active === null || active === document.body || card?.contains(active)) {
      const next = open[open.findIndex((item) => item.id === id) + 1];
      ((next && cards.current.get(next.id)) ?? heading.current)?.focus();
    }
    setDecided((all) => [...all, id]);
    forget(id);
    // #535: processing starts now and a second review may follow, so never say "published" or "added".
    setNotice(decision === "approve" ? "Approved. The note is now being processed." : "Rejected.");
    router.refresh();
  }

  return (
    <section className={styles.section} aria-labelledby="review-queue-heading">
      <h2 id="review-queue-heading" className={styles.heading} ref={heading} tabIndex={-1}>
        Waiting for your review
      </h2>
      <p className={formStyles.subtitle}>
        Approving a submission lets chat use it once it is processed. In some collections it then also waits
        under Review documents. The author can read the reason you give.
      </p>
      <LiveStatus>
        {notice ? <p className={styles.message}>{notice}</p> : null}
        {load.ok ? null : (
          <p className={styles.message}>
            {load.message}
            {touched.size > 0 ? " The reasons you typed are kept while this page stays open." : null}
          </p>
        )}
      </LiveStatus>
      {load.ok ? null : (
        <button type="button" className={formStyles.secondaryButton} onClick={() => router.refresh()}>
          Try again
        </button>
      )}
      {load.ok && open.length === 0 ? (
        <p className={styles.message}>
          Nothing is waiting for your review. Submissions appear here only for people with permission to review
          knowledge, and never include your own.
        </p>
      ) : null}
      <ul className={formStyles.list}>
        {[...gone.map((id) => ({ id, item: null })), ...open.map((item) => ({ id: item.id, item }))].map(({ id, item }) => (
          <QueueCard
            key={id}
            item={item}
            names={namesById === undefined ? undefined : (namesById.get(id) ?? null)}
            reason={reasons[id] ?? ""}
            failure={failures[id]}
            pending={pending[id] === true}
            headingRef={(node) => {
              if (node === null) cards.current.delete(id);
              else cards.current.set(id, node);
            }}
            onReason={(text) => setReasons((all) => ({ ...all, [id]: text }))}
            onDecide={(decision) => void decide(id, decision)}
            onDismiss={() => {
              forget(id);
              heading.current?.focus();
            }}
          />
        ))}
      </ul>
      {load.ok && load.hasMore ? (
        <p className={styles.message}>More submissions are waiting. They appear as you decide the ones shown.</p>
      ) : null}
    </section>
  );
}

function QueueCard({
  item,
  names,
  reason,
  failure,
  pending,
  headingRef,
  onReason,
  onDecide,
  onDismiss,
}: {
  /** `null` once the server stopped returning it: only the reviewer's own words are still shown. */
  item: KnowledgeSubmissionItem | null;
  names: KnowledgeSubmissionNames | null | undefined;
  reason: string;
  failure: { failure: Failure; decision: Decision } | undefined;
  pending: boolean;
  headingRef: (node: HTMLHeadingElement | null) => void;
  onReason: (text: string) => void;
  onDecide: (decision: Decision) => void;
  onDismiss: () => void;
}) {
  const id = useId();
  const title = useRef<HTMLHeadingElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const isGone = item === null;
  const unsendable = failure?.failure === "reason_missing" || failure?.failure === "reason_too_long";
  const badReason = unsendable || failure?.failure === "invalid";

  // The focused button or field went away with the item: keep the keyboard where it was.
  useEffect(() => {
    if (isGone && document.activeElement === document.body) title.current?.focus();
  }, [isGone]);
  // Only for a new error: a card that comes back after an outage brings its old one with it.
  const seen = useRef(failure);
  useEffect(() => {
    if (seen.current !== failure && unsendable) field.current?.focus();
    seen.current = failure;
  }, [unsendable, failure]);

  return (
    <li className={formStyles.card}>
      <h3
        id={`${id}-title`}
        className={formStyles.cardTitle}
        tabIndex={-1}
        ref={(node) => {
          title.current = node;
          headingRef(node);
        }}
      >
        {item === null ? "Submission no longer in the queue" : submissionTitle(item)}
      </h3>
      <LiveStatus>
        {isGone ? <p className={styles.message}>{GONE}</p> : pending ? <p className={styles.message}>Saving the decision…</p> : null}
      </LiveStatus>
      {item === null ? (
        <>
          {reason.trim() ? <p className={styles.message}>Your reason, not saved: {reason}</p> : null}
          <button type="button" className={formStyles.secondaryButton} onClick={onDismiss}>
            Dismiss
          </button>
        </>
      ) : (
        <>
          <SubmissionFacts item={item} names={names} />
          <div className={styles.field}>
            <label htmlFor={`${id}-reason`}>Reason</label>
            <textarea
              id={`${id}-reason`}
              ref={field}
              className={styles.input}
              rows={3}
              value={reason}
              readOnly={pending}
              aria-invalid={badReason}
              aria-describedby={badReason ? `${id}-hint ${id}-error` : `${id}-hint`}
              onChange={(event) => onReason(event.target.value)}
            />
            <p id={`${id}-hint`} className={formStyles.helpText}>
              Required to reject, optional to approve. At most 2,000 characters.
            </p>
          </div>
          {failure === undefined ? null : (
            <p id={`${id}-error`} className={styles.error} role="alert">
              {failure.failure === "refused" && failure.decision === "approve"
                ? APPROVE_REFUSED
                : FAILURE_MESSAGE[failure.failure]}
            </p>
          )}
          {/* `aria-disabled`, not `disabled`: a disabled button drops the keyboard focus. */}
          <div className={styles.actions}>
            <button
              type="button"
              className={formStyles.primaryButton}
              aria-disabled={pending}
              aria-describedby={`${id}-title`}
              onClick={() => onDecide("approve")}
            >
              Approve
            </button>
            <button
              type="button"
              className={formStyles.secondaryButton}
              aria-disabled={pending}
              aria-describedby={`${id}-title`}
              onClick={() => onDecide("reject")}
            >
              Reject
            </button>
          </div>
        </>
      )}
    </li>
  );
}
