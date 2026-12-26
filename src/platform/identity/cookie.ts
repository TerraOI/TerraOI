/**
 * Set-Cookie construction for the tenant surfaces (plan §4.2, AGENTS.md §4.1).
 *
 * `CookieSpec` has **no `domain` field**: a host-only cookie is the invariant, not a setting, so a
 * caller cannot ask for `Domain=.terraoi.app` and silently give every sibling tenant each other's
 * sessions. The `__Host-` prefix is used wherever the browser can honor it, and the serializer
 * refuses to emit a prefixed name that would be silently downgraded.
 */

export type CookieSpec = {
  name: string;
  /** Opaque token only. Never an email, an id that means something on its own, or free text. */
  value: string;
  /** Seconds. 0 clears the cookie; a negative or fractional value is refused. */
  maxAge: number;
  secure: boolean;
  httpOnly: boolean;
  sameSite: "Lax" | "Strict" | "None";
  /** Only ever `/`; a path-scoped cookie cannot carry the `__Host-` prefix. */
  path?: string;
};

const NAME_SHAPE = /^[A-Za-z0-9_-]{1,64}$/;
const VALUE_SHAPE = /^[A-Za-z0-9_.-]{0,1024}$/;
const HOST_PREFIX = "__Host-";

/**
 * Fail closed on any unknown environment: only an explicit development runtime may issue a cookie
 * that a browser would not protect (`http://localhost` in `next dev`). This is the same rule shape
 * the tenancy adapter uses for its `developmentHost` (PR #18 N1): an escape hatch bound to the
 * runtime, never one that works because nobody passed `secureTransport: false`.
 */
export function isDevelopmentRuntime(): boolean {
  return typeof process !== "undefined" && process.env.NODE_ENV === "development";
}

export function serializeSetCookie(spec: CookieSpec): string {
  if (typeof spec.name !== "string" || !NAME_SHAPE.test(spec.name)) {
    throw new Error("cookie name must be a short token character sequence");
  }
  if (typeof spec.value !== "string" || !VALUE_SHAPE.test(spec.value)) {
    throw new Error("cookie value must be an opaque token (no separators, spaces or non-ASCII)");
  }
  if (spec.value.length === 0 && spec.maxAge !== 0) {
    throw new Error("only a cleared cookie may carry an empty value");
  }
  if (!Number.isInteger(spec.maxAge) || spec.maxAge < 0) {
    throw new Error("cookie Max-Age must be a non-negative integer number of seconds");
  }
  if (spec.sameSite === "None") {
    throw new Error("SameSite=None is not used for tenant cookies and would require Secure");
  }
  if (!spec.secure && !isDevelopmentRuntime()) {
    throw new Error("a cookie without Secure is only permitted in a development runtime");
  }
  const path = spec.path ?? "/";
  if (spec.name.startsWith(HOST_PREFIX)) {
    if (!spec.secure) throw new Error(`a ${HOST_PREFIX} cookie requires Secure`);
    if (path !== "/") throw new Error(`a ${HOST_PREFIX} cookie requires Path=/`);
  }
  if (path !== "/" && !/^\/[A-Za-z0-9._~!$&'()*+,;=:@/-]*$/.test(path)) {
    throw new Error("cookie Path must be a single absolute path");
  }

  const parts = [`${spec.name}=${spec.value}`, `Path=${path}`, `Max-Age=${spec.maxAge}`];
  if (spec.httpOnly) parts.push("HttpOnly");
  if (spec.secure) parts.push("Secure");
  parts.push(`SameSite=${spec.sameSite}`);
  // No Domain= attribute, ever: the cookie belongs to exactly the host the browser was routed to.
  return parts.join("; ");
}

/** Reads a browser `Cookie:` header. A repeated name keeps its first value, so one cannot shadow another. */
export function parseCookieHeader(header: string | null | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (typeof header !== "string" || header.length === 0) return cookies;
  for (const pair of header.split(";")) {
    const separator = pair.indexOf("=");
    if (separator < 1) continue;
    const name = pair.slice(0, separator).trim();
    const value = pair.slice(separator + 1).trim();
    if (!NAME_SHAPE.test(name)) continue;
    if (!(name in cookies)) cookies[name] = value;
  }
  return cookies;
}

/**
 * The `__Host-` prefix requires a secure transport, so the adapter says whether this request
 * arrived over https. Dropping the prefix is not a caller's choice: outside a development runtime
 * this throws, which is the staging guard against a mis-proxied `http://` request URL silently
 * issuing an unprefixed, non-Secure session cookie.
 */
export function cookieName(base: string, secureTransport: boolean): string {
  if (secureTransport) return `${HOST_PREFIX}${base}`;
  if (!isDevelopmentRuntime()) {
    throw new Error(`a cookie name without the ${HOST_PREFIX} prefix is only permitted in a development runtime`);
  }
  return base;
}

/**
 * Outside a development runtime this is always the `__Host-` name with `Secure`, whatever the URL's
 * scheme (#632): the browser holds no other form, clearing it exposes nothing, and a sign-out that has
 * already revoked the session must not fail here.
 */
export function clearedCookie(base: string, secureTransport: boolean): CookieSpec {
  const secure = secureTransport || !isDevelopmentRuntime();
  return {
    name: cookieName(base, secure),
    value: "",
    maxAge: 0,
    secure,
    httpOnly: true,
    sameSite: "Lax",
  };
}

/** The routed URL the edge delivered, and nothing else (plan §4.1 step 1). */
export function isHttpsUrl(requestUrl: string): boolean {
  try {
    return new URL(requestUrl).protocol === "https:";
  } catch {
    return false;
  }
}
