import { describe, expect, it } from "vitest";

import type { FetchImpl } from "@/platform/tenancy/tenant-rpc";

import { ORG_COMPANY1, RUN_ID, USER_ACCESS_TOKEN, contextFor } from "./chat-fixtures";
import {
  MAX_FEEDBACK_BODY_BYTES,
  feedbackHttpDeps,
  handleFeedbackPost,
  type FeedbackSessionRead,
} from "./feedback-http";

const URL_ = "https://company1.terraoi.app/chat/feedback";
const ORIGIN = "https://company1.terraoi.app";
const FEEDBACK_ID = "85d00000-0000-4000-8000-000000000001";
const OTHER_ORG = "22222222-2222-4222-8222-222222222222";

function setup(options: { rpcStatus?: number; rpcBody?: unknown; session?: FeedbackSessionRead } = {}) {
  const rpcCalls: Array<{ rpc: string; body: Record<string, unknown> }> = [];
  let sessionCalls = 0;
  const fetchImpl: FetchImpl = async (input, init) => {
    rpcCalls.push({ rpc: input.split("/rpc/")[1] ?? "", body: JSON.parse(String(init?.body)) as Record<string, unknown> });
    return new Response(JSON.stringify(options.rpcBody ?? FEEDBACK_ID), {
      status: options.rpcStatus ?? 200,
      headers: { "content-type": "application/json" },
    });
  };
  const deps = {
    session: async (): Promise<FeedbackSessionRead> => {
      sessionCalls += 1;
      return options.session ?? { ok: true, context: contextFor(), accessToken: USER_ACCESS_TOKEN };
    },
    rpc: { postgrestBaseUrl: "http://127.0.0.1:1", publishableKey: "synthetic-publishable-key-not-a-real-key", fetchImpl },
  };
  return { deps, rpcCalls, sessionCalls: () => sessionCalls };
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request(URL_, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("POST /chat/feedback", () => {
  it("rates a run: tenant and token come from the session, not the body", async () => {
    const { deps, rpcCalls } = setup();
    const response = await handleFeedbackPost(post({ runId: RUN_ID, kind: "useful" }), deps);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, message: "Thanks, your feedback was saved." });
    expect(rpcCalls).toHaveLength(1);
    expect(rpcCalls[0]?.rpc).toBe("rate_answer_v1");
    expect(rpcCalls[0]?.body.p_organisation_id).toBe(ORG_COMPANY1);
    expect(rpcCalls[0]?.body.p_run_id).toBe(RUN_ID);
  });

  it("a tenant in the body is a 422 and nothing is looked up or dialled", async () => {
    const { deps, rpcCalls, sessionCalls } = setup();
    const response = await handleFeedbackPost(
      post({ runId: RUN_ID, kind: "useful", organisationId: OTHER_ORG }),
      deps,
    );
    expect(response.status).toBe(422);
    expect(sessionCalls()).toBe(0);
    expect(rpcCalls).toHaveLength(0);
    expect(JSON.stringify(await response.json())).not.toContain("organisationId");
  });

  it("invalid bodies are 422 with a safe message", async () => {
    const bad: unknown[] = [
      { runId: "not-a-uuid", kind: "useful" },
      { runId: RUN_ID, kind: "love-it" },
      { runId: RUN_ID, kind: "suggest_correction", correctionText: "" },
      { runId: RUN_ID, kind: "suggest_correction", correctionText: "x".repeat(4001) },
      "{not json",
    ];
    for (const body of bad) {
      const { deps, rpcCalls } = setup();
      const response = await handleFeedbackPost(post(body), deps);
      expect(response.status).toBe(422);
      expect(await response.json()).toEqual({ ok: false, error: "invalid", message: "Check the feedback and try again." });
      expect(rpcCalls).toHaveLength(0);
    }
  });

  it("a cross-origin, originless or non-JSON request is refused before anything else", async () => {
    for (const headers of [{ origin: "https://company2.terraoi.app" }, { origin: "https://evil.example" }]) {
      const { deps, rpcCalls, sessionCalls } = setup();
      const response = await handleFeedbackPost(post({ runId: RUN_ID, kind: "useful" }, headers), deps);
      expect(response.status).toBe(403);
      expect(sessionCalls()).toBe(0);
      expect(rpcCalls).toHaveLength(0);
    }
    const noOrigin = new Request(URL_, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ runId: RUN_ID, kind: "useful" }),
    });
    expect((await handleFeedbackPost(noOrigin, setup().deps)).status).toBe(403);
    const text = post({ runId: RUN_ID, kind: "useful" }, { "content-type": "text/plain" });
    expect((await handleFeedbackPost(text, setup().deps)).status).toBe(415);
  });

  it("a forged or foreign run is 403 from the database refusal, with no internal detail", async () => {
    const { deps } = setup({ rpcStatus: 400, rpcBody: { code: "42501", message: "run 4b0 belongs to org 2222" } });
    const response = await handleFeedbackPost(post({ runId: RUN_ID, kind: "incorrect" }), deps);
    expect(response.status).toBe(403);
    const text = JSON.stringify(await response.json());
    expect(text).toContain("This answer cannot be rated.");
    expect(text).not.toMatch(/42501|org 2222|belongs/);
  });

  it("an unavailable service is 503, and no session is 401 without an RPC", async () => {
    const down = setup({ rpcStatus: 500, rpcBody: { message: "boom: relation chat_feedback" } });
    const response = await handleFeedbackPost(post({ runId: RUN_ID, kind: "useful" }), down.deps);
    expect(response.status).toBe(503);
    expect(JSON.stringify(await response.json())).not.toContain("chat_feedback");

    const anon = setup({ session: { ok: false, reason: "no_session" } });
    expect((await handleFeedbackPost(post({ runId: RUN_ID, kind: "useful" }), anon.deps)).status).toBe(401);
    expect(anon.rpcCalls).toHaveLength(0);

    const guest = setup({ session: { ok: false, reason: "not_a_member" } });
    expect((await handleFeedbackPost(post({ runId: RUN_ID, kind: "useful" }), guest.deps)).status).toBe(403);
  });

  it("accepts a 4000-character CJK correction with quotes and newlines (Round 1 B1)", async () => {
    // 3 UTF-8 bytes per CJK character, plus escaped quotes and newlines: well over the old 8 KiB cap.
    const correctionText = "地\"下\n".repeat(1000);
    expect(correctionText).toHaveLength(4000);
    const request = post({ runId: RUN_ID, kind: "suggest_correction", correctionText });
    const size = new TextEncoder().encode(JSON.stringify({ runId: RUN_ID, kind: "suggest_correction", correctionText })).length;
    expect(size).toBeGreaterThan(8 * 1024);
    const { deps, rpcCalls } = setup();
    const response = await handleFeedbackPost(request, deps);
    expect(response.status).toBe(200);
    expect(rpcCalls[0]?.rpc).toBe("rate_answer_v1");
    expect(rpcCalls[0]?.body.p_correction_text).toBe(correctionText.trim());
  });

  it("a body over the cap is 413 before any lookup, declared or not", async () => {
    const huge = JSON.stringify({ runId: RUN_ID, kind: "suggest_correction", correctionText: "x".repeat(MAX_FEEDBACK_BODY_BYTES) });
    const undeclared = setup();
    const response = await handleFeedbackPost(post(huge), undeclared.deps);
    expect(response.status).toBe(413);
    expect(await response.json()).toEqual({ ok: false, error: "invalid", message: "Check the feedback and try again." });
    expect(undeclared.sessionCalls()).toBe(0);
    expect(undeclared.rpcCalls).toHaveLength(0);

    // A declared oversize is refused from the header alone, before the body is read.
    const declared = setup();
    const small = post({ runId: RUN_ID, kind: "useful" }, { "content-length": String(MAX_FEEDBACK_BODY_BYTES + 1) });
    expect((await handleFeedbackPost(small, declared.deps)).status).toBe(413);
    expect(declared.sessionCalls()).toBe(0);
  });
});

const CHUNK = 1024;

/**
 * A request whose body arrives in `CHUNK`-byte pieces with no length the handler can trust, and
 * whose source records how many bytes were pulled and whether the reader cancelled it (#373 N1).
 */
function streamed(
  text: string,
  headers: Record<string, string> = {},
  options: { failAfter?: number } = {},
): { request: Request; pulled: () => number; cancelled: () => boolean } {
  const bytes = new TextEncoder().encode(text);
  let offset = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (options.failAfter !== undefined && offset >= options.failAfter) {
        controller.error(new Error("connection reset"));
        return;
      }
      if (offset >= bytes.byteLength) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + CHUNK));
      offset += CHUNK;
    },
    cancel() {
      cancelled = true;
    },
  });
  const request = new Request(URL_, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json", ...headers },
    body,
    duplex: "half",
  } as RequestInit);
  return { request, pulled: () => Math.min(offset, bytes.byteLength), cancelled: () => cancelled };
}

describe("POST /chat/feedback body cap while streaming (#373 N1)", () => {
  const useful = JSON.stringify({ runId: RUN_ID, kind: "useful" });

  for (const [label, headers] of [
    ["no Content-Length", {}],
    ["a false, small Content-Length", { "content-length": "16" }],
  ] as const) {
    it(`a chunked body over the cap with ${label} is 413 and the stream is cancelled, not read in full`, async () => {
      const { deps, rpcCalls, sessionCalls } = setup();
      const body = streamed(useful + " ".repeat(MAX_FEEDBACK_BODY_BYTES + 64 * CHUNK), headers);
      const response = await handleFeedbackPost(body.request, deps);
      expect(response.status).toBe(413);
      expect(await response.json()).toEqual({ ok: false, error: "invalid", message: "Check the feedback and try again." });
      expect(sessionCalls()).toBe(0);
      expect(rpcCalls).toHaveLength(0);
      expect(body.cancelled()).toBe(true);
      expect(body.pulled()).toBeLessThanOrEqual(MAX_FEEDBACK_BODY_BYTES + 2 * CHUNK);
    });
  }

  it("a chunked body of exactly the cap with no Content-Length is accepted", async () => {
    const { deps, rpcCalls } = setup();
    const body = streamed(useful + " ".repeat(MAX_FEEDBACK_BODY_BYTES - useful.length));
    const response = await handleFeedbackPost(body.request, deps);
    expect(response.status).toBe(200);
    expect(rpcCalls).toHaveLength(1);
    expect(body.cancelled()).toBe(false);
  });

  it("a body stream that fails mid-read is 400 with the feedback error code, and no lookup (#470)", async () => {
    const { deps, rpcCalls, sessionCalls } = setup();
    const body = streamed(useful + " ".repeat(4 * CHUNK), {}, { failAfter: 2 * CHUNK });
    const response = await handleFeedbackPost(body.request, deps);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, error: "invalid", message: "Check the feedback and try again." });
    expect(sessionCalls()).toBe(0);
    expect(rpcCalls).toHaveLength(0);
  });
});

describe("feedbackHttpDeps: the production wiring (PR #309 Round 2 B1, R-5)", () => {
  // `SUPABASE_URL` is the project root; PostgREST is at `/rest/v1`. Passing the root straight
  // through dials `<root>/rpc/rate_answer_v1`, which 404s in every deployment.
  for (const supabaseUrl of ["https://ref.supabase.co", "https://ref.supabase.co/rest/v1/"]) {
    it(`dials <root>/rest/v1/rpc/rate_answer_v1 for SUPABASE_URL=${supabaseUrl}`, async () => {
      const urls: string[] = [];
      const apikeys: (string | undefined)[] = [];
      const fetchImpl: FetchImpl = async (input, init) => {
        urls.push(input);
        apikeys.push((init?.headers as Record<string, string> | undefined)?.apikey);
        return new Response(JSON.stringify(FEEDBACK_ID), { status: 200, headers: { "content-type": "application/json" } });
      };
      const deps = feedbackHttpDeps(
        { SUPABASE_URL: supabaseUrl, SUPABASE_ANON_KEY: "synthetic-publishable-key-not-a-real-key" },
        { fetchImpl },
      );
      const response = await handleFeedbackPost(post({ runId: RUN_ID, kind: "useful" }), {
        ...deps,
        session: async () => ({ ok: true, context: contextFor(), accessToken: USER_ACCESS_TOKEN }),
      });
      expect(response.status).toBe(200);
      expect(urls).toEqual(["https://ref.supabase.co/rest/v1/rpc/rate_answer_v1"]);
      // FAQ-0027 (#366): the builder forwards SUPABASE_ANON_KEY, so the call carries it as apikey.
      expect(apikeys).toEqual(["synthetic-publishable-key-not-a-real-key"]);
    });
  }
});
