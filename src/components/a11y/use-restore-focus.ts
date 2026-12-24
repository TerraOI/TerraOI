import { useEffect, useRef, type RefObject } from "react";

/**
 * Gives keyboard focus back after a save that disabled the controls (#836).
 *
 * A browser takes focus away from a control it disables. Call the returned function when a save
 * begins: it remembers the control inside `root` that had focus. Once `pending` ends, focus goes back
 * to that control, or to `fallback()` when the save removed it, unless the user has moved focus
 * elsewhere in the meantime. A remembered control that is still disabled cannot take focus, so it is
 * left alone.
 */
export function useRestoreFocus(
  root: RefObject<HTMLElement | null>,
  pending: boolean,
  fallback?: () => HTMLElement | null,
): () => void {
  // The control that had focus when a save began. Set only by a save, so nothing else moves focus.
  const heldFocus = useRef<HTMLElement | null>(null);
  const fallbackRef = useRef(fallback);
  useEffect(() => {
    fallbackRef.current = fallback;
  });

  useEffect(() => {
    if (pending || heldFocus.current === null) return;
    const held = heldFocus.current;
    heldFocus.current = null;
    if (document.activeElement !== null && document.activeElement !== document.body) return;
    const target = held.isConnected ? held : (fallbackRef.current?.() ?? null);
    if (target === null || target.matches(":disabled")) return;
    target.focus();
  }, [pending]);

  return () => {
    const active = document.activeElement;
    heldFocus.current = active instanceof HTMLElement && root.current?.contains(active) ? active : null;
  };
}
