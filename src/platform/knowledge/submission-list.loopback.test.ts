import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { createTenantContext, type TenantContext } from "@/contracts/tenant-context";

import { listKnowledgeSubmissions } from "./submission-list";

/**
 * Loopback harness (COORDINATION.md §6a) for the #307 list read: the real `fetch` against a Node
 * listener on 127.0.0.1. The listener answers from the organisation and scope it received, so a
 * request that carried the wrong one would come back with the wrong rows.
 */

const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";
const ORG_A = "11111111-1111-4111-8111-111111111111";
const ORG_B = "22222222-2222-4222-8222-222222222222";
const USER_A = "00000000-0000-4000-8000-0000000000a1";
const USER_B = "00000000-0000-4000-8000-0000000000b1";
const AUTHOR = "00000000-0000-4000-8000-0000000000a2";
const TOKEN_A = "header-a.payload-a.synthetic-signature-a";
const TOKEN_B = "header-b.payload-b.synthetic-signature-b";

interface Captured {
  method: string | undefined;
  url: string | undefined;
  authorization: string | undefined;
  apikey: string | string[] | undefined;
  body: Record<string, unknown>;
}

let server: Server;
let origin = "";
const captured: Captured[] = [];

function context(organisationId: string, userId: string): TenantContext {
  return createTenantContext({
    organisationId,
    host: "company1.terraoi.test",
    userId,
    membershipId: "55555555-5555-4555-8555-555555555555",
    membershipStatus: "active",
    roles: ["member"],
    permittedServiceKeys: [],
    permittedProjectIds: [],
    policyRevision: 1,
    resolvedAt: "2026-12-22T00:00:00.000Z",
  });
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      captured.push({
        method: req.method,
        url: req.url,
        authorization: req.headers.authorization,
        apikey: req.headers.apikey,
        body,
      });
      const review = body.p_scope === "review";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify([
          {
            id: "cccccccc-cccc-4ccc-8ccc-ccccccccccc1",
            collection_id: "51000000-0000-4000-8000-000000000001",
            collection_name: `Library of ${String(body.p_organisation_id)}`,
            project_id: null,
            kind: "note",
            proposed_text: "Synthetic proposal.",
            data_class: "public",
            state: "submitted",
            cited_source_version_ids: [],
            author_user_id: review ? AUTHOR : null,
            created_at: "2026-12-22T08:30:00+00:00",
            review_reason: null,
            has_more: false,
            earlier_outcome: null,
            earlier_at: null,
            earlier_collection_name: null,
          },
        ]),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
});

describe("submission-list loopback (COORDINATION §6a)", () => {
  it("two interleaved tenants each send their own token, organisation and scope, and get their own rows", async () => {
    const deps = { postgrestBaseUrl: origin, publishableKey: PUBLISHABLE_KEY };
    const [a, b] = await Promise.all([
      listKnowledgeSubmissions({ context: context(ORG_A, USER_A), accessToken: TOKEN_A, scope: "review" }, deps),
      listKnowledgeSubmissions({ context: context(ORG_B, USER_B), accessToken: TOKEN_B, scope: "own" }, deps),
    ]);

    expect(a).toMatchObject({ ok: true, submissions: [{ collectionName: `Library of ${ORG_A}`, authorUserId: AUTHOR }] });
    expect(b).toMatchObject({ ok: true, submissions: [{ collectionName: `Library of ${ORG_B}`, authorUserId: null }] });

    expect(captured).toHaveLength(2);
    const common = { method: "POST", url: "/rpc/list_knowledge_submissions_v2", apikey: PUBLISHABLE_KEY };
    expect(captured.find((c) => c.authorization === `Bearer ${TOKEN_A}`)).toEqual({
      ...common,
      authorization: `Bearer ${TOKEN_A}`,
      body: { p_organisation_id: ORG_A, p_scope: "review" },
    });
    expect(captured.find((c) => c.authorization === `Bearer ${TOKEN_B}`)).toEqual({
      ...common,
      authorization: `Bearer ${TOKEN_B}`,
      body: { p_organisation_id: ORG_B, p_scope: "own" },
    });
  });
});
