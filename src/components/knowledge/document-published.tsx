"use client";

import { useEffect, useId, useRef, useState } from "react";

import { LiveStatus } from "@/components/a11y/live-status";
import type { PublishedSource } from "@/platform/knowledge/document-lists";
import type { SourceAuthority } from "@/platform/retrieval/source-authority";

import formStyles from "../forms/forms.module.css";
import { SOURCE_AUTHORITY_LABEL } from "./document-labels";
import styles from "./document-pages.module.css";
import { DATE, nameOf, post } from "./document-review";

/**
 * T-217 (#708): a reviewer changes what kind of source a published document is. The server offers the values and
 * decides again on every save. The document stays published, and no new version is made.
 *
 * T-205 (#865): they can also revoke it, after a confirmation. The server decides that too.
 */
const FAILURE_BY_CODE: Record<string, string> = {
  unauthorized: "Your session has ended. Sign in again in another tab, then try again here.",
  forbidden: "You do not have permission to change this document.",
  tenancy: "You do not have permission to change this document.",
  origin_mismatch: "This request could not be verified. Reload the page and try again.",
  rejected: "This was not saved. The document may have been replaced or withdrawn. Reload the page.",
  constraint: "This was not saved. The document may have been replaced or withdrawn. Reload the page.",
};
const NOT_REVOKED = "This document was not revoked. It may have changed. Reload the page.";
const REVOKE_FAILURE_BY_CODE: Record<string, string> = {
  ...FAILURE_BY_CODE,
  forbidden: "You do not have permission to revoke this document.",
  tenancy: "You do not have permission to revoke this document.",
  rejected: NOT_REVOKED,
  constraint: NOT_REVOKED,
};
const OUTAGE = "This could not be confirmed because the service is unavailable. Please try again.";

export function PublishedDocuments({ items }: { items: readonly PublishedSource[] }) {
  if (items.length === 0) return <p className={formStyles.empty}>No published documents to show.</p>;
  return (
    <ul className={formStyles.list}>
      {items.map((item) => (
        <PublishedCard key={item.sourceVersionId} item={item} />
      ))}
    </ul>
  );
}

function PublishedCard({ item }: { item: PublishedSource }) {
  const id = useId();
  const name = nameOf(item);
  const [stored, setStored] = useState(item.authority);
  const [authority, setAuthority] = useState(item.authority);
  const [pending, setPending] = useState<"Saving…" | "Revoking…" | null>(null);
  const [revoke, setRevoke] = useState<"closed" | "asking" | "done">("closed");
  const [result, setResult] = useState<{ text: string; failed: boolean } | null>(null);
  // State lags a second click in the same tick; the ref does not.
  const busy = useRef(false);

  // Each step of a revoke replaces the button that had the focus, so the focus goes to what replaced it.
  const revokeButton = useRef<HTMLButtonElement>(null);
  const question = useRef<HTMLDivElement>(null);
  const revoked = useRef<HTMLParagraphElement>(null);
  const shown = useRef(revoke);
  useEffect(() => {
    if (shown.current === revoke) return;
    shown.current = revoke;
    ({ closed: revokeButton, asking: question, done: revoked })[revoke].current?.focus();
  }, [revoke]);

  async function send(step: "authority" | "revoke", body: Record<string, string>): Promise<string | null> {
    busy.current = true;
    setPending(step === "revoke" ? "Revoking…" : "Saving…");
    setResult(null);
    const code = await post(step, body);
    busy.current = false;
    setPending(null);
    return code;
  }

  async function save(): Promise<void> {
    if (busy.current) return;
    if (authority === stored) {
      setResult({ text: "Choose another value first. This one is already saved.", failed: true });
      return;
    }
    const code = await send("authority", { sourceVersionId: item.sourceVersionId, authority });
    if (code === null) setStored(authority);
    setResult(
      code === null
        ? { text: `Saved as: ${SOURCE_AUTHORITY_LABEL[authority]}.`, failed: false }
        : { text: FAILURE_BY_CODE[code] ?? OUTAGE, failed: true },
    );
  }

  function step(next: "closed" | "asking"): void {
    if (busy.current) return;
    setResult(null);
    setRevoke(next);
  }

  async function confirmRevoke(): Promise<void> {
    if (busy.current) return;
    const code = await send("revoke", { sourceId: item.sourceId });
    if (code === null) setRevoke("done");
    else setResult({ text: REVOKE_FAILURE_BY_CODE[code] ?? OUTAGE, failed: true });
  }

  if (revoke === "done") {
    return (
      <li className={formStyles.card}>
        <h2 className={`${formStyles.cardTitle} ${styles.name}`}>{name}</h2>
        <p ref={revoked} tabIndex={-1} className={styles.message}>
          Revoked. This document can no longer be found or cited.
        </p>
      </li>
    );
  }

  const choices = item.authorityChoices.includes(stored) ? item.authorityChoices : [stored, ...item.authorityChoices];
  return (
    <li className={formStyles.card}>
      <h2 className={`${formStyles.cardTitle} ${styles.name}`}>{name}</h2>
      <dl className={styles.facts}>
        <dt>Collection</dt>
        <dd>{item.collectionName}</dd>
        <dt>Can be read by</dt>
        <dd>{item.projectName === null ? "Everyone in this workspace" : `Members of ${item.projectName}`}</dd>
        <dt>Published</dt>
        <dd>{DATE.format(new Date(item.publishedAt))}</dd>
        {item.excerpt === null ? null : (
          <>
            <dt>Starts with</dt>
            <dd>{item.excerpt}</dd>
          </>
        )}
        {item.authorityChoices.length > 0 ? null : (
          <>
            <dt>Kind of source</dt>
            <dd>{SOURCE_AUTHORITY_LABEL[stored]}</dd>
          </>
        )}
      </dl>
      {item.authorityChoices.length > 0 ? (
        <>
          <div className={`${formStyles.field} ${styles.reason}`}>
            <label className={formStyles.label} htmlFor={`${id}-authority`}>
              Kind of source
            </label>
            <select
              id={`${id}-authority`}
              className={formStyles.input}
              value={authority}
              disabled={pending !== null}
              onChange={(event) => {
                setAuthority(event.target.value as SourceAuthority);
                setResult(null);
              }}
            >
              {choices.map((value) => (
                <option key={value} value={value}>
                  {SOURCE_AUTHORITY_LABEL[value]}
                </option>
              ))}
            </select>
          </div>
          <div className={formStyles.actions}>
            <button
              type="button"
              className={formStyles.secondaryButton}
              aria-disabled={pending !== null}
              aria-label={`Save: ${name}`}
              onClick={() => void save()}
            >
              Save
            </button>
          </div>
        </>
      ) : (
        <p className={styles.message}>You added this document, so another reviewer has to change its kind of source.</p>
      )}
      {revoke === "asking" ? (
        <div ref={question} role="group" tabIndex={-1} aria-label={`Revoke ${name}?`} className={styles.confirm}>
          <p className={styles.message}>
            Revoke this document? It can no longer be found or cited. To bring it back, it has to be uploaded and
            reviewed again.
          </p>
          <div className={formStyles.actions}>
            <button
              type="button"
              className={formStyles.primaryButton}
              aria-disabled={pending !== null}
              aria-label={`Yes, revoke: ${name}`}
              onClick={() => void confirmRevoke()}
            >
              Yes, revoke
            </button>
            <button
              type="button"
              className={formStyles.secondaryButton}
              aria-disabled={pending !== null}
              aria-label={`Keep it: ${name}`}
              onClick={() => step("closed")}
            >
              Keep it
            </button>
          </div>
        </div>
      ) : (
        <div className={formStyles.actions}>
          <button
            ref={revokeButton}
            type="button"
            className={formStyles.secondaryButton}
            aria-disabled={pending !== null}
            aria-label={`Revoke: ${name}`}
            onClick={() => step("asking")}
          >
            Revoke
          </button>
        </div>
      )}
      <LiveStatus>
        {pending !== null ? <p className={styles.message}>{pending}</p> : null}
        {result !== null && !result.failed ? <p className={styles.message}>{result.text}</p> : null}
      </LiveStatus>
      {result?.failed ? (
        <p className={styles.error} role="alert">
          {result.text}
        </p>
      ) : null}
    </li>
  );
}
