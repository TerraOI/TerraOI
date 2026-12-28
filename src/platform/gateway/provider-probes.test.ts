import { describe, expect, it, vi } from "vitest";

import type { FetchImpl } from "./adapters";
import { createProviderProbes, type ProviderProbeEnv } from "./provider-probes";

const FULL: ProviderProbeEnv = {
  TOI_LOCAL_BOX_BASE_URL: "https://box.example.test/",
  TOI_LOCAL_BOX_ACCESS_CLIENT_ID: "synthetic-access-id",
  TOI_LOCAL_BOX_ACCESS_CLIENT_SECRET: "synthetic-access-secret",
  TOI_WORKERS_AI_ACCOUNT_ID: "synthetic account",
  TOI_WORKERS_AI_TOKEN: "synthetic-workers-token",
  TOI_CLAUDE_API_KEY: "synthetic-claude-key",
  TOI_DEEPSEEK_API_KEY: "synthetic-deepseek-key",
  TOI_OPENROUTER_API_KEY: "synthetic-openrouter-key",
};

/** What each provider must be asked: its own free status or list call, and its own credential only. */
const EXPECTED: Record<string, { url: string; headers: Record<string, string> }> = {
  local_box: {
    url: "https://box.example.test/health",
    headers: { "CF-Access-Client-Id": "synthetic-access-id", "CF-Access-Client-Secret": "synthetic-access-secret" },
  },
  workers_ai: {
    url: "https://api.cloudflare.com/client/v4/accounts/synthetic%20account/ai/models/search?per_page=1",
    headers: { authorization: "Bearer synthetic-workers-token" },
  },
  claude: {
    url: "https://api.anthropic.com/v1/models?limit=1",
    headers: { "x-api-key": "synthetic-claude-key", "anthropic-version": "2023-06-01" },
  },
  deepseek: { url: "https://api.deepseek.com/models", headers: { authorization: "Bearer synthetic-deepseek-key" } },
  openrouter: { url: "https://openrouter.ai/api/v1/key", headers: { authorization: "Bearer synthetic-openrouter-key" } },
};

describe("createProviderProbes (#1036)", () => {
  it.each(Object.keys(EXPECTED))("%s: one GET with no body, that follows no redirect", async (providerKey) => {
    const fetchImpl = vi.fn<FetchImpl>(async () => new Response("{}"));
    const { probes, notConfigured } = createProviderProbes(FULL, fetchImpl);

    expect(notConfigured).toEqual([]);
    expect(await probes.get(providerKey)?.health?.()).toBe(true);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect({ url, headers: init?.headers }).toEqual(EXPECTED[providerKey]);
    expect(init).toMatchObject({ method: "GET", redirect: "manual" });
    expect(init?.body).toBeUndefined();
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([302, 401, 403, 404, 429, 500, 503])("reads HTTP %i as not healthy", async (status) => {
    const { probes } = createProviderProbes(FULL, async () => new Response(null, { status }));
    expect(await probes.get("claude")?.health?.()).toBe(false);
  });

  it("reads a request that throws as not healthy, and never passes the error on", async () => {
    const { probes } = createProviderProbes(FULL, async () => {
      throw new Error("connect failed synthetic-claude-key");
    });
    expect(await probes.get("claude")?.health?.()).toBe(false);
  });

  it("gives up on a provider that never answers", async () => {
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      expect(ms).toBeLessThanOrEqual(5_000);
      return AbortSignal.abort();
    });
    const { probes } = createProviderProbes(
      FULL,
      (_url, init) =>
        new Promise((_resolve, reject) => {
          if (init?.signal?.aborted) reject(new DOMException("timed out", "TimeoutError"));
        }),
    );
    expect(await probes.get("local_box")?.health?.()).toBe(false);
    vi.restoreAllMocks();
  });

  it("lets go of the reply it does not read, because the runtime allows few open connections", async () => {
    const cancel = vi.fn();
    const { probes } = createProviderProbes(FULL, async () => new Response(new ReadableStream({ cancel })));
    expect(await probes.get("deepseek")?.health?.()).toBe(true);
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["TOI_LOCAL_BOX_BASE_URL", "local_box"],
    ["TOI_LOCAL_BOX_ACCESS_CLIENT_ID", "local_box"],
    ["TOI_LOCAL_BOX_ACCESS_CLIENT_SECRET", "local_box"],
    ["TOI_WORKERS_AI_ACCOUNT_ID", "workers_ai"],
    ["TOI_WORKERS_AI_TOKEN", "workers_ai"],
    ["TOI_CLAUDE_API_KEY", "claude"],
    ["TOI_DEEPSEEK_API_KEY", "deepseek"],
    ["TOI_OPENROUTER_API_KEY", "openrouter"],
  ] as const)("without %s, %s alone is not configured", (name, providerKey) => {
    for (const value of [undefined, "", "  "]) {
      const { probes, notConfigured } = createProviderProbes({ ...FULL, [name]: value });
      expect(notConfigured).toEqual([providerKey]);
      expect([...probes.keys()].sort()).toEqual(Object.keys(EXPECTED).filter((key) => key !== providerKey).sort());
    }
  });

  it.each(["http://box.example.test", "not a url"])("does not send the box's credential to %s", (baseUrl) => {
    expect(createProviderProbes({ ...FULL, TOI_LOCAL_BOX_BASE_URL: baseUrl }).notConfigured).toEqual(["local_box"]);
  });
});
