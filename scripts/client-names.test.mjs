import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import * as tsCopy from "../evals/case-validation.ts";
import {
  DENYLIST_MISSING,
  FAIL_MATCH,
  FAIL_UNREADABLE,
  HIT_MESSAGE,
  MAX_CHANGED_FILES,
  MAX_JSON_DEPTH,
  PASS,
  TOO_MANY_FILES,
  checkClientNames,
  collectJsonStrings,
  decodeEscapes,
  matchesDenylist,
  parseClientDenylist,
  parseRawDiff,
  prepareFile,
} from "./client-names.mjs";

// FAQ-0023. Invented names only: real client names live in the eval-denylist environment secret.
const RAW = "Synthetic Client Zeta, Omicron (Pty) Ltd\n\n  ,Ab,  Q.R.S Holdings \r\nPlaceholder Co.";
const NAME_FRAGMENTS = /synthetic|zeta|omicron|placeholder|holdings/i;
const ZETA = "Synthetic Client Zeta";
/** The made-up name with every letter written as a \uXXXX escape (as raw text, not decoded). */
const U_ESCAPED_ZETA = [...ZETA].map((c) => (c === " " ? " " : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)).join("");

describe("parseClientDenylist", () => {
  it("splits on commas and newlines, trims, and drops empty and short entries", () => {
    expect(parseClientDenylist(RAW)).toHaveLength(4);
    expect(parseClientDenylist(" , \n ,")).toEqual([]);
    expect(parseClientDenylist(undefined)).toEqual([]);
    expect(parseClientDenylist("Ab, c")).toEqual([]);
  });

  it("never throws on regex metacharacters", () => {
    expect(() => parseClientDenylist("a[b(c*, x)y{z")).not.toThrow();
  });
});

describe("matchesDenylist: whole-word, literal, case-insensitive", () => {
  const patterns = parseClientDenylist(RAW);
  const cases = [
    ["met SYNTHETIC client\nzeta on site", true],
    ["synthetic client zetas", false],
    ["presynthetic client zeta", false],
    ["synthetic_client zeta", false],
    ["Omicron (Pty) Ltd survey", true],
    ["Omicron Pty Ltd survey", false],
    ["q.r.s holdings", true],
    ["QxRxS Holdings", false],
    ["by Placeholder Co. today", true],
    ["nothing to see", false],
  ];
  for (const [text, expected] of cases) {
    it(`${expected ? "matches" : "ignores"} ${JSON.stringify(text)}`, () => {
      expect(matchesDenylist(text, patterns)).toBe(expected);
    });
  }
});

describe("decodeEscapes", () => {
  it("decodes \\uXXXX, \\u{X}, \\xXX and the common backslash escapes", () => {
    expect(decodeEscapes("\\u005aeta \\u{5a}eta \\x5aeta a\\nb \\\"q\\\" c\\\\d")).toBe('Zeta Zeta Zeta a\nb "q" c\\d');
  });
  it("decodes a double-escaped spelling", () => {
    expect(decodeEscapes("\\\\u005aeta")).toBe("Zeta");
  });
  it("leaves invalid escapes alone", () => {
    expect(decodeEscapes("\\u{110000} \\uZZZZ")).toBe("\\u{110000} \\uZZZZ");
  });
});

describe("collectJsonStrings", () => {
  it("collects keys and strings at any position", () => {
    expect(collectJsonStrings({ a: ["b", { c: "d" }], 1: 2 }).sort()).toEqual(["1", "a", "b", "c", "d"]);
  });
  it("walks 10,000 levels without recursion and reports too deep", () => {
    const deep = JSON.parse(`${"[".repeat(10_000)}"x"${"]".repeat(10_000)}`);
    expect(() => collectJsonStrings(deep)).not.toThrow();
    expect(collectJsonStrings(deep)).toBeNull();
    expect(collectJsonStrings(JSON.parse(`${"[".repeat(MAX_JSON_DEPTH)}"x"${"]".repeat(MAX_JSON_DEPTH)}`))).toEqual(["x"]);
  });
});

describe("prepareFile: escapes and JSON fail closed", () => {
  const patterns = parseClientDenylist(ZETA);
  const scan = (path, contents) => {
    const prepared = prepareFile(path, contents);
    return prepared.ok ? matchesDenylist(prepared.text, patterns) : "unreadable";
  };

  it("catches a \\u-escaped made-up name in JSON", () => {
    const json = `{"question":"was ${U_ESCAPED_ZETA} there?"}`;
    expect(matchesDenylist(json, patterns)).toBe(false);
    expect(scan("evals/x.json", json)).toBe(true);
  });

  it("catches an escaped newline between words and a name used as a key", () => {
    expect(scan("evals/x.json", '{"q":"Synthetic\\nClient Zeta"}')).toBe(true);
    expect(scan("evals/x.json", '{"Synthetic Client Zeta": 1}')).toBe(true);
  });

  it("catches a \\u-escaped made-up name in a .md file", () => {
    expect(scan("evals/notes.md", `see ${U_ESCAPED_ZETA} log`)).toBe(true);
  });

  it("fails a malformed .json file (any case) instead of falling back to raw text", () => {
    expect(scan("evals/x.json", "{not json")).toBe("unreadable");
    expect(scan("evals/X.JSON", "{not json")).toBe("unreadable");
    expect(scan("evals/x.md", "{not json")).toBe(false);
  });

  it("fails a 10,000-level nested .json file without crashing", () => {
    const deep = `${"[".repeat(10_000)}"${U_ESCAPED_ZETA}"${"]".repeat(10_000)}`;
    expect(() => prepareFile("evals/deep.json", deep)).not.toThrow();
    expect(scan("evals/deep.json", deep)).toBe("unreadable");
  });
});

describe("checkClientNames, summary (CI) mode: one line, pass or fail", () => {
  const clean = { path: "evals/clean.json", contents: '{"q":"SYNTH-GPR-MAN-G40 page:1"}' };
  const files = [
    clean,
    { path: "evals/uav-expert/drafts/UAV-E099.json", contents: '{"q":"what did Synthetic Client Zeta log?"}' },
    { path: "evals/notes.md", contents: "Placeholder Co. and Omicron (Pty) Ltd" },
  ];

  it("fails closed when the list is missing or unusable", () => {
    for (const raw of [undefined, "", " \n ", "Ab, c"]) {
      expect(checkClientNames(raw, files)).toEqual({ ok: false, lines: [DENYLIST_MISSING] });
    }
    expect(DENYLIST_MISSING).toBe("EVAL_CLIENT_DENYLIST is not set in the eval-denylist environment (FAQ-0023)");
  });

  it("prints exactly `pass` when nothing matches", () => {
    expect(checkClientNames(RAW, [clean])).toEqual({ ok: true, lines: [PASS] });
    expect(PASS).toBe("pass");
  });

  it("prints exactly one fixed fail line, with no path, count, name or index", () => {
    const result = checkClientNames(RAW, files);
    expect(result).toEqual({ ok: false, lines: [FAIL_MATCH] });
    expect(FAIL_MATCH).toBe("fail: a client-name deny list entry matched in this change");
    for (const line of result.lines) {
      expect(line).not.toMatch(NAME_FRAGMENTS);
      expect(line).not.toMatch(/#|\d|evals\/|UAV|notes/);
    }
    // One hit and many hits read the same.
    expect(checkClientNames(RAW, files.slice(0, 2))).toEqual(result);
  });

  it("gives the same line when only a path matches", () => {
    expect(checkClientNames(RAW, [{ path: "evals/Synthetic Client Zeta.md", contents: "" }])).toEqual({
      ok: false,
      lines: [FAIL_MATCH],
    });
  });

  it("fails one line, no path, for an unreadable .json, before the list is even consulted", () => {
    const bad = [clean, { path: "evals/broken.json", contents: "{" }];
    expect(checkClientNames(undefined, bad)).toEqual({ ok: false, lines: [FAIL_UNREADABLE] });
    expect(FAIL_UNREADABLE).not.toContain("broken");
  });

  it(`refuses more than ${MAX_CHANGED_FILES} files before matching`, () => {
    const many = Array.from({ length: MAX_CHANGED_FILES + 1 }, (_, i) => ({ path: `evals/f${i}.md`, contents: ZETA }));
    expect(checkClientNames(RAW, many)).toEqual({ ok: false, lines: [TOO_MANY_FILES] });
    expect(TOO_MANY_FILES).toBe("too many evals/ files in one change for the client-name check (max 200)");
    expect(checkClientNames(RAW, many.slice(0, MAX_CHANGED_FILES))).toEqual({ ok: false, lines: [FAIL_MATCH] });
    expect(checkClientNames(RAW, many, { summary: true, cap: false })).toEqual({ ok: false, lines: [FAIL_MATCH] });
  });
});

describe("checkClientNames, local (non-summary) mode", () => {
  const files = [
    { path: "evals/clean.json", contents: '{"q":"SYNTH only"}' },
    { path: "evals/uav-expert/drafts/UAV-E099.json", contents: '{"q":"what did Synthetic Client Zeta log?"}' },
  ];

  it("lists the quoted path of each hit, never the name", () => {
    const result = checkClientNames(RAW, files, { summary: false });
    expect(result).toEqual({ ok: false, lines: [`"evals/uav-expert/drafts/UAV-E099.json": ${HIT_MESSAGE}`] });
    expect(result.lines.join("\n").replace(/"[^"]*": /g, "")).not.toMatch(NAME_FRAGMENTS);
  });

  it("withholds a path that itself matches, and quotes paths with newlines", () => {
    const { lines } = checkClientNames(
      RAW,
      [
        { path: "evals/Synthetic Client Zeta.md", contents: "" },
        { path: "evals/a\n::error::x.md", contents: "Placeholder Co." },
      ],
      { summary: false },
    );
    expect(lines).toHaveLength(2);
    expect(lines[0]).not.toMatch(NAME_FRAGMENTS);
    expect(lines[1]).not.toContain("\n");
  });

  it("does not apply the cap", () => {
    const many = Array.from({ length: MAX_CHANGED_FILES + 1 }, (_, i) => ({ path: `evals/f${i}.md`, contents: "x" }));
    expect(checkClientNames(RAW, many, { summary: false }).ok).toBe(true);
  });
});

describe("parseRawDiff", () => {
  const z = "0".repeat(40);
  const a = "a".repeat(40);
  const b = "b".repeat(40);

  it("keeps the new blob of added, modified and type-changed files, taking -z paths verbatim", () => {
    const out =
      `:000000 100644 ${z} ${a} A\0evals/a b.json\0` +
      `:100644 100755 ${a} ${b} M\0evals/x\ty.md\0` +
      // A symlink replaced by a regular file: status T. --diff-filter=AM used to skip it.
      `:120000 100644 ${a} ${b} T\0evals/was-a-link.md\0` +
      `:100644 120000 ${b} ${a} T\0evals/now-a-link.md\0`;
    expect(parseRawDiff(out)).toEqual([
      { sha: a, path: "evals/a b.json" },
      { sha: b, path: "evals/x\ty.md" },
      { sha: b, path: "evals/was-a-link.md" },
      { sha: a, path: "evals/now-a-link.md" },
    ]);
    expect(parseRawDiff("")).toEqual([]);
  });

  it("fails closed on a status it does not handle, a gitlink, or a malformed record", () => {
    for (const status of ["D", "R100", "C100", "U", "X", "B"]) {
      expect(() => parseRawDiff(`:100644 100644 ${a} ${b} ${status}\0evals/x.md\0`), status).toThrow();
    }
    expect(() => parseRawDiff(`:000000 160000 ${z} ${a} A\0evals/sub\0`)).toThrow();
    expect(() => parseRawDiff(`:100644 100644 ${a} ${b} T\0evals/x.md\0`)).not.toThrow();
    expect(() => parseRawDiff(`:100644 100644 ${a} M\0evals/x.md\0`)).toThrow();
    expect(() => parseRawDiff(`:100644 100644 ${a} ${b} M\0`)).toThrow();
    expect(() => parseRawDiff(`garbage\0evals/x.md\0`)).toThrow();
  });
});

describe("the TypeScript copy in evals/case-validation.ts stays in step (FAQ-0023)", () => {
  const samples = [
    "met SYNTHETIC client\nzeta on site",
    "synthetic client zetas",
    "presynthetic client zeta",
    "Omicron (Pty) Ltd survey",
    "Omicron Pty Ltd survey",
    "q.r.s holdings",
    "QxRxS Holdings",
    "by Placeholder Co. today",
    "Ab is here",
    "ÉSynthetic Client Zeta",
  ];
  for (const raw of [RAW, "Ab, c", "", "a[b(c*, x)y{z"]) {
    it(`agrees on ${JSON.stringify(raw)}`, () => {
      const mjs = parseClientDenylist(raw);
      const ts = tsCopy.parseClientDenylist(raw);
      expect(ts.map((p) => [p.source, p.flags])).toEqual(mjs.map((p) => [p.source, p.flags]));
      for (const text of samples) expect(ts.some((p) => p.test(text)), text).toBe(matchesDenylist(text, mjs));
    });
  }
  it("shares the minimum entry length and the env name", () => {
    expect(tsCopy.MIN_DENYLIST_ENTRY_LENGTH).toBe(3);
    expect(tsCopy.CLIENT_DENYLIST_ENV).toBe("EVAL_CLIENT_DENYLIST");
  });
});

describe("check-client-names.mjs CLI (--dir)", () => {
  const cli = join(dirname(fileURLToPath(import.meta.url)), "check-client-names.mjs");
  const dir = mkdtempSync(join(tmpdir(), "client-names-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "drafts"));
  writeFileSync(join(dir, "drafts", "X-E001.json"), JSON.stringify({ question: `Was ${ZETA} on site?` }));
  writeFileSync(join(dir, "clean.md"), "SYNTH only");

  const run = (env, extra = []) => {
    try {
      const out = execFileSync(process.execPath, [cli, "--dir", dir, ...extra], { env, encoding: "utf8", stdio: "pipe" });
      return { code: 0, out };
    } catch (error) {
      return { code: error.status, out: `${error.stdout}${error.stderr}` };
    }
  };
  const withList = (list) => ({ PATH: process.env.PATH, EVAL_CLIENT_DENYLIST: list });

  it("locally, fails on a planted name, printing the path and not the name", () => {
    const { code, out } = run(withList(ZETA));
    expect(code).toBe(1);
    expect(out).toContain("X-E001.json");
    expect(out).toContain(HIT_MESSAGE);
    expect(out).not.toMatch(/synthetic|zeta/i);
  });

  it("with --summary, prints only the single fail line", () => {
    const { code, out } = run(withList(ZETA), ["--summary"]);
    expect(code).toBe(1);
    expect(out.trim()).toBe(FAIL_MATCH);
  });

  it("fails closed without the list", () => {
    const { code, out } = run({ PATH: process.env.PATH });
    expect(code).toBe(1);
    expect(out.trim()).toBe(DENYLIST_MISSING);
  });

  it("passes when nothing matches", () => {
    expect(run(withList("Omicron (Pty) Ltd")).out).toContain("2 file(s) scanned, no match");
    const summary = run(withList("Omicron (Pty) Ltd"), ["--summary"]);
    expect(summary).toEqual({ code: 0, out: "pass\n" });
  });
});
