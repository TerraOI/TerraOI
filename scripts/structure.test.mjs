import { describe, expect, it } from "vitest";
import { REQUIRED_FILES, checkStructure, parsePathList, splitReadable } from "./structure.mjs";

const read = () => "Status: ready";
const ok = [...REQUIRED_FILES, "src/app/page.tsx", "docs/tasks/T-101-host-resolver.md", "docs/status/2026-W45.md"];

describe("checkStructure", () => {
  it("accepts a well-organized tree", () => expect(checkStructure(ok, read)).toEqual([]));
  it("rejects unknown top-level folders", () =>
    expect(checkStructure([...ok, "misc/notes.txt"], read)[0]).toMatch(/top-level/));
  it("reports missing required files", () =>
    expect(checkStructure(ok.filter((p) => p !== "docs/README.md"), read)[0]).toMatch(/docs\/README.md/));
  it("rejects junk files", () =>
    expect(checkStructure([...ok, "brand/.DS_Store", "src/.env.local"], read)).toHaveLength(2));
  it("allows .env.example", () => expect(checkStructure([...ok, "src/.env.example"], read)).toEqual([]));
  it("enforces naming in docs folders", () => {
    expect(checkStructure([...ok, "docs/tasks/task101.md"], read)[0]).toMatch(/T-123/);
    expect(checkStructure([...ok, "docs/status/week45.md"], read)[0]).toMatch(/YYYY-Www/);
  });
  it("accepts a split packet with one letter, and nothing longer", () => {
    expect(checkStructure([...ok, "docs/tasks/T-111b-collection-admin-rpc.md"], read)).toEqual([]);
    expect(checkStructure([...ok, "docs/tasks/T-111bc-x.md"], read)[0]).toMatch(/T-123/);
  });
  it("rejects unknown platform modules", () =>
    expect(checkStructure([...ok, "src/platform/misc/x.ts"], read)[0]).toMatch(/unknown platform module/));
  it("allows src/proxy.ts and its tests and nothing else directly under src/ (ADR-0006)", () => {
    expect(checkStructure([...ok, "src/proxy.ts"], read)).toEqual([]);
    // The proxy entry must sit at the src/ root, so its tests are colocated with it.
    expect(checkStructure([...ok, "src/proxy.ts", "src/proxy.test.ts", "src/proxy.loopback.test.ts"], read)).toEqual([]);
    // Next 16 renamed middleware.ts to proxy.ts; the old name is a drift signal, not a synonym.
    expect(checkStructure([...ok, "src/middleware.ts"], read)[0]).toMatch(/directly under src/);
    expect(checkStructure([...ok, "src/notes.ts"], read)[0]).toMatch(/directly under src/);
  });
  it("rejects a new folder under src/", () => {
    expect(checkStructure([...ok, "src/lib/helper.ts"], read)).toEqual([
      "src/lib/helper.ts: 'lib' is not an allowed folder under src/ (app, components, contracts, platform, modules; see docs/REPO-STRUCTURE.md)",
    ]);
    expect(checkStructure([...ok, "src/utils/deep/tenant.ts"], read)[0]).toMatch(/'utils' is not an allowed folder under src\//);
    expect(checkStructure([...ok, "src/.cache/x.ts"], read)[0]).toMatch(/'\.cache' is not an allowed folder under src\//);
    // Every folder REPO-STRUCTURE.md names, including modules/ before it has a file.
    const named = ["src/app/page.tsx", "src/components/chat/panel.tsx", "src/contracts/tenancy.ts", "src/platform/chat/store.ts", "src/modules/uav/index.ts"];
    expect(checkStructure([...ok, ...named], read)).toEqual([]);
  });
  it("rejects a loose file under src/platform/", () => {
    expect(checkStructure([...ok, "src/platform/loose-file.ts"], read)).toEqual([
      "src/platform/loose-file.ts: a file may not sit directly under src/platform/; it belongs in a module folder (see docs/REPO-STRUCTURE.md)",
    ]);
    expect(checkStructure([...ok, "src/platform/README.md"], read)[0]).toMatch(/directly under src\/platform\//);
    expect(checkStructure([...ok, "src/platform/chat/store.ts"], read)).toEqual([]);
  });
  it("rejects a migration in a sub-folder", () => {
    expect(checkStructure([...ok, "supabase/migrations/archive/20261110090000_tenancy_core.sql"], read)).toEqual([
      "supabase/migrations/archive/20261110090000_tenancy_core.sql: a migration must sit directly in supabase/migrations/, not in a sub-folder",
    ]);
    expect(checkStructure([...ok, "supabase/migrations/a/b/20261110090000_x.SQL"], read)[0]).toMatch(/not in a sub-folder/);
    expect(checkStructure([...ok, "supabase/migrations/20261110090000_tenancy_core.sql", "supabase/migrations/.gitkeep"], read)).toEqual([]);
  });
  it("requires a status line in task packets", () =>
    expect(checkStructure(ok, () => "no status")[0]).toMatch(/Status/));
  it("skips archived plans", () =>
    expect(checkStructure([...ok, "docs/plan/archive/old-notes.md"], read)).toEqual([]));
  it("refuses a committed copy of the generated public/brand/ (FAQ-0008)", () => {
    expect(checkStructure([...ok, "public/brand/v1.0.0/svg/terraoi-logo-color.svg"], read)).toEqual([
      "public/brand/v1.0.0/svg/terraoi-logo-color.svg: public/brand/ is generated at build from brand/ and must not be committed (FAQ-0008)",
    ]);
    expect(checkStructure([...ok, "public/_headers"], read)).toEqual([]);
  });
  it("refuses CONTROL_PLANE_DB in wrangler.jsonc (ADR-0012)", () => {
    const withBinding = [...ok, "wrangler.jsonc"];
    const clean = (p) => (/(^|\/)wrangler\.jsonc$/.test(p) ? '{ "vars": {} }\n' : "Status: ready");
    const dirty = (p) =>
      /(^|\/)wrangler\.jsonc$/.test(p)
        ? '{ "hyperdrive": [{ "binding": "CONTROL_PLANE_DB", "id": "x" }] }\n'
        : "Status: ready";
    expect(checkStructure(withBinding, clean)).toEqual([]);
    expect(checkStructure(withBinding, dirty)[0]).toMatch(/CONTROL_PLANE_DB/);
    expect(checkStructure([...ok, "workers/wrangler.jsonc"], dirty)[0]).toMatch(/CONTROL_PLANE_DB/);
  });
});

describe("parsePathList", () => {
  // The shape of `git ls-files -z`: NUL-terminated, never C-quoted.
  it("splits NUL-separated output and keeps a non-ASCII path whole", () =>
    expect(parsePathList("README.md\0src/app/café.ts\0docs/a b.md\0")).toEqual(["README.md", "src/app/café.ts", "docs/a b.md"]));
  it("returns no paths for empty output", () => expect(parsePathList("")).toEqual([]));
});

describe("splitReadable", () => {
  const canRead = (p) => !p.startsWith("gone/");
  it("keeps readable paths and reports nothing", () =>
    expect(splitReadable(["README.md", "src/app/café.ts"], [], canRead)).toEqual({
      paths: ["README.md", "src/app/café.ts"],
      problems: [],
    }));
  it("drops a tracked file deleted in the working tree without a problem", () =>
    expect(splitReadable(["README.md", "gone/old.md"], ["gone/old.md"], canRead)).toEqual({ paths: ["README.md"], problems: [] }));
  it("reports a listed path that cannot be read and is not a working-tree deletion", () => {
    const r = splitReadable(["README.md", "gone/café.md"], ["gone/old.md"], canRead);
    expect(r.paths).toEqual(["README.md"]);
    expect(r.problems).toHaveLength(1);
    expect(r.problems[0]).toMatch(/^gone\/café\.md: .*cannot be read/);
  });
});
