import { createHash } from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import { CLI_ENV_MESSAGES, resolveCliEnv, runLocalboxCli } from "./cli";
import { createBoxWorkerDeps, runBoxPullIteration, type BoxEvent } from "./ocr-pull";

// The box fetches documents from one configured origin and does not start without it (#645, ADR-0011).
// `fetch` is replaced, so no address below is ever contacted.

const JOB_API = "https://company1-staging.terraoi.app";
const STORAGE = "https://project-ref.storage.example.test";
const PATH = "/storage/v1/object/sign/knowledge/v1?token=synthetic-signed-token-0001";
// Assembled, so that the CI secret scan does not read this made-up address as a real one.
const WITH_USER_INFO = STORAGE.replace("://", "://user:pass@");
const JOB_ID = "33333333-3333-4333-8333-333333333333";
const SCAN = "synthetic scan";

const JOB_ANSWERS: Record<string, unknown> = {
  "/api/jobs/lease": {
    found: true,
    jobId: JOB_ID,
    organisationId: "11111111-1111-4111-8111-111111111111",
    sourceVersionId: "44444444-4444-4444-8444-444444444444",
    stage: "extract",
    executor: "local_box",
    parserGeneration: "v1",
    indexGeneration: 1,
    dataClass: "internal",
    leaseToken: "synthetic-lease-token-01",
    fence: 1,
    attempt: 1,
  },
  "/api/jobs/renew": { outcome: "renewed", expiresAt: "2026-12-25T00:15:00.000Z", fence: 1 },
  "/api/jobs/complete": { outcome: "completed", artifactCount: 1 },
};

/** One poll by a box set to `origin`, for a job whose document address is `url`. */
async function pollOnce(origin: string | undefined, url: string) {
  const events: BoxEvent[] = [];
  const downloads: string[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const target = String(input);
    const answer = target.startsWith(`${JOB_API}/api/jobs/`) ? JOB_ANSWERS[new URL(target).pathname] : undefined;
    if (answer !== undefined) return Response.json(answer);
    if (target === `${JOB_API}/api/jobs/object-url`) {
      const contentHash = createHash("sha256").update(SCAN).digest("hex");
      return Response.json({ found: true, url, expiresInSeconds: 60, contentHash });
    }
    downloads.push(target);
    return new Response(SCAN);
  });
  const outcome = await runBoxPullIteration(
    createBoxWorkerDeps({
      env: { TOI_JOB_API_BASE_URL: JOB_API, TOI_WORKER_TOKEN: "synthetic-token", TOI_OBJECT_ORIGIN: origin },
      extractor: {
        extract: async () => ({ outcome: "extracted", artifacts: [{ artifactIndex: 0, bodyText: "synthetic text" }] }),
      },
      log: (event) => events.push(event),
      fetchImpl,
    }),
  );
  return { outcome, events, downloads, fetchImpl };
}

const BAD_ORIGINS: [string, string][] = [
  ["not an address", "project-ref"],
  ["no scheme", "project-ref.storage.example.test"],
  ["plain http", "http://project-ref.storage.example.test"],
  ["a loopback look-alike over http", "http://localhost.example.test"],
  ["another scheme", "ftp://project-ref.storage.example.test"],
  ["a blob address", `blob:${STORAGE}/x`],
  ["a path", `${STORAGE}/storage/v1`],
  ["two slashes", `${STORAGE}//`],
  ["a query", `${STORAGE}?a=1`],
  ["an empty query", `${STORAGE}/?`],
  ["a fragment", `${STORAGE}#a`],
  ["user info", WITH_USER_INFO],
  ["empty user info", "https://@project-ref.storage.example.test"],
  ["a backslash", "https:\\\\project-ref.storage.example.test"],
  ["upper case", "https://Project-Ref.storage.example.test"],
  ["the default port", `${STORAGE}:443`],
  ["a non-ASCII host", "https://pr\u043eject-ref.storage.example.test"],
  ["two addresses", `${STORAGE},https://other.example.test`],
];

afterEach(() => vi.unstubAllGlobals());

describe("localbox — TOI_OBJECT_ORIGIN is required (#645)", () => {
  const ENV = { TOI_JOB_API_BASE_URL: JOB_API, TOI_WORKER_TOKEN: "synthetic-token", OCR_COMMAND: "synthetic-engine" };

  async function start(origin: string | undefined) {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const errors: string[] = [];
    const code = await runLocalboxCli({
      argv: ["--once"],
      env: { ...ENV, TOI_OBJECT_ORIGIN: origin },
      logEvent: () => undefined,
      writeError: (message) => errors.push(message),
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    return { code, errors };
  }

  it.each([undefined, "", "   "])("unset (%j): exit 1 before any request", async (origin) => {
    expect(await start(origin)).toEqual({ code: 1, errors: ["localbox cli: TOI_OBJECT_ORIGIN is unbound"] });
  });

  it.each(BAD_ORIGINS)("%s: exit 1 before any request, and the value is not printed", async (_label, origin) => {
    const { code, errors } = await start(origin);
    expect(code).toBe(1);
    expect(errors).toEqual([CLI_ENV_MESSAGES.invalid_object_origin]);
    expect(errors[0]).toContain("TOI_OBJECT_ORIGIN");
    expect(errors[0]).not.toContain(origin);
  });

  it.each([
    [STORAGE, STORAGE],
    [`  ${STORAGE}/  `, STORAGE],
    [`${STORAGE}:8443`, `${STORAGE}:8443`],
    ["http://127.0.0.1:54321", "http://127.0.0.1:54321"],
    ["http://localhost:54321", "http://localhost:54321"],
    ["http://[::1]:54321", "http://[::1]:54321"],
  ])("accepts %j", (origin, parsed) => {
    expect(resolveCliEnv({ ...ENV, TOI_OBJECT_ORIGIN: origin })).toMatchObject({
      ok: true,
      env: { TOI_OBJECT_ORIGIN: parsed },
    });
  });

  it.each([undefined, `${STORAGE}/storage/v1`])("a worker built without the CLI does not poll either (%j)", async (origin) => {
    const { outcome, events, fetchImpl } = await pollOnce(origin, `${STORAGE}${PATH}`);
    expect(outcome).toEqual({ action: "configuration_missing" });
    expect(events).toEqual([{ kind: "configuration_missing" }]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe("localbox — documents come only from the configured origin (#645)", () => {
  it.each([
    ["the origin itself", STORAGE, STORAGE],
    ["the same origin in upper case", STORAGE, STORAGE.toUpperCase()],
    ["the same origin with its default port written out", STORAGE, `${STORAGE}:443`],
    ["the configured port", `${STORAGE}:8443`, `${STORAGE}:8443`],
    ["the configured IPv4 loopback address", "http://127.0.0.1:54321", "http://127.0.0.1:54321"],
    ["the configured IPv6 loopback address", "http://[::1]:54321", "http://[::1]:54321"],
  ])("%s works", async (_label, origin, address) => {
    const { outcome, downloads } = await pollOnce(origin, `${address}${PATH}`);
    expect(outcome).toEqual({ action: "completed", artifactCount: 1 });
    expect(downloads).toEqual([`${address}${PATH}`]);
  });

  it.each([
    ["another https host", STORAGE, "https://other.example.test"],
    ["another project on the same service", STORAGE, "https://other-ref.storage.example.test"],
    ["another port", STORAGE, `${STORAGE}:8443`],
    ["the default port when another is configured", `${STORAGE}:8443`, STORAGE],
    ["the same host over http", STORAGE, STORAGE.replace("https:", "http:")],
    ["the origin as a prefix of another host", STORAGE, `${STORAGE}.other.example.test`],
    ["the origin as the end of another host", STORAGE, "https://xproject-ref.storage.example.test"],
    ["the origin as user info", STORAGE, `${STORAGE}@other.example.test`],
    ["user info on the right host", STORAGE, WITH_USER_INFO],
    ["a backslash before the right host", STORAGE, "https://other.example.test\\@project-ref.storage.example.test"],
    ["a trailing dot", STORAGE, `${STORAGE}.`],
    ["a look-alike letter", STORAGE, "https://pr\u043eject-ref.storage.example.test"],
    ["the same look-alike in punycode", STORAGE, new URL("https://pr\u043eject-ref.storage.example.test").origin],
    ["a blob address, whose parsed origin is the right one", STORAGE, `blob:${STORAGE}`],
    ["IPv4 loopback when the origin is a real one", STORAGE, "http://127.0.0.1:54321"],
    ["localhost when the origin is a real one", STORAGE, "http://localhost:54321"],
    ["IPv6 loopback when the origin is a real one", STORAGE, "http://[::1]:54321"],
    ["another loopback name", "http://127.0.0.1:54321", "http://localhost:54321"],
    ["another loopback port", "http://127.0.0.1:54321", "http://127.0.0.1:54322"],
    ["the job API, even when it is the configured origin", JOB_API, JOB_API],
  ])("%s is refused without a request, and the event names no address", async (_label, origin, address) => {
    const { outcome, events, downloads } = await pollOnce(origin, `${address}${PATH}`);
    expect(outcome).toEqual({ action: "object_unavailable", reason: "url_refused" });
    expect(downloads).toEqual([]);
    expect(events).toEqual([
      { kind: "leased", jobId: JOB_ID, attempt: 1, dataClass: "internal" },
      { kind: "object_url_refused", jobId: JOB_ID },
    ]);
  });

  it("still tells fetch to refuse a redirect", async () => {
    const { fetchImpl } = await pollOnce(STORAGE, `${STORAGE}${PATH}`);
    expect(fetchImpl).toHaveBeenCalledWith(`${STORAGE}${PATH}`, expect.objectContaining({ redirect: "error" }));
  });
});
