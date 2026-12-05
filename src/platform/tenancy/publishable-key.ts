/**
 * The one check every reader of the `SUPABASE_ANON_KEY` binding runs before it sends a request
 * (#385 ruling, FAQ-0027): is this value a **privileged** Supabase key rather than the project's
 * publishable one?
 *
 * Why it exists: FAQ-0027 says a secret or service-role key is never a legal value for that
 * binding, but nothing enforced it. `withTenantRpc` sends the binding as `apikey` beside the user's
 * token, and the identity and branding readers send it as the `Bearer` too, where a privileged key
 * would plausibly run as `service_role` and bypass RLS. Supabase's own refusal of secret keys keys
 * off a browser `User-Agent`, so it would not catch a Worker's server-side fetch.
 *
 * The rule (a deny-list that fails closed; the trimmed value is classified):
 * 1. A value starting with `sb_secret_` (case-sensitive) is privileged: Supabase's secret-key prefix.
 * 2. A value containing a `.` is privileged unless it is a legacy **anon** JWT: exactly three
 *    `.`-separated segments, none empty, whose second segment base64url-decodes (padding optional)
 *    to a JSON object whose `role` is exactly `"anon"`. Anything else with a `.` is refused: an
 *    empty segment, another segment count, a payload that does not decode, no `role`, or any other
 *    role.
 *
 * New `sb_publishable_…` keys contain no `.` and pass. Legacy anon JWTs carry `role: "anon"` on
 * hosted, self-hosted and local CLI projects, and pass. The signature is not verified: no reader
 * holds the JWT secret, and the check only has to tell a publishable key from a privileged one.
 *
 * This module imports nothing, on purpose: `src/platform/branding/` calls it, and the branding
 * boundary walks imports transitively. It never returns, logs or throws the key.
 */

/** Supabase's secret-key prefix. Case-sensitive, as Supabase issues it. */
const SECRET_KEY_PREFIX = "sb_secret_";
/** The only JWT role a publishable (legacy anon) key carries. */
const PUBLISHABLE_JWT_ROLE = "anon";
/** A base64url segment with optional padding, and nothing else. */
const BASE64URL_SEGMENT = /^[A-Za-z0-9_-]+={0,2}$/;

/** Decodes a base64url JWT segment to JSON, or `undefined` when any step fails. */
function decodeJsonSegment(segment: string): unknown {
  if (!BASE64URL_SEGMENT.test(segment)) return undefined;
  const unpadded = segment.replace(/=+$/, "");
  const base64 = unpadded.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "=".repeat((4 - (base64.length % 4)) % 4);
  try {
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown;
  } catch {
    return undefined;
  }
}

/** True only for a well-formed legacy anon JWT: three non-empty segments, payload `role: "anon"`. */
function isAnonJwt(value: string): boolean {
  const segments = value.split(".");
  if (segments.length !== 3 || segments.some((segment) => segment.length === 0)) return false;
  const payload = decodeJsonSegment(segments[1] as string);
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return false;
  return (payload as Record<string, unknown>)["role"] === PUBLISHABLE_JWT_ROLE;
}

/**
 * True when the binding holds a privileged key and must not be sent (#385 ruling). The value is
 * trimmed first, so a padded secret key is caught even where a reader sends the binding untrimmed.
 * An empty value is not privileged: each reader already refuses it as unbound.
 */
export function isPrivilegedKey(raw: string): boolean {
  const value = raw.trim();
  if (value.startsWith(SECRET_KEY_PREFIX)) return true;
  if (!value.includes(".")) return false;
  return !isAnonJwt(value);
}
