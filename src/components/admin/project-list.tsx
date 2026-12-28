import Link from "next/link";

import type { AdminProjectListView } from "@/platform/tenancy/admin-service";

import styles from "./admin.module.css";

function Projects({ projects }: { projects: AdminProjectListView }) {
  if (projects.kind !== "listed") {
    return (
      <p className={`${styles.status} ${styles.statusError}`} role="status">
        {projects.message}
      </p>
    );
  }
  if (projects.items.length === 0) return <p className={styles.status}>No active projects.</p>;
  return (
    <ul className={styles.invitationList}>
      {projects.items.map((project) => (
        <li key={project.id} className={styles.invitation}>
          <Link href={`/admin/projects/${project.id}`}>{project.name}</Link>
          <p className={styles.hint}>
            {project.key} · {project.visibility === "project" ? "Only project members" : "Visible to all members"}
          </p>
        </li>
      ))}
    </ul>
  );
}

/** The active projects of the workspace. Opening one shows its members (#559). */
export function ProjectList({ projects }: { projects: AdminProjectListView }) {
  return (
    <section className={styles.invitations} aria-labelledby="project-list-heading">
      <h2 id="project-list-heading" className={styles.sectionTitle}>
        Active projects
      </h2>
      <Projects projects={projects} />
    </section>
  );
}
