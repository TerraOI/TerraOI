// T-312 / T-117 D-5 (#297 ruling, 2026-12-22): tests for the staging-only trial publication script.
//
// Nothing here opens a socket: `connect` is injected, and the fake below keeps a small catalog with
// real transaction semantics (a throw discards the working copy, a read-only transaction refuses a
// write), so "dry run writes nothing" and "rollback on failure" are checked on state, not on mocks.
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import postgres from "postgres";
import { afterAll, describe, expect, it, vi } from "vitest";

import { STAGING_PROJECT_REF_SHA256, connectWithPostgres, identifyStaging, parseArgs, run, trialRecord } from "./publish-staging-trial.mjs";
import { checkReleaseConfig } from "./release-preflight.mjs";
import { authority } from "./tls-fixtures.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

// Synthetic refs. The DSN is assembled, never written out: the secret scan keys on the literal shape
// (see provision-tenant.test.mjs).
const STAGING = "synthstagingrefaaaaa";
const OTHER = "synthproductionrefbb";
const PINNED = createHash("sha256").update(STAGING).digest("hex");
const PASSWORD = "supersecretvalue";
const SCHEME = "post" + "gres";
const dsn = (user, host, tail = "/postgres", password = PASSWORD) => `${SCHEME}://${user}:${password}@${host}${tail}`;
const direct = (ref) => dsn("postgres", `db.${ref}.supabase.co:5432`);
const pooled = (ref) => dsn(`postgres.${ref}`, "aws-0-eu-west-2.pooler.supabase.com:6543");

const ENV = { SUPABASE_STAGING_PROJECT_REF: STAGING, OWNER_DB_URL: direct(STAGING) };
const ARGV = ["--expert", "uav-expert", "--version", "1.0.0", "--reason", "end-to-end chat test"];

function fakeDb({ status = "registered", promptStatus = "published", hosts = ["company1-staging.terraoi.app"], fail, failCommit } = {}) {
  const db = {
    state: { status, promptStatus, publishedAt: status === "published" ? new Date("2026-12-01T00:00:00Z") : null },
    writes: [],
    reads: [],
    modes: [],
    end: vi.fn(async () => {}),
  };
  db.connect = vi.fn(() => ({
    end: db.end,
    async transaction(mode, fn) {
      db.modes.push(mode);
      const work = { ...db.state };
      const query = async (text, params = []) => {
        const error = fail?.(text);
        if (error) throw error;
        if (/^select host from public\.tenant_domains/.test(text)) return hosts.map((host) => ({ host }));
        if (/^select/.test(text)) {
          db.reads.push(text);
          if (params[0] !== "uav-expert" || params[1] !== "1.0.0") return [];
          return [{ status: work.status, published_at: work.publishedAt, prompt_id: "uav-expert-system", prompt_version: "1.0.0", prompt_status: work.promptStatus }];
        }
        if (mode !== "read write") throw Object.assign(new Error("read-only"), { code: "25006" });
        db.writes.push({ text, params });
        if (/^update public\.expert_definitions/.test(text)) {
          if (work.status !== "registered") return [];
          work.status = "published";
          work.publishedAt = new Date("2026-12-22T23:30:00Z");
          return [{ status: "published", published_at: work.publishedAt }];
        }
        throw new Error(`unexpected statement: ${text}`);
      };
      const result = await fn(query);
      if (failCommit) throw failCommit;
      db.state = work;
      return result;
    },
  }));
  return db;
}

async function invoke({ argv = ARGV, env = ENV, db = fakeDb(), ...rest } = {}) {
  const out = [];
  const code = await run({ argv, env, connect: db.connect, log: (l) => out.push(l), pinnedRefHash: PINNED, ...rest });
  const printed = out.join("\n");
  // Every path through run() is held to this, not only the tests that are about it.
  for (const secret of [PASSWORD, STAGING, OTHER, `${SCHEME}://`]) expect(printed).not.toContain(secret);
  return { code, printed, db };
}

describe("refusals before any connection", () => {
  const without = (flag) => ARGV.filter((_, i) => i !== ARGV.indexOf(flag) && i !== ARGV.indexOf(flag) + 1);
  const withValue = (flag, value) => ARGV.map((a, i) => (i === ARGV.indexOf(flag) + 1 ? value : a));
  const cases = {
    "no expert": { argv: without("--expert") },
    "no version": { argv: without("--version") },
    "no reason": { argv: without("--reason") },
    "a blank reason": { argv: withValue("--reason", "   ") },
    "a reason of two lines": { argv: withValue("--reason", "one\ntwo") },
    "an overlong reason": { argv: withValue("--reason", "x".repeat(501)) },
    "a reason holding the password": { argv: withValue("--reason", `test ${PASSWORD}`) },
    "a reason holding the project ref": { argv: withValue("--reason", `test ${STAGING}`) },
    "a malformed expert key": { argv: withValue("--expert", "UAV Expert") },
    "a version pattern": { argv: withValue("--version", "1.*") },
    "a flag with no value": { argv: ["--expert", "--version", "1.0.0", "--reason", "x"] },
    "a repeated flag": { argv: [...ARGV, "--expert", "gpr-expert"] },
    "a DSN on the command line": { argv: [...ARGV, direct(STAGING)] },
    "a DSN as an unknown flag": { argv: [...ARGV, `--db=${direct(STAGING)}`] },
    "a DSN given as the expert": { argv: withValue("--expert", direct(STAGING)) },
    "no staging ref": { env: { OWNER_DB_URL: direct(STAGING) } },
    "a blank staging ref": { env: { ...ENV, SUPABASE_STAGING_PROJECT_REF: "  " } },
    "a malformed staging ref": { env: { ...ENV, SUPABASE_STAGING_PROJECT_REF: "staging" } },
    "no DSN": { env: { SUPABASE_STAGING_PROJECT_REF: STAGING } },
    "a DSN that does not parse": { env: { ...ENV, OWNER_DB_URL: `${SCHEME}://postgres:${PASSWORD}@[bad` } },
    "another project, direct": { env: { ...ENV, OWNER_DB_URL: direct(OTHER) } },
    "another project, pooled": { env: { ...ENV, OWNER_DB_URL: pooled(OTHER) } },
    "a host that names no project": { env: { ...ENV, OWNER_DB_URL: dsn("postgres", "db.example.test:5432") } },
    "a pooler user that names no project": { env: { ...ENV, OWNER_DB_URL: dsn("postgres", "aws-0-eu-west-2.pooler.supabase.com:6543") } },
    "a correct pooler user on an unknown host": { env: { ...ENV, OWNER_DB_URL: dsn(`postgres.${STAGING}`, "db.example.test:6543") } },
    "a correct pooler user on a lookalike host": { env: { ...ENV, OWNER_DB_URL: dsn(`postgres.${STAGING}`, "x.pooler.supabase.com.example.test:6543") } },
    "a pooler user with an extra part": { env: { ...ENV, OWNER_DB_URL: dsn(`postgres.${OTHER}.${STAGING}`, "aws-0-eu-west-2.pooler.supabase.com:6543") } },
    "another protocol": { env: { ...ENV, OWNER_DB_URL: direct(STAGING).replace(SCHEME, "https") } },
    "a DSN with no database": { env: { ...ENV, OWNER_DB_URL: dsn("postgres", `db.${STAGING}.supabase.co`, "/") } },
    "port 0, which the driver would replace": { env: { ...ENV, OWNER_DB_URL: dsn("postgres", `db.${STAGING}.supabase.co:0`) } },
    "a reason holding the password as the DSN encodes it": {
      argv: withValue("--reason", "test p%40ssword"),
      env: { ...ENV, OWNER_DB_URL: dsn("postgres", `db.${STAGING}.supabase.co`, "/postgres", "p%40ssword") },
    },
    "a lookalike host": { env: { ...ENV, OWNER_DB_URL: dsn("postgres", `db.${STAGING}.supabase.co.example.test`) } },
    "the staging ref only in the password": { env: { ...ENV, OWNER_DB_URL: dsn("postgres", `db.${OTHER}.supabase.co`, "/postgres", STAGING) } },
    "two hosts": { env: { ...ENV, OWNER_DB_URL: dsn("postgres", `db.${STAGING}.supabase.co,db.${OTHER}.supabase.co`) } },
    "a host override in the query": { env: { ...ENV, OWNER_DB_URL: dsn("postgres", `db.${STAGING}.supabase.co`, `/postgres?host=db.${OTHER}.supabase.co`) } },
    // The driver's own URL parser splits on the last @, the WHATWG one stops at #.
    "a fragment that hides a second host": { env: { ...ENV, OWNER_DB_URL: `${SCHEME}://postgres:x@db.${STAGING}.supabase.co#@db.${OTHER}.supabase.co/postgres` } },
    "a stray fragment": { env: { ...ENV, OWNER_DB_URL: `${direct(STAGING)}#x` } },
    "a DSN with no password": { env: { ...ENV, OWNER_DB_URL: `${SCHEME}://postgres@db.${STAGING}.supabase.co/postgres` } },
    "a CI runner": { env: { ...ENV, CI: "true" } },
    "an unreadable wrangler.jsonc": { readConfig: () => { throw new Error("ENOENT"); } },
    "no staging routes in wrangler.jsonc": { readConfig: () => ({ env: { staging: { routes: [] } } }) },
  };
  for (const [name, options] of Object.entries(cases)) {
    it(`refuses ${name}, with and without --apply`, async () => {
      for (const extra of [[], ["--apply"]]) {
        const { code, printed, db } = await invoke({ ...options, argv: [...(options.argv ?? ARGV), ...extra] });
        expect(code).toBe(2);
        expect(printed).toMatch(/^error: /m);
        expect(db.connect).not.toHaveBeenCalled();
      }
    });
  }

  it("prints usage and dials nothing for --help or no arguments", async () => {
    for (const argv of [[], ["--help"]]) {
      const { code, printed, db } = await invoke({ argv });
      expect(code).toBe(0);
      expect(printed).toMatch(/usage:/);
      expect(db.connect).not.toHaveBeenCalled();
    }
  });
});

describe("the pinned hash of the staging ref", () => {
  it("refuses every run while it is unset or not a SHA-256, and says what the owner must do", async () => {
    for (const pinnedRefHash of [null, "", "abc", PINNED.toUpperCase()]) {
      const { code, printed, db } = await invoke({ argv: [...ARGV, "--apply"], pinnedRefHash });
      expect(code).toBe(2);
      expect(printed).toMatch(/STAGING_PROJECT_REF_SHA256 is not set.*Supabase dashboard.*--print-ref-hash.*PR/);
      expect(db.connect).not.toHaveBeenCalled();
    }
  });

  it("refuses another project even when the ref and the DSN agree and its database holds only staging hosts", async () => {
    for (const url of [direct(OTHER), pooled(OTHER)]) {
      const { code, printed, db } = await invoke({
        argv: [...ARGV, "--apply"],
        env: { SUPABASE_STAGING_PROJECT_REF: OTHER, OWNER_DB_URL: url },
      });
      expect(code).toBe(2);
      expect(printed).toMatch(/is not the staging project pinned/);
      expect(db.connect).not.toHaveBeenCalled();
    }
  });

  it("the right ref still has to pass the DSN and the database checks", async () => {
    const wrongDsn = await invoke({ env: { ...ENV, OWNER_DB_URL: direct(OTHER) } });
    expect(wrongDsn.code).toBe(2);
    expect(wrongDsn.printed).toMatch(/OWNER_DB_URL does not address/);
    const wrongHosts = await invoke({ db: fakeDb({ hosts: ["company1.terraoi.app"] }) });
    expect(wrongHosts.code).toBe(1);
    expect(wrongHosts.db.connect).toHaveBeenCalledTimes(1);
  });

  it("run uses the shipped constant by default, which is unset or a SHA-256 and never this synthetic ref", async () => {
    expect(STAGING_PROJECT_REF_SHA256 === null || /^[0-9a-f]{64}$/.test(STAGING_PROJECT_REF_SHA256)).toBe(true);
    const { code, db } = await invoke({ pinnedRefHash: undefined });
    expect(code).toBe(2);
    expect(db.connect).not.toHaveBeenCalled();
  });

  it("the release preflight's secret and ref scan accepts the hash and still refuses the ref", () => {
    const rules = (value) => checkReleaseConfig({ env: { staging: { vars: { X: value } } } }, "staging").findings.map((f) => f.rule);
    expect(rules(PINNED)).toEqual(rules(""));
    expect(rules(`https://${STAGING}.supabase.co`)).toContain("project-ref-in-config");
  });
});

describe("--print-ref-hash", () => {
  it("prints only the hash, needs neither the DSN nor a pinned hash, and connects to nothing", async () => {
    const readConfig = vi.fn();
    const { code, printed, db } = await invoke({
      argv: ["--print-ref-hash"], env: { SUPABASE_STAGING_PROJECT_REF: ` ${STAGING}\n` }, pinnedRefHash: null, readConfig,
    });
    expect(code).toBe(0);
    expect(printed).toBe(PINNED);
    expect(db.connect).not.toHaveBeenCalled();
    expect(readConfig).not.toHaveBeenCalled();
  });

  it("refuses a ref given as an argument, any other flag, and a missing or malformed ref", async () => {
    for (const options of [
      { argv: ["--print-ref-hash", STAGING] },
      { argv: [`--print-ref-hash=${STAGING}`] },
      { argv: ["--print-ref-hash", "--apply"] },
      { argv: [...ARGV, "--print-ref-hash"] },
      { argv: ["--print-ref-hash"], env: {} },
      { argv: ["--print-ref-hash"], env: { SUPABASE_STAGING_PROJECT_REF: `https://${STAGING}.supabase.co` } },
    ]) {
      const { code, printed, db } = await invoke(options);
      expect(code).toBe(2);
      expect(printed).not.toMatch(/[0-9a-f]{64}/);
      expect(db.connect).not.toHaveBeenCalled();
    }
  });
});

describe("identifyStaging", () => {
  it("accepts the direct and the pooler form, and returns the parsed target that is dialled", () => {
    expect(identifyStaging(ENV, PINNED)).toEqual({
      ok: true,
      secrets: [STAGING, PASSWORD, PASSWORD],
      target: { host: `db.${STAGING}.supabase.co`, port: 5432, username: "postgres", password: PASSWORD, database: "postgres" },
    });
    const viaPooler = identifyStaging({ ...ENV, OWNER_DB_URL: pooled(STAGING) }, PINNED);
    expect(viaPooler.target).toMatchObject({ username: `postgres.${STAGING}`, port: 6543 });
  });

  it("decodes an escaped password", () => {
    const r = identifyStaging({ ...ENV, OWNER_DB_URL: dsn("postgres", `db.${STAGING}.supabase.co`, "/postgres", "p%40ss") }, PINNED);
    expect(r.target.password).toBe("p@ss");
  });
});

describe("parseArgs", () => {
  it("is a dry run unless --apply is given", () => {
    expect(parseArgs(ARGV).request).toEqual({ expertKey: "uav-expert", version: "1.0.0", reason: "end-to-end chat test", apply: false });
    expect(parseArgs([...ARGV, "--apply"]).request.apply).toBe(true);
  });
});

describe("the second identity check, read from the database before any write", () => {
  const STAGING_HOST = "company1-staging.terraoi.app";

  // No readConfig here: these run against the real wrangler.jsonc, whose env.production.routes is empty.
  for (const [name, hosts] of [
    ["no tenant host", []],
    ["only an unrouted host", ["company1.terraoi.app"]],
    ["production hosts and one stray staging host", ["company1.terraoi.app", "company2.terraoi.app", STAGING_HOST]],
    ["one unrouted host among staging hosts", [STAGING_HOST, "company2-staging.terraoi.app", "acme.terraoi.app"]],
  ]) {
    it(`refuses a database with ${name}, and does not print the hosts`, async () => {
      for (const argv of [ARGV, [...ARGV, "--apply"]]) {
        const { code, printed, db } = await invoke({ argv, db: fakeDb({ hosts }) });
        expect(code).toBe(1);
        expect(printed).toMatch(/env\.staging/);
        for (const host of hosts) expect(printed).not.toContain(host);
        expect(db.writes).toEqual([]);
        expect(db.state.status).toBe("registered");
      }
    });
  }

  it("accepts a database whose every host the real wrangler.jsonc routes under env.staging", async () => {
    const { code } = await invoke({ argv: [...ARGV, "--apply"], db: fakeDb({ hosts: [STAGING_HOST, "company2-staging.terraoi.app"] }) });
    expect(code).toBe(0);
  });

  const config = (production) => () => ({
    env: { staging: { routes: [{ pattern: `${STAGING_HOST}/*` }] }, production: { routes: [{ pattern: production }] } },
  });

  it("refuses a host routed under both environments", async () => {
    const { code, db } = await invoke({ argv: [...ARGV, "--apply"], readConfig: config(`${STAGING_HOST}/*`) });
    expect(code).toBe(1);
    expect(db.writes).toEqual([]);
  });

  it("still accepts staging when production routes a wildcard over the zone", async () => {
    const { code } = await invoke({ argv: [...ARGV, "--apply"], readConfig: config("*.terraoi.app/*") });
    expect(code).toBe(0);
  });
});

describe("dry run", () => {
  it("uses a read-only transaction, writes nothing and prints no record", async () => {
    const { code, printed, db } = await invoke({ db: fakeDb() });
    expect(code).toBe(0);
    expect(db.modes).toEqual(["read only"]);
    expect(db.reads[0]).not.toMatch(/for update/);
    expect(db.writes).toEqual([]);
    expect(db.state.status).toBe("registered");
    expect(printed).toMatch(/dry run/i);
    expect(printed).toMatch(/uav-expert-system@1\.0\.0/);
    expect(printed).toMatch(/permanently uses up that version on staging for the gated F36 publication/);
    expect(printed).toMatch(/registered only for the trial is the safer choice/);
    expect(printed).not.toContain("| Observed |");
    expect(db.end).toHaveBeenCalledTimes(1);
  });

  it("reports the same refusals as an apply", async () => {
    const { code, printed } = await invoke({ db: fakeDb({ status: "withdrawn" }) });
    expect(code).toBe(1);
    expect(printed).toMatch(/withdrawn/);
  });
});

describe("apply", () => {
  const argv = [...ARGV, "--apply"];

  it("changes only the named version's status, in one transaction", async () => {
    const { code, db } = await invoke({ argv });
    expect(code).toBe(0);
    expect(db.modes).toEqual(["read write"]);
    expect(db.writes).toHaveLength(1);
    expect(db.writes[0].text).toMatch(/^update public\.expert_definitions set status = 'published' where expert_key = \$1 and version = \$2 and status = 'registered' /);
    expect(db.reads[0]).toMatch(/ for update$/);
    expect(db.writes[0].params).toEqual(["uav-expert", "1.0.0"]);
    expect(db.state.status).toBe("published");
    expect(db.end).toHaveBeenCalledTimes(1);
  });

  it("prints the docs/status record, dated by the database and labelled as a trial", async () => {
    const { printed } = await invoke({ argv });
    expect(printed).toContain(
      "| **STAGING TRIAL publication (#297 D-5); not F36 or M1-PILOT evidence** | `uav-expert` version `1.0.0` published on the staging project on 2026-12-22 (UTC) | Observed | " +
        "Reason: end-to-end chat test. Published by the owner with `scripts/publish-staging-trial.mjs` before eval cases were approved, as an exception to F36. No eval run or approval stands behind it. " +
        "This permanently uses up that version on staging for the gated F36 publication: it cannot go back to registered, only be withdrawn for good |",
    );
    expect(printed.split("\n").filter((l) => !l.startsWith("|")).join("\n")).toMatch(/permanently uses up.*safer choice/);
    expect(printed).toMatch(/docs\/status\//);
  });

  for (const [name, db, message] of [
    ["an unknown version", { }, /no such expert version/],
    ["a withdrawn version", { status: "withdrawn" }, /withdrawn/],
    ["an already published version", { status: "published" }, /already published.*2026-12-01/],
    ["a retired prompt", { promptStatus: "retired" }, /retired/],
  ]) {
    it(`refuses ${name} and writes nothing`, async () => {
      const target = name === "an unknown version" ? argv.map((a) => (a === "1.0.0" ? "9.9.9" : a)) : argv;
      const { code, printed, db: used } = await invoke({ argv: target, db: fakeDb(db) });
      expect(code).toBe(1);
      expect(printed).toMatch(message);
      expect(printed).not.toContain("| Observed |");
      expect(used.writes).toEqual([]);
    });
  }

  it("rolls back when the write is refused, and keeps only the SQLSTATE", async () => {
    const db = fakeDb({
      fail: (text) => /^update public\.expert_definitions/.test(text)
        && Object.assign(new Error(`guard text ${PASSWORD}`), { code: "23514" }),
    });
    const { code, printed } = await invoke({ argv, db });
    expect(code).toBe(1);
    expect(printed).toMatch(/23514/);
    expect(printed).toMatch(/rolled back/);
    expect(printed).not.toMatch(/guard text/);
    expect(printed).not.toContain("| Observed |");
    expect(db.state.status).toBe("registered");
    expect(db.end).toHaveBeenCalledTimes(1);
  });

  const at = new Date("2026-12-22T23:30:00Z");
  for (const [name, readBack] of [
    ["no row", []],
    ["two rows", [{ status: "published", published_at: at }, { status: "published", published_at: at }]],
    ["another status", [{ status: "registered", published_at: at }]],
    ["no publication date", [{ status: "published", published_at: null }]],
  ]) {
    it(`rolls the write back when it reads back ${name}`, async () => {
      const db = fakeDb();
      const { connect } = db;
      db.connect = (target) => {
        const client = connect(target);
        return { ...client, transaction: (mode, fn) => client.transaction(mode, (query) => fn(async (text, params) => {
          const rows = await query(text, params);
          return text.startsWith("update") ? readBack : rows;
        })) };
      };
      const { code, printed } = await invoke({ argv, db });
      expect(code).toBe(1);
      expect(printed).toMatch(/did not read back as published\. Nothing was changed/);
      expect(db.writes).toHaveLength(1);
      expect(db.state.status).toBe("registered");
      expect(printed).not.toContain("| Observed |");
    });
  }

  it("never claims a rollback for an error at COMMIT, and gives the record to use if it landed", async () => {
    // EPIPE has the five-capital shape of a SQLSTATE and is not one. The rest are answers to COMMIT.
    for (const code of ["EPIPE", "CONNECTION_CLOSED", "08P01", "57P01", "XX000", "40003"]) {
      const failCommit = Object.assign(new Error(`lost db.${STAGING}.supabase.co`), { code });
      const result = await invoke({ argv, db: fakeDb({ failCommit }) });
      expect(result.code).toBe(1);
      expect(result.printed).toMatch(/outcome is unknown/);
      expect(result.printed).not.toMatch(/rolled back|[Nn]othing was changed/);
      expect(result.printed).toMatch(/only if .*already published since 2026-12-22/);
      // The server may still be finishing the commit, so the row is kept, not discarded.
      expect(result.printed).toMatch(/If it says it would publish, .*--apply can be run again\. Keep the row below until that run succeeds or a dry run says/);
      expect(result.printed).not.toMatch(/did not land|discard/);
      expect(result.printed).toContain("| Observed |");
    }
  });

  it("says nothing was changed when the connection drops before COMMIT is sent", async () => {
    const fail = (text) => text.startsWith("update") && Object.assign(new Error(PASSWORD), { code: "CONNECTION_CLOSED" });
    const { code, printed } = await invoke({ argv, db: fakeDb({ fail }) });
    expect(code).toBe(1);
    expect(printed).toMatch(/nothing was changed/i);
    expect(printed).not.toContain("| Observed |");
  });

  it("keeps the result when the client does not close cleanly", async () => {
    const db = fakeDb();
    db.end.mockRejectedValue(new Error(PASSWORD));
    const { code, printed } = await invoke({ argv, db });
    expect(code).toBe(0);
    expect(printed).toMatch(/did not close cleanly/);
  });

  it("reports a driver that throws while connecting without its text", async () => {
    const db = fakeDb();
    db.connect.mockImplementation(() => { throw new Error(PASSWORD); });
    const { code } = await invoke({ argv, db });
    expect(code).toBe(1);
  });
});

describe("trialRecord", () => {
  it("keeps a reason with a pipe inside its table cell", () => {
    const row = trialRecord({ expertKey: "gpr-expert", version: "1.0.0", reason: "a | b.", publishedAt: "2026-12-22T01:00:00Z" });
    expect(row).toContain("Reason: a \\| b. Published");
    expect(row.replaceAll("\\|", "").match(/\|/g)).toHaveLength(5);
  });
});

describe("connectWithPostgres", () => {
  const target = identifyStaging(ENV, PINNED).target;
  // Any CA certificate will do: owner-db.test.mjs covers what is done with it over real TLS.
  const dir = mkdtempSync(path.join(tmpdir(), "staging-trial-"));
  const caFile = path.join(dir, "ca.crt");
  const ca = authority("Synthetic Database CA").cert;
  writeFileSync(caFile, ca);
  const env = { ...ENV, SUPABASE_DB_CA_FILE: caFile };
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("dials the checked target over verified TLS and passes the transaction mode through", async () => {
    const unsafe = vi.fn(async () => [{ n: 1 }]);
    const begin = vi.fn(async (_mode, fn) => fn({ unsafe }));
    const driver = vi.fn(() => ({ begin, end: vi.fn() }));
    const client = connectWithPostgres(target, env, driver);
    expect(await client.transaction("read only", (query) => query("select 1", []))).toEqual([{ n: 1 }]);
    expect(driver.mock.calls[0][0]).toMatchObject({ ...target, ssl: { ca, rejectUnauthorized: true }, max: 1, prepare: false });
    expect(begin.mock.calls[0][0]).toBe("read only");
  });

  it("the real driver resolves that target to the checked host and user, whatever PGHOST says", () => {
    vi.stubEnv("PGHOST", `db.${OTHER}.supabase.co`);
    vi.stubEnv("PGUSER", "someone");
    try {
      let options;
      connectWithPostgres(target, env, (o) => { const sql = postgres(o); options = sql.options; return sql; });
      expect(options.host).toEqual([target.host]);
      expect(options.port).toEqual([5432]);
      expect(options.user).toBe("postgres");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("the ruling's limits", () => {
  const files = (dir) => readdirSync(path.join(root, dir)).filter((f) => /\.(sql|ya?ml)$/.test(f)).map((f) => `${dir}/${f}`);

  it("no migration, workflow or package script carries the trial path", () => {
    for (const file of [...files("supabase/migrations"), ...files(".github/workflows"), "package.json"]) {
      expect(readFileSync(path.join(root, file), "utf8"), file).not.toMatch(/publish-staging-trial/);
    }
  });

  it("the script turns no guard off and touches no eval or F36 record", () => {
    const source = readFileSync(path.join(root, "scripts/publish-staging-trial.mjs"), "utf8");
    expect(source).not.toMatch(/disable\s+trigger|session_replication_role|drop\s+constraint|eval_(runs|results|cases|reviews)|expert_publications|publish_expert_release/i);
  });
});
