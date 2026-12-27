import { describe, expect, it } from "vitest";

import { createTenantContext, type TenantContext } from "@/contracts/tenant-context";
import { emailBrandFields, type StoredReplyTo } from "@/platform/notifications/email-branding";
import type { FetchImpl, TenantRpcConfig } from "@/platform/tenancy/tenant-rpc";

import { readStoredReplyTo, TENANT_BRAND_READ_RPC, type StoredReplyToOutcome } from "./stored-reply-to";
import { parseTenantBrand } from "./tenant-brand";

/**
 * T-204, #771 N2: the reply-to an email carries is read from the tenant's stored brand row, for the
 * organisation in `TenantContext` and no other, and is stamped with the context's host. These tests
 * use an injected `fetch`; `stored-reply-to.loopback.test.ts` asserts the same over a real socket.
 */

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const HOST_A = "company1.terraoi.app";
const HOST_B = "company2.terraoi.app";
const TOKEN = "synthetic.user.token";
const REPLY_TO = "workspace-help@company1.example";

function contextFor(organisationId: string, host: string): TenantContext {
  return createTenantContext({
    organisationId,
    host,
    userId: "00000000-0000-4000-8000-0000000000a1",
    membershipId: "55555555-5555-4555-8555-555555555555",
    membershipStatus: "active",
    roles: ["member"],
    permittedServiceKeys: [],
    permittedProjectIds: [],
    policyRevision: 1,
    resolvedAt: "2026-11-11T00:00:00.000Z",
  });
}

const CTX_A = contextFor(ORG_A, HOST_A);

interface Call {
  url: string;
  body: unknown;
}

/** A PostgREST-shaped fake: records each request and answers with the given status and payload. */
function backend(status: number, payload: unknown): { calls: Call[]; config: TenantRpcConfig } {
  const calls: Call[] = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    calls.push({ url, body: JSON.parse(String(init?.body)) as unknown });
    return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
  };
  return {
    calls,
    config: { postgrestBaseUrl: "https://db.example.test/rest/v1", publishableKey: "synthetic-publishable-key", fetchImpl },
  };
}

/** One row as `get_tenant_brand_v1` returns it; only two of its columns matter to this reader. */
function row(emailReplyTo: unknown, organisationId: string = ORG_A): Record<string, unknown> {
  return {
    organisation_id: organisationId,
    mode: "customer",
    display_name: "Company1",
    legal_name: "Company1 Legal Pty Ltd",
    email_sender_name: "Company1 Workspace",
    email_reply_to: emailReplyTo,
    config_version: 3,
  };
}

async function read(payload: unknown, status = 200, ctx: TenantContext = CTX_A): Promise<{ outcome: StoredReplyToOutcome; calls: Call[] }> {
  const fake = backend(status, payload);
  return { outcome: await readStoredReplyTo(ctx, TOKEN, fake.config), calls: fake.calls };
}

describe("the reply-to is read from the tenant's stored brand row", () => {
  it("one call to the brand read RPC, carrying the context's organisation and nothing else", async () => {
    const { outcome, calls } = await read([row(REPLY_TO)]);
    expect(TENANT_BRAND_READ_RPC).toBe("get_tenant_brand_v1");
    expect(calls).toEqual([{ url: "https://db.example.test/rest/v1/rpc/get_tenant_brand_v1", body: { p_organisation_id: ORG_A } }]);
    expect(outcome).toEqual({ ok: true, replyTo: { host: HOST_A, address: REPLY_TO } });
  });

  it("the organisation follows the context, and the caller has no argument to choose another", async () => {
    const other = await read([row("ops@company2.example", ORG_B)], 200, contextFor(ORG_B, HOST_B));
    expect(other.calls[0]?.body).toEqual({ p_organisation_id: ORG_B });
    expect(other.outcome).toEqual({ ok: true, replyTo: { host: HOST_B, address: "ops@company2.example" } });

    const fake = backend(200, [row(REPLY_TO)]);
    // @ts-expect-error there is no fourth parameter: an organisation, a host or an address cannot be passed in.
    await readStoredReplyTo(CTX_A, TOKEN, fake.config, { p_organisation_id: ORG_B, host: HOST_B });
    expect(fake.calls[0]?.body).toEqual({ p_organisation_id: ORG_A });
  });

  it.each([
    ["the column's empty string", [row("")]],
    ["a null column", [row(null)]],
    ["no brand row at all", []],
  ])("%s means no reply-to is stored", async (_name, payload) => {
    expect((await read(payload)).outcome).toEqual({ ok: true, replyTo: { host: HOST_A, address: null } });
  });

  it("reads an address of 254 characters, the most the column holds (#685, pgTAP 026 57)", async () => {
    const address = `${"a".repeat(237)}@company1.example`;
    expect(address).toHaveLength(254);
    expect((await read([row(address)])).outcome).toEqual({ ok: true, replyTo: { host: HOST_A, address } });
  });

  it("only the address leaves the row: no other stored column is in the result", async () => {
    const { outcome } = await read([row(REPLY_TO)]);
    expect(JSON.stringify(outcome)).toBe(JSON.stringify({ ok: true, replyTo: { host: HOST_A, address: REPLY_TO } }));
  });

  it.each([
    ["a row for another organisation", [row("evil@company2.example", ORG_B)]],
    ["a row with no organisation", [{ email_reply_to: "evil@company1.example" }]],
    ["two rows", [row(REPLY_TO), row("evil@company1.example")]],
    ["an object instead of rows", row("evil@company1.example")],
    ["a number in the column", [row(7)]],
    ["a missing column", [{ organisation_id: ORG_A }]],
    ["a value the brand contract refuses", [row("evil")]],
    ["a value with a line break", [row("ops@company1.example\r\nBcc: evil@other.example")]],
    ["an over-long value", [row(`evil${"x".repeat(250)}@company1.example`)]],
  ])("%s is an invalid row, not a reply-to and not 'none stored'", async (_name, payload) => {
    const { outcome } = await read(payload);
    expect(outcome).toEqual({ ok: false, reason: "invalid_row" });
    expect(JSON.stringify(outcome)).not.toMatch(/evil/);
  });

  it.each([
    ["an empty body", ""],
    ["a blank body", " \n"],
    ["a null body", "null"],
  ])("a successful response with %s is an invalid row, not 'none stored'", async (_name, body) => {
    const { config } = backend(200, null);
    const outcome = await readStoredReplyTo(CTX_A, TOKEN, { ...config, fetchImpl: async () => new Response(body, { status: 200 }) });
    expect(outcome).toEqual({ ok: false, reason: "invalid_row" });
  });

  it.each([
    ["a tenancy refusal", 403, { code: "42501", message: "not a member of 11111111 (pooler db-host)" }, "tenancy"],
    ["a backend failure", 500, { code: "XX000", message: "pooler db-host down" }, "backend_failure"],
  ] as const)("%s is reported by kind only, without the database's words", async (_name, status, payload, reason) => {
    const { outcome } = await read(payload, status);
    expect(outcome).toEqual({ ok: false, reason });
  });

  it("an unconfigured deployment or a missing session dials nothing", async () => {
    const fake = backend(200, [row(REPLY_TO)]);
    expect(await readStoredReplyTo(CTX_A, null, fake.config)).toEqual({ ok: false, reason: "not_configured" });
    expect(await readStoredReplyTo(CTX_A, TOKEN, { ...fake.config, postgrestBaseUrl: undefined })).toEqual({
      ok: false,
      reason: "not_configured",
    });
    const noHost = { ...CTX_A, host: "" } as TenantContext;
    expect(await readStoredReplyTo(noHost, TOKEN, fake.config)).toEqual({ ok: false, reason: "not_configured" });
    expect(fake.calls).toEqual([]);
  });
});

describe("what the reader returns is what the email builder takes", () => {
  function tenantBrand(host: string) {
    const parsed = parseTenantBrand(host, {
      mode: "customer",
      displayName: "Company1",
      descriptor: "Operational Intelligence",
      tagline: "Company1 operations.",
      primary: "#183B66",
      onPrimary: "#FFFFFF",
      accent: "#637D99",
      showPoweredBy: false,
      supportLabel: "Contact your workspace administrator",
      reportOwner: "Company1",
      emailSenderName: "Company1 Workspace",
      documentPrefix: "C1OPS",
    });
    if (!parsed.ok) throw new Error(`fixture brand refused: ${parsed.reasons.join(", ")}`);
    return parsed.brand;
  }

  it("the stored address becomes the email's reply-to on the context's host", async () => {
    const { outcome } = await read([row(REPLY_TO)]);
    if (!outcome.ok) throw new Error("expected a stored reply-to");
    // Assignable without a cast: the reader's shape is the builder's `StoredReplyTo`.
    const stored: StoredReplyTo = outcome.replyTo;
    const fields = emailBrandFields(tenantBrand(HOST_A), "invite", HOST_A, stored);
    expect(fields.fallback).toBe(false);
    expect(fields.replyTo).toBe(REPLY_TO);
  });

  it("a reply-to read for one tenant's context cannot brand another host's email", async () => {
    const { outcome } = await read([row(REPLY_TO)]);
    if (!outcome.ok) throw new Error("expected a stored reply-to");
    const fields = emailBrandFields(tenantBrand(HOST_B), "invite", HOST_B, outcome.replyTo);
    expect(fields.fallback).toBe(true);
    expect(fields.replyTo).toBeNull();
  });
});
