"use client";

import { useState, type FormEvent } from "react";

import styles from "./admin.module.css";
import { LiveStatus } from "@/components/a11y/live-status";

export type RenameCollectionFormProps = {
  csrfToken: string;
};

type SubmitState =
  | { kind: "idle" }
  | { kind: "submitting" }
  | { kind: "error"; message: string }
  | { kind: "success" };

/**
 * Rename-collection form for `/admin/collections` (T-111b `update_collection_v1`, #41). It sends the
 * collection id and the new name only: no data class, project or organisation id leaves the page.
 */
export function RenameCollectionForm({ csrfToken }: RenameCollectionFormProps) {
  const [collectionId, setCollectionId] = useState("");
  const [name, setName] = useState("");
  const [state, setState] = useState<SubmitState>({ kind: "idle" });

  async function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setState({ kind: "submitting" });
    try {
      const response = await fetch("/admin/collections/rename", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ csrfToken, collectionId: collectionId.trim(), name }),
      });
      const body = (await response.json().catch(() => null)) as
        | { ok: true }
        | { ok: false; message?: string }
        | null;
      if (!response.ok || body === null || body.ok !== true) {
        const message =
          body !== null && "message" in body && typeof body.message === "string"
            ? body.message
            : "The collection could not be renamed. Please try again.";
        setState({ kind: "error", message });
        return;
      }
      setState({ kind: "success" });
      setCollectionId("");
      setName("");
    } catch {
      setState({
        kind: "error",
        message: "The service is temporarily unavailable. Please try again.",
      });
    }
  }

  return (
    <section className={styles.container} aria-labelledby="rename-collection-heading">
      <h2 id="rename-collection-heading" className={styles.title}>
        Rename a collection
      </h2>
      <p className={styles.subtitle}>
        Renaming changes the name only. The data class and audience stay as they are.
      </p>

      <form className={styles.form} onSubmit={onSubmit} noValidate>
        <div className={styles.field}>
          <label className={styles.label} htmlFor="rename-collection-id">
            Collection id
          </label>
          <input
            id="rename-collection-id"
            className={styles.input}
            name="collectionId"
            value={collectionId}
            onChange={(event) => setCollectionId(event.target.value)}
            autoComplete="off"
            spellCheck={false}
            required
            disabled={state.kind === "submitting"}
          />
        </div>

        <div className={styles.field}>
          <label className={styles.label} htmlFor="rename-collection-name">
            New name
          </label>
          <input
            id="rename-collection-name"
            className={styles.input}
            name="name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            required
            maxLength={200}
            disabled={state.kind === "submitting"}
          />
        </div>

        {state.kind === "error" ? (
          <p className={`${styles.status} ${styles.statusError}`} role="alert">
            {state.message}
          </p>
        ) : null}
        <LiveStatus>
          {state.kind === "success" ? (
            <p className={`${styles.status} ${styles.statusOk}`}>Collection renamed.</p>
          ) : null}
        </LiveStatus>

        <div className={styles.actions}>
          <button className={styles.primaryButton} type="submit" disabled={state.kind === "submitting"}>
            {state.kind === "submitting" ? "Renaming…" : "Rename collection"}
          </button>
        </div>
      </form>
    </section>
  );
}
