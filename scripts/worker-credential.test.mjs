// Unit tests for scripts/worker-credential.mjs (T-211, #134). No database is touched: the point of
// these assertions is the token/digest discipline and the validation that stops a typo producing a
// credential that leases nothing. The CLI body is tested through runCli with an injected connection.
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it, vi } from "vitest";

import {
  digestOf,
  insertSql,
  newToken,
  parseArgs,
  revokeSql,
  runCli,
} from "./worker-credential.mjs";

describe("worker credential issuance", () => {
  it("issues a token whose shape fits the lease_token/contract bounds and is not a hex-only alphabet", () => {
    const token = newToken();
    expect(token).toHaveLength(43);
    expect(token).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(newToken()).not.toBe(token);
  });

  it("stores a lowercase 64-hex sha-256 digest, deterministically", () => {
    const token = newToken();
    const first = digestOf(token);
    expect(first).toMatch(/^[0-9a-f]{64}$/);
    // Matches the CHECK on job_api.worker_credentials.token_hash and the digest the RPCs compare.
    expect(digestOf(token)).toBe(first);
    expect(digestOf(token)).not.toBe(token);
  });

  it("refuses to digest something that is not a token, rather than hashing a typo into a credential", () => {
    expect(() => digestOf("short")).toThrow(/43-character/);
    expect(() => digestOf(null)).toThrow(/43-character/);
  });

  it("parses an issue command into exactly the columns the table has", () => {
    const spec = parseArgs([
      "issue",
      "--label",
      "syn-box-company1",
      "--executor",
      "local_box",
      "--org",
      "11111111-1111-4111-8111-111111111111,22222222-2222-4222-8222-222222222222",
    ]);
    expect(spec).toEqual({
      action: "issue",
      label: "syn-box-company1",
      executor: "local_box",
      orgs: [
        "11111111-1111-4111-8111-111111111111",
        "22222222-2222-4222-8222-222222222222",
      ],
    });
  });

  it("rejects an executor outside the two the schema allows (#135: one credential, one executor)", () => {
    expect(() =>
      parseArgs(["issue", "--label", "syn-box-1", "--executor", "third_party_ocr", "--org", "x"]),
    ).toThrow(/one credential, one executor/);
  });

  it("rejects a label that would break the column CHECK, an empty org list, an over-long one, and a malformed uuid", () => {
    expect(() => parseArgs(["issue", "--label", "A", "--executor", "local_box", "--org", "x"])).toThrow(
      /must match/,
    );
    expect(() =>
      parseArgs(["issue", "--label", "syn-box-1", "--executor", "local_box"]),
    ).toThrow(/between 1 and 8/);
    const nine = Array.from({ length: 9 }, (_, i) => i + 1).join(",");
    expect(() =>
      parseArgs(["issue", "--label", "syn-box-1", "--executor", "local_box", "--org", nine]),
    ).toThrow(/between 1 and 8/);
    const eight = Array.from({ length: 8 }, (_, i) => i + 1).join(",");
    expect(() =>
      parseArgs(["issue", "--label", "syn-box-1", "--executor", "local_box", "--org", eight]),
    ).toThrow(/not a uuid/);
  });

  it("keeps revoke a one-argument operation, so a revocation cannot be steered by extra flags", () => {
    const spec = parseArgs(["revoke", "--label", "syn-box-company1"]);
    expect(spec.action).toBe("revoke");
    expect(spec.orgs).toEqual([]);
    expect(() =>
      parseArgs(["revoke", "--label", "syn-box-company1", "--executor", "local_box"]),
    ).toThrow(/only --label/);
  });

  it("prints SQL that never contains a token, only the hash placeholder", () => {
    const sql = insertSql({
      label: "syn-box-company1",
      executor: "local_box",
      orgs: ["11111111-1111-4111-8111-111111111111"],
    });
    expect(sql).toContain("job_api.worker_credentials");
    expect(sql).toContain("array['11111111-1111-4111-8111-111111111111'::uuid]::uuid[]");
    expect(sql).toContain("'<64-hex-sha256-of-the-token>'");
    expect(sql).not.toMatch(/[A-Za-z0-9_-]{43}/);
    expect(revokeSql({ label: "syn-box-company1" })).toContain("revoked_at = now()");
    expect(revokeSql({ label: "syn-box-company1" })).toContain("revoked_at is null");
  });
});

const ORG = "11111111-1111-4111-8111-111111111111";
const ISSUE_ARGV = ["issue", "--label", "syn-box-company1", "--executor", "local_box", "--org", ORG];
const TOKEN_LINE = /^[A-Za-z0-9_-]{43}$/;

// The entry guard used to compare import.meta.url with `file://${process.argv[1]}`. import.meta.url
// is percent-encoded, so from a checkout whose path has a space (or a non-ASCII character, or a
// Windows drive) the guard was false and `issue`/`revoke` exited 0 having printed and written
// nothing. provision-tenant.mjs's pathToFileURL guard is the fix; this runs the real file from such
// a path. Only `revoke` is run: it needs no connection and no `postgres` import.
describe("worker credential entry guard", () => {
  it("runs the command when the script's path contains a space", () => {
    // realpath: macOS's tmpdir sits behind a symlink, and import.meta.url is the resolved path.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "terraoi cred ")));
    try {
      const script = join(dir, "worker-credential.mjs");
      for (const file of ["worker-credential.mjs", "owner-db.mjs"]) {
        copyFileSync(fileURLToPath(new URL(`./${file}`, import.meta.url)), join(dir, file));
      }
      const out = execFileSync(process.execPath, [script, "revoke", "--label", "syn-box-company1"], {
        encoding: "utf8",
        env: { PATH: process.env.PATH ?? "" },
      });
      expect(out).toContain(revokeSql({ label: "syn-box-company1" }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("worker credential CLI paths that never connect", () => {
  it("revoke only prints SQL, even with OWNER_DB_URL set", async () => {
    const connect = vi.fn();
    const out = [];
    const code = await runCli({
      argv: ["revoke", "--label", "syn-box-company1"],
      env: { OWNER_DB_URL: ["postgresql", "//owner:pw@db.internal/x"].join(":") },
      connect,
      log: (l) => out.push(l),
    });
    expect(code).toBe(0);
    expect(connect).not.toHaveBeenCalled();
    expect(out.join("\n")).toContain(revokeSql({ label: "syn-box-company1" }));
  });

  it("issue without OWNER_DB_URL prints the SQL with the digest and the token, and connects to nothing", async () => {
    const connect = vi.fn();
    const out = [];
    const code = await runCli({ argv: ISSUE_ARGV, env: {}, connect, log: (l) => out.push(l) });
    expect(code).toBe(0);
    expect(connect).not.toHaveBeenCalled();
    const token = out.find((l) => TOKEN_LINE.test(l));
    expect(token).toBeDefined();
    const printed = out.join("\n");
    expect(printed).toContain(digestOf(token));
    expect(printed).not.toContain("<64-hex-sha256-of-the-token>");
  });
});

// A close failure must not replace the result (the #357 N3 pattern; #402 and #403 for job-db and
// provision-tenant). The INSERT has committed and the token is on the screen: a rejected end()
// used to turn that into a non-zero exit with driver text, inviting the operator to issue again.
// The close error's text is not logged, since it can carry connection detail.
describe("worker credential CLI when the client fails to close", () => {
  // Built at runtime so the CI secret scanner does not flag this fake connection string.
  const DSN = ["postgresql", "//owner:supersecretvalue@db.internal:5432/postgres"].join(":");
  const closeError = () => new Error(`secret-dsn-detail: connection to ${DSN} reset`);

  it("a committed insert still exits 0, keeps the printed token, and logs one sanitized warning", async () => {
    const insertCredential = vi.fn().mockResolvedValue(undefined);
    const end = vi.fn().mockRejectedValue(closeError());
    const connect = vi.fn(() => ({ insertCredential, end }));
    const out = [];
    const code = await runCli({
      argv: ISSUE_ARGV,
      env: { OWNER_DB_URL: DSN },
      connect,
      log: (l) => out.push(l),
    });
    expect(code).toBe(0);
    expect(connect).toHaveBeenCalledWith(DSN, { OWNER_DB_URL: DSN });
    expect(end).toHaveBeenCalledTimes(1);
    const token = out.find((l) => TOKEN_LINE.test(l));
    expect(token).toBeDefined();
    expect(insertCredential).toHaveBeenCalledWith({
      label: "syn-box-company1",
      digest: digestOf(token),
      executor: "local_box",
      orgs: [ORG],
    });
    expect(out.filter((l) => /did not close cleanly/.test(l))).toHaveLength(1);
    expect(out.join("\n")).not.toMatch(/secret-dsn-detail|supersecretvalue|db\.internal|postgresql:/);
  });

  it("an insert error is the error surfaced, not the later close error, and no token is printed", async () => {
    const insertError = new Error("duplicate key value violates unique constraint");
    const end = vi.fn().mockRejectedValue(closeError());
    const out = [];
    await expect(
      runCli({
        argv: ISSUE_ARGV,
        env: { OWNER_DB_URL: DSN },
        connect: () => ({ insertCredential: vi.fn().mockRejectedValue(insertError), end }),
        log: (l) => out.push(l),
      }),
    ).rejects.toBe(insertError);
    expect(end).toHaveBeenCalledTimes(1);
    expect(out.some((l) => TOKEN_LINE.test(l))).toBe(false);
    expect(out.join("\n")).not.toMatch(/secret-dsn-detail|supersecretvalue/);
  });
});
