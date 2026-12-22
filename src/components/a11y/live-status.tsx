import type { ReactNode } from "react";

/**
 * A polite status region that is always on the page, empty until it has something to say (#659).
 *
 * A live region inserted together with its text is not reliably announced (WCAG 4.1.3); the site
 * components already keep theirs mounted (`src/components/site/workspace-finder.tsx`). This applies
 * that rule to the app's own messages: the region stays, and only its content comes and goes.
 *
 * The region itself carries no styling, so an empty one takes no space. Pass the styled message as
 * the child, or nothing:
 *
 *   <LiveStatus>{saved ? <p className={styles.statusOk}>Saved.</p> : null}</LiveStatus>
 *
 * Errors that must interrupt keep their own `role="alert"` and are not routed through this.
 */
export function LiveStatus({ children }: { children?: ReactNode }) {
  return <div role="status">{children}</div>;
}
