import Link from "next/link";

import styles from "./boundary.module.css";

/**
 * T-204 "error boundaries": `notFound()` inside a tenant segment renders this within the (tenant)
 * layout, so the shell keeps the host's brand and routing island. Unmatched URLs never reach it;
 * they land on the root `src/app/not-found.tsx`, which resolves the brand itself.
 */
export default function TenantNotFound() {
  return (
    <section className={styles.page}>
      <h1 className={styles.heading}>Page not found</h1>
      <p className={styles.body}>This page does not exist or is not available to you.</p>
      <Link className={styles.action} href="/chat">
        Back to the workspace
      </Link>
    </section>
  );
}
