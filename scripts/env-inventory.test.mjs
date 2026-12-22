// T-004: every environment name the code reads has a row in the staging bring-up runbook, and every row
// names something the code reads.
//
// The owner provisions from that table. SUPABASE_URL and SUPABASE_ANON_KEY were read on every sign-in
// and named in no runbook, packet or config, so nobody could have known to set them. This test parses
// the source (comments and strings do not count) and compares the two sets. It reads files only.
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { describe, expect, it } from "vitest";

const repo = (p) => fileURLToPath(new URL(`../${p}`, import.meta.url));
const read = (p) => readFileSync(repo(p), "utf8");

const RUNBOOK = "docs/runbooks/staging-bring-up.md";
const HEADING = "## Environment inventory";
const ROOTS = ["src", "workers", "localbox"];

/** Names the code reads that the owner never sets on a deployment. Keep this short, with a reason each. */
const IGNORED = {
  NODE_ENV: "set by the Next.js build and dev server, never by the owner",
  TERRAOI_DEV_HOST: "read only when NODE_ENV is development (`next dev`); a Worker ignores it",
};

const ENV_NAME = /^[A-Z][A-Z0-9]*(_[A-Z0-9]+)*$/;
const isEnvWord = (word) => word === "env" || word.endsWith("Env");

/** `(x as T)!` → `x`: the wrappers TypeScript puts around an environment object. */
function unwrap(node) {
  let n = node;
  while (
    ts.isParenthesizedExpression(n) || ts.isAsExpression(n) || ts.isNonNullExpression(n) ||
    ts.isSatisfiesExpression(n) || ts.isAwaitExpression(n)
  ) n = n.expression;
  return n;
}

/** `env`, `chatEnv`, `process.env`, `options.env`, `getCloudflareContext().env`, `identityEnv()`, `env ?? {}`. */
function isEnvObject(node) {
  const n = unwrap(node);
  if (ts.isIdentifier(n)) return isEnvWord(n.text);
  if (ts.isPropertyAccessExpression(n)) return isEnvWord(n.name.text);
  if (ts.isCallExpression(n)) return isEnvObject(n.expression);
  if (ts.isBinaryExpression(n)) return isEnvObject(n.left);
  return false;
}

/**
 * `reads`: names taken off an environment object. `declared`: names in a type that describes one (an
 * `…Env` type or interface, or an inline type on an `env` parameter). `computed`: `env[expression]`,
 * which no static check can name.
 */
function envNames(text, path = "sample.ts") {
  const reads = new Set();
  const declared = new Set();
  const computed = [];
  const add = (set, name) => ENV_NAME.test(name) && set.add(name);
  const kind = path.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const file = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true, kind);

  const addPattern = (pattern) => {
    for (const element of pattern.elements) add(reads, (element.propertyName ?? element.name).text ?? "");
  };
  const addMembers = (node) => {
    if (ts.isPropertySignature(node)) add(declared, node.name.text ?? "");
    ts.forEachChild(node, addMembers);
  };
  const visit = (node) => {
    if (ts.isPropertyAccessExpression(node) && isEnvObject(node.expression)) add(reads, node.name.text);
    if (ts.isElementAccessExpression(node) && isEnvObject(node.expression)) {
      if (ts.isStringLiteralLike(node.argumentExpression)) add(reads, node.argumentExpression.text);
      else computed.push(`${path}: ${node.getText()}`);
    }
    if (ts.isVariableDeclaration(node) && ts.isObjectBindingPattern(node.name) && node.initializer && isEnvObject(node.initializer)) {
      addPattern(node.name);
    }
    if (ts.isParameter(node) && ts.isObjectBindingPattern(node.name) && /Env\b/.test(node.type?.getText() ?? "")) addPattern(node.name);
    if ((ts.isTypeAliasDeclaration(node) || ts.isInterfaceDeclaration(node)) && isEnvWord(node.name.text)) addMembers(node);
    if ((ts.isParameter(node) || ts.isPropertySignature(node)) && isEnvWord(node.name.text ?? "") && node.type) addMembers(node.type);
    ts.forEachChild(node, visit);
  };
  visit(file);
  return { reads, declared, computed };
}

function sourceFiles() {
  return ROOTS.flatMap((root) =>
    readdirSync(repo(root), { recursive: true })
      .map((f) => `${root}/${String(f).replaceAll("\\", "/")}`)
      .filter((f) => /\.tsx?$/.test(f) && !/\.test\.tsx?$/.test(f) && !f.endsWith(".d.ts")),
  );
}

const files = sourceFiles();
const found = files.map((f) => envNames(read(f), f));
const union = (key) => new Set(found.flatMap((r) => [...r[key]]));
const reads = union("reads");
const needed = [...new Set([...reads, ...union("declared")])].filter((n) => !Object.hasOwn(IGNORED, n)).sort();

/** The rows of the inventory table: the name in the first cell, and the whole line. */
function inventoryRows(markdown) {
  const section = markdown.split(HEADING)[1]?.split(/\n## /)[0] ?? "";
  return section.split("\n").flatMap((line) => {
    const name = /^\|\s*`([^`]+)`\s*\|/.exec(line)?.[1];
    return name ? [{ name, line }] : [];
  });
}
const rows = existsSync(repo(RUNBOOK)) ? inventoryRows(read(RUNBOOK)) : [];

describe("the extractor sees each way this repository reads its environment", () => {
  const readsOf = (text) => [...envNames(text).reads].sort();

  it.each([
    ["a property", "const a = env.PLAIN_NAME;", ["PLAIN_NAME"]],
    ["an optional chain", "const a = options.env?.OPTIONAL_NAME;", ["OPTIONAL_NAME"]],
    ["brackets", 'const a = process.env["BRACKET_NAME"];', ["BRACKET_NAME"]],
    ["destructuring, with a rename and a default", "const { ONE_NAME, TWO_NAME: two = '' } = process.env;", ["ONE_NAME", "TWO_NAME"]],
    ["a destructured parameter", "function f({ PARAM_NAME }: Partial<SomeEnv>) {}", ["PARAM_NAME"]],
    ["a cast context", "const a = (getCloudflareContext().env as { CAST_NAME?: string }).CAST_NAME ?? '';", ["CAST_NAME"]],
    ["a call that returns it", "const a = identityEnv().CALL_NAME;", ["CALL_NAME"]],
  ])("%s", (_label, text, expected) => expect(readsOf(text)).toEqual(expected));

  it("typed interfaces and inline parameter types", () => {
    const text = "interface JobEnv { TYPED_NAME?: string }\ntype WebEnv = Base & { ALIAS_NAME: string };\nfunction f(env: { INLINE_NAME?: string }) {}";
    expect([...envNames(text).declared].sort()).toEqual(["ALIAS_NAME", "INLINE_NAME", "TYPED_NAME"]);
  });

  it("not comments, strings, or constants on other objects", () => {
    expect(readsOf('// env.COMMENT_NAME\nconst a = "env.STRING_NAME"; const b = LIMITS.OTHER_NAME; envelope["FIELD_NAME"];')).toEqual([]);
  });

  it("reports a computed read, and the source has none", () => {
    expect(envNames("const a = env[name];").computed).toHaveLength(1);
    expect(found.flatMap((r) => r.computed), "a computed read hides a name from this inventory").toEqual([]);
  });

  it("finds known names in the real source (not a vacuous pass)", () => {
    expect(files.length).toBeGreaterThan(100);
    // One per root and per kind of read.
    expect(needed).toEqual(
      expect.arrayContaining(["SUPABASE_URL", "SUPABASE_ANON_KEY", "SESSION_DB", "IDENTITY_RATE_LIMITER", "TOI_STORAGE_SERVICE_ROLE_KEY", "TOI_JOB_API_BASE_URL", "OCR_COMMAND"]),
    );
  });

  it("ignores only names the source still reads", () => {
    for (const name of Object.keys(IGNORED)) expect([...reads], name).toContain(name);
  });
});

describe(`${RUNBOOK} lists the environment`, () => {
  it("has a row for every name the code reads", () => {
    const listed = rows.map((r) => r.name);
    expect(needed.filter((n) => !listed.includes(n)), `add a row under "${HEADING}"`).toEqual([]);
  });

  it("has no row for a name no code reads, and no duplicate", () => {
    const listed = rows.map((r) => r.name);
    expect(listed.filter((n) => !reads.has(n)), "remove the row, or the code that should read it is missing").toEqual([]);
    expect(listed.filter((n, i) => listed.indexOf(n) !== i)).toEqual([]);
  });

  it("cites, in each row, a source file that reads the name", () => {
    expect(rows.length).toBeGreaterThan(0);
    for (const { name, line } of rows) {
      const cited = [...line.matchAll(/\]\(\.\.\/\.\.\/((?:src|workers|localbox)\/[^)#]+)\)/g)].map((m) => m[1]);
      expect(cited.some((f) => files.includes(f) && envNames(read(f), f).reads.has(name)), `${name}: ${cited.join(", ") || "no source link"}`).toBe(true);
    }
  });
});
