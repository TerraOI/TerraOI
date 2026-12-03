import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";

import * as tsCopy from "../evals/case-validation.ts";
import {
  DENYLIST_MISSING,
  HIT_MESSAGE,
  checkClientNames,
  matchesDenylist,
  parseClientDenylist,
  parseLsTree,
  scanText,
} from "./client-names.mjs";

// FAQ-0020. Invented names only: real client names live in the eval-denylist environment secret.
const RAW = "Synthetic Client Zeta, Omicron (Pty) Ltd\n\n  ,Ab,  Q.R.S Holdings \r\nPlaceholder Co.";
const NAME_FRAGMENTS = /synthetic|client zeta|zeta|omicron|placeholder|holdings/i;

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

describe("scanText", () => {
  it("adds decoded JSON keys and strings so escapes cannot hide a name", () => {
    const patterns = parseClientDenylist("Synthetic Client Zeta");
    const escaped = JSON.stringify({ q: "Synthetic\nClient Zeta" }).replace("Z", "\\u005a");
    expect(matchesDenylist(escaped, patterns)).toBe(false);
    expect(matchesDenylist(scanText("evals/x.json", escaped), patterns)).toBe(true);
    expect(matchesDenylist(scanText("evals/x.json", '{"Synthetic Client Zeta": 1}'), patterns)).toBe(true);
  });

  it("leaves non-JSON and unparseable JSON as raw text", () => {
    expect(scanText("evals/x.md", "a b")).toBe("a b");
    expect(scanText("evals/x.json", "{not json")).toBe("{not json");
  });
});

describe("checkClientNames output (pass/fail and paths only)", () => {
  const files = [
    { path: "evals/clean.json", contents: '{"q":"SYNTH-GPR-MAN-G40 page:1"}' },
    { path: "evals/uav-expert/drafts/UAV-E099.json", contents: '{"q":"what did Synthetic Client Zeta log?"}' },
    { path: "evals/notes.md", contents: "Placeholder Co. and Omicron (Pty) Ltd" },
  ];

  it("fails closed when the list is missing or unusable", () => {
    for (const raw of [undefined, "", " \n ", "Ab, c"]) {
      expect(checkClientNames(raw, files)).toEqual({ ok: false, lines: [DENYLIST_MISSING] });
    }
    expect(DENYLIST_MISSING).toBe("EVAL_CLIENT_DENYLIST is not set in the eval-denylist environment (FAQ-0020)");
  });

  it("passes with a file count when nothing matches", () => {
    const result = checkClientNames(RAW, [files[0]]);
    expect(result.ok).toBe(true);
    expect(result.lines).toEqual(["client-name check passed: 1 file(s) scanned, no match"]);
  });

  it("prints one line per hit file: the quoted path and the fixed message", () => {
    const result = checkClientNames(RAW, files);
    expect(result).toEqual({
      ok: false,
      lines: [
        `"evals/uav-expert/drafts/UAV-E099.json": ${HIT_MESSAGE}`,
        `"evals/notes.md": ${HIT_MESSAGE}`,
      ],
    });
  });

  it("never prints a name, an entry index, a count of entries or a snippet", () => {
    const { lines } = checkClientNames(RAW, files);
    for (const line of lines) {
      const withoutPath = line.replace(/^"[^"]*": /, "");
      expect(withoutPath).toBe(HIT_MESSAGE);
      expect(withoutPath).not.toMatch(NAME_FRAGMENTS);
      expect(withoutPath).not.toMatch(/#|\d/);
    }
    expect(HIT_MESSAGE).toBe("a client-name deny list entry matched");
  });

  it("withholds a path that itself matches", () => {
    const { lines } = checkClientNames(RAW, [{ path: "evals/synthetic-client-zeta/a.md", contents: "" }, { path: "evals/Synthetic Client Zeta.md", contents: "" }]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toMatch(NAME_FRAGMENTS);
  });

  it("quotes paths so a newline in a file name cannot start a workflow command", () => {
    const { lines } = checkClientNames(RAW, [{ path: "evals/a\n::error::x.md", contents: "Placeholder Co." }]);
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("\n");
  });
});

describe("parseLsTree", () => {
  it("keeps blobs, skips submodules, and takes -z paths verbatim", () => {
    const out =
      "100644 blob aaa111\tevals/a b.json\0" +
      "160000 commit bbb222\tevals/sub\0" +
      "100644 blob ccc333\tevals/x\ty.md\0";
    expect(parseLsTree(out)).toEqual([
      { sha: "aaa111", path: "evals/a b.json" },
      { sha: "ccc333", path: "evals/x\ty.md" },
    ]);
  });
});

describe("the TypeScript copy in evals/case-validation.ts stays in step (FAQ-0020)", () => {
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

describe("check-client-names.mjs CLI", () => {
  const cli = join(dirname(fileURLToPath(import.meta.url)), "check-client-names.mjs");
  const dir = mkdtempSync(join(tmpdir(), "client-names-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "drafts"));
  writeFileSync(join(dir, "drafts", "X-E001.json"), JSON.stringify({ question: "Was Synthetic Client Zeta on site?" }));
  writeFileSync(join(dir, "clean.md"), "SYNTH only");

  const run = (env) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, [cli, "--dir", dir], { env, encoding: "utf8", stdio: "pipe" }) };
    } catch (error) {
      return { code: error.status, out: `${error.stdout}${error.stderr}` };
    }
  };

  it("fails on a planted name, printing the path and not the name", () => {
    const { code, out } = run({ PATH: process.env.PATH, EVAL_CLIENT_DENYLIST: "Synthetic Client Zeta" });
    expect(code).toBe(1);
    expect(out).toContain("X-E001.json");
    expect(out).toContain(HIT_MESSAGE);
    expect(out).not.toMatch(/synthetic|zeta/i);
  });

  it("fails closed without the list", () => {
    const { code, out } = run({ PATH: process.env.PATH });
    expect(code).toBe(1);
    expect(out.trim()).toBe(DENYLIST_MISSING);
  });

  it("passes when nothing matches", () => {
    const { code, out } = run({ PATH: process.env.PATH, EVAL_CLIENT_DENYLIST: "Omicron (Pty) Ltd" });
    expect(code).toBe(0);
    expect(out).toContain("2 file(s) scanned, no match");
  });
});
