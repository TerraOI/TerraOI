import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, posix, relative, sep } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * Three rules that only hold if something checks them on every commit:
 *
 * 1. plan §5.1 line 261: the brand mode is "tenant configuration, never an arbitrary public
 *    `?brand=` or cross-customer selector", and AGENTS.md §4.1 keeps the tenant out of headers -
 *    so nothing in `src/platform/branding/` may read a query string, a cookie or a header.
 * 2. brand/README.md rule 1 and FAQ-0001: only `src/platform/branding/` reads the kit sources.
 * 3. The brand is public data (plan §4.4). This module must not reach into identity or session
 *    code, because a surface that renders a brand should never be able to read a session.
 *
 * The scans below are the enforcement. A repository with no `src/platform/branding/` files would
 * pass them vacuously, so the last test asserts the module and its tests actually exist.
 */

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SRC = join(ROOT, "src");
const BRANDING = join(SRC, "platform", "branding");

function sourceFiles(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      found.push(...sourceFiles(full));
      continue;
    }
    if (/\.(ts|tsx)$/.test(name)) found.push(relative(ROOT, full).split(sep).join("/"));
  }
  return found;
}

const brandingFiles = sourceFiles(BRANDING);
const brandingCode = brandingFiles.filter((p) => !p.includes(".test."));
const allSource = sourceFiles(SRC);

describe("the brand mode never comes from the request (plan §5.1)", () => {
  it.each([
    "searchParams",
    "URLSearchParams",
    "cookies(",
    "headers(",
    "?brand=",
    "brand=",
    "x-tenant",
    "x-org",
    "x-brand",
    "x-organisation",
  ])("does not mention %s anywhere in src/platform/branding", (marker) => {
    for (const file of brandingCode) {
      expect(readFileSync(join(ROOT, file), "utf8"), file).not.toContain(marker);
    }
  });
});

describe("only this module reads the kit (brand/README.md rule 1, FAQ-0001)", () => {
  it("has no import of brand/terraoi-brand-kit outside src/platform/branding", () => {
    for (const file of allSource) {
      if (file.startsWith("src/platform/branding/")) continue;
      const text = readFileSync(join(ROOT, file), "utf8");
      expect(text, file).not.toMatch(/brand\/terraoi-brand-kit/);
    }
  });

  it("reads the kit sources exactly once, through one file", () => {
    const readers = brandingCode.filter((file) => readFileSync(join(ROOT, file), "utf8").includes("brand-config.json"));
    expect(readers).toEqual(["src/platform/branding/kit-brand.ts"]);
  });
});

/**
 * Every module specifier a file names: `import … from`, `export … from`, a bare `import "x"`,
 * a dynamic `import("x")` and `require("x")`, in single or double quotes (#341 review N1).
 */
export function importSpecifiers(text: string): string[] {
  const patterns = [
    /\bfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  const found: string[] = [];
  for (const re of patterns) for (const m of text.matchAll(re)) found.push(m[1] as string);
  return found;
}

/** Resolves an alias (`@/…`) or relative specifier to a repo path; package names stay as they are. */
export function resolveSpecifier(fromFile: string, spec: string): string {
  if (spec.startsWith("@/")) return posix.normalize(`src/${spec.slice(2)}`);
  if (spec.startsWith(".")) return posix.normalize(posix.join(posix.dirname(fromFile), spec));
  return spec;
}

const POSTGREST_BASE = "src/platform/chat/postgrest-base";
const FORBIDDEN_FROM_BRANDING = ["src/platform/identity", "src/platform/gateway", "src/platform/chat", "src/app", "src/components"];

/** The repo paths a branding file may not reach. The one chat exception is the import-free helper. */
export function forbiddenBrandingImports(fromFile: string, text: string): string[] {
  return importSpecifiers(text)
    .map((spec) => resolveSpecifier(fromFile, spec).replace(/\.(ts|tsx)$/, ""))
    .filter((path) => path !== POSTGREST_BASE)
    .filter((path) => FORBIDDEN_FROM_BRANDING.some((root) => path === root || path.startsWith(`${root}/`)));
}

describe("a surface that renders a brand cannot read a session", () => {
  it("imports nothing from identity, chat, app, components or gateway, however the path is written", () => {
    for (const file of brandingCode) {
      expect(forbiddenBrandingImports(file, readFileSync(join(ROOT, file), "utf8")), file).toEqual([]);
    }
  });

  it("the import check sees every spelling of a forbidden import (#341 review N1)", () => {
    const file = "src/platform/branding/brand-source.ts";
    for (const line of [
      'import { x } from "@/platform/chat/adapters";',
      "import { x } from '../chat/adapters';",
      'import { x } from "../identity/session";',
      'import { x } from "../gateway/call";',
      'import { x } from "../../app/layout";',
      'import { x } from "../../components/brand";',
      'export { x } from "@/platform/identity/adapters";',
      'import "../chat/adapters";',
      'const m = await import("@/platform/identity/session");',
      "const m = require('../gateway/call');",
    ]) {
      expect(forbiddenBrandingImports(file, line), line).not.toEqual([]);
    }
    expect(forbiddenBrandingImports(file, 'import { chatPostgrestBase } from "@/platform/chat/postgrest-base";')).toEqual([]);
    expect(forbiddenBrandingImports(file, 'import { chatPostgrestBase } from "../chat/postgrest-base";')).toEqual([]);
    expect(forbiddenBrandingImports(file, 'import { z } from "zod";')).toEqual([]);
  });

  it("the one chat module branding may import has no imports of its own (#341 review N2)", () => {
    const text = readFileSync(join(ROOT, `${POSTGREST_BASE}.ts`), "utf8");
    expect(importSpecifiers(text)).toEqual([]);
  });

  it("never touches the filesystem or node builtins, because this runs on Workers", () => {
    for (const file of brandingCode) {
      expect(readFileSync(join(ROOT, file), "utf8"), file).not.toMatch(/from "node:/);
    }
  });
});

describe("the module exists", () => {
  it("has implementation files and a test file per rule group", () => {
    expect(brandingCode.length).toBeGreaterThanOrEqual(4);
    // Main already has 10 branding test files; this PR adds `brand-modes.test.ts` → 11.
    expect(brandingFiles.filter((p) => p.includes(".test."))).toHaveLength(11);
  });
});
