import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { checkLanes, laneOf, parseChangedPaths, SHARED_FOLDERS, unownedFolders } from "./lanes.mjs";
import { parseCodeowners } from "./provenance.mjs";

describe("laneOf", () => {
  it("maps owned paths to their lane and shared paths to null", () => {
    expect(laneOf("src/platform/tenancy/host.ts")).toBe("lane-1-platform-experience");
    expect(laneOf("src/platform/gateway/chain.ts")).toBe("lane-2-knowledge-intelligence");
    expect(laneOf("supabase/migrations/0001_core.sql")).toBeNull();
    expect(laneOf("src/contracts/answer.ts")).toBeNull();
  });

  it("gives Lane 2 its HTTP route folders inside Lane 1's src/app/ (#11)", () => {
    expect(laneOf("src/app/api/jobs/route.ts")).toBe("lane-2-knowledge-intelligence");
    expect(laneOf("src/app/api/jobs/[id]/lease/route.ts")).toBe("lane-2-knowledge-intelligence");
    expect(laneOf("src/app/api/knowledge/review/route.ts")).toBe("lane-2-knowledge-intelligence");
  });

  it("keeps the rest of src/app/ in Lane 1, matching whole folder names only", () => {
    expect(laneOf("src/app/api/chat/route.ts")).toBe("lane-1-platform-experience");
    expect(laneOf("src/app/api/jobs-status/route.ts")).toBe("lane-1-platform-experience");
    expect(laneOf("src/app/(tenant)/knowledge/page.tsx")).toBe("lane-1-platform-experience");
  });
});

describe("checkLanes", () => {
  it("passes a single-lane PR with shared files", () => {
    expect(checkLanes(["src/app/page.tsx", "src/contracts/x.ts"]).ok).toBe(true);
  });
  it("fails a PR touching both lanes without the label", () => {
    const r = checkLanes(["src/app/page.tsx", "workers/ingest.ts"]);
    expect(r.ok).toBe(false);
    expect(r.lanes).toHaveLength(2);
  });
  it("passes a two-lane PR that carries the cross-lane label", () => {
    expect(checkLanes(["src/app/page.tsx", "workers/ingest.ts"], ["cross-lane"]).ok).toBe(true);
  });
});

describe("parseChangedPaths", () => {
  // The shape of `git diff --no-renames -z --name-only`: NUL-terminated, never C-quoted.
  it("splits NUL-separated output and keeps a non-ASCII path whole", () => {
    expect(parseChangedPaths("src/app/café.ts\0docs/a b.md\0")).toEqual(["src/app/café.ts", "docs/a b.md"]);
    expect(laneOf(parseChangedPaths("src/app/café.ts\0")[0])).toBe("lane-1-platform-experience");
  });
  it("returns no paths for an empty diff", () => expect(parseChangedPaths("")).toEqual([]));
  it("sees both sides of a move out of the other lane (a rename would print only the destination)", () => {
    // --no-renames reports the move as a delete plus an add, so the source path is listed too.
    const changed = parseChangedPaths("src/app/page.tsx\0src/platform/gateway/chain.ts\0src/platform/tenancy/chain.ts\0");
    expect(changed).toContain("src/platform/gateway/chain.ts");
    expect(checkLanes(changed).ok).toBe(false);
  });
});

describe("every platform module and service has an owner (#655)", () => {
  const patterns = parseCodeowners(readFileSync(".github/CODEOWNERS", "utf8"));
  const folders = ["src/platform/", "src/modules/"].flatMap((root) =>
    existsSync(root) ? readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => `${root}${e.name}/`) : []);
  it("each existing folder is in a lane, in CODEOWNERS or on the shared list", () => {
    expect(folders).toContain("src/platform/site/");
    expect(unownedFolders(folders, patterns)).toEqual([]);
  });
  it("names a new folder that is in none of them", () =>
    expect(unownedFolders([...folders, "src/platform/connectors/", "src/modules/uav/"], patterns)).toEqual(["src/platform/connectors/", "src/modules/uav/"]));
  it("accepts a folder on the shared list", () => expect(unownedFolders(["src/platform/connectors/"], [], ["src/platform/connectors/"])).toEqual([]));
  it("the shared list holds only folders that exist", () => expect(SHARED_FOLDERS.filter((f) => !existsSync(f))).toEqual([]));
});
