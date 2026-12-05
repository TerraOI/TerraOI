"use client";

import { useId, useState, type ReactNode } from "react";

import styles from "./tenant-shell.module.css";

/**
 * Phone-width disclosure for the workspace nav (T-203, plan §9.3 "navigation collapses"). Closed by
 * default; the stylesheet hides the closed region only below 768px and hides the toggle from 768px,
 * so the nav stays open beside the content on wider screens. Kept as a small client island so
 * `TenantShell` itself holds no state.
 */
export function NavDisclosure({ children }: { children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const regionId = useId();
  return (
    <>
      <button
        className={styles.navToggle}
        type="button"
        aria-expanded={open}
        aria-controls={regionId}
        onClick={() => setOpen((value) => !value)}
      >
        Workspace menu
      </button>
      <div className={styles.navBody} id={regionId} data-open={open ? "true" : "false"}>
        {children}
      </div>
    </>
  );
}
