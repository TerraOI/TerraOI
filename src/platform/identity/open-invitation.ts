import type { HostAdapterOptions } from "@/platform/tenancy/host";
import type { MembershipRecord } from "@/platform/tenancy/resolve-tenant-context";

import { isHttpsUrl, serializeSetCookie, type CookieSpec } from "./cookie";
import { NO_STORE, readCappedBody, statusOnly } from "./http-response";
import { clearInvitationCookie, invitationCookie, isInvitationToken } from "./invitation-token";
import { readLiveSessionTokens, type TokenRefreshProvider } from "./session";
import type { SessionStore, TokenCipher } from "./session-store";
import type { SignInCompletionPorts } from "./signin-completion";
import { MAX_BODY_BYTES, reportMisroutedHttp, resolveActiveTenantHost, type HostLookupPorts } from "./signin-request";

/**
 * `POST /auth/invitation`: the `/invitation` page hands over the token it took from the link (#558).
 *
 * Signed out, the token is kept in a cookie for the sign-in that follows (`signin-completion.ts` spends
 * it). Someone already signed in without a membership would never reach a sign-in, so it is redeemed
 * here instead. The answer is the same 204 whether the token was right, wrong or not tried yet: only the
 * page that follows shows whether the person has access.
 *
 * No CSRF token: the exact Origin is required, and the most a forged request could do is leave a cookie
 * that the database will refuse.
 */
export interface OpenInvitationPorts extends HostLookupPorts, Pick<SignInCompletionPorts, "redeemInvitation"> {
  sessionStore(): SessionStore | null;
  tokenCipher(): TokenCipher | null;
  tokenRefresher(): TokenRefreshProvider;
  findMembership(organisationId: string, accessToken: string): Promise<MembershipRecord | null>;
}

/** The page shows this 400 as a connection fault. A bare 400 means that the link is not complete (#996). */
const bodyIncomplete = () => Response.json({ error: "body_incomplete" }, { status: 400, headers: NO_STORE });

function done(cookies: readonly CookieSpec[]): Response {
  const headers = new Headers(NO_STORE);
  for (const cookie of cookies) headers.append("set-cookie", serializeSetCookie(cookie));
  return new Response(null, { status: 204, headers });
}

export async function handleOpenInvitation(input: {
  request: Request;
  hostOptions?: HostAdapterOptions;
  ports: OpenInvitationPorts;
}): Promise<Response> {
  const { request, ports } = input;
  if (request.method !== "POST") return statusOnly(405);
  const tenant = await resolveActiveTenantHost({ request, hostOptions: input.hostOptions, ports });
  if (!tenant.ok) return tenant.response;
  const { host, organisation } = tenant;
  if (request.headers.get("origin") !== `https://${host}`) return statusOnly(403);
  // No cookie can keep the token on this request, so it stays with the page for another try (#996).
  if (reportMisroutedHttp({ request, host, step: "invitation" })) return statusOnly(503);

  let body: string | null;
  try {
    body = await readCappedBody(request, MAX_BODY_BYTES);
  } catch {
    return bodyIncomplete();
  }
  if (body === null) return statusOnly(413);
  const token = new URLSearchParams(body).get("token");
  if (!isInvitationToken(token)) return statusOnly(400);

  const secureTransport = isHttpsUrl(request.url);
  const keepForSignIn = () => done([invitationCookie(token, secureTransport)]);
  const store = ports.sessionStore();
  const cipher = ports.tokenCipher();
  if (store === null || cipher === null) return keepForSignIn();

  try {
    const live = await readLiveSessionTokens({
      cookieHeader: request.headers.get("cookie"),
      host,
      now: ports.now(),
      store,
      cipher,
      provider: ports.tokenRefresher(),
    });
    if (!live.ok) return keepForSignIn();
    const { accessToken } = live.tokens;
    const { organisationId } = organisation;
    const membership = await ports.findMembership(organisationId, accessToken);
    // A member has nothing to accept, and a suspended or removed one is never let back in by a link.
    if (membership !== null && membership.status !== "invited") return done([]);
    const claim = await ports.redeemInvitation({ organisationId, accessToken, invitationToken: token });
    return claim === "redeemed" ? done([clearInvitationCookie(secureTransport)]) : keepForSignIn();
  } catch {
    console.error("invitation link failed", { host, step: "redeem" });
    return keepForSignIn();
  }
}
