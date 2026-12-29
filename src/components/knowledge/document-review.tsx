"use client";

import { useRouter } from "next/navigation";
import { useId, useRef, useState } from "react";

import { LiveStatus } from "@/components/a11y/live-status";
import type { ReviewQueueItem } from "@/platform/knowledge/document-lists";
import type { SourceAuthority } from "@/platform/retrieval/source-authority";

import formStyles from "../forms/forms.module.css";
import { DATA_CLASS_LABEL, SOURCE_AUTHORITY_LABEL } from "./document-labels";
import styles from "./document-pages.module.css";
import { DocumentReviewText } from "./document-review-text";

/**
 * T-205 review queue (plan §7.2 steps 7–8, F13). It shows the rows the server returned; the server
 * decides again on every click. Approving and publishing are two calls, and nothing retries the second,
 * so a document whose publish failed stays here with that one step left.
 */

/** `MAX_REVIEW_REASON_CHARS`, kept out of the server module's bundle; a test holds the two together. */
export const MAX_REASON = 500;

type Action = "approve" | "publish" | "reject";

const FAILURE_BY_CODE: Record<string, string> = {
  unauthorized: "Your session has ended. Sign in again in another tab, then try again here.",
  forbidden: "You do not have permission to review this document.",
  tenancy: "You do not have permission to review this document.",
  origin_mismatch: "This request could not be verified. Reload the page and try again.",
  validation: "The request was not accepted. Check the reason and try again.",
  invalid_request: "The request was not accepted. Check the reason and try again.",
  rejected: "This was not applied. The document may already have been decided, published or withdrawn.",
  constraint: "This was not applied. The document may already have been decided, published or withdrawn.",
};
/** #631: said alone, because this document cannot be published later either. */
const NEWER_VERSION = "A newer version is already published.";
const OUTAGE = "This could not be confirmed because the service is unavailable. Please try again.";
const HANDLED = ["rejected", "constraint", "tenancy", "forbidden"];

/** `null` when it was applied, else the failure's code. */
export async function post(step: "authority" | "decision" | "publish" | "revoke", body: Record<string, string>): Promise<string | null> {
  try {
    const response = await fetch(`/api/knowledge/review/${step}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (response.ok) return null;
    const answer = (await response.json()) as { error?: { code?: unknown } } | null;
    return String(answer?.error?.code);
  } catch {
    return "outage";
  }
}

const KIND_LABEL: Record<ReviewQueueItem["kind"], string> = {
  upload: "Uploaded file",
  note: "Note",
  form_submission: "Submitted form",
  connector: "Connected source",
};
export const nameOf = (item: Pick<ReviewQueueItem, "filename" | "kind">) => item.filename ?? KIND_LABEL[item.kind];

/** One date for every reader: the server and the browser must render the same text. */
export const DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

export function DocumentReview({ items, hasMore }: { items: readonly ReviewQueueItem[]; hasMore: boolean }) {
  const router = useRouter();
  const status = useRef<HTMLDivElement>(null);
  const [done, setDone] = useState<readonly string[]>([]);
  const [notice, setNotice] = useState<{ text: string; refused: boolean } | null>(null);
  const open = items.filter((item) => !done.includes(item.sourceVersionId));
  const tell = (message: string, refused: boolean) => {
    setNotice({ text: message, refused });
    // The card and its focused button may go away.
    status.current?.focus();
    router.refresh();
  };

  return (
    <>
      <div ref={status} tabIndex={-1}>
        <LiveStatus>
          {notice === null ? null : notice.refused ? (
            <p className={formStyles.statusBanner} role="alert">
              {notice.text}
            </p>
          ) : (
            <p className={formStyles.statusBanner}>{notice.text}</p>
          )}
        </LiveStatus>
      </div>
      {open.length === 0 ? <p className={formStyles.empty}>Nothing is waiting for review.</p> : null}
      <ul className={formStyles.list}>
        {open.map((item) => (
          <ReviewCard
            key={item.sourceVersionId}
            item={item}
            onStart={() => setNotice(null)}
            onStale={(message) => tell(message, true)}
            onDone={(message) => {
              setDone((all) => [...all, item.sourceVersionId]);
              tell(message, false);
            }}
          />
        ))}
      </ul>
      {hasMore ? (
        <p className={styles.message}>
          More documents are waiting than this list shows. It holds the oldest ones, including documents you added.
        </p>
      ) : null}
    </>
  );
}

function ReviewCard({
  item,
  onStart,
  onDone,
  onStale,
}: {
  item: ReviewQueueItem;
  onStart: () => void;
  onDone: (message: string) => void;
  onStale: (message: string) => void;
}) {
  const id = useId();
  const name = nameOf(item);
  const field = useRef<HTMLTextAreaElement>(null);
  const [reason, setReason] = useState("");
  // The value this card stored, and the one chosen since. Without either, the queue's value stands.
  const [storedHere, setStoredHere] = useState<SourceAuthority | null>(null);
  const [chosen, setChosen] = useState<SourceAuthority | null>(null);
  const [approvedHere, setApprovedHere] = useState(false);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  // State lags a second click in the same tick; the ref does not.
  const busy = useRef(false);

  const approved = item.approved || approvedHere;
  const hasText = item.passageCount > 0;
  const hasFile = item.kind === "upload";
  const stored = storedHere ?? item.authority;
  const authority = chosen ?? stored;
  // Only the uploader of a file is offered less than a company procedure.
  const needsOther = (hasFile || item.kind === "connector") && !item.authorityChoices.includes("company_procedure");

  async function run(action: Action): Promise<void> {
    if (busy.current) return;
    const length = reason.trim().length;
    if (action === "reject" && (length === 0 || length > MAX_REASON)) {
      setFailure(
        length === 0
          ? "Give a reason before rejecting this document."
          : `Shorten the reason to at most ${MAX_REASON} characters.`, // A `maxLength` would cut a paste unsaid.
      );
      field.current?.focus();
      return;
    }
    busy.current = true;
    onStart();
    setPending(true);
    setFailure(null);
    const target = { sourceVersionId: item.sourceVersionId };
    let code: string | null = null;
    let isApproved = approved;
    if (action === "reject") code = await post("decision", { ...target, decision: "reject", reason: reason.trim() });
    // Before the approval: what this reviewer publishes is what they said it is. An untouched value is not sent, so
    // it cannot undo another reviewer's.
    if (action !== "reject" && authority !== stored) {
      code = await post("authority", { ...target, authority });
      if (code === null) setStoredHere(authority);
    }
    if (action === "approve" && code === null) {
      code = await post("decision", { ...target, decision: "approve" });
      isApproved = code === null;
      if (isApproved) setApprovedHere(true);
    }
    if (action !== "reject" && code === null) code = await post("publish", target);
    busy.current = false;
    setPending(false);
    if (code === null) {
      onDone(action === "reject" ? `${name} was rejected.` : `${name} was published. Answers can use it now.`);
      return;
    }
    const why = code === "newer_version" ? NEWER_VERSION : (FAILURE_BY_CODE[code] ?? OUTAGE);
    const message = isApproved && code !== "newer_version" ? `The document is approved, but it is not published yet. ${why}` : why;
    if (HANDLED.includes(code)) {
      // The refresh may take this card away, so the reason goes where the page keeps it (#842 N1).
      onStale(`${name}: ${message}`);
      return;
    }
    setFailure(message);
  }

  const button = (action: Action, label: string, primary: boolean) => (
    // `aria-disabled`, not `disabled`: a disabled button drops the keyboard focus.
    <button
      type="button"
      className={primary ? formStyles.primaryButton : formStyles.secondaryButton}
      aria-disabled={pending}
      aria-label={`${label}: ${name}`}
      onClick={() => void run(action)}
    >
      {label}
    </button>
  );

  return (
    <li className={formStyles.card}>
      <h2 className={`${formStyles.cardTitle} ${styles.name}`}>{name}</h2>
      <div className={formStyles.metaRow}>
        {item.lowOcrConfidence ? <span className={styles.warning}>Low OCR confidence</span> : null}
        {approved ? <span className={formStyles.badge}>Approved, not published</span> : null}
        <span className={formStyles.badge}>{DATA_CLASS_LABEL[item.dataClass]}</span>
      </div>
      <dl className={styles.facts}>
        <dt>Collection</dt>
        <dd>{item.collectionName}</dd>
        <dt>Can be read by</dt>
        <dd>{item.projectName === null ? "Everyone in this workspace" : `Members of ${item.projectName}`}</dd>
        <dt>Added</dt>
        <dd>{DATE.format(new Date(item.createdAt))}</dd>
        {item.mayDecide ? null : (
          <>
            <dt>Kind of source</dt>
            <dd>{SOURCE_AUTHORITY_LABEL[authority]}</dd>
          </>
        )}
      </dl>
      {item.earlierCopy === null ? null : (
        <p className={styles.message}>
          {`An identical file was ${item.earlierCopy.outcome} on ${DATE.format(new Date(item.earlierCopy.at))} in ${item.earlierCopy.collectionName}.`}
        </p>
      )}
      {item.lowOcrConfidence ? (
        <p className={styles.message}>
          Part of this document is a scan that was hard to read. {hasFile ? "Open the file" : "Ask for the original"} and
          compare the text before you approve it.
        </p>
      ) : null}
      {item.textMissing === null ? null : (
        <p className={styles.message}>
          {item.textMissing === "certain"
            ? "Some of this document's text is missing."
            : "Some of this document's text may be missing."}{" "}
          The full text says where, if that is known. {hasFile ? "Open the file" : "Ask for the original"} and compare
          before you approve.
        </p>
      )}
      {item.contentMayBeMissing ? <p className={styles.message}>Some content of this file may be missing.</p> : null}
      {item.includesHidden ? (
        <p className={styles.message}>
          Includes hidden cells. They are hidden in the original file, and answers can use them after you publish. The
          full text shows which parts have them.
        </p>
      ) : null}
      {hasText && item.excerpt !== null ? (
        <>
          <p id={`${id}-text`} className={formStyles.helpText}>
            The start of the extracted text. The document has {item.passageCount}{" "}
            {item.passageCount === 1 ? "passage" : "passages"}.
          </p>
          {/* Focusable so a keyboard can scroll it. */}
          <div className={styles.text} role="region" aria-labelledby={`${id}-text`} tabIndex={0}>
            {item.excerpt}
          </div>
        </>
      ) : (
        <p className={styles.message}>No text was extracted, so this document cannot be published.</p>
      )}
      <DocumentReviewText sourceVersionId={item.sourceVersionId} name={name} hasFile={hasFile} />
      {hasFile ? (
        // A button, as for a cited source: the address is not a link to share, and each click asks the server.
        <button
          type="button"
          className={`${formStyles.secondaryButton} ${styles.reader}`}
          aria-label={`Open the file in a new tab: ${name}`}
          onClick={() => window.open(`/api/knowledge/review/file/${encodeURIComponent(item.sourceVersionId)}`, "_blank", "noopener")}
        >
          Open the file
        </button>
      ) : null}

      {item.mayDecide ? (
        <div className={`${formStyles.field} ${styles.reason}`}>
          <label className={formStyles.label} htmlFor={`${id}-authority`}>
            Kind of source
          </label>
          <select
            id={`${id}-authority`}
            className={formStyles.input}
            value={authority}
            disabled={pending}
            aria-describedby={`${id}-authority-hint`}
            onChange={(event) => setChosen(event.target.value as SourceAuthority)}
          >
            {(item.authorityChoices.includes(authority) ? item.authorityChoices : [authority, ...item.authorityChoices]).map((value) => (
              <option key={value} value={value}>
                {SOURCE_AUTHORITY_LABEL[value]}
              </option>
            ))}
          </select>
          <p id={`${id}-authority-hint`} className={formStyles.helpText}>
            Saved when you publish. It does not change who can read the document.
            {needsOther
              ? " You added this document, so only another reviewer can call it a company procedure, a client specification or a regulation."
              : null}
          </p>
        </div>
      ) : null}

      {approved ? (
        <div className={formStyles.actions}>{button("publish", "Publish", true)}</div>
      ) : item.mayDecide ? (
        <>
          <div className={`${formStyles.field} ${styles.reason}`}>
            <label className={formStyles.label} htmlFor={`${id}-reason`}>
              Reason for rejecting
            </label>
            <textarea
              id={`${id}-reason`}
              ref={field}
              className={formStyles.input}
              rows={2}
              value={reason}
              readOnly={pending}
              aria-describedby={`${id}-hint`}
              onChange={(event) => setReason(event.target.value)}
            />
            <p id={`${id}-hint`} className={formStyles.helpText}>
              Needed only to reject. A decision cannot be changed. A rejected file can be added again, as a new
              document that needs its own review.
            </p>
          </div>
          <div className={formStyles.actions}>
            {hasText ? button("approve", "Approve and publish", true) : null}
            {button("reject", "Reject", false)}
          </div>
        </>
      ) : (
        <p className={styles.message}>You added this document, so another reviewer has to decide.</p>
      )}
      <LiveStatus>{pending ? <p className={styles.message}>Saving…</p> : null}</LiveStatus>
      {failure === null ? null : (
        <p className={styles.error} role="alert">
          {failure}
        </p>
      )}
    </li>
  );
}
