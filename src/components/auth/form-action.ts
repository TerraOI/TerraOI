import type { SignInFormAction } from "./types";

/**
 * A string form action must be a same-origin path: it starts with one "/", the next character is
 * not "/" or "\" (browsers read both as a protocol-relative "//host"), and it holds no whitespace
 * or control characters (the URL parser strips tab and newline, so "/\t/host" becomes "//host").
 * Absolute URLs, `javascript:` and relative paths are refused (#44).
 */
export function isSameOriginPath(action: string): boolean {
  return /^\/(?![/\\])/.test(action) && !/[\s\u0000-\u001f\u007f]/.test(action);
}

/**
 * Whether a form may render for this action. A function (React 19 server action) always may. A
 * string posts to a route handler, so it needs a same-origin path and a non-empty CSRF token;
 * anything else fails closed and the form does not render.
 */
export function isUsableAction(action: SignInFormAction | string | undefined, csrfToken?: string): boolean {
  if (typeof action === "function") return true;
  return typeof action === "string" && isSameOriginPath(action) && Boolean(csrfToken);
}
