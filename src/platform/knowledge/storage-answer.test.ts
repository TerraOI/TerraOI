import { describe, expect, it } from "vitest";

import { saysObjectMissing } from "./storage-answer";

const answer = (status: number, body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body), { status });

describe("saysObjectMissing", () => {
  it.each([
    ["a plain 404", answer(404, "")],
    ["today's body", answer(400, { statusCode: "404", code: "NoSuchKey", error: "not_found", message: "Object not found" })],
    ["a body from before the code field", answer(400, { statusCode: "404", error: "not_found", message: "Object not found" })],
  ])("yes for %s", async (_label, response) => {
    expect(await saysObjectMissing(response)).toBe(true);
  });

  it.each([
    ["a missing bucket", answer(400, { statusCode: "404", code: "NoSuchBucket", error: "Bucket not found" })],
    ["a missing bucket from before the code field", answer(400, { statusCode: "404", error: "Bucket not found" })],
    ["a refused key", answer(400, { statusCode: "403", code: "AccessDenied", error: "Unauthorized" })],
    ["an expired token", answer(400, { statusCode: "400", code: "InvalidJWT", error: "InvalidJWT" })],
    ["an empty body", answer(400, "")],
    ["a body that is not JSON", answer(400, "<html>")],
    ["a JSON null", answer(400, "null")],
    ["a body larger than any Storage error", answer(400, { statusCode: "404", code: "NoSuchKey", message: "x".repeat(20_000) })],
    ["an outage", answer(503, { statusCode: "404", code: "NoSuchKey" })],
  ])("no for %s", async (_label, response) => {
    expect(await saysObjectMissing(response)).toBe(false);
  });

  it("no when the body fails while it is read", async () => {
    const body = new ReadableStream({ pull: (controller) => controller.error(new Error("reset")) });
    expect(await saysObjectMissing(new Response(body, { status: 400 }))).toBe(false);
  });
});
