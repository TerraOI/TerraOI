import type { TenantContext } from "@/contracts/tenant-context";

import { isPrivilegedKey } from "./publishable-key";

/**
 * `withTenantRpc` — the one way this repository calls a tenant-scoped RPC (T-101c; FAQ-0011; plan
 * §4.3:245-249; §11 F03; #163 ruling).
 *
 * **One call, one transaction.** A tenant-scoped RPC takes `p_organisation_id` and establishes its
 * own transaction-local scope as its first statement, so this helper's whole job is to put the
 * organisation from `TenantContext` — and nothing else — into that argument, and to dial PostgREST
 * **as the signed-in user**. `auth.uid()`, the membership check inside the scope helper and RLS then
 * behave exactly as the merged SQL assumes (ADR-0003 §7).
 *
 * Four things this module never does:
 *
 * 1. **Take the tenant from anywhere but the context.** `p_organisation_id` is not a legal argument:
 *    `TenantRpcArgs` makes it a compile error, and the body is assembled with the context's value
 *    *last*, so even an object that reached the call through a cast cannot pick the tenant. A
 *    context whose organisation is not an id is refused rather than forwarded. The argument only
 *    *selects* a tenant; the merged membership check decides (#163).
 * 2. **Carry a scope between calls.** No scope helper is ever dialled as a request of its own, no
 *    session variable is set from here, and there is no module-level mutable: two interleaved
 *    contexts are two independent requests (F03). That is the reason FAQ-0011 exists — one PostgREST
 *    request is one transaction, and a previous call's setting does not reach the next one.
 * 3. **Hold a credential of its own.** The bearer on the request is the caller's user access token,
 *    passed in per call and read at call time. Beside it goes the project's **publishable** key as
 *    `apikey`, which a hosted gateway requires on every Data API request (#366 ruling, FAQ-0027;
 *    first ruled in #167 N1). That key is configuration the caller hands in, not a credential this
 *    module reads: it grants nothing on its own, the user's bearer still decides who is asking, and a
 *    secret or privileged key is never a legal value. Nothing here has a default host or a default
 *    key: the PostgREST base and the key are configuration, and an unbound one means no request
 *    leaves the process. The key never appears in a log line, an error or an outcome. A privileged
 *    key is refused before any request by the shared check in `publishable-key.ts` (#385 ruling).
 * 4. **Repeat what the database said.** A PostgREST error body can name a role, a schema, a pooler
 *    host or a row. Its `code` classifies, and so does a DETAIL that is exactly one of the tokens in
 *    `REFUSAL_DETAILS`; the rest stops here, so it cannot reach a run record, a log line or an
 *    employee-visible message.
 *
 * Failure vocabulary (the caller decides what an employee sees, from `SAFE_TENANT_RPC_MESSAGE` or
 * its own copy of it):
 *
 * - `tenancy` — SQLSTATE `28000` or `42501`: the scope helper refused this user, or the grant is
 *   missing. Never an empty result and never `no_accessible_evidence`: "no rows" and "not allowed"
 *   are different answers, and collapsing them is how a tenancy bug reads as a quiet empty page.
 * - `backend_failure` — transport, timeout, 5xx, a rejected request, or a body that is not JSON. An
 *   expired session arrives here too (`PGRST301` is not a SQLSTATE); refreshing it is T-102's job,
 *   not this helper's.
 * - `not_configured` — this deployment or caller is wired wrong, and **nothing was dialled**. Kept
 *   apart from `backend_failure` for the reason `site/handle-pilot-inquiry.ts` gives: an operator has
 *   to be able to tell a missing binding from a down backend.
 *
 * `data` is `unknown` on purpose: this helper is a transport, not a schema. Each caller validates
 * what its RPC returns with Zod at its own boundary (AGENTS.md §2).
 */

export type FetchImpl = (input: string, init?: RequestInit) => Promise<Response>;

/** The tenant argument, named once so an RPC packet can cite the same string (FAQ-0011 rule 1). */
export const TENANT_ARGUMENT = "p_organisation_id";

/**
 * What a caller may pass. The tenant key is the helper's own, so it is not assignable here
 * (`string` is not `never`): choosing the tenant is a **compile error**, and the acceptance test
 * pins that with `// @ts-expect-error` — an unused directive is itself a typecheck failure, so the
 * pin cannot rot.
 */
export type TenantRpcArgs = Record<string, unknown> & { p_organisation_id?: never };

export interface TenantRpcConfig {
  /**
   * Where PostgREST lives, from deployment configuration — **no default host** (a built-in one would
   * be a host literal doing authorization-adjacent work). An unbound or malformed base is a named
   * refusal with no request. Plain http is accepted only for loopback, which is what the COORDINATION
   * §6a harness dials; anywhere else is https.
   */
  postgrestBaseUrl: string | undefined;
  /**
   * The project's **publishable** key, sent as `apikey` beside the user's bearer (#366 ruling,
   * FAQ-0027). Required in the type so the compiler names every place a config is built. A builder
   * forwards its binding without transforming it; this helper strips surrounding whitespace, then
   * refuses an empty or non-printable value as `publishable_key_unbound` and a privileged one as
   * `publishable_key_forbidden` (#385 ruling), with no request either way.
   */
  publishableKey: string | undefined;
  /** Injectable for unit tests. The loopback harness leaves it out and uses the real `fetch`. */
  fetchImpl?: FetchImpl;
  /** Bounds connect + send + read. A Worker request must not hang on a quiet database. */
  timeoutMs?: number;
}

/** The SQLSTATEs that mean "the scope refused this user" (FAQ-0011, `20261105060000_tenancy_core.sql`). */
const TENANCY_SQLSTATES = ["28000", "42501"] as const;
export type TenancySqlState = (typeof TENANCY_SQLSTATES)[number];

/**
 * The DETAIL tokens let through, for an RPC that raises one SQLSTATE for several refusals. A closed
 * list compared whole: any other DETAIL is database text and is dropped.
 */
const REFUSAL_DETAILS = ["retry_id_reused", "identical_note", "stale_draft", "newer_version", "stale_case"] as const;
export type RefusalDetail = (typeof REFUSAL_DETAILS)[number];

export type BackendFailureReason = "transport" | "timeout" | "server_error" | "rejected" | "invalid_response";

export type NotConfiguredReason =
  | "postgrest_base_unbound"
  | "postgrest_base_invalid"
  | "publishable_key_unbound"
  | "publishable_key_forbidden"
  | "access_token_unbound"
  | "access_token_invalid"
  | "context_invalid"
  | "rpc_name_invalid"
  | "scope_helper_forbidden";

export type TenantRpcFailure =
  | { ok: false; kind: "tenancy"; sqlstate: TenancySqlState }
  | {
      ok: false;
      kind: "backend_failure";
      reason: BackendFailureReason;
      /**
       * Present when PostgREST returned a five-digit SQLSTATE that is not a tenancy refusal,
       * `P0002` (an RPC's "no such row") or `40P01` (rolled back to end a deadlock).
       */
      sqlstate?: string;
      /** Present only when PostgREST's `details` is exactly one of the listed tokens. */
      detail?: RefusalDetail;
    }
  | { ok: false; kind: "not_configured"; reason: NotConfiguredReason };

export type TenantRpcOutcome = { ok: true; data: unknown } | TenantRpcFailure;

/**
 * Employee-visible text, in the shape of `SAFE_FAILURE_MESSAGE` in `resolve-tenant-context.ts`. It
 * names no tenant, no table, no SQLSTATE and no provider, and a missing binding is deliberately the
 * same sentence as an outage.
 */
export const SAFE_TENANT_RPC_MESSAGE: Record<TenantRpcFailure["kind"], string> = {
  tenancy: "You do not have access to this workspace.",
  backend_failure: "The service is temporarily unavailable. Please try again.",
  not_configured: "The service is temporarily unavailable. Please try again.",
};

/** A Postgres identifier, and nothing else: this value is dialled into the request path. */
const RPC_NAME = /^[a-z][a-z0-9_]{0,62}$/;
/**
 * The scope helpers themselves (FAQ-0011): they run **inside** a scoped RPC, as its first statement,
 * in the same transaction as its work. Dialling one as a request of its own would open a second
 * transaction whose setting the work never sees, which is precisely the bug FAQ-0011 and #163 exist
 * to prevent — so a caller cannot ask for them here, and one call stays one RPC call.
 */
const FORBIDDEN_RPC: readonly string[] = ["set_tenant_scope", "clear_tenant_scope"];
const ORGANISATION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * A bearer (or the gateway key) that can be a header value at all: printable, no space, no CR/LF
 * injection surface.
 */
const BEARER_TOKEN = /^[!-~]+$/;
// Closed vocabulary, not state: no module-level mutable holds anything per call, per connection or
// per process (F03 — that is the leak FAQ-0011 closes).
const LOOPBACK_HOSTS: readonly string[] = ["127.0.0.1", "localhost", "::1", "[::1]"];
const DEFAULT_TIMEOUT_MS = 10_000;

function tenancySqlState(code: unknown): TenancySqlState | undefined {
  if (typeof code !== "string") return undefined;
  for (const state of TENANCY_SQLSTATES) if (code === state) return state;
  return undefined;
}

function resolveBase(raw: string | undefined): { ok: true; base: string } | { ok: false; reason: NotConfiguredReason } {
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed.length === 0) return { ok: false, reason: "postgrest_base_unbound" };
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return { ok: false, reason: "postgrest_base_invalid" };
  }
  if (url.protocol === "https:") return { ok: true, base: trimmed };
  if (url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname)) return { ok: true, base: trimmed };
  return { ok: false, reason: "postgrest_base_invalid" };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** A thrown transport error is a fact about the connection, never text to hand on. */
function thrownReason(error: unknown): BackendFailureReason {
  const name = error instanceof Error ? error.name : "";
  return name === "TimeoutError" || name === "AbortError" ? "timeout" : "transport";
}

/**
 * One tenant-scoped RPC: a single POST to the named function's rpc path, carrying the caller's
 * arguments plus `p_organisation_id` from the context, authenticated as the signed-in user.
 */
export async function withTenantRpc(
  ctx: TenantContext,
  name: string,
  args: TenantRpcArgs,
  token: string | null | undefined,
  config: TenantRpcConfig,
): Promise<TenantRpcOutcome> {
  // The context is the only source of the tenant, and an unparsed context is a wiring bug: refuse
  // rather than dial an id the database would only refuse later.
  const organisationId = ctx?.organisationId;
  if (typeof organisationId !== "string" || !ORGANISATION_ID.test(organisationId)) {
    return { ok: false, kind: "not_configured", reason: "context_invalid" };
  }
  if (typeof name !== "string" || !RPC_NAME.test(name)) {
    return { ok: false, kind: "not_configured", reason: "rpc_name_invalid" };
  }
  if (FORBIDDEN_RPC.includes(name)) {
    return { ok: false, kind: "not_configured", reason: "scope_helper_forbidden" };
  }
  const base = resolveBase(config.postgrestBaseUrl);
  if (!base.ok) return { ok: false, kind: "not_configured", reason: base.reason };
  // The gateway key is checked like the base: a deployment that never bound it is a wiring bug, so
  // nothing is dialled. A value that could not be a header value is no key at all, and is refused
  // the same way rather than left for `fetch` to throw as a transport error.
  const publishableKey = typeof config.publishableKey === "string" ? config.publishableKey.trim() : "";
  if (publishableKey.length === 0 || !BEARER_TOKEN.test(publishableKey)) {
    return { ok: false, kind: "not_configured", reason: "publishable_key_unbound" };
  }
  // A privileged key is never sent, whatever binding it arrived in (#385 ruling, FAQ-0027). The
  // outcome names the reason only, never the value.
  if (isPrivilegedKey(publishableKey)) {
    return { ok: false, kind: "not_configured", reason: "publishable_key_forbidden" };
  }
  if (token === undefined || token === null || token.trim().length === 0) {
    return { ok: false, kind: "not_configured", reason: "access_token_unbound" };
  }
  if (!BEARER_TOKEN.test(token)) {
    return { ok: false, kind: "not_configured", reason: "access_token_invalid" };
  }

  // The caller's arguments first, the context's organisation last: the tenant key cannot be shadowed
  // by anything the caller built, even through a cast.
  const body = JSON.stringify({ ...args, [TENANT_ARGUMENT]: organisationId });
  const url = `${base.base.replace(/\/+$/, "")}/rpc/${name}`;
  const timeoutMs = typeof config.timeoutMs === "number" && config.timeoutMs > 0 ? config.timeoutMs : DEFAULT_TIMEOUT_MS;
  const fetchImpl = config.fetchImpl ?? globalThis.fetch;

  let response: Response;
  let text: string;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        // The project's publishable key: the gateway's admission ticket, not an identity (FAQ-0027).
        apikey: publishableKey,
        // The user's own credential, read when the call is made — the same reason the gateway reads
        // its secret bindings per call (ADR-0003 §7).
        authorization: `Bearer ${token}`,
      },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await response.text();
  } catch (error) {
    return { ok: false, kind: "backend_failure", reason: thrownReason(error) };
  }

  if (!response.ok) {
    // Only a failed answer is read as a diagnosis, and only for its SQLSTATE and a listed DETAIL: an
    // RPC row that happens to carry a `code` column equal to a SQLSTATE must not be mistaken for a
    // refusal.
    const failure = asRecord(parseJson(text));
    const code = failure?.["code"];
    const refused = tenancySqlState(code);
    if (refused !== undefined) {
      // The SQLSTATE is the fact, and it outranks the status: a scope refusal must never be read as
      // "no rows", whatever number PostgREST chose to answer it with.
      return { ok: false, kind: "tenancy", sqlstate: refused };
    }
    // Non-tenancy SQLSTATEs (e.g. 23514 last-admin, 23503/23505 constraints) stay backend_failure
    // so callers that care — T-202 admin — can map them without this helper inventing employee copy.
    // Two lettered codes are let through. PostgREST answers both with HTTP 500, so without P0002 a
    // missing target reads as an outage, and without 40P01 a caller cannot tell that a deadlock rolled
    // its call back (#688).
    const sqlstate =
      typeof code === "string" && (/^\d{5}$/.test(code) || code === "P0002" || code === "40P01") ? code : undefined;
    const detail = REFUSAL_DETAILS.find((token) => token === failure?.["details"]);
    return {
      ok: false,
      kind: "backend_failure",
      reason: response.status >= 500 ? "server_error" : "rejected",
      ...(sqlstate === undefined ? {} : { sqlstate }),
      ...(detail === undefined ? {} : { detail }),
    };
  }
  if (text.trim().length === 0) return { ok: true, data: null };
  const data = parseJson(text);
  if (data === undefined) return { ok: false, kind: "backend_failure", reason: "invalid_response" };
  return { ok: true, data };
}
