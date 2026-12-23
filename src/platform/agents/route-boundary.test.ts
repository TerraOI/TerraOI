import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import { describe, expect, it } from "vitest";

/**
 * T-311 acceptance, positive box 2: below the threshold "the result is 'ask the employee' and **no
 * retrieval ran**". `route-expert.test.ts` asserts the result. This file is the part of the second
 * clause that can be tested on `main` today.
 *
 * `routeExpert` takes one port, `classify`, and nothing calls it from a chat run yet. So there is no
 * run in which a retrieval could be observed or counted. What can be pinned is narrower and
 * structural: **the routing step cannot retrieve**, because nothing it can load at runtime is a
 * retrieval module. That holds for every outcome, "ask the employee" included.
 *
 * What this does **not** prove, stated so nobody over-trusts it: that the chat run stops before
 * retrieval when routing asks. That belongs to the caller that wires `routeExpert` into a run, and
 * needs its own test there (a counting retrieval port and an `ask_employee` result).
 *
 * A static scan, in the idiom of `src/platform/gateway/provider-boundary.test.ts`: the violation is
 * an import someone adds, and a runtime test of `routeExpert` cannot see it.
 */

const ROOT = fileURLToPath(new URL("../../..", import.meta.url));
const RETRIEVAL = "src/platform/retrieval/";

/** F29 routing: the decision, its gateway classifier and the lister of authorized candidates. */
const ROUTING_MODULES = [
  "src/platform/agents/route-expert.ts",
  "src/platform/agents/route-classify.ts",
  "src/platform/agents/list-authorized-experts.ts",
];

/**
 * Specifiers a file can load **at runtime**. A type-only import is left out on purpose: it is erased
 * at build, so it cannot run a search. A clause with any untyped specifier counts in full.
 */
function runtimeImports(text: string): string[] {
  const found: string[] = [];
  for (const match of text.matchAll(/(?:^|[\n;])\s*(?:import|export)\b([\s\S]*?)\bfrom\s*["']([^"']+)["']/g)) {
    const clause = (match[1] ?? "").trim();
    const specifier = match[2];
    if (specifier === undefined) continue;
    if (/^type\s/.test(clause)) continue;
    const inside = /^\{([\s\S]*)\}$/.exec(clause)?.[1];
    if (inside !== undefined) {
      const names = inside
        .split(",")
        .map((part) => part.trim())
        .filter(Boolean);
      if (names.length > 0 && names.every((part) => /^type\s/.test(part))) continue;
    }
    found.push(specifier);
  }
  const loads = [
    /(?:^|[\n;])\s*import\s+["']([^"']+)["']/g,
    /\brequire\s*\(\s*["']([^"']+)["']\s*\)/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  for (const pattern of loads) {
    for (const match of text.matchAll(pattern)) {
      if (match[1] !== undefined) found.push(match[1]);
    }
  }
  return found;
}

/** Repo path of a project specifier (`@/…` or relative), or `undefined` for a package. */
function resolveSpecifier(fromFile: string, specifier: string): string | undefined {
  let target: string;
  if (specifier.startsWith("@/")) target = join("src", specifier.slice(2));
  else if (specifier.startsWith(".")) target = join(dirname(fromFile), specifier);
  else return undefined;
  const candidates = [target, `${target}.ts`, `${target}.tsx`, join(target, "index.ts"), join(target, "index.tsx")];
  for (const candidate of candidates) {
    if (/\.tsx?$/.test(candidate) && existsSync(join(ROOT, candidate))) return candidate.replaceAll("\\", "/");
  }
  // Unresolved project specifiers are kept, by name, so a retrieval path is still seen.
  return target.replaceAll("\\", "/");
}

/** Every project file `entry` can load at runtime, directly or through what it imports. */
function runtimeClosure(entry: string): string[] {
  const seen = new Set<string>([entry]);
  const queue = [entry];
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    if (!existsSync(join(ROOT, file))) continue;
    for (const specifier of runtimeImports(readFileSync(join(ROOT, file), "utf8"))) {
      const resolved = resolveSpecifier(file, specifier);
      if (resolved === undefined || seen.has(resolved)) continue;
      seen.add(resolved);
      queue.push(resolved);
    }
  }
  return [...seen];
}

describe("F29 routing cannot run retrieval (T-311: below the threshold it asks, and nothing is retrieved)", () => {
  it.each(ROUTING_MODULES)("%s loads no retrieval module, directly or through its imports", (entry) => {
    const reached = runtimeClosure(entry).filter((file) => file.startsWith(RETRIEVAL));
    expect(reached).toEqual([]);
  });

  it("the walk follows real imports: the classifier reaches the gateway call and its route", () => {
    // A walk that followed nothing would pass the check above for the wrong reason.
    const closure = runtimeClosure("src/platform/agents/route-classify.ts");
    expect(closure).toContain("src/platform/gateway/call.ts");
    expect(closure).toContain("src/platform/gateway/route.ts");
    expect(closure).toContain("src/contracts/provider-route.ts");
  });

  it("the retrieval folder is where this test looks for it", () => {
    // If retrieval moved, the prefix would match nothing and the boundary would pass unchecked.
    const modules = readdirSync(join(ROOT, RETRIEVAL)).filter((name) => name.endsWith(".ts") && !name.includes(".test."));
    expect(modules).toContain("search-corpus.ts");
    for (const entry of ROUTING_MODULES) expect(existsSync(join(ROOT, entry)), entry).toBe(true);
  });

  it("the scan counts every runtime load of retrieval and leaves a type-only import out", () => {
    const from = "src/platform/agents/route-expert.ts";
    const reaches = (source: string) =>
      runtimeImports(source)
        .map((specifier) => resolveSpecifier(from, specifier))
        .some((file) => file !== undefined && file.startsWith(RETRIEVAL));

    const counted = [
      'import { searchCorpus } from "@/platform/retrieval/search-corpus";',
      'import { searchCorpus } from "../retrieval/search-corpus";',
      'import * as retrieval from "@/platform/retrieval/search-corpus";',
      'import {\n  type SearchScope,\n  searchCorpus,\n} from "@/platform/retrieval/search-corpus";',
      'export { searchCorpus } from "@/platform/retrieval/search-corpus";',
      'import "@/platform/retrieval/search-corpus";',
      'const { searchCorpus } = await import("@/platform/retrieval/search-corpus");',
      'const retrieval = require("../retrieval/recall");',
      // One type-only import must not make the rest of the file innocent.
      'import type { SearchScope } from "@/platform/retrieval/search-corpus";\nimport { searchCorpus } from "@/platform/retrieval/search-corpus";',
    ];
    for (const source of counted) expect(reaches(source), `must count: ${source.replace(/\s+/g, " ")}`).toBe(true);

    const left = [
      'import type { SearchScope } from "@/platform/retrieval/search-corpus";',
      'import { type SearchScope, type SearchHit } from "@/platform/retrieval/search-corpus";',
      'import { callModelGateway } from "@/platform/gateway/call";',
      "// this module never runs retrieval",
    ];
    for (const source of left) expect(reaches(source), `must not count: ${source.replace(/\s+/g, " ")}`).toBe(false);
  });
});
