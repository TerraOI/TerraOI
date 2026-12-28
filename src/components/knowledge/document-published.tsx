"use client";

import { useId, useRef, useState } from "react";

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
 */
const FAILURE_BY_CODE: Record<string, string> = {
  unauthorized: "Your session has ended. Sign in again in another tab, then try again here.",
  forbidden: "You do not have permission to change this document.",
  tenancy: "You do not have permission to change this document.",
  origin_mismatch: "This request could not be verified. Reload the page and try again.",
  rejected: "This was not saved. The document may have been replaced or withdrawn. Reload the page.",
  constraint: "This was not saved. The document may have been replaced or withdrawn. Reload the page.",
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
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{ text: string; failed: boolean } | null>(null);
  // State lags a second click in the same tick; the ref does not.
  const busy = useRef(false);

  async function save(): Promise<void> {
    if (busy.current) return;
    if (authority === stored) {
      setResult({ text: "Choose another value first. This one is already saved.", failed: true });
      return;
    }
    busy.current = true;
    setPending(true);
    setResult(null);
    const code = await post("authority", { sourceVersionId: item.sourceVersionId, authority });
    busy.current = false;
    setPending(false);
    if (code === null) setStored(authority);
    setResult(
      code === null
        ? { text: `Saved as: ${SOURCE_AUTHORITY_LABEL[authority]}.`, failed: false }
        : { text: FAILURE_BY_CODE[code] ?? OUTAGE, failed: true },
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
              disabled={pending}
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
              aria-disabled={pending}
              aria-label={`Save: ${name}`}
              onClick={() => void save()}
            >
              Save
            </button>
          </div>
        </>
      ) : (
        <p className={styles.message}>You added this document, so another reviewer has to change this.</p>
      )}
      <LiveStatus>
        {pending ? <p className={styles.message}>Saving…</p> : null}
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
