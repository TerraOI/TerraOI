import type { KnowledgeSubmissionItem } from "@/platform/knowledge/submission-list";
import type { CitedSourceKind, CitedSourceName, KnowledgeSubmissionNames } from "@/platform/knowledge/submission-names";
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

/** The day as the document queue writes it. */
const DATE = new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });

const SOURCE_KIND_LABEL: Record<CitedSourceKind, string> = {
  upload: "Uploaded source",
  note: "Note",
  form_submission: "Form submission",
  connector: "Connected source",
};

/**
 * A cited version as the names read returned it (#824, ADR-0021). The title is shown only when the
 * caller may read that source. There is no link: the citation-open route does not exist (#556).
 */
function CitedVersion({ id, cited }: { id: string; cited: CitedSourceName | undefined }) {
  if (cited === undefined || !cited.readable) {
    return <li>Source not available to you ({id})</li>;
  }
  const title = cited.sourceTitle ?? SOURCE_KIND_LABEL[cited.sourceKind];
  return (
    <li dir="auto">
      {title}, version {cited.versionNumber}
    </li>
  );
}

function projectLabel(item: KnowledgeSubmissionItem, names: KnowledgeSubmissionNames | null | undefined): string {
  if (item.projectId === null) return "Whole workspace";
  if (names === undefined) return `Project id ${item.projectId}`;
  return names?.projectName ?? `Project name unavailable (${item.projectId})`;
}

function authorLabel(authorUserId: string, names: KnowledgeSubmissionNames | null | undefined): string {
  if (names === undefined) return `User id ${authorUserId}`;
  return names?.authorName ?? `Name not available (user id ${authorUserId})`;
}

/**
 * What the list read and the names read returned about one submission (T-302, ADR-0017, ADR-0021).
 * `names` is `undefined` when the names read was not available, and the ids stay ids. `null` means the
 * names read answered and had nothing for this submission. Names and titles are untrusted data: plain
 * text only.
 */
export function SubmissionFacts({
  item,
  names,
}: {
  item: KnowledgeSubmissionItem;
  names?: KnowledgeSubmissionNames | null;
}) {
  const cited = new Map((names?.citedSources ?? []).map((source) => [source.sourceVersionId, source]));
  return (
    <>
      <dl className={styles.facts}>
        <dt>Kind</dt>
        <dd>{KIND_LABEL[item.kind]}</dd>
        <dt>Collection</dt>
        <dd>{item.collectionName}</dd>
        <dt>Project</dt>
        <dd dir="auto">{projectLabel(item, names)}</dd>
        <dt>Data class when submitted</dt>
        <dd>{dataClassLabel(item.dataClass)}</dd>
        {item.authorUserId === null ? null : (
          <>
            <dt>Author</dt>
            <dd dir="auto">{authorLabel(item.authorUserId, names)}</dd>
          </>
        )}
        <dt>Submitted</dt>
        <dd>
          <time dateTime={item.createdAt}>{utcLabel(item.createdAt)}</time>
        </dd>
        <dt>{names === undefined ? "Cited source version ids" : "Cited sources"}</dt>
        <dd>
          {item.citedSourceVersionIds.length === 0 ? (
            "None"
          ) : (
            <ul className={styles.ids}>
              {[...new Set(item.citedSourceVersionIds)].map((id) =>
                names === undefined ? <li key={id}>{id}</li> : <CitedVersion key={id} id={id} cited={cited.get(id)} />,
              )}
            </ul>
          )}
        </dd>
      </dl>
      {item.earlierCopy === null ? null : (
        <p className={styles.message}>
          {`An identical note or document was ${item.earlierCopy.outcome} on ${DATE.format(new Date(item.earlierCopy.at))} in ${item.earlierCopy.collectionName}.`}
        </p>
      )}
      {/* `dir="auto"` isolates right-to-left text; `tabIndex` lets a keyboard scroll a long proposal. */}
      <div className={styles.text} dir="auto" role="group" aria-label="Proposed text" tabIndex={0}>
        {item.proposedText}
      </div>
    </>
  );
}
