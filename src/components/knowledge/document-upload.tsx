"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";

import { LiveStatus } from "@/components/a11y/live-status";
import type { UploadCollection } from "@/platform/knowledge/document-lists";

import formStyles from "../forms/forms.module.css";
import styles from "./document-pages.module.css";
import { DATA_CLASS_LABEL } from "./document-labels";
import {
  ACCEPT,
  checkFile,
  readUploadState,
  UPLOAD_STATES,
  uploadDocument,
  type Retry,
  type UploadState,
  type UploadStep,
} from "./document-upload-client";

/** T-205 upload form (plan §7.2 step 1). The server decides the destinations and checks every file. */

const POLL_MS = 5_000;
const POLL_LIMIT_MS = 10 * 60_000;

const STEP_TEXT: Record<UploadStep, string> = {
  checking: "Checking the file…",
  sending: "Sending the file. Keep this page open…",
  confirming: "Checking what arrived…",
};

type Phase =
  | { kind: "sending"; step: UploadStep }
  | { kind: "refused"; message: string; retry: Retry }
  | { kind: "added"; uploadId: string; alreadyUploaded: boolean };

interface Entry {
  id: number;
  file: File;
  collection: UploadCollection;
  idempotencyKey: string;
  phase: Phase;
}

export function DocumentUpload({ collections }: { collections: readonly UploadCollection[] }) {
  const [collectionId, setCollectionId] = useState(collections.length === 1 ? collections[0]!.id : "");
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState<{ field: "collection" | "file"; message: string } | null>(null);
  const [entries, setEntries] = useState<readonly Entry[]>([]);
  const input = useRef<HTMLInputElement>(null);
  const select = useRef<HTMLSelectElement>(null);
  const nextId = useRef(0);
  const collection = collections.find((item) => item.id === collectionId);

  async function send(entry: Entry) {
    const show = (phase: Phase) =>
      setEntries((all) => all.map((item) => (item.id === entry.id ? { ...entry, phase } : item)));
    show({ kind: "sending", step: "checking" });
    const result = await uploadDocument(
      { file: entry.file, collectionId: entry.collection.id, idempotencyKey: entry.idempotencyKey },
      (step) => show({ kind: "sending", step }),
    );
    show(result.ok ? { kind: "added", ...result } : { kind: "refused", ...result });
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (collection === undefined) {
      setError({ field: "collection", message: "Choose a collection." });
      select.current?.focus();
      return;
    }
    const problem = file === null ? "Choose a file." : checkFile(file);
    if (file === null || problem !== null) {
      setError({ field: "file", message: problem ?? "Choose a file." });
      input.current?.focus();
      return;
    }
    setError(null);
    const entry: Entry = {
      id: nextId.current++,
      file,
      collection,
      idempotencyKey: crypto.randomUUID(),
      phase: { kind: "sending", step: "checking" },
    };
    setEntries((all) => [entry, ...all]);
    setFile(null);
    if (input.current) input.current.value = "";
    void send(entry);
  }

  return (
    <>
      <form className={formStyles.form} onSubmit={onSubmit} noValidate>
        <div className={formStyles.field}>
          <label className={formStyles.label} htmlFor="upload-collection">
            Collection
          </label>
          <select
            id="upload-collection"
            ref={select}
            className={formStyles.input}
            value={collectionId}
            aria-invalid={error?.field === "collection"}
            aria-describedby="upload-collection-help upload-error"
            onChange={(event) => setCollectionId(event.target.value)}
          >
            <option value="">Choose a collection</option>
            {collections.map((item) => (
              <option key={item.id} value={item.id}>
                {item.projectName === null ? item.name : `${item.name} (${item.projectName})`}
              </option>
            ))}
          </select>
          <p id="upload-collection-help" className={formStyles.helpText}>
            {collection === undefined
              ? "The collection decides who can read the document."
              : `${DATA_CLASS_LABEL[collection.dataClass]}. Once published, it can be read by ${
                  collection.projectName === null ? "everyone in this workspace" : `members of ${collection.projectName}`
                }.`}
          </p>
        </div>
        <div className={formStyles.field}>
          <label className={formStyles.label} htmlFor="upload-file">
            File
          </label>
          <input
            id="upload-file"
            ref={input}
            className={formStyles.input}
            type="file"
            accept={ACCEPT}
            aria-invalid={error?.field === "file"}
            aria-describedby="upload-file-help upload-error"
            onChange={(event) => setFile(event.target.files?.[0] ?? null)}
          />
          <p id="upload-file-help" className={formStyles.helpText}>
            PDF, Word (.docx) or Excel (.xlsx), up to 20 MB.
          </p>
        </div>
        <div id="upload-error">
          {error === null ? null : (
            <p className={formStyles.fieldError} role="alert">
              {error.message}
            </p>
          )}
        </div>
        <div className={formStyles.actions}>
          <button className={formStyles.primaryButton} type="submit">
            Upload
          </button>
        </div>
      </form>

      {entries.length === 0 ? null : (
        <section className={styles.section} aria-labelledby="uploads-heading">
          <h2 id="uploads-heading" className={styles.heading}>
            Uploads from this page
          </h2>
          <p className={formStyles.subtitle}>This list is cleared when you leave the page. The documents are kept.</p>
          <ul className={`${formStyles.list} ${styles.list}`}>
            {entries.map((entry) => (
              <UploadCard
                key={entry.id}
                entry={entry}
                onRetry={(retry) =>
                  void send(retry === "new" ? { ...entry, idempotencyKey: crypto.randomUUID() } : entry)
                }
              />
            ))}
          </ul>
        </section>
      )}
    </>
  );
}

function UploadCard({ entry, onRetry }: { entry: Entry; onRetry: (retry: Retry) => void }) {
  const { phase, file, collection } = entry;
  const title = useRef<HTMLHeadingElement>(null);
  return (
    <li className={formStyles.card}>
      <h3 ref={title} tabIndex={-1} className={`${formStyles.cardTitle} ${styles.name}`}>
        {file.name}
      </h3>
      <p className={formStyles.helpText}>{collection.name}</p>
      <LiveStatus>
        {phase.kind === "sending" ? <p className={styles.message}>{STEP_TEXT[phase.step]}</p> : null}
        {phase.kind === "refused" ? <p className={styles.error}>{phase.message}</p> : null}
      </LiveStatus>
      {phase.kind === "refused" && phase.retry !== "none" ? (
        <button
          type="button"
          className={formStyles.secondaryButton}
          aria-label={`Try again: ${file.name}`}
          onClick={() => {
            // The button goes away with the refusal; keep the keyboard on this card.
            title.current?.focus();
            onRetry(phase.retry);
          }}
        >
          Try again
        </button>
      ) : null}
      {phase.kind === "added" ? (
        <UploadProgress uploadId={phase.uploadId} name={file.name} alreadyUploaded={phase.alreadyUploaded} />
      ) : null}
    </li>
  );
}

/** Asks where the captured document is until it settles, or for ten minutes: OCR can wait for hours. */
function UploadProgress({
  uploadId,
  name,
  alreadyUploaded,
}: {
  uploadId: string;
  name: string;
  alreadyUploaded: boolean;
}) {
  const [shown, setShown] = useState<{ state: UploadState; label: string | null } | null>(null);
  const [gone, setGone] = useState(false);
  const [paused, setPaused] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const until = Date.now() + POLL_LIMIT_MS;
    async function ask() {
      const read = await readUploadState(uploadId);
      if (!live) return;
      if (read.kind === "gone") {
        setGone(true);
        return;
      }
      if (read.kind === "state") {
        setShown({ state: read.state, label: read.label });
        if (!UPLOAD_STATES[read.state].working) return;
      }
      // An unanswered question leaves the last known state on screen.
      if (Date.now() >= until) setPaused(true);
      else timer = setTimeout(() => void ask(), POLL_MS);
    }
    void ask();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [uploadId, round]);

  const text = gone
    ? "The document was added, but its progress can no longer be shown to you."
    : shown === null
      ? "The document was added. Checking its progress…"
      : (shown.label ?? UPLOAD_STATES[shown.state].text);
  // A rejected or quarantined copy says "Not added", so the duplicate line would contradict it (#841 N2).
  const duplicate =
    alreadyUploaded && shown !== null && shown.state !== "failed" && shown.state !== "quarantined";
  return (
    <>
      <LiveStatus>
        {duplicate ? (
          <p className={styles.message}>This file is already in this collection. No second copy was added.</p>
        ) : null}
        <p className={styles.message}>{text}</p>
      </LiveStatus>
      {paused ? (
        <button
          type="button"
          className={formStyles.secondaryButton}
          aria-label={`Check again: ${name}`}
          onClick={() => {
            setPaused(false);
            setRound((n) => n + 1);
          }}
        >
          Check again
        </button>
      ) : null}
    </>
  );
}
