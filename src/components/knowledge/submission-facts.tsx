import type { KnowledgeSubmissionItem } from "@/platform/knowledge/submission-list";
import { dataClassLabel } from "@/platform/forms/template-schema";

import styles from "./submission-queue.module.css";

const KIND_LABEL: Record<KnowledgeSubmissionItem["kind"], string> = {
  note: "Note",
  // The browser chose this kind and wrote the text; the server does not compare it with the run (#747 N1).
  answer: "Saved from chat",
  correction: "Correction",
};

export function submissionTitle(item: KnowledgeSubmissionItem): string {
  return `${KIND_LABEL[item.kind]} for ${item.collectionName}`;
}

/** `2026-12-04T09:30:00+00:00` → `2026-12-04 09:30 UTC`: stable on the server and in the browser. */
function utcLabel(iso: string): string {
  const utc = new Date(iso).toISOString();
  return `${utc.slice(0, 10)} ${utc.slice(11, 16)} UTC`;
}

/**
 * What the list read returned about one submission, and nothing looked up (T-302, ADR-0017). Ids stay
 * ids: the project, the author and the cited versions have no name in the read, and resolving one here
 * could name a source the reader may not see. The submitted text is untrusted: plain text only.
 */
export function SubmissionFacts({ item }: { item: KnowledgeSubmissionItem }) {
  return (
    <>
      <dl className={styles.facts}>
        <dt>Kind</dt>
        <dd>{KIND_LABEL[item.kind]}</dd>
        <dt>Collection</dt>
        <dd>{item.collectionName}</dd>
        <dt>Project</dt>
        <dd>{item.projectId === null ? "Whole workspace" : `Project id ${item.projectId}`}</dd>
        <dt>Data class when submitted</dt>
        <dd>{dataClassLabel(item.dataClass)}</dd>
        {item.authorUserId === null ? null : (
          <>
            <dt>Author</dt>
            <dd>User id {item.authorUserId}</dd>
          </>
        )}
        <dt>Submitted</dt>
        <dd>
          <time dateTime={item.createdAt}>{utcLabel(item.createdAt)}</time>
        </dd>
        <dt>Cited source version ids</dt>
        <dd>
          {item.citedSourceVersionIds.length === 0 ? (
            "None"
          ) : (
            <ul className={styles.ids}>
              {[...new Set(item.citedSourceVersionIds)].map((id) => (
                <li key={id}>{id}</li>
              ))}
            </ul>
          )}
        </dd>
      </dl>
      {/* `dir="auto"` isolates right-to-left text; `tabIndex` lets a keyboard scroll a long proposal. */}
      <div className={styles.text} dir="auto" role="group" aria-label="Proposed text" tabIndex={0}>
        {item.proposedText}
      </div>
    </>
  );
}
