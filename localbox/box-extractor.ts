import { spawn, type ChildProcess } from "node:child_process";

import {
  type AbortReason,
  type ArtifactInput,
  type BoxExtractorPort as PullLoopExtractor,
  type ExtractorInput,
  type ExtractorResult,
  MAX_ARTIFACT_NOTES,
} from "./ocr-pull";

/**
 * Local-box OCR extraction behind an injected port (T-211 PR-3f, plan §13 / F32).
 *
 * The pull loop in `ocr-pull.ts` already turns leased object bytes into a complete/abort. This
 * module is the **engine seam**: bytes in, artifact set or a closed abort reason out — with no
 * npm OCR dependency, no service-role key, and no disk persistence of document bytes.
 *
 * OWNER installs whatever binary they trust and points `OCR_COMMAND` at it. The CLI refuses to start
 * without it (#646); as a second guard, the default port aborts as `unsupported_document` so a job is
 * never silently completed empty.
 */

export type BoxExtractOk = { ok: true; artifacts: ArtifactInput[] };
/** What an engine may report. The pull loop alone compares hashes, so an engine cannot claim a mismatch (#613). */
type EngineAbortReason = Exclude<AbortReason, "content_hash_mismatch">;
export type BoxExtractAbort = { ok: false; abortReason: EngineAbortReason; notes?: string[] };
/** The engine itself cannot run, so the job must not be aborted (#646). */
export type BoxExtractEngineUnavailable = { ok: false; engineUnavailable: true; abortReason?: undefined };
export type BoxExtractResult = BoxExtractOk | BoxExtractAbort | BoxExtractEngineUnavailable;

/**
 * Engine-level port: media type + version id + bytes. The pull loop adapts this via
 * `asPullLoopExtractor` / `resolveBoxExtractor`.
 */
export interface BoxExtractorPort {
  extract(input: {
    bytes: Uint8Array;
    mediaType: string;
    sourceVersionId: string;
  }): Promise<BoxExtractResult>;
}

export type CommandRunRequest = {
  command: string;
  stdin: Uint8Array;
  timeoutMs: number;
};

export type CommandRunResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
};

export type CommandRunner = (request: CommandRunRequest) => Promise<CommandRunResult>;

/**
 * Default ceiling for an OWNER-installed OCR binary; long enough for a long manual (#763). The box does not
 * renew its lease while the engine runs, so this must stay well below `DEFAULT_LEASE_SECONDS`.
 */
export const DEFAULT_OCR_COMMAND_TIMEOUT_MS = 600_000;

/** Reserved for a site's wrapper script to say "the engine is unavailable" on any system (EX_UNAVAILABLE). */
export const OCR_ENGINE_UNAVAILABLE_EXIT_CODE = 69;

/**
 * The notes for a run that crashed (non-zero exit), was stopped on a timeout or the output cap, or
 * exited 0 with empty or unreadable output (#550). Each counts towards the stop after three failures.
 */
const ENGINE_FAILED_NOTE = "ocr_command_failed";
const ENGINE_STOPPED_NOTE = "ocr_command_unavailable";
const OUTPUT_MALFORMED_NOTE = "ocr_output_malformed";
const ENGINE_FAILURE_NOTES: readonly string[] = [ENGINE_FAILED_NOTE, ENGINE_STOPPED_NOTE, OUTPUT_MALFORMED_NOTE];

/** The command never started. Fixed text: the system's own message can carry the command line. */
export class OcrCommandSpawnError extends Error {
  constructor() {
    super("ocr_command_spawn_failed");
    this.name = "OcrCommandSpawnError";
  }
}

/**
 * Whether an exit code says the engine is missing, not that this document failed. Off Windows, `sh`
 * exits 126 for a file it may not execute and 127 for one it cannot find. `cmd.exe` reports a missing
 * program as a plain 1, so there only the reserved code can say it.
 */
function exitMeansEngineUnavailable(exitCode: number | null): boolean {
  if (exitCode === OCR_ENGINE_UNAVAILABLE_EXIT_CODE) return true;
  return process.platform !== "win32" && (exitCode === 126 || exitCode === 127);
}

const ABORT_REASONS: readonly EngineAbortReason[] = [
  "abandoned_by_worker",
  "source_revoked",
  "unsupported_document",
  "object_missing",
  "quality_failed",
  "operator_cancel",
  "clearance_refused",
];

function isAbortReason(value: unknown): value is EngineAbortReason {
  return typeof value === "string" && (ABORT_REASONS as readonly string[]).includes(value);
}

/**
 * Always abort. Used when no OWNER engine is configured, and as the fail-closed default.
 */
export function createUnavailableBoxExtractor(
  reason: "unsupported_document" | "quality_failed" = "unsupported_document",
): BoxExtractorPort {
  return {
    async extract() {
      return {
        ok: false,
        abortReason: reason,
        notes: ["ocr_engine_unavailable"],
      };
    },
  };
}

/**
 * Deterministic test double: returns a fixed result regardless of input bytes.
 */
export function createFixedBoxExtractor(result: BoxExtractResult): BoxExtractorPort {
  return {
    async extract() {
      if (result.ok) {
        return { ok: true, artifacts: result.artifacts };
      }
      if (result.abortReason === undefined) return { ok: false, engineUnavailable: true };
      return {
        ok: false,
        abortReason: result.abortReason,
        ...(result.notes === undefined ? {} : { notes: [...result.notes] }),
      };
    },
  };
}

/**
 * Plan §16 (Forms/OCR row): "scanned page OCR low confidence surfaced". A row the engine scores
 * strictly below this threshold is stored with `OCR_LOW_CONFIDENCE_NOTE`, so the artifact carries
 * a named flag and not only a bare number. Builder-chosen, not an owner ruling: 0.6 on the 0..1
 * scale the artifact home stores, which is the common "60" cut-off for unreliable OCR words.
 */
export const OCR_LOW_CONFIDENCE_THRESHOLD = 0.6;
export const OCR_LOW_CONFIDENCE_NOTE = "ocr_low_confidence";

/**
 * Adds the low-confidence note once. An engine list exactly at `MAX_ARTIFACT_NOTES` gives up its
 * last note so the row is not refused as `notes_shape` only because of the flag; the flag outranks
 * it. A list already over the cap is left over it, and the pull loop still refuses it.
 */
function withLowConfidenceNote(notes: readonly string[] | undefined): string[] {
  const kept = notes === undefined ? [] : [...notes];
  if (kept.includes(OCR_LOW_CONFIDENCE_NOTE)) return kept;
  if (kept.length === MAX_ARTIFACT_NOTES) kept.pop();
  kept.push(OCR_LOW_CONFIDENCE_NOTE);
  return kept;
}

function parseArtifactRow(value: unknown): ArtifactInput | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  const artifactIndex = row["artifactIndex"];
  const bodyText = row["bodyText"];
  if (typeof artifactIndex !== "number" || !Number.isInteger(artifactIndex) || artifactIndex < 0) {
    return undefined;
  }
  if (typeof bodyText !== "string" || bodyText.length < 1) return undefined;
  const artifact: ArtifactInput = { artifactIndex, bodyText };
  if (row["locator"] !== undefined) {
    if (typeof row["locator"] !== "object" || row["locator"] === null || Array.isArray(row["locator"])) {
      return undefined;
    }
    artifact.locator = row["locator"] as Record<string, unknown>;
  }
  if (row["confidence"] !== undefined) {
    if (typeof row["confidence"] !== "number") return undefined;
    artifact.confidence = row["confidence"];
  }
  if (row["notes"] !== undefined) {
    if (!Array.isArray(row["notes"]) || !row["notes"].every((n) => typeof n === "string")) {
      return undefined;
    }
    artifact.notes = row["notes"] as string[];
  }
  if (artifact.confidence !== undefined && artifact.confidence < OCR_LOW_CONFIDENCE_THRESHOLD) {
    artifact.notes = withLowConfidenceNote(artifact.notes);
  }
  return artifact;
}

function parseEngineStdout(stdout: string): BoxExtractResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    return { ok: false, abortReason: "quality_failed", notes: [OUTPUT_MALFORMED_NOTE] };
  }

  // Accept either `{ artifacts: [...] }` or a bare artifact array.
  let rows: unknown;
  if (Array.isArray(parsed)) {
    rows = parsed;
  } else if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
    const record = parsed as Record<string, unknown>;
    if (record["ok"] === false) {
      const reason = record["abortReason"];
      if (isAbortReason(reason)) {
        const notes = record["notes"];
        if (notes === undefined) return { ok: false, abortReason: reason };
        if (!Array.isArray(notes) || !notes.every((n) => typeof n === "string")) {
          return { ok: false, abortReason: "quality_failed", notes: [OUTPUT_MALFORMED_NOTE] };
        }
        return { ok: false, abortReason: reason, notes: notes as string[] };
      }
      return { ok: false, abortReason: "quality_failed", notes: [OUTPUT_MALFORMED_NOTE] };
    }
    rows = record["artifacts"];
  } else {
    return { ok: false, abortReason: "quality_failed", notes: [OUTPUT_MALFORMED_NOTE] };
  }

  if (!Array.isArray(rows) || rows.length < 1) {
    return { ok: false, abortReason: "quality_failed", notes: [OUTPUT_MALFORMED_NOTE] };
  }
  const artifacts: ArtifactInput[] = [];
  for (const row of rows) {
    const artifact = parseArtifactRow(row);
    if (artifact === undefined) {
      return { ok: false, abortReason: "quality_failed", notes: [OUTPUT_MALFORMED_NOTE] };
    }
    artifacts.push(artifact);
  }
  return { ok: true, artifacts };
}

/**
 * Ceiling on what an OWNER-installed OCR binary may write to stdout and stderr together. Past it
 * the child is killed and the run rejects, which `createCommandBoxExtractor` already turns into a
 * `quality_failed` abort: a runaway engine must not exhaust the box's memory (#281 N1).
 */
export const DEFAULT_OCR_COMMAND_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

export interface DefaultCommandRunnerOptions {
  /**
   * Combined stdout + stderr byte ceiling; default `DEFAULT_OCR_COMMAND_MAX_OUTPUT_BYTES`. Must be
   * a positive whole number: NaN would disable the cap and zero or less would refuse every run.
   */
  maxOutputBytes?: number;
}

/**
 * Stops a timed-out or over-cap run, including anything the shell started. `OCR_COMMAND` runs
 * through a shell, so a piped or compound command leaves grandchildren that a signal to the shell
 * alone does not reach. Off Windows the shell is spawned `detached`, so it leads its own process
 * group, and the whole group gets SIGKILL. On Windows there are no process groups: only the shell
 * is killed, as before, and a grandchild can outlive it (a known limit; no `taskkill` tree kill).
 */
function killProcessTree(child: ChildProcess): void {
  const pid = child.pid;
  if (process.platform !== "win32" && pid !== undefined) {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch (error) {
      // ESRCH: the group already exited. Anything else falls back to the shell alone.
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    }
  }
  child.kill("SIGKILL");
}

/**
 * In-memory stdin → stdout spawn. No temp files; stdout/stderr stay in process memory, bounded by
 * `maxOutputBytes`, and are never logged here (document words must not reach a box log).
 */
export function createDefaultCommandRunner(opts: DefaultCommandRunnerOptions = {}): CommandRunner {
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_OCR_COMMAND_MAX_OUTPUT_BYTES;
  if (!Number.isSafeInteger(maxOutputBytes) || maxOutputBytes <= 0) {
    throw new RangeError("maxOutputBytes must be a positive whole number of bytes");
  }
  return ({ command, stdin, timeoutMs }) =>
    new Promise<CommandRunResult>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = spawn(command, {
          shell: true,
          windowsHide: true,
          // Its own process group off Windows, so `killProcessTree` reaches the whole pipeline. Not
          // `unref()`ed: the close handler below must still settle a normal run.
          detached: process.platform !== "win32",
          stdio: ["pipe", "pipe", "pipe"],
        });
      } catch {
        // Node throws some spawn failures (a command line that is too long) and emits the others.
        reject(new OcrCommandSpawnError());
        return;
      }
      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      let outputBytes = 0;
      let settled = false;

      // Kill the tree and stop reading: a grandchild that somehow survives cannot feed more output.
      const stop = () => {
        killProcessTree(child);
        child.stdout?.destroy();
        child.stderr?.destroy();
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        stop();
        reject(new Error("ocr_command_timeout"));
      }, timeoutMs);

      const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
        // Once settled (timeout, cap, error) nothing more is held in memory.
        if (settled) return;
        outputBytes += chunk.length;
        if (outputBytes > maxOutputBytes) {
          settled = true;
          clearTimeout(timer);
          stdoutChunks.length = 0;
          stderrChunks.length = 0;
          stop();
          reject(new Error("ocr_command_output_too_large"));
          return;
        }
        chunks.push(chunk);
      };
      child.stdout?.on("data", collect(stdoutChunks));
      child.stderr?.on("data", collect(stderrChunks));
      child.on("error", () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new OcrCommandSpawnError());
      });
      child.on("close", (exitCode) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({
          exitCode,
          stdout: Buffer.concat(stdoutChunks).toString("utf8"),
          stderr: Buffer.concat(stderrChunks).toString("utf8"),
        });
      });

      child.stdin?.on("error", () => {
        // Broken pipe after early exit — close handler settles the promise.
      });
      child.stdin?.end(Buffer.from(stdin));
    });
}

export interface CommandBoxExtractorOptions {
  /** Read once per extract; default `() => process.env.OCR_COMMAND`. */
  commandFromEnv?: () => string | undefined;
  /** Injectable process runner; default shells out with stdin bytes only. */
  run?: CommandRunner;
  timeoutMs?: number;
}

/**
 * Shell adapter stub: when `OCR_COMMAND` is unbound → unavailable abort; when bound, invoke the
 * OWNER-installed binary with document bytes on stdin and parse JSON artifacts from stdout.
 */
export function createCommandBoxExtractor(opts: CommandBoxExtractorOptions = {}): BoxExtractorPort {
  const commandFromEnv = opts.commandFromEnv ?? (() => process.env["OCR_COMMAND"]);
  const run = opts.run ?? createDefaultCommandRunner();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_OCR_COMMAND_TIMEOUT_MS;

  return {
    async extract(input) {
      const raw = commandFromEnv();
      const command = typeof raw === "string" ? raw.trim() : "";
      if (command.length === 0) {
        return {
          ok: false,
          abortReason: "unsupported_document",
          notes: ["ocr_command_unbound"],
        };
      }

      // mediaType / sourceVersionId are authority for the engine contract; the default shell
      // adapter does not forward them as argv (avoids shell injection). OWNER binaries that need
      // them should read a wrapper script via OCR_COMMAND.
      void input.mediaType;
      void input.sourceVersionId;

      let ran: CommandRunResult;
      try {
        ran = await run({ command, stdin: input.bytes, timeoutMs });
      } catch (cause) {
        if (cause instanceof OcrCommandSpawnError) return { ok: false, engineUnavailable: true };
        return {
          ok: false,
          abortReason: "quality_failed",
          notes: [ENGINE_STOPPED_NOTE],
        };
      }

      if (exitMeansEngineUnavailable(ran.exitCode)) return { ok: false, engineUnavailable: true };
      if (ran.exitCode !== 0) {
        return {
          ok: false,
          abortReason: "quality_failed",
          notes: [ENGINE_FAILED_NOTE],
        };
      }
      return parseEngineStdout(ran.stdout);
    },
  };
}

function sniffMediaType(bytes: Uint8Array): string {
  if (bytes.length >= 5) {
    const head = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!, bytes[4]!);
    if (head.startsWith("%PDF-")) return "application/pdf";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "image/png";
  }
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0x00) ||
      (bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0x00 && bytes[3] === 0x2a))
  ) {
    return "image/tiff";
  }
  return "application/octet-stream";
}

function mapEngineResult(result: BoxExtractResult): ExtractorResult {
  if (result.ok) {
    return { outcome: "extracted", artifacts: result.artifacts };
  }
  const reason = result.abortReason;
  if (reason === undefined) return { outcome: "engine_unavailable" };
  const engineFailed = result.notes?.some((note) => ENGINE_FAILURE_NOTES.includes(note)) === true;
  switch (reason) {
    case "abandoned_by_worker":
    case "source_revoked":
    case "unsupported_document":
    case "object_missing":
    case "quality_failed":
    case "operator_cancel":
    case "clearance_refused":
      return {
        outcome: "unsupported",
        reason,
        ...(result.notes === undefined || result.notes.length === 0
          ? {}
          : { notes: [...result.notes] }),
        ...(engineFailed ? { engineFailed } : {}),
      };
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

/**
 * Adapt the engine port to the pull-loop injector (`ocr-pull.BoxExtractorPort`).
 */
export function asPullLoopExtractor(engine: BoxExtractorPort): PullLoopExtractor {
  return {
    async extract(input: ExtractorInput): Promise<ExtractorResult> {
      const result = await engine.extract({
        bytes: input.bytes,
        mediaType: sniffMediaType(input.bytes),
        sourceVersionId: input.payload.sourceVersionId,
      });
      return mapEngineResult(result);
    },
  };
}

export interface ResolveBoxExtractorOptions {
  commandFromEnv?: () => string | undefined;
  run?: CommandRunner;
  timeoutMs?: number;
}

/**
 * Production wiring hook: command adapter when `OCR_COMMAND` is set, otherwise unavailable.
 * Returns the pull-loop extractor shape so `createBoxWorkerDeps` can take it directly.
 */
export function resolveBoxExtractor(opts: ResolveBoxExtractorOptions = {}): PullLoopExtractor {
  const commandFromEnv = opts.commandFromEnv ?? (() => process.env["OCR_COMMAND"]);
  const raw = commandFromEnv();
  const bound = typeof raw === "string" && raw.trim().length > 0;
  const engine = bound
    ? createCommandBoxExtractor({
        commandFromEnv,
        ...(opts.run === undefined ? {} : { run: opts.run }),
        ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      })
    : createCommandBoxExtractor({ commandFromEnv: () => undefined });
  return asPullLoopExtractor(engine);
}
