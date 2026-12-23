import { requestHost, type HostAdapterOptions } from "@/platform/tenancy/host";
import {
  resolveTenantContext,
  type HostRecord,
  type MembershipRecord,
  type TenancyStore,
} from "@/platform/tenancy/resolve-tenant-context";

import { issueCsrfToken } from "./csrf";
import { safeOutcome, type SigninOutcome } from "./outcomes";
import { readLiveSessionTokens, readSession, tenantFailureForTokenRejection, type TokenRefreshProvider } from "./session";
import type { SessionStore, TokenCipher } from "./session-store";
import { hasUsableSecret } from "./signed-token";
import { logIdentityBackendFault } from "./signin-request";

/**
 * Which surface a tenant origin shows for `/login` (plan §4.1 steps 1–4, §4.2, F02).
 *
 * The order is the plan's, through T-101's resolver, which this module does not duplicate: host
 * format → domain registry → reserved/unknown/suspended get a generic failure → only then session
 * and membership. A session contributes a **user id** and nothing else; the organization comes from
 * the routed URL, and access comes from the current `organisation_memberships` row. So a stranger,
 * a suspended member and an invited-but-not-yet-active member all land on the same no-access
 * surface, and none of the denied surfaces carries a tenant name, host or id.
 */

export interface LoginViewPorts {
  now(): number;
  /** The `IDENTITY_SESSION_KEY` binding; null means sign-in is unavailable on this deployment. */
  signingSecret(): string | null;
  /**
   * The server-side session store (#37 option b). Null when the `SESSION_DB` binding is absent on
   * this deployment (ADR-0003 §3a, #171): nobody is signed in, rather than a cookie being trusted on
   * its own.
   */
  sessionStore(): SessionStore | null;
  /** Cipher for reading the sealed token pair so membership RLS can use the user's JWT. */
  tokenCipher(): TokenCipher | null;
  /** #529: refreshes the pair inside the ADR-0003 §5 skew, so a session outlives its first token. */
  tokenRefresher(): TokenRefreshProvider;
  findHost(host: string): Promise<HostRecord | null>;
  findMembership(organisationId: string, accessToken: string): Promise<MembershipRecord | null>;
  policyRevision(organisationId: string, accessToken: string): Promise<number>;
  /** #557: whether the tenant behind the routed host permits any Entra issuer. A throw means "no". */
  entraSignInAvailable(host: string): Promise<boolean>;
}

export type LoginView =
  | { kind: "unknown_address" }
  | { kind: "tenant_not_live" }
  /** `microsoft` is present only beside a CSRF token; absent means the button is not offered. */
  | { kind: "sign_in"; csrfToken: string | null; outcome: SigninOutcome | null; microsoft?: boolean }
  | { kind: "no_access"; reason: "not_a_member" | "membership_not_active" }
  | { kind: "signed_in" };

export interface BuildLoginViewInput {
  /** The routed request. Only its URL is read for tenancy; the cookie is read for the session. */
  request: Request;
  /** Development-only host for `next dev`, per the tenancy adapter's rule. */
  hostOptions?: HostAdapterOptions;
  /** Raw `?outcome=` value; only a whitelisted member is ever rendered. */
  outcome?: unknown;
  ports: LoginViewPorts;
}

export async function buildLoginView(input: BuildLoginViewInput): Promise<LoginView> {
  const { ports } = input;

  const host = requestHost({ url: input.request.url }, input.hostOptions);
  const configured = ports.signingSecret();
  const secret = hasUsableSecret(configured) ? configured : null;

  // A session is only a user id, and only when the row behind it is live on this exact host
  // (#37: the cookie is an opaque id, so without a store to look it up there is no session to have).
  // `host === null`, `secret === null` or `store === null` means "not signed in", never
  // "signed in with an unknown tenant".
  let userId: string | null = null;
  let accessToken: string | null = null;
  const sessionStore = ports.sessionStore();
  const tokenCipher = ports.tokenCipher();
  if (host !== null && sessionStore !== null) {
    const cookieHeader = input.request.headers.get("cookie");
    const session = await readSession({
      cookieHeader,
      host,
      now: ports.now(),
      store: sessionStore,
    });
    if (session.ok) {
      userId = session.userId;
      if (tokenCipher !== null) {
        const tokens = await readLiveSessionTokens({
          cookieHeader,
          host,
          now: ports.now(),
          store: sessionStore,
          cipher: tokenCipher,
          provider: ports.tokenRefresher(),
        });
        if (tokens.ok) accessToken = tokens.tokens.accessToken;
        // #641 rule 6: a refused refresh, like any reason that means no live session, is signed out.
        // The visitor gets the normal form. A fault keeps the session and says unavailable below.
        else if (tenantFailureForTokenRejection(tokens.reason) === "no_session") userId = null;
      }
    }
  }

  // Which read failed decides whether a form may be offered: only the host read is shared with the
  // guarded sign-in POST, so only its failure withholds the CSRF token (see `backend_failure` below).
  let hostReadFailed = false;
  const store: TenancyStore = {
    findHost: async (h) => {
      try {
        return await ports.findHost(h);
      } catch (error) {
        hostReadFailed = true;
        throw error;
      }
    },
    // `TenancyStore` still names a user, and this implementation deliberately takes less: the read
    // has no user argument, because `current_membership_v1` keys on `auth.uid()` and the token decides
    // whose row it is. Narrowing that merged interface belongs to the page path (T-101c /
    // resolveTenantContext), not to this PR.
    findMembership: (organisationId) => {
      if (accessToken === null) throw new Error("membership lookup needs the session access token");
      return ports.findMembership(organisationId, accessToken);
    },
    policyRevision: (organisationId) => {
      if (accessToken === null) throw new Error("policy lookup needs the session access token");
      return ports.policyRevision(organisationId, accessToken);
    },
  };

  const signInToken = async (): Promise<string | null> =>
    host !== null && hasUsableSecret(secret)
      ? await issueCsrfToken({ host, secret: secret as string, now: ports.now() })
      : null;

  // A sign-in view that may post. Microsoft is asked about only when a token exists, because without one
  // its form could not post. The button is optional and the page is not, so a read that fails hides it.
  const signInView = async (outcome: SigninOutcome | null): Promise<LoginView> => {
    const csrfToken = await signInToken();
    if (host === null || csrfToken === null) return { kind: "sign_in", csrfToken: null, outcome };
    let microsoft = false;
    try {
      microsoft = await ports.entraSignInAvailable(host);
    } catch {
      logIdentityBackendFault(host, "entraSignInAvailable");
    }
    return { kind: "sign_in", csrfToken, outcome, microsoft };
  };

  // A sign-in only ends in a session through the carrier: every completion refuses with
  // `unavailable` when the store or the cipher is not wired (`signInCarrierReady`), so a form here
  // would only send a link whose callback is known to fail. Same answer as a failed host read: no
  // CSRF token, no form, `unavailable`. Only the sign-in branches read this; a signed-in user's
  // no-access or redirect never depends on it.
  const carrierReady = sessionStore !== null && tokenCipher !== null;

  const resolution = await resolveTenantContext({
    request: { url: input.request.url },
    hostOptions: input.hostOptions,
    userId,
    store,
  });
  if (resolution.ok) return { kind: "signed_in" };

  switch (resolution.reason) {
    case "not_a_member":
      return { kind: "no_access", reason: "not_a_member" };
    case "membership_not_active":
      return { kind: "no_access", reason: "membership_not_active" };
    case "tenant_not_live":
      return { kind: "tenant_not_live" };
    case "backend_failure":
      // Every sign-in POST (magic link, password, reset, Entra start) first runs
      // `readGuardedFormRequest`, whose only tenancy read is the host registry. If that read just
      // failed, a form would only post into the same failure, so no CSRF token and no form (#172
      // review follow-up). A failure after the host read (membership or policy, or a session token
      // that is expired) never touches the POST path: withholding the form there would lock a stale
      // session out of signing in again until the session ends, so it keeps the token, unless the
      // carrier itself is missing and signing in again would fail the same way.
      if (hostReadFailed || !carrierReady) return { kind: "sign_in", csrfToken: null, outcome: "unavailable" };
      return signInView("unavailable");
    case "no_session":
      if (!carrierReady) return { kind: "sign_in", csrfToken: null, outcome: "unavailable" };
      // A whitelisted query value is still query input. `not_a_member` here is never a membership
      // decision: that is `kind: "no_access"` above, from a live session plus the membership read.
      return signInView(safeOutcome(input.outcome));
    default:
      // Unknown, malformed, reserved, preview alias, IP literal: one generic page, and it never
      // says which of them it was, so the surface cannot be used to probe which workspaces exist.
      return { kind: "unknown_address" };
  }
}
