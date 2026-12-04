import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";

import { describe, expect, it, vi } from "vitest";

// The default runner's only seam is `spawn`; a fake child keeps these tests off the real shell.
const spawnMock = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn: spawnMock }));

import {
  asPullLoopExtractor,
  createCommandBoxExtractor,
  createDefaultCommandRunner,
  createFixedBoxExtractor,
  createUnavailableBoxExtractor,
  DEFAULT_OCR_COMMAND_MAX_OUTPUT_BYTES,
  resolveBoxExtractor,
  type BoxExtractorPort,
  type CommandRunner,
} from "./box-extractor";
import type { ArtifactInput } from "./ocr-pull";

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly stderr = new EventEmitter();
  readonly stdin = Object.assign(new EventEmitter(), { end: vi.fn() });
  readonly kill = vi.fn(() => true);
}

function nextFakeChild(): FakeChild {
  const child = new FakeChild();
  spawnMock.mockReturnValueOnce(child);
  return child;
}

const VERSION_ID = "44444444-4444-4444-8444-444444444444";
const ONE_ARTIFACT: ArtifactInput[] = [
  {
    artifactIndex: 0,
    bodyText: "synthetic OCR text with page locator",
    locator: { page: 1 },
    confidence: 0.84,
  },
];

describe("localbox/box-extractor.ts — BoxExtractorPort (T-211 PR-3f)", () => {
  it("embeds no secrets, no service-role, and does not write document bytes to disk", () => {
    const source = readFileSync(new URL("./box-extractor.ts", import.meta.url), "utf8");
    expect(source).not.toMatch(/SERVICE_ROLE|service_role|SUPABASE_SERVICE/);
    expect(source).not.toMatch(/createSignedUrl|object\/sign/);
    expect(source).not.toMatch(/writeFile|appendFile|mkdir|createWriteStream|mkdtemp|tmpdir/);
    // Credentials and OCR command values are never stringified into logs.
    expect(source).not.toMatch(/console\.(log|info|warn|error|debug)/);
  });

  it("createUnavailableBoxExtractor always aborts with a closed reason", async () => {
    const port = createUnavailableBoxExtractor();
    const result = await port.extract({
      bytes: new TextEncoder().encode("synthetic scanned page"),
      mediaType: "application/pdf",
      sourceVersionId: VERSION_ID,
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected abort");
    expect(["unsupported_document", "quality_failed"]).toContain(result.abortReason);
  });

  it("createFixedBoxExtractor is a deterministic test double", async () => {
    const okPort = createFixedBoxExtractor({ ok: true, artifacts: ONE_ARTIFACT });
    await expect(
      okPort.extract({
        bytes: new Uint8Array([1, 2, 3]),
        mediaType: "image/png",
        sourceVersionId: VERSION_ID,
      }),
    ).resolves.toEqual({ ok: true, artifacts: ONE_ARTIFACT });

    const failPort = createFixedBoxExtractor({
      ok: false,
      abortReason: "quality_failed",
      notes: ["engine_refused"],
    });
    await expect(
      failPort.extract({
        bytes: new Uint8Array([1]),
        mediaType: "image/jpeg",
        sourceVersionId: VERSION_ID,
      }),
    ).resolves.toEqual({
      ok: false,
      abortReason: "quality_failed",
      notes: ["engine_refused"],
    });
  });

  it("createCommandBoxExtractor is unavailable when OCR_COMMAND is unbound", async () => {
    const port = createCommandBoxExtractor({
      commandFromEnv: () => undefined,
    });
    const result = await port.extract({
      bytes: new TextEncoder().encode("%PDF-1.4"),
      mediaType: "application/pdf",
      sourceVersionId: VERSION_ID,
    });
    expect(result).toEqual({
      ok: false,
      abortReason: "unsupported_document",
      notes: ["ocr_command_unbound"],
    });
  });

  it("createCommandBoxExtractor refuses an empty command string", async () => {
    const run = vi.fn<CommandRunner>();
    const port = createCommandBoxExtractor({
      commandFromEnv: () => "   ",
      run,
    });
    const result = await port.extract({
      bytes: new Uint8Array([0xff, 0xd8, 0xff]),
      mediaType: "image/jpeg",
      sourceVersionId: VERSION_ID,
    });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("expected abort");
    expect(result.abortReason).toBe("unsupported_document");
    expect(run).not.toHaveBeenCalled();
  });

  it("createCommandBoxExtractor invokes the runner with stdin bytes when bound", async () => {
    const bytes = new TextEncoder().encode("synthetic image bytes");
    const run = vi.fn<CommandRunner>(async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        artifacts: ONE_ARTIFACT,
      }),
      stderr: "",
    }));
    const port = createCommandBoxExtractor({
      commandFromEnv: () => "ocr-engine --json",
      run,
      timeoutMs: 5_000,
    });
    const result = await port.extract({
      bytes,
      mediaType: "image/png",
      sourceVersionId: VERSION_ID,
    });
    expect(result).toEqual({ ok: true, artifacts: ONE_ARTIFACT });
    expect(run).toHaveBeenCalledTimes(1);
    const call = run.mock.calls[0]![0];
    expect(call.command).toBe("ocr-engine --json");
    expect(call.stdin).toEqual(bytes);
    expect(call.timeoutMs).toBe(5_000);
    // Runner request is command/stdin/timeout only — never a credential env bag.
    expect(Object.keys(call).sort()).toEqual(["command", "stdin", "timeoutMs"]);
  });

  it("createCommandBoxExtractor aborts quality_failed when the command exits non-zero", async () => {
    const port = createCommandBoxExtractor({
      commandFromEnv: () => "ocr-engine",
      run: async () => ({ exitCode: 2, stdout: "", stderr: "engine boom detail must not leak" }),
    });
    const result = await port.extract({
      bytes: new Uint8Array([1]),
      mediaType: "image/png",
      sourceVersionId: VERSION_ID,
    });
    expect(result).toEqual({
      ok: false,
      abortReason: "quality_failed",
      notes: ["ocr_command_failed"],
    });
    expect(JSON.stringify(result)).not.toContain("boom");
  });

  it("createCommandBoxExtractor aborts quality_failed on malformed engine JSON", async () => {
    const port = createCommandBoxExtractor({
      commandFromEnv: () => "ocr-engine",
      run: async () => ({ exitCode: 0, stdout: "not-json", stderr: "" }),
    });
    const result = await port.extract({
      bytes: new Uint8Array([1]),
      mediaType: "image/png",
      sourceVersionId: VERSION_ID,
    });
    expect(result).toEqual({
      ok: false,
      abortReason: "quality_failed",
      notes: ["ocr_output_malformed"],
    });
  });

  it("createCommandBoxExtractor aborts quality_failed when the runner times out or throws", async () => {
    const port = createCommandBoxExtractor({
      commandFromEnv: () => "ocr-engine",
      run: async () => {
        throw new Error("spawn ETIMEDOUT must not leak into notes");
      },
    });
    const result = await port.extract({
      bytes: new Uint8Array([1]),
      mediaType: "image/png",
      sourceVersionId: VERSION_ID,
    });
    expect(result).toEqual({
      ok: false,
      abortReason: "quality_failed",
      notes: ["ocr_command_unavailable"],
    });
    expect(JSON.stringify(result)).not.toContain("ETIMEDOUT");
  });

  it("asPullLoopExtractor maps engine success and abort into the pull-loop shape", async () => {
    const engine: BoxExtractorPort = createFixedBoxExtractor({ ok: true, artifacts: ONE_ARTIFACT });
    const loop = asPullLoopExtractor(engine);
    const extracted = await loop.extract({
      payload: {
        jobId: "33333333-3333-4333-8333-333333333333",
        organisationId: "11111111-1111-4111-8111-111111111111",
        sourceVersionId: VERSION_ID,
        stage: "extract",
        executor: "local_box",
        dataClass: "client_confidential",
        parserGeneration: "v1",
        indexGeneration: 1,
        attempt: 1,
        leaseToken: "synthetic-lease-token-01",
        issuedAt: "2026-11-24T00:00:00.000Z",
      },
      url: "http://127.0.0.1/bytes/x",
      bytes: new TextEncoder().encode("%PDF-1.4 synthetic"),
    });
    expect(extracted).toEqual({ outcome: "extracted", artifacts: ONE_ARTIFACT });

    const aborting = asPullLoopExtractor(
      createFixedBoxExtractor({ ok: false, abortReason: "unsupported_document" }),
    );
    const unsupported = await aborting.extract({
      payload: {
        jobId: "33333333-3333-4333-8333-333333333333",
        organisationId: "11111111-1111-4111-8111-111111111111",
        sourceVersionId: VERSION_ID,
        stage: "extract",
        executor: "local_box",
        dataClass: "client_confidential",
        parserGeneration: "v1",
        indexGeneration: 1,
        attempt: 1,
        leaseToken: "synthetic-lease-token-01",
        issuedAt: "2026-11-24T00:00:00.000Z",
      },
      url: "http://127.0.0.1/bytes/x",
      bytes: new Uint8Array([0xff, 0xd8, 0xff]),
    });
    expect(unsupported).toEqual({ outcome: "unsupported", reason: "unsupported_document" });
  });

  it("resolveBoxExtractor returns unavailable when OCR_COMMAND is unset", async () => {
    const loop = resolveBoxExtractor({ commandFromEnv: () => undefined });
    const result = await loop.extract({
      payload: {
        jobId: "33333333-3333-4333-8333-333333333333",
        organisationId: "11111111-1111-4111-8111-111111111111",
        sourceVersionId: VERSION_ID,
        stage: "extract",
        executor: "local_box",
        dataClass: "internal",
        parserGeneration: "v1",
        indexGeneration: 1,
        attempt: 1,
        leaseToken: "synthetic-lease-token-01",
        issuedAt: "2026-11-24T00:00:00.000Z",
      },
      url: "http://127.0.0.1/bytes/x",
      bytes: new TextEncoder().encode("scan"),
    });
    expect(result).toEqual({
      outcome: "unsupported",
      reason: "unsupported_document",
      notes: ["ocr_command_unbound"],
    });
  });
});

describe("localbox/box-extractor.ts — default command runner output cap (T-211, #281 N1)", () => {
  it("caps OCR output at 64 MiB by default", () => {
    expect(DEFAULT_OCR_COMMAND_MAX_OUTPUT_BYTES).toBe(64 * 1024 * 1024);
  });

  it("kills the child and rejects once stdout and stderr together pass the cap", async () => {
    const child = nextFakeChild();
    const run = createDefaultCommandRunner({ maxOutputBytes: 8 });
    const pending = run({ command: "ocr-engine", stdin: new Uint8Array([1]), timeoutMs: 1_000 });

    child.stdout.emit("data", Buffer.from("12345"));
    child.stderr.emit("data", Buffer.from("6789"));

    await expect(pending).rejects.toThrow("ocr_command_output_too_large");
    expect(child.kill).toHaveBeenCalledTimes(1);
    // Output still arriving after the refusal is dropped, not counted again: no second kill.
    // The close a killed child emits is replayed to mirror the real sequence; the rejected promise
    // cannot settle again, so the kill count is what this checks.
    child.stdout.emit("data", Buffer.from("more"));
    child.emit("close", 0);
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("the cap refusal clears its timeout, so no timer outlives the run", async () => {
    vi.useFakeTimers();
    try {
      const child = nextFakeChild();
      const run = createDefaultCommandRunner({ maxOutputBytes: 4 });
      const pending = run({ command: "ocr-engine", stdin: new Uint8Array([1]), timeoutMs: 60_000 });
      expect(vi.getTimerCount()).toBe(1);

      child.stdout.emit("data", Buffer.from("12345"));

      await expect(pending).rejects.toThrow("ocr_command_output_too_large");
      expect(vi.getTimerCount()).toBe(0);
      expect(child.kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the runner built with no options is capped at the default ceiling", async () => {
    const child = nextFakeChild();
    const run = createDefaultCommandRunner();
    const pending = run({ command: "ocr-engine", stdin: new Uint8Array([1]), timeoutMs: 60_000 });
    pending.catch(() => undefined);

    // One shared allocation, emitted twice, puts the run exactly at the default cap.
    const half = Buffer.alloc(DEFAULT_OCR_COMMAND_MAX_OUTPUT_BYTES / 2);
    child.stdout.emit("data", half);
    child.stderr.emit("data", half);
    expect(child.kill).not.toHaveBeenCalled();

    child.stdout.emit("data", Buffer.from("x"));

    await expect(pending).rejects.toThrow("ocr_command_output_too_large");
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("the command extractor's default runner (no injected run) applies the default cap", async () => {
    const child = nextFakeChild();
    const port = createCommandBoxExtractor({
      commandFromEnv: () => "ocr-engine",
      // Far beyond the test timeout: only the output cap can settle this run in time.
      timeoutMs: 60_000,
    });
    const pending = port.extract({
      bytes: new TextEncoder().encode("synthetic scanned page"),
      mediaType: "application/pdf",
      sourceVersionId: VERSION_ID,
    });

    const half = Buffer.alloc(DEFAULT_OCR_COMMAND_MAX_OUTPUT_BYTES / 2);
    child.stdout.emit("data", half);
    child.stderr.emit("data", half);
    expect(child.kill).not.toHaveBeenCalled();
    child.stdout.emit("data", Buffer.from("x"));

    await expect(pending).resolves.toEqual({
      ok: false,
      abortReason: "quality_failed",
      notes: ["ocr_command_unavailable"],
    });
    expect(spawnMock).toHaveBeenLastCalledWith("ocr-engine", expect.anything());
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it("returns output that is exactly at the cap", async () => {
    const child = nextFakeChild();
    const run = createDefaultCommandRunner({ maxOutputBytes: 8 });
    const pending = run({ command: "ocr-engine", stdin: new Uint8Array([1]), timeoutMs: 1_000 });

    child.stdout.emit("data", Buffer.from("[1,2,3]"));
    child.stderr.emit("data", Buffer.from("x"));
    child.emit("close", 0);

    await expect(pending).resolves.toEqual({ exitCode: 0, stdout: "[1,2,3]", stderr: "x" });
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("an over-cap engine aborts the job as quality_failed without echoing its output", async () => {
    const child = nextFakeChild();
    const port = createCommandBoxExtractor({
      commandFromEnv: () => "ocr-engine",
      run: createDefaultCommandRunner({ maxOutputBytes: 4 }),
      // Far beyond the test timeout: only the output cap can settle this run in time.
      timeoutMs: 60_000,
    });
    const pending = port.extract({
      bytes: new TextEncoder().encode("synthetic scanned page"),
      mediaType: "application/pdf",
      sourceVersionId: VERSION_ID,
    });

    child.stdout.emit("data", Buffer.from("synthetic document words"));

    const result = await pending;
    expect(result).toEqual({
      ok: false,
      abortReason: "quality_failed",
      notes: ["ocr_command_unavailable"],
    });
    expect(JSON.stringify(result)).not.toContain("synthetic document words");
    expect(child.kill).toHaveBeenCalledTimes(1);
  });
});
