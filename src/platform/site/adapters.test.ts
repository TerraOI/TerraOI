import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildInquiryDeps } from "./adapters";
import { handlePilotInquiry } from "./handle-pilot-inquiry";

// submit() opens `postgres(...)` directly; the fake stands in for one short-lived client.
const fakePg = vi.hoisted(() => ({
  query: async (): Promise<unknown[]> => [],
  end: (async () => undefined) as (options?: { timeout?: number }) => Promise<void>,
  queries: [] as string[],
}));
vi.mock("postgres", () => ({
  default: () =>
    Object.assign(
      async (strings: TemplateStringsArray) => {
        fakePg.queries.push(strings.join("$"));
        return fakePg.query();
      },
      { end: (options?: { timeout?: number }) => fakePg.end(options) },
    ),
}));

afterEach(() => {
  vi.restoreAllMocks();
  fakePg.query = async () => [];
  fakePg.end = async () => undefined;
  fakePg.queries = [];
});

const inquiry = {
  name: "Dana",
  email: "dana@company1.com",
  company: "Company1",
  role: null,
  services: ["uav" as const],
  message: null,
};

describe("buildInquiryDeps", () => {
  it("returns 503 when the DB binding is absent", async () => {
    const deps = buildInquiryDeps({});
    await expect(deps.submit(inquiry, "a".repeat(64))).rejects.toThrow();

    const res = await handlePilotInquiry(
      new Request("https://terraoi.app/api/pilot-inquiry", {
        method: "POST",
        headers: { origin: "https://terraoi.app", "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
        body: JSON.stringify({ ...inquiry, role: undefined, message: undefined, privacyAcknowledged: true, turnstileToken: "t" }),
      }),
      { ...deps, verifyTurnstile: async () => true, allowRequest: async () => true, hashIp: async () => "a".repeat(64) },
    );
    expect(res.status).toBe(503);
  });

  it("hashIp is a keyed HMAC", async () => {
    const a = await buildInquiryDeps({ INQUIRY_IP_HMAC_KEY: "key-one" }).hashIp("203.0.113.7");
    const b = await buildInquiryDeps({ INQUIRY_IP_HMAC_KEY: "key-two" }).hashIp("203.0.113.7");
    const again = await buildInquiryDeps({ INQUIRY_IP_HMAC_KEY: "key-one" }).hashIp("203.0.113.7");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
    expect(again).toBe(a);
    expect(a).not.toContain("203");
  });

  it("hashIp fails closed without a key", async () => {
    await expect(buildInquiryDeps({}).hashIp("203.0.113.7")).rejects.toThrow();
  });

  it("verifyTurnstile posts secret, response and remoteip", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(Response.json({ success: true }))
      .mockResolvedValueOnce(Response.json({ success: false }));
    const deps = buildInquiryDeps({ TURNSTILE_SECRET: "sekret" });
    expect(await deps.verifyTurnstile("tok", "203.0.113.7")).toBe(true);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toBe("https://challenges.cloudflare.com/turnstile/v0/siteverify");
    expect(init?.method).toBe("POST");
    const form = init?.body as FormData;
    expect(form.get("secret")).toBe("sekret");
    expect(form.get("response")).toBe("tok");
    expect(form.get("remoteip")).toBe("203.0.113.7");
    expect(await deps.verifyTurnstile("tok", null)).toBe(false);
  });

  it("a stalled siteverify is bounded by a timeout and ends as the generic 503", async () => {
    const timeout = vi
      .spyOn(AbortSignal, "timeout")
      .mockImplementation(() => AbortSignal.abort(new DOMException("synthetic timeout", "TimeoutError")));
    // Never answers: it settles only when the signal it was handed aborts.
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise<Response>((_resolve, reject) => {
          const signal = init?.signal;
          if (signal === null || signal === undefined) return;
          if (signal.aborted) reject(signal.reason);
          else signal.addEventListener("abort", () => reject(signal.reason));
        }),
    );
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const deps = buildInquiryDeps({ TURNSTILE_SECRET: "sekret" });

    await expect(deps.verifyTurnstile("tok", "203.0.113.7")).rejects.toMatchObject({ name: "TimeoutError" });
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(fetchSpy.mock.calls[0]?.[1]?.signal).toBeInstanceOf(AbortSignal);

    const res = await handlePilotInquiry(
      new Request("https://terraoi.app/api/pilot-inquiry", {
        method: "POST",
        headers: { origin: "https://terraoi.app", "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
        body: JSON.stringify({ ...inquiry, role: undefined, message: undefined, privacyAcknowledged: true, turnstileToken: "t" }),
      }),
      { ...deps, allowRequest: async () => true, hashIp: async () => "a".repeat(64), submit: async () => undefined },
    );
    expect(res.status).toBe(503);
  });

  it("missing secrets fail closed", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(await buildInquiryDeps({}).verifyTurnstile("tok", "203.0.113.7")).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("allowRequest uses the rate-limit binding and fails closed without it", async () => {
    const limit = vi.fn(async () => ({ success: false }));
    expect(await buildInquiryDeps({ INQUIRY_RATE_LIMITER: { limit } }).allowRequest("h")).toBe(false);
    expect(limit).toHaveBeenCalledWith({ key: "h" });
    await expect(buildInquiryDeps({}).allowRequest("h")).rejects.toThrow();
  });

  it("platform hosts follow the tenancy host rules", () => {
    const deps = buildInquiryDeps({});
    expect(deps.isPlatformHost("terraoi.app")).toBe(true);
    expect(deps.isPlatformHost("www.terraoi.app")).toBe(true);
    for (const h of ["company1.terraoi.app", "admin.terraoi.app", "terraoi.app.evil.example", "x.workers.dev", null]) {
      expect(deps.isPlatformHost(h)).toBe(false);
    }
  });

  it("requestHost comes from the request URL, never X-Forwarded-Host", () => {
    const req = new Request("https://terraoi.app/api/pilot-inquiry", { headers: { "x-forwarded-host": "evil.example" } });
    expect(buildInquiryDeps({}).requestHost(req)).toBe("terraoi.app");
  });

  // Builder review of #26, B3: the private copy dropped the port, so terraoi.app:8443 passed as
  // terraoi.app. The tenancy requestHost refuses an explicit port.
  it("requestHost refuses an explicit port", () => {
    expect(buildInquiryDeps({}).requestHost(new Request("https://terraoi.app:8443/api/pilot-inquiry"))).toBeNull();
  });

  // Follow-up to #357 N3: once submit_pilot_inquiry_v1 has committed, a failure to close the client
  // must not report the inquiry as failed (the visitor would resubmit and create a duplicate).
  describe("submit when closing the client fails", () => {
    const binding = { INQUIRY_DB: { connectionString: "synthetic-inquiry-db" } };

    it("resolves after submit_pilot_inquiry_v1 committed", async () => {
      fakePg.end = async () => {
        throw new Error("socket closed");
      };
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      await expect(buildInquiryDeps(binding).submit(inquiry, "a".repeat(64))).resolves.toBeUndefined();
      expect(fakePg.queries).toHaveLength(1);
      expect(fakePg.queries[0]).toContain("intake.submit_pilot_inquiry_v1");
      expect(errors).toHaveBeenCalledTimes(1);
      // The close error's text is not logged (it can carry connection detail).
      expect(JSON.stringify(errors.mock.calls)).not.toContain("socket closed");
    });

    it("keeps the insert's own error rather than the close error", async () => {
      fakePg.query = async () => {
        throw new Error("submit_pilot_inquiry_v1: invalid email");
      };
      fakePg.end = async () => {
        throw new Error("socket closed");
      };
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      await expect(buildInquiryDeps(binding).submit(inquiry, "a".repeat(64))).rejects.toThrow(
        "submit_pilot_inquiry_v1: invalid email",
      );
      expect(JSON.stringify(errors.mock.calls)).not.toContain("socket closed");
    });
  });

  describe("submit when the database connects and then never answers", () => {
    const binding = { INQUIRY_DB: { connectionString: "synthetic-inquiry-db" } };
    beforeEach(() => void vi.useFakeTimers());
    afterEach(() => void vi.useRealTimers());

    it("ends as the generic 503 after 10 seconds and drops the connection without waiting for the query", async () => {
      fakePg.query = () => new Promise<never>(() => undefined);
      const end = vi.fn(async () => undefined);
      fakePg.end = end;
      const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
      let status: number | "waiting" = "waiting";
      void handlePilotInquiry(
        new Request("https://terraoi.app/api/pilot-inquiry", {
          method: "POST",
          headers: { origin: "https://terraoi.app", "content-type": "application/json", "cf-connecting-ip": "203.0.113.7" },
          body: JSON.stringify({ ...inquiry, role: undefined, message: undefined, privacyAcknowledged: true, turnstileToken: "t" }),
        }),
        { ...buildInquiryDeps(binding), verifyTurnstile: async () => true, allowRequest: async () => true, hashIp: async () => "a".repeat(64) },
      ).then((res) => (status = res.status));
      await vi.waitFor(() => expect(fakePg.queries).toHaveLength(1), { interval: 1 });
      await vi.advanceTimersByTimeAsync(9_900);
      expect(status).toBe("waiting");
      await vi.advanceTimersByTimeAsync(100);
      expect(status).toBe(503);
      expect(end.mock.calls).toEqual([[{ timeout: 0 }]]);
      expect(errors.mock.calls).toEqual([["pilot-inquiry failed", { step: "submit", name: "TimeoutError", code: null }]]);
    });

    it("a slow save inside the limit still succeeds, and leaves no timer behind", async () => {
      fakePg.query = () => new Promise((resolve) => setTimeout(() => resolve([]), 9_999));
      const end = vi.fn(async () => undefined);
      fakePg.end = end;
      const saved = buildInquiryDeps(binding).submit(inquiry, "a".repeat(64));
      await vi.advanceTimersByTimeAsync(9_999);
      await expect(saved).resolves.toBeUndefined();
      expect(end.mock.calls).toEqual([[{ timeout: 5 }]]);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});
