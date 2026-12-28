import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { createTenantContext, type TenantContext } from "@/contracts/tenant-context";

import { readReviewText } from "./review-text";
import { handleReviewText } from "./review-text-handlers";

/**
 * Loopback harness (COORDINATION.md §6a) for the review-text read: real `fetch` to a Node listener on
 * 127.0.0.1. The wire carries the user bearer and the context's `p_organisation_id`.
 */

const ORG = "11111111-1111-4111-8111-111111111111";
const VERSION = "71000000-0000-4000-8000-000000000001";
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";
const USER_TOKEN = "eyJhbGciOiJFUzI1NiJ9.eyJzdWIiOiJ1In0.sig";

const CTX: TenantContext = createTenantContext({
  organisationId: ORG,
  host: "company1.terraoi.test",
  userId: "00000000-0000-4000-8000-0000000000a1",
  membershipId: "55555555-5555-4555-8555-555555555555",
  membershipStatus: "active",
  roles: [],
  permittedServiceKeys: [],
  permittedProjectIds: [],
  policyRevision: 1,
  resolvedAt: "2026-12-23T00:00:00Z",
});

interface Captured {
  url: string;
  authorization: string;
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

beforeAll(async () => {
  server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const body = await readBody(req);
    captured.push({ url: req.url ?? "", authorization: String(req.headers.authorization ?? ""), body });
    const asked = JSON.parse(body) as { p_reading_page: number };
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify([
        {
          reading_page: asked.p_reading_page,
          reading_page_count: 2,
          unit_index: asked.p_reading_page,
          page: asked.p_reading_page + 1,
          section: null,
          table_ref: null,
          body_text: `Synthetic page ${asked.p_reading_page + 1}.`,
          low_ocr_confidence: asked.p_reading_page === 1,
          includes_hidden: false,
          data_class: "public",
          text_source: "artifacts",
          low_confidence_pages: [{ reading_page: 1, page: 2 }],
          text_cuts: [],
        },
      ]),
    );
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

describe("review text loopback (COORDINATION §6a)", () => {
  it("sends the context's organisation and the user's bearer across the socket", async () => {
    captured.length = 0;
    const config = { postgrestBaseUrl: origin, publishableKey: PUBLISHABLE_KEY };
    const request = new Request("https://company1.terraoi.test/api/knowledge/review/text", {
      method: "POST",
      headers: { "content-type": "application/json", origin: "https://company1.terraoi.test" },
      body: JSON.stringify({ sourceVersionId: VERSION, readingPage: 1 }),
    });
    const response = await handleReviewText(request, {
      resolveContext: async () => ({ ok: true, context: CTX }),
      accessToken: async () => USER_TOKEN,
      read: (caller, asked) => readReviewText(caller, asked, config),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      readingPage: 1,
      units: [{ text: "Synthetic page 2.", lowOcrConfidence: true }],
    });
    expect(captured).toHaveLength(1);
    expect(captured[0]!.url).toBe("/rpc/read_knowledge_review_text_v2");
    expect(captured[0]!.authorization).toBe(`Bearer ${USER_TOKEN}`);
    expect(JSON.parse(captured[0]!.body)).toEqual({
      p_source_version_id: VERSION,
      p_reading_page: 1,
      p_organisation_id: ORG,
    });
  });
});
