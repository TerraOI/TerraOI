import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { createTenantContext, type TenantContext } from "@/contracts/tenant-context";
import type { TenantRpcConfig } from "@/platform/tenancy/tenant-rpc";

import { readStoredReplyTo } from "./stored-reply-to";

/**
 * Loopback harness (COORDINATION.md §6a) for T-204, #771 N2: a plain Node `http` listener on
 * 127.0.0.1 with `listen(0)`, closed in `afterAll`, dialled by the reader's **real** `fetch` (no
 * transport is injected). Everything asserted is what the listener received on its socket.
 *
 * What it proves: reading a reply-to is exactly one request to the brand read RPC; the only thing in
 * its body is the organisation from `TenantContext`; the bearer is the signed-in user's token; and a
 * row the listener returns for a different organisation is refused, not used.
 *
 * What it does not prove: the read against the real tenant database. The listener is
 * PostgREST-shaped and holds no membership check; that check is the merged SQL's
 * (`get_tenant_brand_v1`, pgTAP slot 026). Staging evidence is owed, and no caller sends email yet.
 */

const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
/** An organisation whose listener answers with another organisation's row. */
const ORG_CROSSED = "33333333-3333-4333-8333-333333333333";
/** An organisation the listener refuses, the way the scope helper refuses a non-member. */
const ORG_REFUSED = "44444444-4444-4444-8444-444444444444";

const REPLY_TO: Record<string, string> = {
  [ORG_A]: "workspace-help@company1.example",
  [ORG_B]: "",
};
const DB_TEXT = "not an active member of this organization (detail: pooler postgres://inner-host:5432/prod)";
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";
const USER_TOKEN = "synthetic-user-access-token-a1";
const USER_TOKEN_2 = "synthetic-user-access-token-b2";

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

interface Captured {
  method: string;
  url: string;
  rawHeaders: string[];
  body: string;
}

let server: Server;
let origin = "";
const captured: Captured[] = [];

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function json(res: ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(payload));
}

beforeAll(async () => {
  server = createServer((req, res) => {
    void (async () => {
      const body = await readBody(req);
      captured.push({ method: req.method ?? "", url: req.url ?? "", rawHeaders: req.rawHeaders ?? [], body });
      const organisation = (JSON.parse(body || "{}") as Record<string, unknown>)["p_organisation_id"];
      if (organisation === ORG_REFUSED) return json(res, 403, { code: "42501", message: DB_TEXT });
      if (organisation === ORG_CROSSED) return json(res, 200, [{ organisation_id: ORG_A, email_reply_to: REPLY_TO[ORG_A] }]);
      const stored = typeof organisation === "string" ? REPLY_TO[organisation] : undefined;
      if (stored === undefined) return json(res, 200, []);
      return json(res, 200, [{ organisation_id: organisation, legal_name: "Stored Legal Name", email_reply_to: stored }]);
    })().catch(() => {
      res.destroy();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => {
  server?.close();
});

function headerValues(call: Captured, name: string): string[] {
  const out: string[] = [];
  for (let i = 0; i + 1 < call.rawHeaders.length; i += 2) {
    if ((call.rawHeaders[i] as string).toLowerCase() === name) out.push(call.rawHeaders[i + 1] as string);
  }
  return out;
}

function config(): TenantRpcConfig {
  // Deliberately no `fetchImpl`: the real `fetch` dials the socket, which is the point of §6a.
  return { postgrestBaseUrl: origin, publishableKey: PUBLISHABLE_KEY };
}

describe("loopback: the reply-to read carries the context's organisation and nothing a caller chose", () => {
  it("one POST to the brand read RPC whose whole body is the context's organisation", async () => {
    captured.length = 0;
    const outcome = await readStoredReplyTo(contextFor(ORG_A, "company1.terraoi.app"), USER_TOKEN, config());
    expect(outcome).toEqual({ ok: true, replyTo: { host: "company1.terraoi.app", address: "workspace-help@company1.example" } });

    expect(captured).toHaveLength(1);
    const call = captured[0] as Captured;
    expect(call.method).toBe("POST");
    expect(call.url).toBe("/rpc/get_tenant_brand_v1");
    expect(JSON.parse(call.body)).toEqual({ p_organisation_id: ORG_A });
    expect(headerValues(call, "authorization")).toEqual([`Bearer ${USER_TOKEN}`]);
    expect(headerValues(call, "apikey")).toEqual([PUBLISHABLE_KEY]);
    // The host is a stamp on the result, taken from the context: it is not sent, so it selects nothing.
    expect([call.url, call.rawHeaders.join("\n"), call.body].join("\n")).not.toContain("company1.terraoi.app");
  });

  it("two contexts in flight each send their own organisation and get their own answer", async () => {
    captured.length = 0;
    const [a, b] = await Promise.all([
      readStoredReplyTo(contextFor(ORG_A, "company1.terraoi.app"), USER_TOKEN, config()),
      readStoredReplyTo(contextFor(ORG_B, "company2.terraoi.app"), USER_TOKEN_2, config()),
    ]);
    expect(a).toEqual({ ok: true, replyTo: { host: "company1.terraoi.app", address: "workspace-help@company1.example" } });
    // The column's empty string is "none stored".
    expect(b).toEqual({ ok: true, replyTo: { host: "company2.terraoi.app", address: null } });

    const seen = captured.map((call) => [headerValues(call, "authorization")[0], JSON.parse(call.body)] as const);
    expect(seen).toHaveLength(2);
    expect(seen).toContainEqual([`Bearer ${USER_TOKEN}`, { p_organisation_id: ORG_A }]);
    expect(seen).toContainEqual([`Bearer ${USER_TOKEN_2}`, { p_organisation_id: ORG_B }]);
  });

  it("a row that came back for another organisation is refused, and its address is not returned", async () => {
    captured.length = 0;
    const outcome = await readStoredReplyTo(contextFor(ORG_CROSSED, "company3.terraoi.app"), USER_TOKEN, config());
    expect(JSON.parse((captured[0] as Captured).body)).toEqual({ p_organisation_id: ORG_CROSSED });
    expect(outcome).toEqual({ ok: false, reason: "invalid_row" });
  });

  it("a refusal over the socket is a tenancy failure without the database's words, never 'none stored'", async () => {
    captured.length = 0;
    const outcome = await readStoredReplyTo(contextFor(ORG_REFUSED, "company4.terraoi.app"), USER_TOKEN, config());
    expect(captured).toHaveLength(1);
    expect(outcome).toEqual({ ok: false, reason: "tenancy" });
    expect(JSON.stringify(outcome)).not.toMatch(/pooler|postgres|member/);
  });

  it("a tenant with no brand row has no reply-to, and no other stored column comes back", async () => {
    const none = await readStoredReplyTo(contextFor("99999999-9999-4999-8999-999999999999", "company9.terraoi.app"), USER_TOKEN, config());
    expect(none).toEqual({ ok: true, replyTo: { host: "company9.terraoi.app", address: null } });
    const own = await readStoredReplyTo(contextFor(ORG_A, "company1.terraoi.app"), USER_TOKEN, config());
    expect(JSON.stringify(own)).not.toContain("Stored Legal Name");
  });
});
