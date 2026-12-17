"use client";

import styles from "./boundary.module.css";

/**
 * T-204 "error boundaries" (plan §5.1 line 271): a tenant page that throws renders this inside the
 * (tenant) layout, so the shell keeps the host's brand and its one routing island. This component
 * names no product and adds no island of its own.
 *
 * `error` is deliberately never read: its message, digest and stack can name tables, hosts or
 * secrets, and the digest is for server logs, not for the person on the page. Next already logs the
 * error server-side. A throw from the (tenant) layout itself is caught by `global-error.tsx`.
 */
export default function TenantError({ retry }: { error: unknown; reset: () => void; retry: () => void }) {
  return (
    <section className={styles.page} role="alert">
      <h1 className={styles.heading}>Something went wrong</h1>
      <p className={styles.body}>This page could not be loaded. Try again in a moment.</p>
      <button className={styles.action} type="button" onClick={() => retry()}>
        Try again
      </button>
    </section>
  );
}
