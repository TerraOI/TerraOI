import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { resolveBoxExtractor } from "./box-extractor";
import { runLocalboxCli } from "./cli";
import {
  JobApiTransportError,
  runBoxPullIteration,
  runBoxPullLoop,
  type BoxEvent,
  type BoxExtractorPort,
  type BoxJobApiPort,
  type BoxWorkerDeps,
  type ExtractorResult,
} from "./ocr-pull";

// What a broken OCR engine (#646) or a lost lease (#676) costs the queue. The commands below run in this machine's real
// shell: `sh` on CI, `cmd.exe` on Windows. Nothing here mocks node:child_process.

const JOB_ID = "33333333-3333-4333-8333-333333333333";
const WINDOWS = process.platform === "win32";
const NO_SUCH_PROGRAM = "toi-no-such-ocr-program-0001";

function fakeJobApi() {
  return {
    lease: vi.fn<BoxJobApiPort["lease"]>(async () => ({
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
    })),
    renew: vi.fn<BoxJobApiPort["renew"]>(async () => ({
      outcome: "renewed",
      expiresAt: "2026-12-24T00:15:00.000Z",
      fence: 1,
    })),
    objectUrl: vi.fn<BoxJobApiPort["objectUrl"]>(async () => ({
      found: true,
      url: "https://storage.example.test/signed",
      expiresInSeconds: 60,
      contentHash: createHash("sha256").update("synthetic scan").digest("hex"),
    })),
    complete: vi.fn<BoxJobApiPort["complete"]>(async () => ({ outcome: "completed", artifactCount: 1 })),
    abort: vi.fn<BoxJobApiPort["abort"]>(async () => ({ outcome: "aborted" })),
  };
}

function boxWith(extractor: BoxExtractorPort) {
  const jobApi = fakeJobApi();
  const events: BoxEvent[] = [];
  const deps: BoxWorkerDeps = {
    jobApi,
    credential: () => "synthetic-box-credential-0001",
    extractor,
    readObjectBytes: async () => ({ status: "ok", bytes: new TextEncoder().encode("synthetic scan") }),
    leaseSeconds: 900,
    maxObjectBytes: 1_024,
    log: (event) => events.push(event),
    now: () => 0,
  };
  return { deps, jobApi, events };
}

const boxRunning = (command: string) => boxWith(resolveBoxExtractor({ commandFromEnv: () => command }));

const EXTRACTED: ExtractorResult = { outcome: "extracted", artifacts: [{ artifactIndex: 0, bodyText: "synthetic text" }] };
const ENGINE_FAILED: ExtractorResult = { outcome: "unsupported", reason: "quality_failed", engineFailed: true };
const UNSUPPORTED: ExtractorResult = { outcome: "unsupported", reason: "unsupported_document" };

/** One result per job, in order. The loop is capped at the script's length unless it stops first. */
function boxScripted(...results: ExtractorResult[]) {
  let next = 0;
  const box = boxWith({ extract: async () => results[next++]! });
  const run = async () =>
    (await runBoxPullLoop(box.deps, { maxIterations: results.length, pollIntervalMs: 0, sleep: async () => undefined })).map(
      (outcome) => outcome.action,
    );
  return { ...box, run };
}

async function expectEngineUnavailable(command: string): Promise<void> {
  const { deps, jobApi, events } = boxRunning(command);
  const outcomes = await runBoxPullLoop(deps, { maxIterations: 3, pollIntervalMs: 0, sleep: async () => undefined });
  expect(outcomes).toEqual([{ action: "engine_unavailable" }]);
  expect(jobApi.lease).toHaveBeenCalledTimes(1);
  expect(jobApi.abort).not.toHaveBeenCalled();
  expect(jobApi.complete).not.toHaveBeenCalled();
  expect(events.at(-1)).toEqual({ kind: "engine_unavailable", jobId: JOB_ID });
}

async function expectDocumentFailed(command: string): Promise<void> {
  const { deps, jobApi, events } = boxRunning(command);
  expect(await runBoxPullIteration(deps)).toMatchObject({ action: "aborted", reason: "quality_failed" });
  expect(jobApi.abort).toHaveBeenCalledTimes(1);
  expect(events.some((event) => event.kind === "engine_unavailable")).toBe(false);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("localbox — an unavailable engine leaves the job for a retry (#646)", () => {
  it("exit 69 is the reserved 'engine unavailable' code on every system", async () => {
    await expectEngineUnavailable("exit 69");
  });

  it("a command the system refuses to spawn is an unavailable engine", async () => {
    // Node refuses a NUL byte before any process starts, on every system.
    await expectEngineUnavailable("ocr-engine\0");
  });

  it.runIf(WINDOWS)("Windows: a missing shell is a spawn error", async () => {
    vi.stubEnv("ComSpec", join(tmpdir(), "toi-no-such-shell.exe"));
    await expectEngineUnavailable("exit 0");
  });

  it.skipIf(WINDOWS)("off Windows: a missing program (exit 127) sends no abort", async () => {
    await expectEngineUnavailable(NO_SUCH_PROGRAM);
  });

  it.skipIf(WINDOWS)("off Windows: a file that is not executable (exit 126) sends no abort", async () => {
    const dir = mkdtempSync(join(tmpdir(), "toi-ocr-noexec-"));
    try {
      const file = join(dir, "engine.sh");
      writeFileSync(file, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
      await expectEngineUnavailable(`'${file}'`);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // Both systems' rules, checked on either one: the platform is set and the exit code is injected.
  it.each([
    ["linux", 69, "engine_unavailable"],
    ["linux", 126, "engine_unavailable"],
    ["linux", 127, "engine_unavailable"],
    ["linux", 1, "aborted"],
    ["win32", 69, "engine_unavailable"],
    ["win32", 126, "aborted"],
    ["win32", 127, "aborted"],
  ])("on %s, exit %i → %s", async (platform, exitCode, action) => {
    const real = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...real, value: platform });
    try {
      const { deps } = boxWith(
        resolveBoxExtractor({
          commandFromEnv: () => "synthetic-engine",
          run: async () => ({ exitCode, stdout: "", stderr: "" }),
        }),
      );
      expect((await runBoxPullIteration(deps)).action).toBe(action);
    } finally {
      Object.defineProperty(process, "platform", real);
    }
  });

  it("exit 1 still ends the job as quality_failed", async () => {
    await expectDocumentFailed("exit 1");
  });

  // cmd.exe reports a missing program as exit 1, so on Windows only the three-in-a-row stop or a
  // wrapper's exit 69 can tell it from a bad document. 126 and 127 mean nothing special there.
  it.runIf(WINDOWS).each([NO_SUCH_PROGRAM, "exit 126", "exit 127"])(
    "Windows: `%s` is a document failure",
    async (command) => {
      await expectDocumentFailed(command);
    },
  );

  it("a missing program costs at most three jobs in the loop, whatever the shell reports", async () => {
    const { deps, jobApi } = boxRunning(NO_SUCH_PROGRAM);
    const outcomes = await runBoxPullLoop(deps, { maxIterations: 6, pollIntervalMs: 0, sleep: async () => undefined });
    expect(outcomes.at(-1)).toEqual({ action: WINDOWS ? "engine_failing" : "engine_unavailable" });
    expect(jobApi.abort).toHaveBeenCalledTimes(WINDOWS ? 3 : 0);
  });
});

describe("localbox — three engine failures in a row stop the loop (#646)", () => {
  it("stops after the third, before a fourth lease", async () => {
    const box = boxScripted(ENGINE_FAILED, ENGINE_FAILED, ENGINE_FAILED, EXTRACTED);
    expect(await box.run()).toEqual(["aborted", "aborted", "aborted", "engine_failing"]);
    expect(box.jobApi.lease).toHaveBeenCalledTimes(3);
    expect(box.events.at(-1)).toEqual({ kind: "engine_failing", failures: 3 });
  });

  it.each(["ocr_command_timeout", "ocr_command_output_too_large"])("%s counts as a failure", async (message) => {
    const { deps, jobApi } = boxWith(
      resolveBoxExtractor({
        commandFromEnv: () => "synthetic-engine",
        run: async () => {
          throw new Error(message);
        },
      }),
    );
    const outcomes = await runBoxPullLoop(deps, { maxIterations: 6, pollIntervalMs: 0, sleep: async () => undefined });
    expect(outcomes.at(-1)).toEqual({ action: "engine_failing" });
    expect(jobApi.abort).toHaveBeenCalledTimes(3);
  });

  it("a real shell command that keeps failing stops it too", async () => {
    const { deps, jobApi } = boxRunning("exit 1");
    const outcomes = await runBoxPullLoop(deps, { maxIterations: 6, pollIntervalMs: 0, sleep: async () => undefined });
    expect(outcomes.at(-1)).toEqual({ action: "engine_failing" });
    expect(jobApi.abort).toHaveBeenCalledTimes(3);
  });

  // #550, second answer: exit 0 says nothing when the output cannot be used.
  const boxPrinting = (stdout: () => string) =>
    boxWith(
      resolveBoxExtractor({
        commandFromEnv: () => "synthetic-engine",
        run: async () => ({ exitCode: 0, stdout: stdout(), stderr: "" }),
      }),
    );
  const loopOf = async (deps: BoxWorkerDeps, maxIterations: number) =>
    (await runBoxPullLoop(deps, { maxIterations, pollIntervalMs: 0, sleep: async () => undefined })).map(
      (outcome) => outcome.action,
    );
  const GOOD_OUTPUT = JSON.stringify([{ artifactIndex: 0, bodyText: "synthetic text" }]);

  it.each(["", "synthetic words, not JSON", "[]", '{"artifacts":[]}', '[{"artifactIndex":0,"bodyText":""}]'])(
    "exit 0 with output %j: three in a row stop the loop before a fourth lease",
    async (stdout) => {
      const { deps, jobApi, events } = boxPrinting(() => stdout);
      expect(await loopOf(deps, 6)).toEqual(["aborted", "aborted", "aborted", "engine_failing"]);
      expect(jobApi.lease).toHaveBeenCalledTimes(3);
      expect(jobApi.abort.mock.calls.map(([call]) => call.reason)).toEqual(Array(3).fill("quality_failed"));
      expect(events.at(-1)).toEqual({ kind: "engine_failing", failures: 3 });
      expect(JSON.stringify(events)).not.toContain("synthetic words");
    },
  );

  // Off Windows a missing program before a pipe looks exactly like `exit 0`. `cmd.exe` reports 255 for it.
  it.each(["exit 0", `${NO_SUCH_PROGRAM} | sort`])("`%s` in the real shell costs three jobs, not the queue", async (command) => {
    const { deps, jobApi } = boxRunning(command);
    expect(await loopOf(deps, 6)).toEqual(["aborted", "aborted", "aborted", "engine_failing"]);
    expect(jobApi.abort).toHaveBeenCalledTimes(3);
  });

  it("a completed job between bad outputs resets the count, so one bad document never stops the box", async () => {
    const outputs = ["", "", GOOD_OUTPUT, "", "", GOOD_OUTPUT];
    const { deps } = boxPrinting(() => outputs.shift()!);
    expect(await loopOf(deps, 6)).toEqual(["aborted", "aborted", "completed", "aborted", "aborted", "completed"]);
  });

  // localbox/README.md tells wrapper authors to print the `quality_failed` form for a blank document.
  it.each(["unsupported_document", "quality_failed"])("an engine that itself refuses a document as %s has not failed", async (reason) => {
    const { deps, jobApi } = boxPrinting(() => JSON.stringify({ ok: false, abortReason: reason }));
    expect(await loopOf(deps, 4)).toEqual(["aborted", "aborted", "aborted", "aborted"]);
    expect(jobApi.abort.mock.calls.map(([call]) => call.reason)).toEqual(Array(4).fill(reason));
  });

  it.each(["completed", "already_completed"] as const)("a job that ends %s resets the count", async (outcome) => {
    const box = boxScripted(ENGINE_FAILED, ENGINE_FAILED, EXTRACTED, ENGINE_FAILED, ENGINE_FAILED, EXTRACTED);
    box.jobApi.complete.mockResolvedValue({ outcome, artifactCount: 1 });
    expect(await box.run()).toEqual(["aborted", "aborted", outcome, "aborted", "aborted", outcome]);
  });

  it("content the database refused neither counts nor resets, because the engine ran (#615)", async () => {
    const box = boxScripted(ENGINE_FAILED, EXTRACTED, ENGINE_FAILED, EXTRACTED, EXTRACTED, ENGINE_FAILED, EXTRACTED);
    box.jobApi.complete.mockResolvedValue({ outcome: "rejected" });
    expect(await box.run()).toEqual([...Array(6).fill("aborted"), "engine_failing"]);
  });

  it("an empty queue or another kind of abort neither counts nor resets", async () => {
    const box = boxScripted(ENGINE_FAILED, UNSUPPORTED, ENGINE_FAILED, UNSUPPORTED, ENGINE_FAILED, EXTRACTED);
    box.jobApi.lease.mockResolvedValueOnce(null);
    expect(await box.run()).toEqual(["no_work", "aborted", "aborted", "aborted", "aborted", "aborted", "engine_failing"]);
  });
});

describe("localbox — a lost lease costs one job, not the box (#676)", () => {
  const LOST = { outcome: "refused" } as const;

  it("a lease lost before the abort of refused content ends as lease_lost (#615)", async () => {
    const { deps, jobApi, events } = boxWith({ extract: async () => EXTRACTED });
    jobApi.complete.mockResolvedValue({ outcome: "rejected" });
    jobApi.abort.mockResolvedValue(LOST);
    jobApi.renew.mockResolvedValueOnce({ outcome: "renewed", expiresAt: "2026-12-24T00:15:00.000Z", fence: 1 });
    jobApi.renew.mockResolvedValue(LOST);
    expect(await runBoxPullIteration(deps)).toEqual({ action: "lease_lost" });
    expect(events.at(-1)).toEqual({ kind: "lease_lost", jobId: JOB_ID });
  });

  it("a job revoked during OCR sends no completion, and the next job runs after one poll interval", async () => {
    const { deps, jobApi } = boxScripted(EXTRACTED, EXTRACTED);
    jobApi.renew.mockResolvedValueOnce(LOST);
    const waits: number[] = [];
    const outcomes = await runBoxPullLoop(deps, {
      maxIterations: 2,
      pollIntervalMs: 15_000,
      sleep: async (ms) => {
        // The lost job is over by now, and nothing was sent for it.
        expect(jobApi.complete).not.toHaveBeenCalled();
        expect(jobApi.abort).not.toHaveBeenCalled();
        waits.push(ms);
      },
    });
    expect(outcomes.map((outcome) => outcome.action)).toEqual(["lease_lost", "completed"]);
    expect(waits).toEqual([15_000]);
    expect(jobApi.complete).toHaveBeenCalledTimes(1);
  });

  it("neither counts towards the three engine failures nor resets them", async () => {
    // The second job's engine fails too, but its abort is refused because the lease has gone.
    const box = boxScripted(ENGINE_FAILED, ENGINE_FAILED, ENGINE_FAILED, ENGINE_FAILED, EXTRACTED);
    box.jobApi.abort.mockResolvedValueOnce({ outcome: "aborted" }).mockResolvedValueOnce(LOST);
    box.jobApi.renew.mockResolvedValueOnce(LOST);
    expect(await box.run()).toEqual(["aborted", "lease_lost", "aborted", "aborted", "engine_failing"]);
  });

  it("a refused credential still stops the loop", async () => {
    const box = boxScripted(EXTRACTED, EXTRACTED);
    box.jobApi.renew.mockRejectedValueOnce(new JobApiTransportError("unauthorized"));
    expect(await box.run()).toEqual(["credential_refused"]);
  });

  it("--once still exits 2 on a lost lease", async () => {
    const { deps, jobApi } = boxScripted(EXTRACTED);
    jobApi.renew.mockResolvedValueOnce(LOST);
    const code = await runLocalboxCli({
      argv: ["--once"],
      env: {
        TOI_JOB_API_BASE_URL: "https://company1-staging.terraoi.app",
        TOI_WORKER_TOKEN: "synthetic-token",
        OCR_COMMAND: "synthetic-engine",
        TOI_OBJECT_ORIGIN: "https://project-ref.storage.example.test",
      },
      buildDeps: () => deps,
    });
    expect(code).toBe(2);
  });
});

describe("localbox/cli.ts — the engine's exit codes (#646)", () => {
  const ENV = {
    TOI_JOB_API_BASE_URL: "https://company1-staging.terraoi.app",
    TOI_WORKER_TOKEN: "synthetic-token",
    TOI_OBJECT_ORIGIN: "https://project-ref.storage.example.test",
  };

  it.each([undefined, "", "   "])("OCR_COMMAND %j: exit 1 and no lease", async (command) => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const errors: string[] = [];
    const code = await runLocalboxCli({
      argv: ["--once"],
      env: { ...ENV, OCR_COMMAND: command },
      logEvent: () => undefined,
      writeError: (message) => errors.push(message),
    });
    expect(code).toBe(1);
    expect(errors).toEqual(["localbox cli: OCR_COMMAND is unbound"]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["--once", ["--once"]],
    ["the loop", []],
  ])("an unavailable engine exits 2: %s", async (_label, argv) => {
    const { deps, jobApi } = boxRunning("exit 69");
    const code = await runLocalboxCli({
      argv,
      env: { ...ENV, OCR_COMMAND: "exit 69" },
      buildDeps: () => deps,
    });
    expect(code).toBe(2);
    expect(jobApi.abort).not.toHaveBeenCalled();
  });

  it("three failures in a row exit 2 through the uncapped loop", async () => {
    const { deps } = boxWith({ extract: async () => ENGINE_FAILED });
    const code = await runLocalboxCli({
      argv: ["--poll-interval-ms", "1"],
      env: { ...ENV, OCR_COMMAND: "synthetic-engine" },
      buildDeps: () => deps,
    });
    expect(code).toBe(2);
  });
});
