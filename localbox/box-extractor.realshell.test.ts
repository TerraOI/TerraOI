import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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
      // A failed run must not leave a `sleep` behind on the CI box.
      if (survivor !== undefined && isAlive(survivor)) process.kill(survivor, "SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    });

    // The runner returns no output once it kills the run, so the grandchild's pid goes to a
    // test-owned file. `sleep` runs in the background, in the shell's process group.
    function grandchildPid(): number {
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      expect(Number.isSafeInteger(pid) && pid > 0).toBe(true);
      survivor = pid;
      return pid;
    }

    it("on timeout, the background grandchild of the shell is killed with it", async () => {
      const run = createDefaultCommandRunner();
      await expect(
        run({
          command: `sleep 30 & echo $! > '${pidFile}'; wait`,
          stdin: new Uint8Array([1]),
          timeoutMs: 500,
        }),
      ).rejects.toThrow("ocr_command_timeout");

      const pid = grandchildPid();
      expect(await goneWithin(pid, 3_000)).toBe(true);
      survivor = undefined;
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

      const pid = grandchildPid();
      expect(await goneWithin(pid, 3_000)).toBe(true);
      survivor = undefined;
    }, 10_000);
  },
);
