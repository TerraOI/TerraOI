"use client";

import { useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

import type { AdminPerson, AdminProject, ProjectMember } from "@/platform/tenancy/admin-rpc";
import { LiveStatus } from "@/components/a11y/live-status";

import styles from "./admin.module.css";

export type ProjectMembersProps = {
  csrfToken: string;
  project: AdminProject;
  members: ProjectMember[];
  /** Active members of the workspace who are not in the project. */
  candidates: AdminPerson[];
  /** The signed-in admin. */
  userId: string;
};

type SubmitState =
  | { kind: "idle" }
  | { kind: "submitting" }
  | { kind: "error"; message: string }
  | { kind: "success"; message: string };

const nameOf = (person: AdminPerson) => person.displayName ?? person.email ?? "Unnamed member";
const labelOf = (person: AdminPerson) =>
  person.displayName !== null && person.email !== null ? `${person.displayName} (${person.email})` : nameOf(person);

/** Who is in one project, with add and remove (#559). An admin picks a person and never types an id. */
export function ProjectMembers({ csrfToken, project, members, candidates, userId }: ProjectMembersProps) {
  const router = useRouter();
  const heading = useRef<HTMLHeadingElement>(null);
  const [chosen, setChosen] = useState("");
  const [state, setState] = useState<SubmitState>({ kind: "idle" });
  const busy = state.kind === "submitting";
  const me = candidates.find((person) => person.userId === userId);

  async function change(action: "add" | "remove", person: AdminPerson) {
    setState({ kind: "submitting" });
    try {
      const response = await fetch("/admin/projects/members", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({ csrfToken, action, projectId: project.id, userId: person.userId }),
      });
      const body = (await response.json().catch(() => null)) as { ok: boolean; message?: unknown } | null;
      if (!response.ok || body?.ok !== true) {
        const message =
          typeof body?.message === "string"
            ? body.message
            : "The change could not be confirmed. Reload the page to see the current members.";
        setState({ kind: "error", message });
        return;
      }
      setState({ kind: "success", message: `${nameOf(person)} was ${action === "add" ? "added" : "removed"}.` });
      setChosen("");
      // The button that was used goes away with its row or offer, so the focus needs another place.
      heading.current?.focus();
      router.refresh();
    } catch {
      setState({ kind: "error", message: "The service is temporarily unavailable. Please try again." });
    }
  }

  function onAdd(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const person = candidates.find((candidate) => candidate.userId === chosen);
    if (person !== undefined) void change("add", person);
  }

  return (
    <section className={styles.container} aria-labelledby="project-heading">
      <header className={styles.header}>
        <Link className={styles.backLink} href="/admin/projects">
          Back to projects
        </Link>
        <h1 id="project-heading" className={styles.title}>
          {project.name}
        </h1>
        <p className={styles.subtitle}>
          {project.visibility === "project"
            ? "Only the members below can see this project and its documents."
            : "Everyone in this workspace can see this project, also people who are not listed below."}
        </p>
      </header>

      {me === undefined ? null : (
        <div className={styles.notice}>
          <p className={styles.status}>You are not a member of this project.</p>
          <button className={styles.secondaryButton} type="button" disabled={busy} onClick={() => void change("add", me)}>
            Add me
          </button>
        </div>
      )}

      {candidates.length === 0 ? (
        <p className={styles.status}>Every active member of this workspace is already in this project.</p>
      ) : (
        <form className={styles.form} onSubmit={onAdd}>
          <div className={styles.field}>
            <label className={styles.label} htmlFor="project-person">
              Person
            </label>
            <select
              id="project-person"
              className={styles.select}
              value={chosen}
              onChange={(event) => setChosen(event.target.value)}
              disabled={busy}
            >
              <option value="">Choose a person</option>
              {candidates.map((person) => (
                <option key={person.userId} value={person.userId}>
                  {labelOf(person)}
                </option>
              ))}
            </select>
          </div>
          <div className={styles.actions}>
            <button className={styles.primaryButton} type="submit" disabled={busy || chosen === ""}>
              Add member
            </button>
          </div>
        </form>
      )}

      {state.kind === "error" ? (
        <p className={`${styles.message} ${styles.statusError}`} role="alert">
          {state.message}
        </p>
      ) : null}
      <LiveStatus>
        {state.kind === "success" ? (
          <p className={`${styles.message} ${styles.statusOk}`}>{state.message}</p>
        ) : null}
      </LiveStatus>

      <div className={styles.invitations}>
        <h2 ref={heading} tabIndex={-1} className={styles.sectionTitle}>
          Members
        </h2>
        {members.length === 0 ? <p className={styles.status}>Nobody is in this project yet.</p> : null}
        <ul className={styles.invitationList}>
          {members.map((member) => (
            <li key={member.userId} className={`${styles.invitation} ${styles.member}`}>
              <div>
                <span className={styles.label}>{nameOf(member)}</span>
                {member.displayName !== null && member.email !== null ? (
                  <p className={styles.hint}>{member.email}</p>
                ) : null}
                {member.status === "active" ? null : (
                  <p className={`${styles.hint} ${styles.statusError}`}>
                    {member.status === "invited" ? "Has not joined yet" : "No longer active in this workspace"}
                  </p>
                )}
              </div>
              <button
                className={styles.secondaryButton}
                type="button"
                disabled={busy}
                aria-label={`Remove ${labelOf(member)}`}
                onClick={() => void change("remove", member)}
              >
                Remove
              </button>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
