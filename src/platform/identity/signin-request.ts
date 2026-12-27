import { parseHost, requestHost, type HostAdapterOptions } from "@/platform/tenancy/host";
import type { HostRecord } from "@/platform/tenancy/resolve-tenant-context";

import { isDevelopmentRuntime, isHttpsUrl } from "./cookie";
import { canonicalEmail } from "./email";
import { verifyCsrfToken } from "./csrf";
import { loginRedirect, readCappedBody, statusOnly } from "./http-response";
import { hasUsableSecret } from "./signed-token";

/**
 * The guard chain every state-changing sign-in endpoint runs, in one place (plan §4.2, T-102a/T-102c).
 *
 * T-201 adds three more of these endpoints — password, Entra start, password recovery — and a guard
 * that has to be remembered three times is a guard that gets forgotten once. The order is the design:
 * method → host (registry first, so an unregistered address gets nothing at all, per the T-101 rule) →
 * exact `Origin` and `Sec-Fetch-Site` → an https URL (#632) → content type and size → CSRF → rate limits →
 * only then the credential. A request that fails any of the first seven never reaches the provider or the
 * database.
 *
 * The organization is decided at step 2, from the routed URL. Nothing downstream can be handed a
 * tenant: the returned `organisation` is the only one the caller sees, and every scoped read that
 * follows takes its `p_organisation_id` from it (AGENTS.md §4.1).
 */

/** A sign-in form carries an address and a token; anything larger is someone probing. */
export const MAX_BODY_BYTES = 4096;
/** Every provider hand-back lands here; the path is server-chosen, never requested (F05). */
export const CALLBACK_PATH = "/auth/callback";

/** Ports the guards need, and nothing else. */
export interface HostLookupPorts {
  now(): number;
  findHost(host: string): Promise<HostRecord | null>;
}

/**
 * Which state-changing sign-in endpoint is asking for a rate-limit key. Each method gets its own
 * material dimension so a flood on one cannot lock the others out for the whole tenant (B2 / N4 on
 * #181): Entra starts are keyed on the client IP, and address-bearing forms are keyed on
 * `method|<canonical-email-or-invalid-address>|<CF-Connecting-IP>`. The client IP is part of the email
 * key (#547) so one outsider repeating a colleague's address spends only that outsider IP's share of
 * the email key. Used for limiting only — never for tenancy.
 */
export type SignInLimitMethod = "magic-link" | "password" | "password-reset" | "entra-start";

/** #547: 5 sign-in requests per 60 seconds per email from one client. Declared in `wrangler.jsonc`. */
export const SIGNIN_EMAIL_LIMIT = { limit: 5, period: 60 } as const;
/**
 * #547: the per-IP sign-in limit, checked before the email key. 120 per 60 seconds leaves an office
 * behind one address room to sign in, and still bounds how many email-key increments one IP can make.
 */
export const SIGNIN_IP_LIMIT = { limit: 120, period: 60 } as const;
/**
 * #547: 30 per 60 seconds per email across all clients and all sign-in methods, checked last. Only
 * requests the first two limits allowed are counted, so one client cannot spend all of it.
 */
export const SIGNIN_EMAIL_TOTAL_LIMIT = { limit: 30, period: 60 } as const;

export interface SignInRequestPorts extends HostLookupPorts {
  signingSecret(): string | null;
  /**
   * The limiter identity: an adapter hashes `host|material`, and never stores the raw address or IP.
   * `material` is already method-scoped by `readGuardedFormRequest` (see `SignInLimitMethod`).
   */
  rateLimitKey(input: { host: string; material: string }): Promise<string>;
  allowRequest(key: string): Promise<boolean>;
  /**
   * The per-IP sign-in limit (#547). Checked before `allowRequest`, so a request the IP limit refuses
   * never increments the email key. A missing binding throws, and the caller refuses sign-in.
   */
  allowIpRequest(key: string): Promise<boolean>;
  /** The limit for one email across all clients (#547). Checked last; a missing binding throws. */
  allowEmailRequest(key: string): Promise<boolean>;
}

export type GuardedFormRequest =
  | {
      ok: true;
      /** The normalized host the edge routed this request to. The only tenant fact in play. */
      host: string;
      organisation: HostRecord;
      form: URLSearchParams;
      /** The canonical form of the form's `email` field, or null when there was no usable address. */
      email: string | null;
      secureTransport: boolean;
      /**
       * The signing secret, already checked usable. Handed back so a caller cannot re-derive it from
       * the request or skip the check that made it usable.
       */
      secret: string;
    }
  | { ok: false; response: Response };

export async function readGuardedFormRequest(input: {
  request: Request;
  hostOptions?: HostAdapterOptions;
  ports: SignInRequestPorts;
  /**
   * Method-scoped limiter dimension. Address-bearing methods compose `method|<email-or-invalid>`;
   * `entra-start` composes `entra-start|<CF-Connecting-IP>` so it never shares the
   * `invalid-address` bucket with malformed magic-link / password / reset posts. Limiting only —
   * the organization still comes only from the routed host (AGENTS.md §4.1).
   */
  limitMethod: SignInLimitMethod;
}): Promise<GuardedFormRequest> {
  const { ports } = input;
  if (input.request.method !== "POST") return { ok: false, response: statusOnly(405) };

  const tenant = await resolveActiveTenantHost({ request: input.request, hostOptions: input.hostOptions, ports });
  if (!tenant.ok) return tenant;
  const { host, organisation } = tenant;

  // Exact Origin: `https://<the host the edge delivered us to>` and nothing else. SameSite would not
  // stop a request from a sibling subdomain, and anyone can fetch a sign-in page's CSRF token.
  if (input.request.headers.get("origin") !== `https://${host}`) return { ok: false, response: statusOnly(403) };
  // #627: a browser that does not send this header is still held to the exact Origin above.
  const fetchSite = input.request.headers.get("sec-fetch-site");
  if (fetchSite !== null && fetchSite !== "same-origin") return { ok: false, response: statusOnly(403) };
  // #632: no cookie can be issued on this request, so nothing is read, counted or sent to a provider.
  if (reportMisroutedHttp({ request: input.request, host, step: input.limitMethod })) {
    return { ok: false, response: loginRedirect(host, "unavailable", []) };
  }

  const contentType = (input.request.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase();
  if (contentType !== "application/x-www-form-urlencoded") return { ok: false, response: statusOnly(415) };
  let body: string | null;
  try {
    body = await readCappedBody(input.request, MAX_BODY_BYTES);
  } catch {
    // The body broke off: a bad request, so no limit is counted and no provider is called (#470).
    return { ok: false, response: statusOnly(400) };
  }
  if (body === null) return { ok: false, response: statusOnly(413) };

  const secret = ports.signingSecret();
  if (!hasUsableSecret(secret)) return { ok: false, response: loginRedirect(host, "unavailable", []) };

  const form = new URLSearchParams(body);
  const csrf = await verifyCsrfToken({ token: form.get("csrf_token"), host, secret, now: ports.now() });
  if (!csrf.ok) return { ok: false, response: statusOnly(403) };

  // Canonical form first: the provider sees the canonical address, so `USER@Example.test` cannot buy
  // a second identity. The limiter dimension is method-scoped (see `limitMaterial`) so address-less
  // and per-method budgets do not collapse onto HMAC(host|"invalid-address").
  const email = canonicalEmail(form.get("email"));
  // #547: the per-IP limit is checked first. A request it refuses never reaches the email key.
  const ipLimit = await checkIpRateLimit({ host, request: input.request, ports });
  if (ipLimit === "limited") return { ok: false, response: loginRedirect(host, "rate_limited", []) };
  if (ipLimit === "unavailable") return { ok: false, response: loginRedirect(host, "unavailable", []) };
  const material = limitMaterial(input.limitMethod, email, input.request);
  // A limiter that cannot answer is not a "rate_limited" answer about this address (T-102, AUD-001).
  const limit = await checkRateLimit({ host, material, ports });
  if (limit === "limited") return { ok: false, response: loginRedirect(host, "rate_limited", []) };
  if (limit === "unavailable") return { ok: false, response: loginRedirect(host, "unavailable", []) };
  // Last, so a request refused above is never counted against the person's address.
  const emailLimit = await checkEmailRateLimit({ host, email, request: input.request, ports });
  if (emailLimit === "limited") return { ok: false, response: loginRedirect(host, "rate_limited", []) };
  if (emailLimit === "unavailable") return { ok: false, response: loginRedirect(host, "unavailable", []) };

  return {
    ok: true,
    host,
    organisation,
    form,
    email,
    secureTransport: isHttpsUrl(input.request.url),
    secret,
  };
}

/**
 * The one log line a backend fault on the guard chain writes (T-102; ports dc71121, AUD-001, by
 * wyuinline): a fixed message, the step that failed and the routed host. Never the adapter's error
 * text — on a partial deploy it names a binding, and on a live one it can carry a provider's detail.
 */
export function logIdentityBackendFault(host: string, step: string): void {
  console.error("identity backend unavailable", { host, step });
}

/**
 * Logs, and answers true, when the edge handed this Worker an `http://` URL outside development (#632).
 * A form post has already shown an https `Origin`, so the browser is on https and a proxy setting is
 * wrong. On true, signing in, its callback and the invitation link answer "unavailable" (#996); sign-out
 * and set-password finish as usual.
 */
export function reportMisroutedHttp(input: { request: Request; host: string; step: string }): boolean {
  if (isHttpsUrl(input.request.url) || isDevelopmentRuntime()) return false;
  console.error("request URL is not https", { host: input.host, step: input.step });
  return true;
}

export type ActiveTenantHost = { ok: true; host: string; organisation: HostRecord } | { ok: false; response: Response };

/**
 * Steps 1–2 of the chain, shared with the endpoints that are not sign-in form posts (callback,
 * sign-out, set-password): a tenant-class host from the routed URL, then a live registry row. An
 * unknown, reserved or suspended host gets a bare 404, as before. A registry read that **throws** —
 * the real adapter does when `SUPABASE_URL`/`SUPABASE_ANON_KEY` are unbound on a partial deploy — is
 * a service fault, not an answer about the host, so it gets the same "unavailable" outcome as a
 * missing signing secret, on the host the request was routed to, with no cookie: never a 500.
 */
export async function resolveActiveTenantHost(input: {
  request: Request;
  hostOptions?: HostAdapterOptions;
  ports: Pick<HostLookupPorts, "findHost">;
}): Promise<ActiveTenantHost> {
  const parsed = parseHost(requestHost({ url: input.request.url }, input.hostOptions));
  if (!parsed.ok || parsed.class !== "tenant") return { ok: false, response: statusOnly(404) };
  let organisation: HostRecord | null;
  try {
    organisation = await input.ports.findHost(parsed.host);
  } catch {
    logIdentityBackendFault(parsed.host, "findHost");
    return { ok: false, response: loginRedirect(parsed.host, "unavailable", []) };
  }
  if (organisation === null || organisation.organisationStatus !== "active") return { ok: false, response: statusOnly(404) };
  return { ok: true, host: parsed.host, organisation };
}

/**
 * Key derivation plus the limiter call. `limited` is the limiter's own answer; `unavailable` means it
 * could not answer — the real adapter throws when `IDENTITY_RATE_LIMITER` is unbound — and must never
 * read as `limited` (a false statement about the address) or escape as a 500. Either way the caller
 * refuses, and no provider call follows.
 */
export async function checkRateLimit(input: {
  host: string;
  material: string;
  ports: Pick<SignInRequestPorts, "rateLimitKey" | "allowRequest">;
}): Promise<"allowed" | "limited" | "unavailable"> {
  let step = "rateLimitKey";
  try {
    const key = await input.ports.rateLimitKey({ host: input.host, material: input.material });
    step = "allowRequest";
    return (await input.ports.allowRequest(key)) ? "allowed" : "limited";
  } catch {
    logIdentityBackendFault(input.host, step);
    return "unavailable";
  }
}

/**
 * The per-IP limit of #547. The key is the edge's `CF-Connecting-IP` only, IPv6 grouped by /64. `limited` is the same
 * refusal the email limit gives; `unavailable` is a missing or failing IP limiter.
 */
export async function checkIpRateLimit(input: {
  host: string;
  request: Request;
  ports: Pick<SignInRequestPorts, "rateLimitKey" | "allowIpRequest">;
}): Promise<"allowed" | "limited" | "unavailable"> {
  let step = "rateLimitKey";
  try {
    const key = await input.ports.rateLimitKey({ host: input.host, material: `signin-ip|${clientNetwork(input.request)}` });
    step = "allowIpRequest";
    if (typeof input.ports.allowIpRequest !== "function") throw new Error("IDENTITY_IP_RATE_LIMITER binding missing");
    return (await input.ports.allowIpRequest(key)) ? "allowed" : "limited";
  } catch {
    logIdentityBackendFault(input.host, step);
    return "unavailable";
  }
}

/**
 * The limit for one email across every client (#547). It has no method and no IP in its key, so many
 * addresses, or several sign-in methods, share one budget. A request with no usable address (an Entra
 * start, a malformed post) names nobody to protect: it is keyed on its own client, where the first two
 * limits are always reached sooner, and it still needs the binding to be there.
 */
export async function checkEmailRateLimit(input: {
  host: string;
  email: string | null;
  request: Request;
  ports: Pick<SignInRequestPorts, "rateLimitKey" | "allowEmailRequest">;
}): Promise<"allowed" | "limited" | "unavailable"> {
  let step = "rateLimitKey";
  try {
    const material = input.email === null ? `signin-no-email|${clientNetwork(input.request)}` : `signin-email|${input.email}`;
    const key = await input.ports.rateLimitKey({ host: input.host, material });
    step = "allowEmailRequest";
    return (await input.ports.allowEmailRequest(key)) ? "allowed" : "limited";
  } catch {
    logIdentityBackendFault(input.host, step);
    return "unavailable";
  }
}

/** Limiting material only — never fed into tenancy, membership or provider calls. */
export function limitMaterial(method: SignInLimitMethod, email: string | null, request: Request): string {
  if (method === "entra-start") {
    return `entra-start|${clientNetwork(request)}`;
  }
  // #547: the email key is scoped to the client IP, so one IP cannot spend another IP's share of it.
  return `${method}|${email ?? "invalid-address"}|${clientNetwork(request)}`;
}

/**
 * Cloudflare stamps `CF-Connecting-IP` on every proxied request (see `host.ts`). Absent only off
 * the edge (local tests, direct Worker preview); the sentinel keeps those requests in their own
 * bucket without collapsing onto the address-bearing `invalid-address` key.
 */
function connectingIp(request: Request): string {
  const ip = request.headers.get("cf-connecting-ip")?.trim();
  return ip !== undefined && ip.length > 0 ? ip : "missing-ip";
}

/**
 * The client as the limiters see it (#547): an IPv4 address as it is, an IPv6 address as its /64,
 * because one subscriber normally holds a whole /64 and could otherwise use a new address per request.
 * Text that is not an IPv6 address is returned unchanged.
 */
function clientNetwork(request: Request): string {
  const ip = connectingIp(request);
  if (!ip.includes(":") || !/^[0-9a-f:.]+$/i.test(ip)) return ip;
  let canonical: string;
  try {
    // The URL parser validates and compresses IPv6, and writes a mapped IPv4 tail as two hex groups.
    canonical = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  } catch {
    return ip;
  }
  const [head = "", tail] = canonical.split("::");
  const left = head === "" ? [] : head.split(":");
  const right = tail === undefined || tail === "" ? [] : tail.split(":");
  const groups = [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right];
  if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
    return groups.slice(6).flatMap((group) => [parseInt(group, 16) >> 8, parseInt(group, 16) & 255]).join(".");
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}
