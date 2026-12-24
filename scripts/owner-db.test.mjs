// #873: the owner scripts prove who the database server is before they send a login. Real TLS over
// loopback, with the real `postgres` driver. No hosted database is contacted.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { CA_FILE_VAR, DatabaseCaError, verifiedTls } from "./owner-db.mjs";
import * as provision from "./provision-tenant.mjs";
import * as trial from "./publish-staging-trial.mjs";
import { authority, fakePostgres, serverCertificate } from "./tls-fixtures.mjs";
import * as credential from "./worker-credential.mjs";

const USER = "synthetic_owner";
const ca = authority("Synthetic Database CA");
const otherCa = authority("Another CA");
let dir;
let caFile;
const servers = [];

beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "owner-db-"));
  caFile = path.join(dir, "ca.crt");
  writeFileSync(caFile, ca.cert);
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((s) => s.close()));
});

const serve = async (identity) => {
  const server = await fakePostgres(identity);
  servers.push(server);
  return server;
};
const dsn = (port, query = "") => ["postgresql", `//${USER}:synthetic@localhost:${port}/postgres${query}`].join(":");

/** Each script's own connect function, and one query through it. */
const SCRIPTS = {
  "provision-tenant.mjs": async (port, env, query) => {
    const client = provision.connectWithPostgres(dsn(port, query), env);
    try { await client.query("select 1"); } finally { await client.end(); }
  },
  "worker-credential.mjs": async (port, env, query) => {
    const client = await credential.connectWithPostgres(dsn(port, query), env);
    try {
      await client.insertCredential({ label: "x", digest: "0", executor: "local_box", orgs: [] });
    } finally { await client.end(); }
  },
  // This script parses the DSN itself and refuses other query parameters, so none reaches the driver.
  "publish-staging-trial.mjs": async (port, env) => {
    const target = { host: "localhost", port, username: USER, password: "synthetic", database: "postgres" };
    const client = trial.connectWithPostgres(target, env);
    try { await client.transaction("read only", (q) => q("select 1")); } finally { await client.end(); }
  },
};

describe.each(Object.entries(SCRIPTS))("%s", (_name, attempt) => {
  const env = () => ({ [CA_FILE_VAR]: caFile });

  it("sends the login to a server whose certificate the CA signed for that host", async () => {
    const server = await serve(serverCertificate("localhost", ca));
    await expect(attempt(server.port, env())).rejects.toMatchObject({ code: "28P01" });
    expect(server.received()).toContain(USER);
  });

  it.each([
    ["a certificate from another CA", () => serverCertificate("localhost", otherCa), /certificate/i],
    ["a self-signed certificate", () => serverCertificate("localhost"), /certificate/i],
    ["a certificate for another host", () => serverCertificate("db.example.test", ca), /altnames/i],
    ["no TLS at all", () => null, /SSL/],
  ])("sends nothing to a server with %s", async (_label, identity, reason) => {
    const server = await serve(identity());
    await expect(attempt(server.port, env())).rejects.toThrow(reason);
    expect(server.received()).toBe("");
  });

  it.each(["?sslmode=disable", "?sslmode=require", "?sslmode=prefer", "?ssl=false", ""])(
    "a connection string with %j cannot weaken it", async (query) => {
      const server = await serve(serverCertificate("localhost", otherCa));
      await expect(attempt(server.port, env(), query)).rejects.toThrow(/certificate/i);
      expect(server.received()).toBe("");
    });

  it("neither can the environment", async () => {
    vi.stubEnv("PGSSL", "false");
    vi.stubEnv("PGSSLMODE", "disable");
    vi.stubEnv("NODE_TLS_REJECT_UNAUTHORIZED", "0");
    const server = await serve(serverCertificate("localhost", otherCa));
    await expect(attempt(server.port, env())).rejects.toThrow(/certificate/i);
    expect(server.received()).toBe("");
  });

  it("does not connect without the CA file", async () => {
    const server = await serve(serverCertificate("localhost", ca));
    await expect(attempt(server.port, {})).rejects.toThrow(DatabaseCaError);
    expect(server.received()).toBe("");
  });
});

describe("verifiedTls", () => {
  it("trusts only the CA in the file and leaves verification on", () => {
    expect(verifiedTls({ [CA_FILE_VAR]: caFile })).toEqual({ ca: ca.cert, rejectUnauthorized: true });
  });

  it("refuses a missing, unreadable or malformed file, and names only the variable", () => {
    const notCa = path.join(dir, "not-a-ca.txt");
    writeFileSync(notCa, "not a certificate");
    const broken = path.join(dir, "broken.crt");
    writeFileSync(broken, "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n");
    const leaf = path.join(dir, "leaf.crt");
    writeFileSync(leaf, serverCertificate("localhost", ca).cert);
    for (const file of [undefined, " ", path.join(dir, "absent.crt"), notCa, broken, leaf]) {
      let error;
      try { verifiedTls({ [CA_FILE_VAR]: file }); } catch (e) { error = e; }
      expect(error, String(file)).toBeInstanceOf(DatabaseCaError);
      expect(error.message).toContain(CA_FILE_VAR);
      expect(error.message).not.toContain(dir);
    }
  });
});

describe("each script says what is missing and exits 2", () => {
  const lines = [];
  const log = (l) => lines.push(l);
  afterEach(() => { lines.length = 0; });

  it("provision-tenant.mjs", async () => {
    const code = await provision.run({
      argv: ["--slug", "acme", "--host", "acme.terraoi.app", "--name", "Acme", "--reason", "synthetic", "--requested-by", "ops@terraoi.test"],
      env: { CONTROL_PLANE_DB: dsn(1) },
      log,
    });
    expect(code).toBe(2);
    expect(lines.join("\n")).toContain(CA_FILE_VAR);
  });

  it("worker-credential.mjs, without printing a token", async () => {
    const code = await credential.runCli({
      argv: ["issue", "--label", "synthetic-box", "--executor", "local_box", "--org", "11111111-1111-4111-8111-111111111111"],
      env: { OWNER_DB_URL: dsn(1) },
      log,
    });
    expect(code).toBe(2);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain(CA_FILE_VAR);
  });

  it("publish-staging-trial.mjs", async () => {
    const ref = "abcdefghijklmnopqrst";
    const { createHash } = await import("node:crypto");
    const code = await trial.run({
      argv: ["--expert", "gpr-expert", "--version", "1.0.0", "--reason", "synthetic"],
      env: { SUPABASE_STAGING_PROJECT_REF: ref, OWNER_DB_URL: ["postgresql", `//postgres:x@db.${ref}.supabase.co/postgres`].join(":") },
      pinnedRefHash: createHash("sha256").update(ref).digest("hex"),
      log,
    });
    expect(code).toBe(2);
    expect(lines.join("\n")).toContain(CA_FILE_VAR);
  });
});
