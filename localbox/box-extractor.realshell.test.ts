import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createDefaultCommandRunner } from "./box-extractor";

// The process-group kill against a real `sh` (#375 N1). box-extractor.test.ts mocks
// node:child_process for its whole file, so this check lives in its own file with no mock. Off
// Windows only: there the runner kills the shell alone and a grandchild can outlive it (known limit).

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

// The pid `sh` wrote, or undefined while the file is missing or partly written (#398 N1).
function readPid(pidFile: string): number | undefined {
  if (!existsSync(pidFile)) return undefined;
  const text = readFileSync(pidFile, "utf8");
  if (!/^\d+\n$/.test(text)) return undefined;
  const pid = Number(text.trim());
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

async function goneWithin(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isAlive(pid);
}

describe.skipIf(process.platform === "win32")(
  "localbox/box-extractor.ts — default runner kills a real shell's grandchild (T-211, #375 N1)",
  () => {
    let dir: string;
    let pidFile: string;
    let survivor: number | undefined;

    beforeEach(() => {
      dir = mkdtempSync(join(tmpdir(), "toi-ocr-kill-"));
      pidFile = join(dir, "grandchild.pid");
      survivor = undefined;
    });

    afterEach(() => {
      // A failed run must not leave a `sleep` behind on the CI box. When an assertion fails before
      // grandchildPid() runs, survivor is unset, so read the pid file directly (#398 N2). A passing
      // case removes the file once the pid is gone, so a reused pid is never signalled.
      const pid = survivor ?? readPid(pidFile);
      if (pid !== undefined && isAlive(pid)) process.kill(pid, "SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    });

    // The runner returns no output once it kills the run, so the grandchild's pid goes to a
    // test-owned file. `sleep` runs in the background, in the shell's process group. Poll for the
    // file rather than read it once: a loaded runner can be slow to show it (#398 N1).
    async function grandchildPid(): Promise<number> {
      const deadline = Date.now() + 2_000;
      let pid = readPid(pidFile);
      while (pid === undefined && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
        pid = readPid(pidFile);
      }
      expect(pid, `no pid in ${pidFile} within 2 s`).toBeDefined();
      survivor = pid;
      return pid as number;
    }

    // The grandchild is gone: forget it, so afterEach never signals a pid the OS has reused.
    function reaped(): void {
      survivor = undefined;
      rmSync(pidFile, { force: true });
    }

    it("on timeout, the background grandchild of the shell is killed with it", async () => {
      const run = createDefaultCommandRunner();
      await expect(
        run({
          command: `sleep 30 & echo $! > '${pidFile}'; wait`,
          stdin: new Uint8Array([1]),
          // The kill stops `sh` for good, so the pid must be written before the timeout fires: 2 s
          // leaves a loaded runner room to start `sh` (#398 N1).
          timeoutMs: 2_000,
        }),
      ).rejects.toThrow("ocr_command_timeout");

      const pid = await grandchildPid();
      expect(await goneWithin(pid, 3_000)).toBe(true);
      reaped();
    }, 10_000);

    it("on the output cap, the background grandchild of the shell is killed with it", async () => {
      const run = createDefaultCommandRunner({ maxOutputBytes: 1_024 });
      await expect(
        run({
          command: `sleep 30 & echo $! > '${pidFile}'; head -c 4096 /dev/zero; wait`,
          stdin: new Uint8Array([1]),
          // Far beyond the test timeout: only the output cap can settle this run in time.
          timeoutMs: 60_000,
        }),
      ).rejects.toThrow("ocr_command_output_too_large");

      const pid = await grandchildPid();
      expect(await goneWithin(pid, 3_000)).toBe(true);
      reaped();
    }, 10_000);
  },
);
