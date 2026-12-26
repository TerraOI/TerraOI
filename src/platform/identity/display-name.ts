import type { HostAdapterOptions } from "@/platform/tenancy/host";

import { issueSessionCsrfToken, verifySessionCsrfToken } from "./csrf";
import { LOGIN_PATH, loginRedirect, readCappedBody, redirectSameHost, statusOnly } from "./http-response";
import { readLiveSessionTokens, tenantFailureForTokenRejection, type TokenRefreshProvider } from "./session";
import type { SessionStore, TokenCipher } from "./session-store";
import { hasUsableSecret } from "./signed-token";
import { MAX_BODY_BYTES, reportMisroutedHttp, resolveActiveTenantHost, type HostLookupPorts } from "./signin-request";
import { isTenancyReadError } from "./tenancy-data-api";

/**
 * A member's own display name (#878, ADR-0021): the form on `/account` and `POST /auth/display-name`.
 *
 * People type their own name, and it is optional. Someone who joins by invitation lands here once, on
 * `?joined=1`, and can skip it. The database takes the person from their token, so a request has nowhere
 * to name somebody else, and it alone decides whether a name is acceptable.
 */

export const ACCOUNT_PATH = "/account";
/** Where a claimed invitation goes. Anyone with a name already, or no access, is sent on from there. */
export const JOINED_PATH = `${ACCOUNT_PATH}?joined=1`;

export type DisplayNameOutcome = "saved" | "invalid" | "unavailable";

export interface DisplayNamePorts extends HostLookupPorts {
  signingSecret(): string | null;
  sessionStore(): SessionStore | null;
  tokenCipher(): TokenCipher | null;
  tokenRefresher(): TokenRefreshProvider;
  ownDisplayName(input: { organisationId: string; accessToken: string }): Promise<string | null>;
  saveOwnDisplayName(input: {
    organisationId: string;
    accessToken: string;
    displayName: string;
  }): Promise<"saved" | "invalid">;
}

export type DisplayNameView =
  | { kind: "form"; name: string | null; csrfToken: string; joined: boolean; outcome: DisplayNameOutcome | null }
  | { kind: "unavailable" }
  | { kind: "redirect"; response: Response };

interface DisplayNameInput {
  request: Request;
  hostOptions?: HostAdapterOptions;
  ports: DisplayNamePorts;
}

type Member =
  | { ok: true; host: string; secret: string; organisationId: string; accessToken: string }
  | { ok: false; response: Response };

/** The live session behind the request. Whether the person is an active member is the database's answer. */
async function signedInMember(input: DisplayNameInput, tenant: { host: string; organisationId: string }): Promise<Member> {
  const { ports, request } = input;
  const { host, organisationId } = tenant;
  const unavailable = { ok: false, response: loginRedirect(host, "unavailable", []) } as const;
  const secret = ports.signingSecret();
  const store = ports.sessionStore();
  const cipher = ports.tokenCipher();
  if (!hasUsableSecret(secret) || store === null || cipher === null) return unavailable;

  const live = await readLiveSessionTokens({
    cookieHeader: request.headers.get("cookie"),
    host,
    now: ports.now(),
    store,
    cipher,
    provider: ports.tokenRefresher(),
  });
  if (!live.ok) {
    if (tenantFailureForTokenRejection(live.reason) === "backend_failure") return unavailable;
    return { ok: false, response: redirectSameHost(host, LOGIN_PATH, []) };
  }
  return { ok: true, host, secret, organisationId, accessToken: live.tokens.accessToken };
}

const noLongerAMember = (error: unknown) => isTenancyReadError(error) && error.kind === "tenancy";

export async function buildDisplayNameView(
  input: DisplayNameInput & { joined?: unknown; outcome?: unknown },
): Promise<DisplayNameView> {
  const { ports } = input;
  const joined = input.joined === "1";
  const redirect = (response: Response): DisplayNameView => ({ kind: "redirect", response });

  const tenant = await resolveActiveTenantHost({ request: input.request, hostOptions: input.hostOptions, ports });
  if (!tenant.ok) return redirect(tenant.response);
  const member = await signedInMember(input, { host: tenant.host, organisationId: tenant.organisation.organisationId });
  if (!member.ok) return redirect(member.response);
  const { host, secret, organisationId, accessToken } = member;

  let name: string | null;
  try {
    name = await ports.ownDisplayName({ organisationId, accessToken });
  } catch (error) {
    if (noLongerAMember(error)) return redirect(redirectSameHost(host, LOGIN_PATH, []));
    console.error("display name read failed", { host, step: "ownDisplayName" });
    // The name is optional, so a failed read must not stand between a new member and the workspace.
    return joined ? redirect(redirectSameHost(host, "/", [])) : { kind: "unavailable" };
  }
  if (joined && name !== null) return redirect(redirectSameHost(host, "/", []));

  const cookieHeader = input.request.headers.get("cookie");
  const csrfToken = await issueSessionCsrfToken({ host, secret, now: ports.now(), cookieHeader });
  if (csrfToken === null) return redirect(redirectSameHost(host, LOGIN_PATH, []));
  return { kind: "form", name, csrfToken, joined, outcome: safeOutcome(input.outcome) };
}

export async function handleSaveDisplayName(input: DisplayNameInput): Promise<Response> {
  const { ports, request } = input;
  if (request.method !== "POST") return statusOnly(405);
  const tenant = await resolveActiveTenantHost({ request, hostOptions: input.hostOptions, ports });
  if (!tenant.ok) return tenant.response;
  if (request.headers.get("origin") !== `https://${tenant.host}`) return statusOnly(403);
  // Logged only: a name is saved over http too (#632).
  reportMisroutedHttp({ request, host: tenant.host, step: "display-name" });
  const contentType = (request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/x-www-form-urlencoded") return statusOnly(415);

  let body: string | null;
  try {
    body = await readCappedBody(request, MAX_BODY_BYTES);
  } catch {
    // The body broke off: a bad request that saves nothing (#470).
    return statusOnly(400);
  }
  if (body === null) return statusOnly(413);
  const form = new URLSearchParams(body);

  const member = await signedInMember(input, { host: tenant.host, organisationId: tenant.organisation.organisationId });
  if (!member.ok) return member.response;
  const { host, secret, organisationId, accessToken } = member;

  const csrf = await verifySessionCsrfToken({
    token: form.get("csrf_token"),
    host,
    secret,
    now: ports.now(),
    cookieHeader: request.headers.get("cookie"),
  });
  if (!csrf.ok) return statusOnly(403);

  const joined = form.get("joined") === "1";
  let outcome: DisplayNameOutcome;
  try {
    outcome = await ports.saveOwnDisplayName({ organisationId, accessToken, displayName: form.get("display_name") ?? "" });
  } catch (error) {
    if (noLongerAMember(error)) return redirectSameHost(host, LOGIN_PATH, []);
    console.error("display name save failed", { host, step: "saveOwnDisplayName" });
    outcome = "unavailable";
  }
  if (joined && outcome === "saved") return redirectSameHost(host, "/", []);
  return redirectSameHost(host, `${ACCOUNT_PATH}?${joined ? "joined=1&" : ""}outcome=${outcome}`, []);
}

function safeOutcome(raw: unknown): DisplayNameOutcome | null {
  return raw === "saved" || raw === "invalid" || raw === "unavailable" ? raw : null;
}
