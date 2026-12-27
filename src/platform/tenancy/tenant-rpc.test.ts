import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { createTenantContext, type TenantContext } from "@/contracts/tenant-context";

import { withTenantRpc, SAFE_TENANT_RPC_MESSAGE, type FetchImpl, type TenantRpcArgs, type TenantRpcConfig } from "./tenant-rpc";

/**
 * T-101c acceptance tests (FAQ-0011, plan §4.3:245-249, §11 F03, decided in #163).
 *
 * The rule under test: one tenant-scoped RPC is **one** PostgREST call that carries the
 * organisation from `TenantContext` and the **signed-in user's** access token, and the scope lives
 * only inside that call. A unit test can prove the shape of the request the helper builds; what it
 * cannot prove is what crosses a socket, so the same properties are re-run against a real listener
 * in `tenant-rpc.loopback.test.ts` (COORDINATION.md §6a).
 */

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const USER_1 = "00000000-0000-4000-8000-0000000000a1";
const USER_2 = "00000000-0000-4000-8000-0000000000b2";

function contextFor(organisationId: string, userId: string): TenantContext {
  return createTenantContext({
    organisationId,
    host: organisationId === ORG_A ? "company1.terraoi.test" : "company2.terraoi.test",
    userId,
    membershipId: "55555555-5555-4555-8555-555555555555",
    membershipStatus: "active",
    roles: ["member"],
    permittedServiceKeys: [],
    permittedProjectIds: [],
    policyRevision: 1,
    resolvedAt: "2026-11-11T00:00:00.000Z",
  });
}

const CTX_A = contextFor(ORG_A, USER_1);
const CTX_B = contextFor(ORG_B, USER_2);

/** JWT-shaped on purpose (the `browser-leak.test.ts` reason): "tok123" would pass while a real token leaked. */
function fakeJwt(what: string): string {
  const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
  return `${b64('{"alg":"ES256","typ":"JWT","role":"authenticated"}')}.${b64(
    `{"sub":"${what}","exp":1800003600}`,
  )}.${b64(`synthetic-signature-${what}`)}`;
}
const TOKEN_1 = fakeJwt(USER_1);
const TOKEN_2 = fakeJwt(USER_2);

const BASE = "http://127.0.0.1:1"; // never dialled: every test here drives `fetchImpl`
/**
 * Synthetic, and shaped so no pin in this repository mistakes it for anything else (#366 ruling):
 * not JWT-shaped, nothing privileged- or secret-key-shaped, and none of the words the loopback wire
 * pin bans. It stands for the project's publishable key, which a hosted gateway wants as `apikey`.
 */
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";

interface Sent {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
  hasSignal: boolean;
}

/** The transport, recorded: url, method, headers, body. A fake that answers whatever the test scripts. */
function transport(answer: (call: { index: number }) => Promise<Response> | Response) {
  const sent: Sent[] = [];
  const fetchImpl: FetchImpl = async (input, init) => {
    const headers = new Headers(init?.headers);
    sent.push({
      url: input,
      method: init?.method ?? "GET",
      headers: Object.fromEntries(headers.entries()),
      body: typeof init?.body === "string" ? init.body : "",
      hasSignal: init?.signal != null,
    });
    return answer({ index: sent.length - 1 });
  };
  return { sent, fetchImpl };
}

function configFor(fetchImpl: FetchImpl): TenantRpcConfig {
  return { postgrestBaseUrl: BASE, publishableKey: PUBLISHABLE_KEY, fetchImpl };
}

function jsonResponse(status: number, payload: unknown): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Planted database text. If any of it reaches a caller, the leak assertions below fail. */
const DB_MESSAGE = "not an active member of this organization; detail=dsn=postgres://inner:5432/prod";

describe("the call shape: one request, the org from TenantContext, the user's own token", () => {
  it("posts /rpc/<name> once with p_organisation_id from the context and the other args unchanged", async () => {
    const t = transport(() => jsonResponse(200, [{ hit: true }]));
    const outcome = await withTenantRpc(CTX_A, "search_corpus_v1", { p_query: "gpr survey", p_limit: 10 }, TOKEN_1, configFor(t.fetchImpl));

    expect(outcome).toEqual({ ok: true, data: [{ hit: true }] });
    expect(t.sent).toHaveLength(1);
    const call = t.sent[0] as Sent;
    expect(call.url).toBe(`${BASE}/rpc/search_corpus_v1`);
    expect(call.method).toBe("POST");
    expect(call.hasSignal).toBe(true); // bounded: a hung PostgREST must not pin a Worker request forever
    const body = JSON.parse(call.body) as Record<string, unknown>;
    expect(body).toEqual({ p_query: "gpr survey", p_limit: 10, p_organisation_id: ORG_A });
    expect(call.headers["authorization"]).toBe(`Bearer ${TOKEN_1}`);
  });

  it("leaves the caller's args object untouched and never re-points the context", async () => {
    const t = transport(() => jsonResponse(200, null));
    const args = { p_query: "keep me", nested: { a: 1 } };
    await withTenantRpc(CTX_A, "read_something_v1", args, TOKEN_1, configFor(t.fetchImpl));
    expect(args).toEqual({ p_query: "keep me", nested: { a: 1 } });
    const body = JSON.parse((t.sent[0] as Sent).body) as Record<string, unknown>;
    expect(body["nested"]).toEqual({ a: 1 });
    expect(body["p_organisation_id"]).toBe(ORG_A);
    expect(CTX_A.organisationId).toBe(ORG_A);
  });

  it("sends the user's token and the configured publishable key, and nothing else: no privileged header, no cookie", async () => {
    const t = transport(() => jsonResponse(200, null));
    await withTenantRpc(CTX_A, "read_something_v1", {}, TOKEN_1, configFor(t.fetchImpl));
    const call = t.sent[0] as Sent;
    // The machine check for the header set: `accept` and `content-type` describe the payload,
    // `authorization` is the user, and `apikey` is the configured publishable key the hosted gateway
    // admits on (#366 ruling, FAQ-0027). Anything further has to be an explicit decision here.
    expect(Object.keys(call.headers).sort()).toEqual(["accept", "apikey", "authorization", "content-type"]);
    expect(call.headers["authorization"]).toBe(`Bearer ${TOKEN_1}`);
    expect(call.headers["apikey"]).toBe(PUBLISHABLE_KEY);
    // Whatever key is configured, nothing privileged- or secret-key-shaped rides along.
    const wire = `${JSON.stringify(call.headers)}\n${call.body}`;
    expect(wire).not.toMatch(/service[_-]?role|sb_secret_/i);
  });

  it("an args object that carries p_organisation_id is a compile error, not a runtime override", async () => {
    // The packet's ruling (#163 ruling (b)): a caller cannot choose the tenant. `tsc` failing on the
    // line below is the evidence; an unused directive is itself a typecheck error, so this pin cannot
    // go stale silently.
    const t = transport(() => jsonResponse(200, null));
    // @ts-expect-error p_organisation_id is the helper's own key and is not an allowed argument
    const outcome = await withTenantRpc(CTX_A, "search_corpus_v1", { p_organisation_id: ORG_B, p_query: "x" }, TOKEN_1, configFor(t.fetchImpl));
    expect(outcome.ok).toBe(true);
    const body = JSON.parse((t.sent[0] as Sent).body) as Record<string, unknown>;
    expect(body["p_organisation_id"]).toBe(ORG_A);
    expect(body["p_query"]).toBe("x");
  });

  it("even a poisoned args object that got past the compiler cannot pick the tenant", async () => {
    const t = transport(() => jsonResponse(200, null));
    const forged = { p_query: "x", p_organisation_id: ORG_B } as unknown as TenantRpcArgs;
    await withTenantRpc(CTX_A, "search_corpus_v1", forged, TOKEN_1, configFor(t.fetchImpl));
    const body = JSON.parse((t.sent[0] as Sent).body) as Record<string, unknown>;
    expect(body["p_organisation_id"]).toBe(ORG_A);
    expect(JSON.stringify(body)).not.toContain(ORG_B);
  });

  it("a context whose organisation is not an id is not sent at all", async () => {
    const t = transport(() => jsonResponse(200, null));
    const broken = { ...CTX_A, organisationId: `${ORG_B} or anything else` };
    const outcome = await withTenantRpc(broken, "search_corpus_v1", { p_query: "x" }, TOKEN_1, configFor(t.fetchImpl));
    expect(outcome).toMatchObject({ ok: false, kind: "not_configured", reason: "context_invalid" });
    expect(t.sent).toHaveLength(0);
  });

  it("an RPC name that is not a bare identifier sends nothing at all", async () => {
    for (const name of ["search corpus", "../other", "rpc;x", "Search_Corpus", ""]) {
      const t = transport(() => jsonResponse(200, null));
      const outcome = await withTenantRpc(CTX_A, name, { p_query: "x" }, TOKEN_1, configFor(t.fetchImpl));
      expect(outcome, name).toMatchObject({ ok: false, kind: "not_configured", reason: "rpc_name_invalid" });
      expect(t.sent, name).toHaveLength(0);
    }
  });

  it("the scope helpers are not callable as an RPC of their own (FAQ-0011)", async () => {
    for (const name of ["set_tenant_scope", "clear_tenant_scope"]) {
      const t = transport(() => jsonResponse(200, null));
      const outcome = await withTenantRpc(CTX_A, name, { p_query: "x" }, TOKEN_1, configFor(t.fetchImpl));
      expect(outcome, name).toMatchObject({ ok: false, kind: "not_configured", reason: "scope_helper_forbidden" });
      expect(t.sent, name).toHaveLength(0);
    }
  });

  it("the PostgREST base is configuration: unbound means no request, with a named reason", async () => {
    const t = transport(() => jsonResponse(200, null));
    for (const base of [undefined, "", "   "]) {
      const outcome = await withTenantRpc(CTX_A, "read_something_v1", {}, TOKEN_1, {
        postgrestBaseUrl: base,
        publishableKey: PUBLISHABLE_KEY,
        fetchImpl: t.fetchImpl,
      });
      expect(outcome, String(base)).toMatchObject({ ok: false, kind: "not_configured", reason: "postgrest_base_unbound" });
    }
    expect(t.sent).toHaveLength(0);
  });

  it("the publishable key is configuration: unbound means no request, with its own reason", async () => {
    // #366 ruling: a deployment that never bound `SUPABASE_ANON_KEY` is refused here, before the
    // socket, rather than answered by the gateway with a 401 that reads as a generic outage.
    const t = transport(() => jsonResponse(200, null));
    for (const publishableKey of [undefined, "", "   ", "two words", "key\r\nx-injected: 1"]) {
      const outcome = await withTenantRpc(CTX_A, "read_something_v1", {}, TOKEN_1, {
        postgrestBaseUrl: BASE,
        publishableKey,
        fetchImpl: t.fetchImpl,
      });
      expect(outcome, String(publishableKey)).toEqual({ ok: false, kind: "not_configured", reason: "publishable_key_unbound" });
    }
    expect(t.sent).toHaveLength(0);
  });

  it("a privileged key is refused before the socket, with its own reason and no trace of the value", async () => {
    // #385 ruling (FAQ-0027): the shared check in `publishable-key.ts`. Synthetic, unsigned values.
    const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
    const unsignedJwt = (payload: string) => `${b64('{"alg":"HS256","typ":"JWT"}')}.${b64(payload)}.${b64("synthetic-sig")}`;
    const secretPrefixed = `${["sb", "secret", ""].join("_")}synthetic`; // built at runtime: no secret-shaped literal
    const t = transport(() => jsonResponse(200, null));
    for (const publishableKey of [
      secretPrefixed,
      ` ${secretPrefixed} `,
      unsignedJwt('{"role":"service_role"}'),
      unsignedJwt('{"role":"authenticated"}'),
      unsignedJwt('{"iss":"supabase"}'),
      unsignedJwt("not json"),
      "synthetic.publishable.key.with.dots",
    ]) {
      const outcome = await withTenantRpc(CTX_A, "read_something_v1", {}, TOKEN_1, {
        postgrestBaseUrl: BASE,
        publishableKey,
        fetchImpl: t.fetchImpl,
      });
      // `toEqual`, not `toMatchObject`: no extra field may carry the key.
      expect(outcome, publishableKey).toEqual({ ok: false, kind: "not_configured", reason: "publishable_key_forbidden" });
    }
    expect(t.sent).toHaveLength(0);
  });

  it("a legacy anon JWT is a publishable key, and goes out as apikey", async () => {
    const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
    const anonJwt = `${b64('{"alg":"HS256","typ":"JWT"}')}.${b64('{"iss":"supabase-demo","role":"anon"}')}.${b64("synthetic-sig")}`;
    const t = transport(() => jsonResponse(200, null));
    const outcome = await withTenantRpc(CTX_A, "read_something_v1", {}, TOKEN_1, {
      postgrestBaseUrl: BASE,
      publishableKey: anonJwt,
      fetchImpl: t.fetchImpl,
    });
    expect(outcome).toEqual({ ok: true, data: null });
    expect((t.sent[0] as Sent).headers["apikey"]).toBe(anonJwt);
  });

  it("no access token means no request: a scoped read is never attempted unauthenticated", async () => {
    const t = transport(() => jsonResponse(200, null));
    for (const token of [undefined, null, ""]) {
      const outcome = await withTenantRpc(CTX_A, "read_something_v1", {}, token, configFor(t.fetchImpl));
      expect(outcome, String(token)).toMatchObject({ ok: false, kind: "not_configured", reason: "access_token_unbound" });
    }
    expect(t.sent).toHaveLength(0);
  });

  it("a base that is not an http(s) origin is refused, and plaintext off loopback is refused", async () => {
    for (const base of ["not a url", "ftp://example.invalid", "http://db.internal:5432"]) {
      const t = transport(() => jsonResponse(200, null));
      const outcome = await withTenantRpc(CTX_A, "read_something_v1", {}, TOKEN_1, {
        postgrestBaseUrl: base,
        publishableKey: PUBLISHABLE_KEY,
        fetchImpl: t.fetchImpl,
      });
      expect(outcome, base).toMatchObject({ ok: false, kind: "not_configured", reason: "postgrest_base_invalid" });
      expect(t.sent, base).toHaveLength(0);
    }
    // Loopback http is the §6a harness shape, so it must stay usable.
    const t = transport(() => jsonResponse(200, null));
    await withTenantRpc(CTX_A, "read_something_v1", {}, TOKEN_1, {
      postgrestBaseUrl: "http://127.0.0.1:54321",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: t.fetchImpl,
    });
    expect(t.sent).toHaveLength(1);
  });

  it("a token that cannot be a header value is refused before the socket", async () => {
    const t = transport(() => jsonResponse(200, null));
    const outcome = await withTenantRpc(CTX_A, "read_something_v1", {}, `${TOKEN_1}\r\nx-injected: 1`, configFor(t.fetchImpl));
    expect(outcome).toMatchObject({ ok: false, kind: "not_configured", reason: "access_token_invalid" });
    expect(t.sent).toHaveLength(0);
  });
});

describe("failures: tenancy is a refusal, everything else is backend_failure, and nothing leaks", () => {
  it("SQLSTATE 28000 becomes a typed tenancy refusal, never an empty result", async () => {
    const t = transport(() => jsonResponse(401, { code: "28000", message: DB_MESSAGE, details: DB_MESSAGE, hint: DB_MESSAGE }));
    const outcome = await withTenantRpc(CTX_A, "search_corpus_v1", { p_query: "x" }, TOKEN_1, configFor(t.fetchImpl));
    expect(outcome).toEqual({ ok: false, kind: "tenancy", sqlstate: "28000" });
    const rendered = JSON.stringify(outcome);
    expect(rendered).not.toContain("dsn");
    expect(rendered).not.toContain("not an active member");
    expect(SAFE_TENANT_RPC_MESSAGE.tenancy).not.toMatch(/postgres|sqlstate|28000|organization/i);
  });

  it("SQLSTATE 42501 becomes the same tenancy refusal, and no text from the body travels out", async () => {
    const t = transport(() => jsonResponse(403, { code: "42501", message: `grant denied: ${DB_MESSAGE}` }));
    const outcome = await withTenantRpc(CTX_A, "search_corpus_v1", { p_query: "x" }, TOKEN_1, configFor(t.fetchImpl));
    expect(outcome).toEqual({ ok: false, kind: "tenancy", sqlstate: "42501" });
    expect(JSON.stringify(outcome)).not.toContain("grant denied");
  });

  it("a tenancy refusal is never an empty page of results", async () => {
    for (const status of [401, 403]) {
      const t = transport(() => jsonResponse(status, { code: status === 401 ? "28000" : "42501", message: DB_MESSAGE }));
      const outcome = await withTenantRpc(CTX_A, "list_sources_v1", {}, TOKEN_1, configFor(t.fetchImpl));
      if (outcome.ok) throw new Error(`a tenancy refusal arrived as data: ${JSON.stringify(outcome)}`);
      expect(outcome.kind).toBe("tenancy");
      expect("data" in outcome).toBe(false);
    }
  });

  it("any other error code is backend_failure, so the tenancy map stays narrow", async () => {
    const t = transport(() => jsonResponse(400, { code: "P0001", message: "raise_exception: the query argument is required" }));
    const outcome = await withTenantRpc(CTX_A, "search_corpus_v1", {}, TOKEN_1, configFor(t.fetchImpl));
    expect(outcome).toMatchObject({ ok: false, kind: "backend_failure" });
    expect(JSON.stringify(outcome)).not.toContain("query argument is required");
  });

  // PostgREST answers P0002 ("no such row", raised by an RPC) with HTTP 500, so without its code a
  // caller cannot tell a missing target from an outage.
  it("P0002 travels as the sqlstate of a backend_failure, and only the code does", async () => {
    const t = transport(() => jsonResponse(500, { code: "P0002", message: DB_MESSAGE, details: DB_MESSAGE, hint: DB_MESSAGE }));
    const outcome = await withTenantRpc(CTX_A, "review_something_v1", {}, TOKEN_1, configFor(t.fetchImpl));
    expect(outcome).toEqual({ ok: false, kind: "backend_failure", reason: "server_error", sqlstate: "P0002" });
  });

  it("no other lettered code travels", async () => {
    for (const code of ["P0001", "P0003", "P0004", "p0002", "P00020", "XX000", "PGRST301"]) {
      const t = transport(() => jsonResponse(500, { code, message: DB_MESSAGE }));
      const outcome = await withTenantRpc(CTX_A, "review_something_v1", {}, TOKEN_1, configFor(t.fetchImpl));
      expect(outcome).toEqual({ ok: false, kind: "backend_failure", reason: "server_error" });
    }
  });

  // A deadlock victim: Postgres rolled the whole call back, so its caller may run it again (#688).
  it("40P01 travels as the sqlstate of a backend_failure, and only the code does", async () => {
    const t = transport(() => jsonResponse(500, { code: "40P01", message: DB_MESSAGE, details: DB_MESSAGE, hint: DB_MESSAGE }));
    const outcome = await withTenantRpc(CTX_A, "revoke_something_v1", {}, TOKEN_1, configFor(t.fetchImpl));
    expect(outcome).toEqual({ ok: false, kind: "backend_failure", reason: "server_error", sqlstate: "40P01" });
    expect(t.sent).toHaveLength(1);
  });

  // An RPC that raises one SQLSTATE for several refusals names this one in DETAIL (#886, ADR-0020).
  it("a listed refusal token travels as the detail of a backend_failure, and only the token does", async () => {
    for (const detail of ["retry_id_reused", "identical_note", "stale_draft", "newer_version", "stale_case"]) {
      const t = transport(() => jsonResponse(400, { code: "22023", message: DB_MESSAGE, details: detail, hint: DB_MESSAGE }));
      const outcome = await withTenantRpc(CTX_A, "submit_something_v1", {}, TOKEN_1, configFor(t.fetchImpl));
      expect(outcome).toEqual({ ok: false, kind: "backend_failure", reason: "rejected", sqlstate: "22023", detail });
    }
  });

  it("no other DETAIL travels", async () => {
    for (const details of [DB_MESSAGE, "Retry_Id_Reused", "retry_id_reused ", `retry_id_reused ${DB_MESSAGE}`, "some_other_token", ["retry_id_reused"], null]) {
      const t = transport(() => jsonResponse(400, { code: "22023", message: DB_MESSAGE, details }));
      const outcome = await withTenantRpc(CTX_A, "submit_something_v1", {}, TOKEN_1, configFor(t.fetchImpl));
      expect(outcome).toEqual({ ok: false, kind: "backend_failure", reason: "rejected", sqlstate: "22023" });
    }
  });

  it("a 500 becomes backend_failure with the response text held back", async () => {
    const t = transport(() => new Response(`Internal Server Error: ${DB_MESSAGE}`, { status: 500 }));
    const outcome = await withTenantRpc(CTX_A, "search_corpus_v1", { p_query: "x" }, TOKEN_1, configFor(t.fetchImpl));
    expect(outcome).toMatchObject({ ok: false, kind: "backend_failure", reason: "server_error" });
    expect(JSON.stringify(outcome)).not.toContain("Internal Server Error");
    expect(JSON.stringify(outcome)).not.toContain("postgres://");
  });

  it("a connection failure becomes backend_failure with nothing from the transport", async () => {
    const t = transport(() => {
      throw new TypeError("fetch failed: connect ECONNREFUSED 10.0.0.7:5432 postgres://inner:5432/prod");
    });
    const outcome = await withTenantRpc(CTX_A, "search_corpus_v1", { p_query: "x" }, TOKEN_1, configFor(t.fetchImpl));
    expect(outcome).toMatchObject({ ok: false, kind: "backend_failure", reason: "transport" });
    expect(JSON.stringify(outcome)).not.toMatch(/ECONNREFUSED|postgres:\/\//);
  });

  it("a timeout is a bounded backend_failure, not a hung call", async () => {
    const fetchImpl: FetchImpl = (_input, init) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted", "TimeoutError"));
        });
      });
    const outcome = await withTenantRpc(CTX_A, "search_corpus_v1", { p_query: "x" }, TOKEN_1, {
      postgrestBaseUrl: BASE,
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl,
      timeoutMs: 25,
    });
    expect(outcome).toMatchObject({ ok: false, kind: "backend_failure", reason: "timeout" });
  });

  it("a 2xx body that is not JSON is a failure, never an empty success", async () => {
    const t = transport(() => new Response("<html>upstream said no</html>", { status: 200 }));
    const outcome = await withTenantRpc(CTX_A, "search_corpus_v1", { p_query: "x" }, TOKEN_1, configFor(t.fetchImpl));
    expect(outcome).toMatchObject({ ok: false, kind: "backend_failure", reason: "invalid_response" });
    expect(JSON.stringify(outcome)).not.toContain("upstream said no");
  });

  it("a void RPC (204, no body) is a success carrying null, so the caller still knows the call ran", async () => {
    const t = transport(() => new Response(null, { status: 204 }));
    const outcome = await withTenantRpc(CTX_A, "clear_something_v1", {}, TOKEN_1, configFor(t.fetchImpl));
    expect(outcome).toEqual({ ok: true, data: null });
  });
});

describe("concurrency (F03): two contexts through the same helper stay independent", () => {
  it("interleaved calls each carry their own organisation and their own token, and one request apiece", async () => {
    // Released in reverse order: the second call answers first, so a helper that shared a slot
    // between calls would mix the two here rather than by luck.
    const gates: Array<() => void> = [];
    const t = transport(({ index }) => {
      return new Promise<Response>((resolve) => {
        gates.push(() => resolve(jsonResponse(200, { org: index === 0 ? ORG_A : ORG_B })));
      });
    });

    const first = withTenantRpc(CTX_A, "search_corpus_v1", { p_query: "one" }, TOKEN_1, configFor(t.fetchImpl));
    const second = withTenantRpc(CTX_B, "search_corpus_v1", { p_query: "two" }, TOKEN_2, configFor(t.fetchImpl));

    expect(t.sent).toHaveLength(2);
    const bodies = t.sent.map((call) => JSON.parse(call.body) as Record<string, unknown>);
    expect(bodies[0]?.["p_organisation_id"]).toBe(ORG_A);
    expect(bodies[1]?.["p_organisation_id"]).toBe(ORG_B);
    expect(t.sent[0]?.headers["authorization"]).toBe(`Bearer ${TOKEN_1}`);
    expect(t.sent[1]?.headers["authorization"]).toBe(`Bearer ${TOKEN_2}`);

    gates.forEach((open) => open());
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual({ ok: true, data: { org: ORG_A } });
    expect(b).toEqual({ ok: true, data: { org: ORG_B } });

    // One call is one transaction (FAQ-0011): two reads are two RPC requests, never three, and
    // `set_tenant_scope` is never dialled as a request of its own.
    expect(t.sent.map((call) => call.url)).toEqual([`${BASE}/rpc/search_corpus_v1`, `${BASE}/rpc/search_corpus_v1`]);
    expect(JSON.stringify(t.sent)).not.toContain("set_tenant_scope");
  });
});

describe("the module keeps the rules it claims (the `provider-boundary.test.ts` idiom)", () => {
  const source = readFileSync(fileURLToPath(new URL("./tenant-rpc.ts", import.meta.url)), "utf8");

  it("sets no session variable, forges no claims, and keeps no module-level mutable", () => {
    expect(source).not.toMatch(/set_config|request\.jwt/i);
    expect(source).not.toMatch(/^(?:let|var)\s/m); // no per-process scope: a module-level mutable is a review finding
  });

  it("names the scope helpers exactly once, in the list that refuses them, and dials one path only", () => {
    // The behavioural pin is the test above (a caller cannot name them; one call is one request).
    // This one pins the shape: the two names appear in the refusal list and nowhere else, and the
    // request path is built from `/rpc/` plus the caller's named RPC — so no second, scope-shaped
    // request can be assembled in this file.
    const mentions = source.match(/(?:set|clear)_tenant_scope/g) ?? [];
    expect(mentions).toEqual(["set_tenant_scope", "clear_tenant_scope"]);
    const namingLines = source.split("\n").filter((line) => /_tenant_scope/.test(line));
    expect(namingLines).toHaveLength(1);
    expect(namingLines[0]).toMatch(/FORBIDDEN_RPC/);
    expect(source.match(/\/rpc\//g)).toHaveLength(1);
    expect(source).toContain("/rpc/${name}");
  });

  it("reads no credential of its own and carries no default host", () => {
    expect(source).not.toMatch(/process\.env/);
    // `apikey` is the header name the #366 ruling adds, so it is no longer banned here; the key's
    // value only ever arrives as configuration. A privileged or secret key, or a binding read by
    // name, stays a finding.
    expect(source).not.toMatch(/service[_-]?role|sb_secret_|anon[_-]?key/i);
    expect(source).not.toMatch(/terraoi\.app/); // the PostgREST base is configuration, never a built-in default
  });
});
