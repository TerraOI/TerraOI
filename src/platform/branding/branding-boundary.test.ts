import { readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { fileURLToPath } from "node:url";
import { join, posix, relative, sep } from "node:path";

import ts from "typescript";
import { describe, expect, it } from "vitest";

/**
 * Three rules that only hold if something checks them on every commit:
 *
 * 1. plan §5.1 line 261: the brand mode is "tenant configuration, never an arbitrary public
 *    `?brand=` or cross-customer selector", and AGENTS.md §4.1 keeps the tenant out of headers -
 *    so nothing in `src/platform/branding/` may read a query string, a cookie or a header.
 * 2. brand/README.md rule 1 and FAQ-0001: only `src/platform/branding/` reads the kit sources.
 * 3. The brand is public data (plan §4.4). This module must not reach into identity or session
 *    code, because a surface that renders a brand should never be able to read a session. That
 *    holds transitively (#345): a branding file may not import a module that itself loads one.
 *
 * The scans below are the enforcement. A repository with no `src/platform/branding/` files would
 * pass them vacuously, so the last test asserts the module and its tests actually exist.
 */

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const SRC = join(ROOT, "src");
const BRANDING = join(SRC, "platform", "branding");

/**
 * Every JS/TS flavour a bundler resolves, so a `.mts` or `.cjs` helper is scanned too (#341 R2 N1).
 * Case-insensitive, because a `.TS` file is still loaded on a case-insensitive filesystem (#345).
 */
const SOURCE_FILE = /\.(c|m)?(t|j)sx?$/i;
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"];

/**
 * Non-code files allowed under `src/platform/branding/` (#345 hardening 2). Empty: every file there
 * is code. An extensionless file next to a `.d.ts`, or any other file a bundler might load, fails.
 */
const BRANDING_DATA_EXTENSIONS: readonly string[] = [];
/** Finder metadata: never committed (.gitignore), never importable as code, often present locally. */
const OS_METADATA_FILES = new Set([".DS_Store"]);

function allFiles(dir: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) {
      found.push(...allFiles(full));
      continue;
    }
    found.push(relative(ROOT, full).split(sep).join("/"));
  }
  return found;
}

const sourceFiles = (dir: string): string[] => allFiles(dir).filter((path) => SOURCE_FILE.test(path));

/** The files under the branding folder that are neither code nor an allow-listed data file. */
function unscannedFiles(paths: readonly string[]): string[] {
  return paths.filter((path) => {
    const name = posix.basename(path);
    if (OS_METADATA_FILES.has(name) || SOURCE_FILE.test(name)) return false;
    return !BRANDING_DATA_EXTENSIONS.includes(posix.extname(name).toLowerCase());
  });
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

/** Stands in for an `import()` or `require()` whose argument is not a plain string literal. */
const NON_LITERAL = "<non-literal module specifier>";
/** Stands in for a use of `import.meta` that could load a module, e.g. `import.meta.glob(…)` (#345). */
const IMPORT_META_LOADER = "<import.meta call or alias>";
const MARKERS = new Set([NON_LITERAL, IMPORT_META_LOADER]);

/** The only `import.meta` properties branding-reachable code may read; neither loads a module. */
const IMPORT_META_READS = new Set(["url", "env"]);

interface ModuleReference {
  spec: string;
  /** Erased at compile time: `import type`, all-`type` named imports, type-level `import("x")`. */
  typeOnly: boolean;
}

/** Wrappers that leave the wrapped value unchanged: `(x)`, `x as T`, `x satisfies T`, `x!`, `<T>x`, `(0, x)`. */
function isTransparentWrapper(parent: ts.Node, child: ts.Node): boolean {
  return (
    ts.isParenthesizedExpression(parent) ||
    ts.isAsExpression(parent) ||
    ts.isSatisfiesExpression(parent) ||
    ts.isNonNullExpression(parent) ||
    ts.isTypeAssertionExpression(parent) ||
    (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.CommaToken && parent.right === child)
  );
}

/** Climbs out of transparent wrappers; the result is what the surrounding code actually uses. */
function outermostWrapper(node: ts.Node): ts.Node {
  let outer = node;
  while (isTransparentWrapper(outer.parent, outer)) outer = outer.parent;
  return outer;
}

/** True when `import.meta` is only read as `import.meta.url` or `import.meta.env…`, never called. */
function isPlainImportMetaRead(meta: ts.MetaProperty): boolean {
  const access = meta.parent;
  if (!ts.isPropertyAccessExpression(access) || access.expression !== meta) return false;
  if (!IMPORT_META_READS.has(access.name.text)) return false;
  let outer: ts.Node = access;
  for (;;) {
    outer = outermostWrapper(outer);
    const parent = outer.parent;
    if ((ts.isPropertyAccessExpression(parent) || ts.isElementAccessExpression(parent)) && parent.expression === outer) {
      outer = parent;
      continue;
    }
    return !(ts.isCallExpression(parent) && parent.expression === outer);
  }
}

/**
 * Every module a file names, read from the TypeScript syntax tree rather than with regexes, so
 * comments, line breaks and escape sequences cannot hide a path (#341 Round 2 B1):
 * `import`/`export … from`, a bare `import "x"`, `import x = require("x")`, type-level
 * `import("x")`, a dynamic `import("x")` and `require("x")`, including a wrapped callee such as
 * `(0, require)("x")` (#345). A dynamic import or require whose argument is not a plain string
 * literal, and any other use of `require` (an alias, `require.call`), is reported as NON_LITERAL;
 * an `import.meta` use other than reading `url` or `env` is reported as IMPORT_META_LOADER. Both
 * always fail the boundary.
 */
function moduleReferences(text: string, fileName = "file.ts"): ModuleReference[] {
  const source = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true);
  const found: ModuleReference[] = [];
  const literal = (node: ts.Node | undefined): string =>
    node !== undefined && (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) ? node.text : NON_LITERAL;
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const named = clause?.namedBindings;
      const allTypeNames =
        clause !== undefined &&
        clause.name === undefined &&
        named !== undefined &&
        ts.isNamedImports(named) &&
        named.elements.length > 0 &&
        named.elements.every((element) => element.isTypeOnly);
      found.push({ spec: literal(node.moduleSpecifier), typeOnly: clause?.isTypeOnly === true || allTypeNames });
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) {
      const named = node.exportClause;
      const allTypeNames =
        named !== undefined &&
        ts.isNamedExports(named) &&
        named.elements.length > 0 &&
        named.elements.every((element) => element.isTypeOnly);
      found.push({ spec: literal(node.moduleSpecifier), typeOnly: node.isTypeOnly || allTypeNames });
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      found.push({ spec: literal(node.moduleReference.expression), typeOnly: node.isTypeOnly });
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      found.push({ spec: literal(node.argument.literal), typeOnly: true });
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      found.push({ spec: literal(node.arguments[0]), typeOnly: false });
    } else if (ts.isIdentifier(node) && node.text === "require") {
      // `import x = require("x")` holds a keyword, not this identifier, so every hit here is code.
      const outer = outermostWrapper(node);
      const call = outer.parent;
      const direct = ts.isCallExpression(call) && call.expression === outer;
      found.push({ spec: direct ? literal(call.arguments[0]) : NON_LITERAL, typeOnly: false });
    } else if (ts.isMetaProperty(node) && node.keywordToken === ts.SyntaxKind.ImportKeyword) {
      if (!isPlainImportMetaRead(node)) found.push({ spec: IMPORT_META_LOADER, typeOnly: false });
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

const importSpecifiers = (text: string, fileName = "file.ts"): string[] =>
  moduleReferences(text, fileName).map((reference) => reference.spec);

/**
 * Global or module augmentations, and any `interface ImportMeta`: the way to type a call such as
 * `import.meta.glob(…)` past the compiler (#345 hardening 4). Branding code has no need for either.
 */
function augmentations(text: string): string[] {
  const source = ts.createSourceFile("file.ts", text, ts.ScriptTarget.Latest, true);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isModuleDeclaration(node)) found.push(`declare ${node.name.getText(source)}`);
    if (ts.isInterfaceDeclaration(node) && node.name.text === "ImportMeta") found.push("interface ImportMeta");
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

/** A bare npm package name, optionally scoped, optionally with a subpath (npm naming rules). */
const PACKAGE_NAME = /^(@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(\/[a-z0-9._~@/-]*)?$/;

type SpecifierKind = "relative" | "alias" | "builtin" | "package" | "forbidden";

/**
 * Anything that is not relative, not `@/…`, not `node:…` and not a bare package name is forbidden
 * (#345 hardening 3): `/src/…` resolves from the project root under Vite, and a URL, another scheme,
 * a `#` subpath import or a backslash path can point anywhere.
 */
function specifierKind(spec: string): SpecifierKind {
  if (spec.includes("\\")) return "forbidden";
  if (spec === "." || spec === ".." || spec.startsWith("./") || spec.startsWith("../")) return "relative";
  if (spec.startsWith("@/")) return "alias";
  if (spec.startsWith("node:")) return "builtin";
  return PACKAGE_NAME.test(spec) ? "package" : "forbidden";
}

/** Resolves an alias (`@/…`) or relative specifier to a repo path; package names stay as they are. */
function resolveSpecifier(fromFile: string, spec: string): string {
  if (spec.startsWith("@/")) return posix.normalize(`src/${spec.slice(2)}`);
  if (spec.startsWith(".")) return posix.normalize(posix.join(posix.dirname(fromFile), spec));
  return spec;
}

const POSTGREST_BASE = "src/platform/chat/postgrest-base";
const FORBIDDEN_FROM_BRANDING = ["src/platform/identity", "src/platform/gateway", "src/platform/chat", "src/app", "src/components"];

/**
 * A repo path branding may not reach, compared case-insensitively because `../Identity/session`
 * loads identity code on a case-insensitive filesystem. A path outside the repository is refused
 * too. The one chat exception is the import-free helper.
 */
function isForbiddenPath(path: string): boolean {
  const bare = path.toLowerCase().replace(SOURCE_FILE, "");
  if (bare === POSTGREST_BASE) return false;
  if (bare === ".." || bare.startsWith("../") || bare.startsWith("/")) return true;
  return FORBIDDEN_FROM_BRANDING.some((root) => bare === root || bare.startsWith(`${root}/`));
}

/** Why a specifier named by a branding file breaks the boundary, or undefined when it does not. */
function specifierProblem(fromFile: string, spec: string): string | undefined {
  if (MARKERS.has(spec)) return spec;
  const kind = specifierKind(spec);
  if (kind === "forbidden") return `${spec} (not relative, @/ or a package name)`;
  if (kind === "package" || kind === "builtin") return undefined;
  const path = resolveSpecifier(fromFile, spec);
  return isForbiddenPath(path) ? `${spec} (reaches ${path})` : undefined;
}

/** The imports, type-only ones included, by which a branding file itself breaks the boundary. */
function forbiddenBrandingImports(fromFile: string, text: string): string[] {
  return importSpecifiers(text, fromFile).flatMap((spec) => specifierProblem(fromFile, spec) ?? []);
}

/** Returns a repo file's text, or undefined when there is no such file. Injectable for self-tests. */
type SourceReader = (repoPath: string) => string | undefined;

const readRepoFile: SourceReader = (repoPath) => {
  const full = join(ROOT, repoPath);
  try {
    return statSync(full).isFile() ? readFileSync(full, "utf8") : undefined;
  } catch {
    return undefined;
  }
};

/** Data a value import may name without the walk following it: kit-brand reads the kit's JSON. */
const WALK_DATA_EXTENSIONS = new Set([".json"]);

/** The source file a bundler loads for a repo path: as written, `.js` → `.ts`, `+ext`, `/index.ext`. */
function resolveModuleFile(path: string, read: SourceReader): string | undefined {
  const candidates: string[] = [];
  if (SOURCE_FILE.test(path)) {
    candidates.push(path);
    const js = /\.(c|m)?js(x?)$/i.exec(path);
    if (js !== null) {
      const stem = path.slice(0, js.index);
      candidates.push(`${stem}.${js[1] ?? ""}ts${js[2] ?? ""}`);
      if (js[1] === undefined && js[2] === "") candidates.push(`${stem}.tsx`);
    }
  }
  for (const ext of SOURCE_EXTENSIONS) candidates.push(`${path}${ext}`);
  for (const ext of SOURCE_EXTENSIONS) candidates.push(`${path}/index${ext}`);
  return candidates.find((candidate) => read(candidate) !== undefined);
}

/**
 * Walks value imports breadth-first from the branding entry files and returns one line per breach,
 * each the import chain that reaches it (#345). Type-only imports are erased at compile time, so
 * they load nothing and are not followed; package names are not followed. A specifier that cannot
 * be resolved to a source file fails, so the walk can never skip a module it did not understand. An
 * allow-listed data file (WALK_DATA_EXTENSIONS) is not walked, but it must exist (#374 review N1).
 */
function brandingImportChains(entries: readonly string[], read: SourceReader = readRepoFile): string[] {
  const cache = new Map<string, string | undefined>();
  const cachedRead: SourceReader = (path) => {
    if (!cache.has(path)) cache.set(path, read(path));
    return cache.get(path);
  };
  const parent = new Map<string, string | undefined>();
  const queue: string[] = [];
  for (const entry of entries) {
    if (parent.has(entry)) continue;
    parent.set(entry, undefined);
    queue.push(entry);
  }
  const chainTo = (file: string): string[] => {
    const chain: string[] = [];
    for (let at: string | undefined = file; at !== undefined; at = parent.get(at)) chain.unshift(at);
    return chain;
  };
  const problems: string[] = [];
  for (let next = 0; next < queue.length; next += 1) {
    const file = queue[next] as string;
    const text = cachedRead(file);
    if (text === undefined) {
      problems.push(`${chainTo(file).join(" -> ")} (unreadable)`);
      continue;
    }
    for (const { spec, typeOnly } of moduleReferences(text, file)) {
      if (typeOnly) continue;
      const fail = (target: string, why: string): void => {
        problems.push(`${[...chainTo(file), target].join(" -> ")} (${why})`);
      };
      if (MARKERS.has(spec)) {
        fail(spec, "not a plain string-literal import");
        continue;
      }
      const kind = specifierKind(spec);
      if (kind === "package" || kind === "builtin") continue;
      if (kind === "forbidden") {
        fail(spec, "not relative, @/ or a package name");
        continue;
      }
      const path = resolveSpecifier(file, spec);
      if (isForbiddenPath(path)) {
        fail(path, "forbidden module");
        continue;
      }
      const target = resolveModuleFile(path, cachedRead);
      if (target === undefined) {
        if (!WALK_DATA_EXTENSIONS.has(posix.extname(path).toLowerCase())) fail(path, "does not resolve to a source file");
        else if (cachedRead(path) === undefined) fail(path, "data file does not exist");
        continue;
      }
      if (isForbiddenPath(target)) {
        fail(target, "forbidden module");
        continue;
      }
      if (parent.has(target)) continue;
      parent.set(target, file);
      queue.push(target);
    }
  }
  return problems;
}

/** Bare names (`fs`, `crypto`, `fs/promises`) load the same builtins as `node:` ones (#341 N1). */
const NODE_BUILTINS = new Set(builtinModules.map((name) => name.replace(/^node:/, "")));

function isNodeBuiltin(spec: string): boolean {
  if (spec.startsWith("node:")) return true;
  return NODE_BUILTINS.has(spec) || NODE_BUILTINS.has(spec.split("/")[0] ?? "");
}

describe("a surface that renders a brand cannot read a session", () => {
  it("imports nothing from identity, chat, app, components or gateway, however the path is written", () => {
    for (const file of brandingCode) {
      expect(forbiddenBrandingImports(file, readFileSync(join(ROOT, file), "utf8")), file).toEqual([]);
    }
  });

  it("reaches none of them through another module either (#345)", () => {
    expect(brandingImportChains(brandingCode)).toEqual([]);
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
      // #341 Round 2 B1: comments, line breaks, escapes and non-literal arguments.
      'import { x } from /* x */ "@/platform/identity/session";',
      'import { x } from // why\n  "@/platform/identity/session";',
      'import /* x */ "../identity/session";',
      'import { x } from "@/platform/\\x69dentity/session";',
      "const m = await import(`@/platform/identity/session`);",
      "const leaf = 'session'; const m = await import(`../identity/${leaf}`);",
      "const p = '../identity/session'; const m = await import(p);",
      "const m = require(`../gateway/${'call'}`);",
      'import x = require("../identity/session");',
      'export * from "../identity/session";',
      'type T = import("@/platform/identity/session").Session;',
      'import { x } from "../chat/adapters.mjs";',
      // #345: a case variant, an absolute path, other schemes and a path outside the repository.
      'import { x } from "../Identity/session";',
      'import { x } from "@/platform/IDENTITY/session.TS";',
      'import { x } from "/src/platform/identity/session";',
      'import { x } from "file:///repo/src/platform/identity/session.ts";',
      'import { x } from "https://example.test/session.js";',
      'import { x } from "virtual:session";',
      'import { x } from "#identity/session";',
      'import { x } from "..\\\\identity\\\\session";',
      'import { x } from "../../../../outside";',
    ]) {
      expect(forbiddenBrandingImports(file, line), line).not.toEqual([]);
    }
    expect(forbiddenBrandingImports(file, 'import { chatPostgrestBase } from "@/platform/chat/postgrest-base";')).toEqual([]);
    expect(forbiddenBrandingImports(file, 'import { chatPostgrestBase } from "../chat/postgrest-base";')).toEqual([]);
    expect(forbiddenBrandingImports(file, 'import { z } from "zod";')).toEqual([]);
    expect(forbiddenBrandingImports(file, 'import { parseHost } from "@/platform/tenancy/host";')).toEqual([]);
  });

  it("sees a wrapped or aliased require (#345 hardening 1)", () => {
    const file = "src/platform/branding/brand-source.ts";
    for (const line of [
      '(require)("../identity/cookie.ts");',
      '(require as any)("../identity/cookie.ts");',
      '(require satisfies unknown as (p: string) => unknown)("../identity/cookie.ts");',
      'require!("../identity/cookie.ts");',
      '(<any>require)("../identity/cookie.ts");',
      '(0, require)("../identity/cookie.ts");',
      '((0, (require)))("../identity/cookie.ts");',
      'require?.("../identity/cookie.ts");',
      // Anything but a direct call with a literal is a non-literal load.
      'const r = require; r("../identity/cookie.ts");',
      'require.call(null, "../identity/cookie.ts");',
      'module.require("../identity/cookie.ts");',
      'const { resolve } = require;',
    ]) {
      expect(forbiddenBrandingImports(file, line), line).not.toEqual([]);
    }
    expect(importSpecifiers('(0, require)("zod");')).toEqual(["zod"]);
  });

  it("sees a module load through import.meta (#345 hardening 4)", () => {
    const file = "src/platform/branding/brand-source.ts";
    for (const line of [
      'const m = import.meta.glob("/src/platform/identity/session.ts", { eager: true });',
      'const m = import.meta["glob"]("../identity/session.ts");',
      'const m = (import.meta.glob as any)("../identity/session.ts");',
      'const m = import.meta.glob?.("../identity/session.ts");',
      'const g = import.meta.glob; g("../identity/session.ts");',
      "const { glob } = import.meta;",
      "const meta = import.meta;",
      "const u = import.meta.url();",
    ]) {
      expect(forbiddenBrandingImports(file, line), line).not.toEqual([]);
    }
    expect(forbiddenBrandingImports(file, 'const u = new URL("./x", import.meta.url);')).toEqual([]);
    expect(forbiddenBrandingImports(file, "const mode = import.meta.env.MODE;")).toEqual([]);
  });

  it("has no ImportMeta or global augmentation in branding code (#345 hardening 4)", () => {
    for (const file of brandingCode) {
      expect(augmentations(readFileSync(join(ROOT, file), "utf8")), file).toEqual([]);
    }
    for (const text of [
      "declare global { interface ImportMeta { glob(p: string): unknown } }",
      "interface ImportMeta { glob(p: string): unknown }",
      'declare module "vite/client" { interface X {} }',
    ]) {
      expect(augmentations(text), text).not.toEqual([]);
    }
    expect(augmentations("interface Brand { name: string }")).toEqual([]);
  });

  it("the walk follows value imports to identity and prints the chain (#345)", () => {
    const probe = "src/platform/branding/probe.ts";
    const withProbe =
      (text: string): SourceReader =>
      (path) =>
        path === probe ? text : readRepoFile(path);

    // admin-service value-imports identity/csrf, http-response, session and signed-token.
    const chains = brandingImportChains([probe], withProbe('import { x } from "@/platform/tenancy/admin-service";'));
    expect(chains).not.toEqual([]);
    for (const chain of chains) {
      expect(chain).toMatch(/^src\/platform\/branding\/probe\.ts -> src\/platform\/tenancy\/admin-service\.ts -> /);
    }
    expect(chains.some((chain) => / -> src\/platform\/identity\/[^ ]+ \(forbidden module\)$/.test(chain))).toBe(true);

    // The sibling branding already imports is clean: host -> contracts/keys -> zod.
    expect(brandingImportChains([probe], withProbe('import { parseHost } from "@/platform/tenancy/host";'))).toEqual([]);
    // A type-only import is erased, so it loads nothing and is not followed.
    for (const line of [
      'import type { X } from "@/platform/tenancy/admin-service";',
      'import { type X, type Y } from "@/platform/tenancy/admin-service";',
      'export type { X } from "@/platform/tenancy/admin-service";',
      'type T = import("@/platform/tenancy/admin-service").X;',
    ]) {
      expect(brandingImportChains([probe], withProbe(line)), line).toEqual([]);
    }
    // A mixed import still loads the module.
    expect(brandingImportChains([probe], withProbe('import { type X, y } from "@/platform/tenancy/admin-service";'))).not.toEqual([]);
  });

  it("the walk resolves extensions and index files, and fails on what it cannot follow (#345)", () => {
    const files: Record<string, string> = {
      "src/platform/branding/a.ts": 'import { b } from "./b.js";',
      "src/platform/branding/b.ts": 'export { c } from "@/lib/c";',
      "src/lib/c/index.mts": 'import "../../d";',
      "src/d.cts": 'const s = require("../src/platform/identity/session");',
      "src/platform/branding/e.ts": 'import data from "./e-data.json"; import { z } from "zod"; import "node:path";',
      "src/platform/branding/e-data.json": "{}",
      "src/platform/branding/f.ts": 'import "./missing";',
      "src/platform/branding/g.ts": 'import "./h";',
      "src/platform/branding/h.ts": "const p = './x'; await import(p);",
      "src/platform/branding/i.ts": 'import "/src/platform/tenancy/host";',
      "src/platform/branding/j.ts": 'import data from "./missing-data.json";',
    };
    const read: SourceReader = (path) => files[path];

    expect(brandingImportChains(["src/platform/branding/a.ts"], read)).toEqual([
      "src/platform/branding/a.ts -> src/platform/branding/b.ts -> src/lib/c/index.mts -> src/d.cts -> src/platform/identity/session (forbidden module)",
    ]);
    expect(brandingImportChains(["src/platform/branding/e.ts"], read)).toEqual([]);
    expect(brandingImportChains(["src/platform/branding/f.ts"], read)).toEqual([
      "src/platform/branding/f.ts -> src/platform/branding/missing (does not resolve to a source file)",
    ]);
    expect(brandingImportChains(["src/platform/branding/g.ts"], read)).toEqual([
      `src/platform/branding/g.ts -> src/platform/branding/h.ts -> ${NON_LITERAL} (not a plain string-literal import)`,
    ]);
    expect(brandingImportChains(["src/platform/branding/i.ts"], read)).toEqual([
      "src/platform/branding/i.ts -> /src/platform/tenancy/host (not relative, @/ or a package name)",
    ]);
    // An allow-listed data file is not walked, but it must exist: a typo or a removed JSON fails (#374 N1).
    expect(brandingImportChains(["src/platform/branding/j.ts"], read)).toEqual([
      "src/platform/branding/j.ts -> src/platform/branding/missing-data.json (data file does not exist)",
    ]);
  });

  it("the one chat module branding may import has no imports of its own (#341 review N2)", () => {
    const text = readFileSync(join(ROOT, `${POSTGREST_BASE}.ts`), "utf8");
    expect(importSpecifiers(text)).toEqual([]);
  });

  it("never touches the filesystem or node builtins, because this runs on Workers", () => {
    for (const file of brandingCode) {
      const specs = importSpecifiers(readFileSync(join(ROOT, file), "utf8"), file);
      expect(specs.filter(isNodeBuiltin), file).toEqual([]);
    }
  });

  it("the builtin check sees bare names as well as node: ones (#341 N1)", () => {
    for (const spec of ["node:fs", "fs", "fs/promises", "crypto", "path", "child_process", "node:crypto"]) {
      expect(isNodeBuiltin(spec), spec).toBe(true);
    }
    for (const spec of ["zod", "@/platform/tenancy/host", "./fs", "react"]) {
      expect(isNodeBuiltin(spec), spec).toBe(false);
    }
  });
});

describe("every file in the module is scanned (#345 hardening 2)", () => {
  it("has only source files, matched case-insensitively, or allow-listed data under src/platform/branding", () => {
    expect(unscannedFiles(allFiles(BRANDING))).toEqual([]);
  });

  it("the file check refuses an extensionless file and unlisted data, and scans an uppercase .TS", () => {
    expect(
      unscannedFiles([
        "src/platform/branding/a.ts",
        "src/platform/branding/B.TS",
        "src/platform/branding/c.Mjs",
        "src/platform/branding/session",
        "src/platform/branding/session.d.ts",
        "src/platform/branding/brand.json",
        "src/platform/branding/.DS_Store",
      ]),
    ).toEqual(["src/platform/branding/session", "src/platform/branding/brand.json"]);
  });
});

describe("the module exists", () => {
  it("has implementation files and a test file per rule group", () => {
    expect(brandingCode.length).toBeGreaterThanOrEqual(4);
    // 11 branding test files on main since #341 (brand-modes.test.ts was the 11th); #345 adds none;
    // #473 adds brand-metadata.test.ts as the 12th; the stored reply-to reader (#771 N2) adds its unit
    // and loopback tests as the 13th and 14th.
    expect(brandingFiles.filter((p) => p.includes(".test."))).toHaveLength(14);
  });
});
