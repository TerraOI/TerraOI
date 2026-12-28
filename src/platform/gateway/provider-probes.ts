import type { ProviderKey } from "@/contracts/keys";

import type { FetchImpl } from "./adapters";
import type { HealthProbe } from "./circuit";

/**
 * F37: the question the scheduled health check asks each provider (#1036, owner 2026-12-27).
 *
 * This module can ask whether a provider answers and nothing else. It sends one `GET` to a status or
 * list call that costs nothing, with no prompt, and it never loads the adapters, so the extraction
 * Worker gets the keys through here without getting a way to call a model
 * (`workers/import-boundary.test.ts`).
 *
 * The calls, as documented on 2026-12-27: the box's own `/health` (`localbox/HEALTH.md`), Workers AI
 * "Model Search", Anthropic "List Models", DeepSeek "Lists Models" and OpenRouter's `GET /key`. Each
 * needs the credential, so a revoked key reads as down.
 */

/** Names only; the owner sets the values as secrets of the extraction Worker (T-004 §20.8). */
export interface ProviderProbeEnv {
  TOI_LOCAL_BOX_BASE_URL?: string | undefined;
  TOI_LOCAL_BOX_ACCESS_CLIENT_ID?: string | undefined;
  TOI_LOCAL_BOX_ACCESS_CLIENT_SECRET?: string | undefined;
  TOI_WORKERS_AI_ACCOUNT_ID?: string | undefined;
  TOI_WORKERS_AI_TOKEN?: string | undefined;
  TOI_CLAUDE_API_KEY?: string | undefined;
  TOI_DEEPSEEK_API_KEY?: string | undefined;
  TOI_OPENROUTER_API_KEY?: string | undefined;
}

export interface ProviderProbes {
  probes: ReadonlyMap<ProviderKey, HealthProbe>;
  /** Providers with a missing or unusable setting. That is neither healthy nor down. */
  notConfigured: readonly ProviderKey[];
}

const PROBE_TIMEOUT_MS = 5_000;

type ProbeRequest = { url: string; headers: Record<string, string> };

/**
 * True only for a 2xx within the time limit. A refused credential is not a healthy provider, and a
 * redirect is not followed: it would carry the credential to another host. The error is dropped, since
 * its text can name the address.
 */
export async function answersProbe(request: ProbeRequest, fetchImpl: FetchImpl): Promise<boolean> {
  try {
    const response = await fetchImpl(request.url, {
      method: "GET",
      headers: request.headers,
      redirect: "manual",
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    // Workers allows six open connections, and an unread body holds one.
    await response.body?.cancel();
    return response.ok;
  } catch {
    return false;
  }
}

function setting(value: string | undefined): string | null {
  return value !== undefined && value.trim().length > 0 ? value : null;
}

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

function boxRequest(env: ProviderProbeEnv): ProbeRequest | null {
  const baseUrl = setting(env.TOI_LOCAL_BOX_BASE_URL);
  const id = setting(env.TOI_LOCAL_BOX_ACCESS_CLIENT_ID);
  const secret = setting(env.TOI_LOCAL_BOX_ACCESS_CLIENT_SECRET);
  if (baseUrl === null || id === null || secret === null) return null;
  if (!URL.canParse(baseUrl) || new URL(baseUrl).protocol !== "https:") return null;
  return {
    url: `${baseUrl.replace(/\/+$/, "")}/health`,
    headers: { "CF-Access-Client-Id": id, "CF-Access-Client-Secret": secret },
  };
}

function workersAiRequest(env: ProviderProbeEnv): ProbeRequest | null {
  const accountId = setting(env.TOI_WORKERS_AI_ACCOUNT_ID);
  const token = setting(env.TOI_WORKERS_AI_TOKEN);
  if (accountId === null || token === null) return null;
  return {
    url: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/models/search?per_page=1`,
    headers: bearer(token),
  };
}

function claudeRequest(env: ProviderProbeEnv): ProbeRequest | null {
  const key = setting(env.TOI_CLAUDE_API_KEY);
  if (key === null) return null;
  return {
    url: "https://api.anthropic.com/v1/models?limit=1",
    headers: { "x-api-key": key, "anthropic-version": "2023-06-01" },
  };
}

function deepSeekRequest(env: ProviderProbeEnv): ProbeRequest | null {
  const key = setting(env.TOI_DEEPSEEK_API_KEY);
  return key === null ? null : { url: "https://api.deepseek.com/models", headers: bearer(key) };
}

function openRouterRequest(env: ProviderProbeEnv): ProbeRequest | null {
  const key = setting(env.TOI_OPENROUTER_API_KEY);
  // Not `/models`: OpenRouter serves that list without a key, so it would not notice a revoked one.
  return key === null ? null : { url: "https://openrouter.ai/api/v1/key", headers: bearer(key) };
}

const REQUESTS: ReadonlyArray<readonly [ProviderKey, (env: ProviderProbeEnv) => ProbeRequest | null]> = [
  ["local_box", boxRequest],
  ["workers_ai", workersAiRequest],
  ["claude", claudeRequest],
  ["deepseek", deepSeekRequest],
  ["openrouter", openRouterRequest],
];

export function createProviderProbes(
  env: ProviderProbeEnv,
  fetchImpl: FetchImpl = (url, init) => fetch(url, init),
): ProviderProbes {
  const probes = new Map<ProviderKey, HealthProbe>();
  const notConfigured: ProviderKey[] = [];
  for (const [providerKey, requestFor] of REQUESTS) {
    const request = requestFor(env);
    if (request === null) notConfigured.push(providerKey);
    else probes.set(providerKey, { health: () => answersProbe(request, fetchImpl) });
  }
  return { probes, notConfigured };
}
