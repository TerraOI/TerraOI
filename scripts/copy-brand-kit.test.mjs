// T-103 / #118 / FAQ-0008: tests for scripts/copy-brand-kit.mjs, the prebuild copy of the kit's
// platform artwork into the git-ignored `public/brand/v<kit version>/`.
//
// Written before the module: the first run collects zero tests because the import fails, and that
// failure is what proves the assertions below are attached to something.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { brandAssetUrl } from "../src/platform/branding/brand-source.ts";
import { platformBrand } from "../src/platform/branding/kit-brand.ts";
import { BRAND_KIT_SUBDIRS, copyBrandKit } from "./copy-brand-kit.mjs";

let root;
let kitRoot;
let publicRoot;

function put(file, bytes) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, bytes);
}

function kit(config) {
  put(path.join(kitRoot, "02-system", "brand-config.json"), typeof config === "string" ? config : JSON.stringify(config));
  put(path.join(kitRoot, "01-identity", "svg", "terraoi-logo-color.svg"), '<svg xmlns="http://www.w3.org/2000/svg"/>');
  // A non-text byte sequence, so a text-mode copy would be caught.
  put(path.join(kitRoot, "01-identity", "png", "terraoi-logo-color.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0x0d, 0x0a]));
  put(path.join(kitRoot, "01-identity", "favicon", "favicon.ico"), Buffer.from([0, 0, 1, 0, 0xfe]));
  // Kit content that is not platform artwork and must never be served.
  put(path.join(kitRoot, "01-identity", "README.md"), "# identity");
  put(path.join(kitRoot, "01-identity", "templates", "letterhead.svg"), "<svg/>");
  put(path.join(kitRoot, "01-identity", "svg", "drafts", "nested.svg"), "<svg/>");
  put(path.join(kitRoot, "03-templates", "deck.svg"), "<svg/>");
  put(path.join(kitRoot, "examples", "customer", "logo.svg"), "<svg/>");
}

/** Every file under dir, as forward-slash paths relative to dir. */
function listFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join("/"))
    .sort();
}

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "copy-brand-kit-"));
  kitRoot = path.join(root, "brand", "terraoi-brand-kit");
  publicRoot = path.join(root, "public");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe("copyBrandKit", () => {
  it("copies 01-identity/{svg,png,favicon} into public/brand/v<version>/ byte-identical", () => {
    kit({ version: "1.0.0" });
    const result = copyBrandKit({ kitRoot, publicRoot });

    expect(result.version).toBe("1.0.0");
    expect(listFiles(path.join(publicRoot, "brand"))).toEqual([
      "v1.0.0/favicon/favicon.ico",
      "v1.0.0/png/terraoi-logo-color.png",
      "v1.0.0/svg/terraoi-logo-color.svg",
    ]);
    for (const rel of ["svg/terraoi-logo-color.svg", "png/terraoi-logo-color.png", "favicon/favicon.ico"]) {
      expect(readFileSync(path.join(publicRoot, "brand", "v1.0.0", rel))).toEqual(
        readFileSync(path.join(kitRoot, "01-identity", rel)),
      );
    }
  });

  it("copies only the three artwork folders", () => {
    expect([...BRAND_KIT_SUBDIRS]).toEqual(["svg", "png", "favicon"]);
    kit({ version: "1.0.0" });
    copyBrandKit({ kitRoot, publicRoot });
    const copied = listFiles(path.join(publicRoot, "brand"));
    for (const leaked of ["README.md", "letterhead.svg", "nested.svg", "deck.svg", "logo.svg"]) {
      expect(copied.some((p) => p.endsWith(`/${leaked}`))).toBe(false);
    }
  });

  it("removes stale files and older version folders under public/brand/", () => {
    kit({ version: "1.1.0" });
    put(path.join(publicRoot, "brand", "v1.0.0", "svg", "terraoi-logo-color.svg"), "<svg/>");
    put(path.join(publicRoot, "brand", "v1.1.0", "svg", "removed-from-kit.svg"), "<svg/>");
    put(path.join(publicRoot, "_headers"), "/brand/*\n");

    copyBrandKit({ kitRoot, publicRoot });

    expect(listFiles(path.join(publicRoot, "brand")).every((p) => p.startsWith("v1.1.0/"))).toBe(true);
    expect(existsSync(path.join(publicRoot, "brand", "v1.1.0", "svg", "removed-from-kit.svg"))).toBe(false);
    // Only public/brand/ is generated; the rest of public/ is untouched.
    expect(readFileSync(path.join(publicRoot, "_headers"), "utf8")).toBe("/brand/*\n");
  });

  it.each([
    ["a non-semver version", { version: "1.0" }],
    ["a path-traversing version", { version: "../../etc" }],
    ["a version with a suffix", { version: "1.0.0-beta" }],
    ["a numeric version", { version: 1 }],
    ["a missing version", {}],
    ["unparseable JSON", "{ not json"],
  ])("refuses %s and writes nothing", (_label, config) => {
    kit(config);
    put(path.join(publicRoot, "brand", "v1.0.0", "svg", "keep.svg"), "<svg/>");

    expect(() => copyBrandKit({ kitRoot, publicRoot })).toThrow(/brand-config\.json/);
    // A refused version leaves the previous copy exactly as it was.
    expect(listFiles(path.join(publicRoot, "brand"))).toEqual(["v1.0.0/svg/keep.svg"]);
  });

  it("refuses a kit with a missing artwork folder rather than shipping a partial copy", () => {
    kit({ version: "1.0.0" });
    rmSync(path.join(kitRoot, "01-identity", "favicon"), { recursive: true });
    expect(() => copyBrandKit({ kitRoot, publicRoot })).toThrow(/favicon/);
    expect(existsSync(path.join(publicRoot, "brand"))).toBe(false);
  });

  it("copies the real kit at its declared version", () => {
    const repo = path.resolve(import.meta.dirname, "..");
    const realKit = path.join(repo, "brand", "terraoi-brand-kit");
    const { version } = JSON.parse(readFileSync(path.join(realKit, "02-system", "brand-config.json"), "utf8"));
    const result = copyBrandKit({ kitRoot: realKit, publicRoot });
    expect(result.version).toBe(version);
    expect(existsSync(path.join(publicRoot, "brand", `v${version}`, "svg", "terraoi-logo-color.svg"))).toBe(true);
    expect(existsSync(path.join(publicRoot, "brand", `v${version}`, "favicon", "favicon.ico"))).toBe(true);
  });

  it("produces every file the platform brand's logo and favicon URLs name (#118)", () => {
    const { files, version } = copyBrandKit({
      kitRoot: path.resolve(import.meta.dirname, "..", "brand", "terraoi-brand-kit"),
      publicRoot,
    });
    const brand = platformBrand();
    for (const url of [brandAssetUrl(brand.logoPath), brandAssetUrl(brand.faviconPath)]) {
      // The URL is the path under public/, which is what the static-asset server resolves.
      expect(url).toMatch(/^\/brand\/v/);
      expect(files).toContain(url.replace(`/brand/v${version}/`, ""));
      expect(existsSync(path.join(publicRoot, url))).toBe(true);
    }
  });
});

describe("public/_headers", () => {
  it("serves /brand/* with the FAQ-0008 immutable Cache-Control and nosniff", () => {
    const repo = path.resolve(import.meta.dirname, "..");
    const text = readFileSync(path.join(repo, "public", "_headers"), "utf8");
    const lines = text.split(/\r?\n/);
    const start = lines.indexOf("/brand/*");
    expect(start).toBeGreaterThanOrEqual(0);
    const block = [];
    for (const line of lines.slice(start + 1)) {
      if (!/^\s+\S/.test(line)) break;
      block.push(line.trim());
    }
    // The same value the customer half sends (src/platform/branding/serve-brand-asset.ts).
    const source = readFileSync(path.join(repo, "src", "platform", "branding", "serve-brand-asset.ts"), "utf8");
    const customer = /BRAND_ASSET_CACHE_CONTROL = "([^"]+)"/.exec(source)?.[1];
    expect(customer).toBe("public, max-age=31536000, immutable");
    expect(block).toEqual([`Cache-Control: ${customer}`, "X-Content-Type-Options: nosniff"]);
  });
});
