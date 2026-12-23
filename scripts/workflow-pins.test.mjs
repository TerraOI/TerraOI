// #657: every action a workflow runs is pinned to a commit. A tag such as `v7` can be moved to other
// code; a 40-hex commit SHA cannot. The version comment beside it says which release the SHA is, and
// Dependabot (.github/dependabot.yml) updates both together. Nothing here talks to GitHub, so this
// does not prove that a SHA matches its comment: check that when reviewing a bump.
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const DIR = ".github/workflows";
const dir = fileURLToPath(new URL(`../${DIR}/`, import.meta.url));

// Any `uses` key on a line, wherever it sits, so a form USES cannot read is reported and not skipped.
const MENTION = /(?:^|[\s{,])(["']?)uses\1\s*:(?=\s|$)/;
// `uses: ref`, `- uses: ref`, key and value quoted or not, then an optional comment.
const USES = /^\s*(?:-\s+)?(["']?)uses\1\s*:\s+(["']?)([^\s"'#]+)\2(?:\s+#\s*(.*?))?\s*$/;
const PINNED = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/;
const VERSION = /^v\d+(?:\.\d+){0,2}(?:\s|$)/;

/** Every `uses:` line of a workflow (steps and reusable workflows), each with its problem or null. */
function readUses(text) {
  const found = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    if (/^\s*#/.test(raw) || !MENTION.test(raw)) return;
    const [, , , ref, comment] = USES.exec(raw) ?? [];
    let problem = null;
    if (!ref) problem = "cannot be read; write it as `uses: owner/repo@<sha> # vX.Y.Z` on one line";
    else if (ref.startsWith("./")) problem = null; // Local: this repository's own commit.
    else if (!PINNED.test(ref)) problem = "is not pinned to a 40-hex commit SHA";
    else if (!VERSION.test(comment ?? "")) problem = "has no `# vX.Y.Z` version comment";
    found.push({ line: i + 1, text: raw.trim(), problem });
  });
  return found;
}

const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("reading `uses:` lines", () => {
  it.each([
    `      - uses: actions/checkout@${SHA} # v7.0.1`,
    `        uses: actions/checkout@${SHA} # v7.0.1`,
    `      - uses: "actions/checkout@${SHA}" # v7.0.1`,
    `      - 'uses': 'actions/checkout@${SHA}' # v7`,
    `    uses: owner/repo/.github/workflows/build.yml@${SHA} # v1.2.3`,
    "    uses: ./.github/workflows/build.yml",
    "      - uses: './.github/actions/setup'",
  ])("accepts %s", (line) => {
    expect(readUses(line)).toEqual([expect.objectContaining({ problem: null })]);
  });

  it.each([
    ["a tag", "      - uses: actions/checkout@v7", /40-hex/],
    ["a tag with a version comment", "        uses: actions/checkout@v7 # v7.0.1", /40-hex/],
    ["a quoted tag", '      - uses: "actions/checkout@v7"', /40-hex/],
    ["a branch of a reusable workflow", "    uses: owner/repo/.github/workflows/build.yml@main", /40-hex/],
    ["no ref", "      - uses: actions/checkout", /40-hex/],
    ["a short SHA", `      - uses: actions/checkout@${SHA.slice(0, 12)} # v7.0.1`, /40-hex/],
    ["a longer hex string", `      - uses: actions/checkout@${SHA}0 # v7.0.1`, /40-hex/],
    ["a container image", "      - uses: docker://alpine:3.20", /40-hex/],
    ["a SHA with no comment", `      - uses: actions/checkout@${SHA}`, /version comment/],
    ["a SHA whose comment is no version", `      - uses: actions/checkout@${SHA} # latest`, /version comment/],
    ["a flow mapping", "      - { uses: actions/checkout@v7 }", /cannot be read/],
    ["a value on the next line", "      - uses: >-", /cannot be read|40-hex/],
    ["an empty value", "      - uses:", /cannot be read/],
  ])("rejects %s", (_, line, problem) => {
    expect(readUses(line)).toEqual([expect.objectContaining({ problem: expect.stringMatching(problem) })]);
  });

  it("ignores a commented-out step and prose that is not a key", () => {
    expect(readUses("      # - uses: actions/checkout@v7\n      - name: The job reuses: nothing")).toEqual([]);
  });
});

// The TruffleHog action is a wrapper: its SHA pins the script, and its `version` input picks the image
// that does the scan (`latest` when absent). Dependabot bumps the SHA only, so its PR fails here until
// `version` is bumped too. A tag can still be moved; the image is not pinned by digest.
describe("the secret scan runs a fixed release on a checkout without a token", () => {
  const job = readFileSync(`${dir}pr-policy.yml`, "utf8").split(/\n(?= {2}[\w-]+:\n)/).find((j) => j.includes("trufflesecurity/trufflehog@"));

  it("runs the image of the release the action is pinned to", () => {
    const pinned = /trufflesecurity\/trufflehog@[0-9a-f]{40} # v(\d+\.\d+\.\d+)/.exec(job ?? "")?.[1];
    expect(pinned).toBeDefined();
    expect(/^ {10}version: (\S+)$/m.exec(job)?.[1]).toBe(pinned);
  });

  it("checks out without leaving the token in .git/config", () => {
    expect(job).toMatch(/^ {10}persist-credentials: false$/m);
  });
});

describe("every action in the workflows is pinned", () => {
  const files = readdirSync(dir).filter((f) => /\.ya?ml$/.test(f));
  const uses = files.flatMap((f) => readUses(readFileSync(`${dir}${f}`, "utf8")).map((u) => ({ ...u, path: `${DIR}/${f}` })));

  it("finds the lines it is meant to check (not a vacuous pass)", () => {
    expect(uses.length).toBeGreaterThan(0);
    expect(uses.some((u) => u.text.includes("actions/checkout@"))).toBe(true);
  });

  it("pins each one to a commit SHA with a version comment", () => {
    expect(uses.filter((u) => u.problem).map((u) => `${u.path}:${u.line}: ${u.text} ${u.problem}`)).toEqual([]);
  });
});
