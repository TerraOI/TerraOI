// T-304 — tests for scripts/provision-tenant.mjs, the F05 provisioning entry point (plan §15.0:
// "Tenant provisioning by script (F05), not an admin UI").
//
// Written before the module, per superpowers:test-driven-development: the first run of this file
// collects zero tests because the module does not exist, and that failure is what proves the
// assertions below are attached to something.
//
// Two of these tests are not about the script at all — they are about **drift**. The database and the
// script enforce the same rules (slug shape, host shape, locale, timezone, reserved slugs), and the
// database is the one that decides. So tests 8 and 9 read the merged migration off disk and compare
// the rule text, which means the JS copy cannot wander from the SQL copy unnoticed. A reviewer who
// changes one list will watch the other test go red.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";

import {
  ACTIVATION_EMAIL_RULE,
  ENTITLEMENT_RULES,
  HOST_MAX_DOTS,
  INVITATION_PATH,
  RESERVED_SLUGS,
  RULES,
  TIMEZONE_MAX_LENGTH,
  activateTenant,
  connectFromEnv,
  connectWithPostgres,
  entitleTenant,
  parseArgs,
  planEntitlements,
  provisionTenant,
  run,
  validateRequest,
} from "./provision-tenant.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const migrationsDir = path.join(here, "..", "supabase", "migrations");
// The provisioning rules live in whichever migration last (re)defines provision_tenant_v1: the
// lifecycle migration created it, and the #67 follow-up re-creates it. Located by content, not by
// full name: COORDINATION §3 may re-rule a timestamp, and that must not take this test down with it,
// and a later `create or replace` must not leave tests 8, 9, 9c and 14b reading a superseded body.
const migrationPath = path.join(
  migrationsDir,
  readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .filter((f) => readFileSync(path.join(migrationsDir, f), "utf8")
      .includes("create or replace function toi_control.provision_tenant_v1("))
    .at(-1),
);
// #67: the organisations.locale and timezone CHECKs that the provisioning rules must equal (test 9b).
// Located by suffix, for the same reason.
const localeTimezoneMigrationPath = path.join(
  migrationsDir,
  readdirSync(migrationsDir)
    .filter((f) => f.endsWith("_locale_timezone_checks.sql"))
    .sort()
    .at(-1),
);
// T-311's migration holds entitle_tenant_service_v1 and the key/version CHECKs it relies on. Located
// by suffix for the same reason as the lifecycle migration above.
const expertsMigrationPath = path.join(
  here,
  "..",
  "supabase",
  "migrations",
  readdirSync(path.join(here, "..", "supabase", "migrations"))
    .filter((f) => f.endsWith("_experts_and_prompts.sql"))
    .sort()
    .at(-1),
);

// The DSN fixtures are assembled rather than written out. TruffleHog's Postgres detector keys on the
// scheme-plus-slash-slash shape even when every part of the value is fake, and a fixture of exactly
// this kind failed the `secrets` job on #191 — the record is in release-preflight.test.mjs. If someone
// inlines a literal here, it is the secret scan that says so, not these tests.
const SCHEME = "post" + "gres";
const dsnWith = (password) =>
  `${SCHEME}://toi_provisioner:${password}@db.example.test:5432/postgres`;

const VALID = {
  slug: "acme-surveys",
  host: "acme-surveys.terraoi.app",
  displayName: "Acme Surveys",
  locale: "en",
  timezone: "UTC",
  reason: "pilot onboarding for the second tenant",
  requestedBy: "ops@terraoi.test",
};

describe("parseArgs", () => {
  it("1 turns the documented flags into a full request", () => {
    const parsed = parseArgs([
      "--slug", "acme-surveys",
      "--host", "acme-surveys.terraoi.app",
      "--name", "Acme Surveys",
      "--locale", "en",
      "--timezone", "UTC",
      "--reason", "pilot onboarding",
      "--requested-by", "ops@terraoi.test",
    ]);
    expect(parsed.ok).toBe(true);
    expect(parsed.request).toEqual({
      slug: "acme-surveys",
      host: "acme-surveys.terraoi.app",
      displayName: "Acme Surveys",
      locale: "en",
      timezone: "UTC",
      reason: "pilot onboarding",
      requestedBy: "ops@terraoi.test",
    });
  });

  it("2 defaults locale and timezone the way the merged column defaults do", () => {
    const parsed = parseArgs([
      "--slug", "acme", "--host", "acme.terraoi.app", "--name", "Acme",
      "--reason", "pilot", "--requested-by", "ops@terraoi.test",
    ]);
    expect(parsed.ok).toBe(true);
    expect(parsed.request.locale).toBe("en");
    expect(parsed.request.timezone).toBe("UTC");
  });

  it("3 refuses a missing reason rather than defaulting one", () => {
    const argv = ["--slug", "acme", "--host", "acme.terraoi.app", "--name", "Acme",
      "--requested-by", "ops@terraoi.test"];
    const parsed = parseArgs(argv);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(" ")).toMatch(/reason/i);
  });

  it("4 refuses a missing requested-by, because an unattributed action is what §972 forbids", () => {
    const parsed = parseArgs(["--slug", "acme", "--host", "acme.terraoi.app", "--name", "Acme",
      "--reason", "pilot"]);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(" ")).toMatch(/requested-by/i);
  });

  it("5 refuses an unknown flag instead of ignoring it", () => {
    const parsed = parseArgs(["--slug", "acme", "--host", "acme.terraoi.app", "--name", "Acme",
      "--reason", "pilot", "--requested-by", "ops@terraoi.test", "--admin-please"]);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(" ")).toMatch(/admin-please/);
  });

  it("6 refuses a repeated flag rather than letting the last one win silently", () => {
    const parsed = parseArgs(["--slug", "acme", "--slug", "other", "--host", "acme.terraoi.app",
      "--name", "Acme", "--reason", "pilot", "--requested-by", "ops@terraoi.test"]);
    expect(parsed.ok).toBe(false);
    expect(parsed.errors.join(" ")).toMatch(/slug/i);
  });

  it("7 prints usage and dials nothing for --help", async () => {
    const connect = vi.fn();
    const out = [];
    const code = await run({
      argv: ["--help"],
      env: { CONTROL_PLANE_DB: dsnWith("sentinel") },
      connect,
      log: (line) => out.push(line),
    });
    expect(code).toBe(0);
    expect(connect).not.toHaveBeenCalled();
    expect(out.join("\n")).toMatch(/provision-tenant/);
    expect(out.join("\n")).toMatch(/requested-by/);
  });
});

describe("validateRequest mirrors the database", () => {
  it("8 the reserved-slug list in this script is the list in the migration, word for word", () => {
    const sql = readFileSync(migrationPath, "utf8");
    const m = sql.match(/p_slug in \(([^)]*)\)/);
    expect(m, "the migration's reserved-slug clause was not found: this test is what stops the two lists drifting").not.toBeNull();
    const inSql = m[1].split(",").map((s) => s.trim().replace(/^'|'$/g, ""));
    expect(RESERVED_SLUGS).toEqual(inSql);
  });

  it("9 the rule regexes in this script are the regexes in the migration, character for character", () => {
    const sql = readFileSync(migrationPath, "utf8");
    // Slug, host, locale, timezone: each appears as a ~ pattern in provision_tenant_v1 or the column
    // CHECK it mirrors. The one difference allowed here is escaping: a JS regex literal must escape a
    // forward slash and SQL does not, so the comparison normalizes exactly that and nothing else.
    const normalize = (p) => p.replace(/\\\//g, "/");
    const patterns = [...sql.matchAll(/~ '(.*?)'/g)].map((x) => normalize(x[1]));
    for (const rule of [RULES.slug, RULES.host, RULES.locale, RULES.timezone]) {
      expect(patterns, `no SQL pattern in the migration matches the script's rule ${rule.source} — the two have drifted`).toContain(normalize(rule.source));
    }
  });

  it("9b the locale and timezone rules are the organisations CHECKs (#67), so the RPC never accepts what the table refuses", () => {
    const sql = readFileSync(localeTimezoneMigrationPath, "utf8");
    const normalize = (p) => p.replace(/\\\//g, "/");
    const locale = sql.match(/check \(locale ~ '(.*?)'\)/);
    const timezone = sql.match(/check \(timezone ~ '(.*?)' and char_length\(timezone\) <= (\d+)\)/);
    expect(locale, "the organisations.locale CHECK was not found").not.toBeNull();
    expect(timezone, "the organisations.timezone CHECK was not found").not.toBeNull();
    expect(normalize(RULES.locale.source)).toBe(locale[1]);
    expect(normalize(RULES.timezone.source)).toBe(timezone[1]);
    expect(TIMEZONE_MAX_LENGTH).toBe(Number(timezone[2]));
  });

  it("9c the timezone length ceiling here is the ceiling in provision_tenant_v1", () => {
    const sql = readFileSync(migrationPath, "utf8");
    const m = sql.match(/char_length\(p_timezone\) > (\d+)/);
    expect(m, "provision_tenant_v1's timezone length clause was not found").not.toBeNull();
    expect(TIMEZONE_MAX_LENGTH).toBe(Number(m[1]));
  });

  it("14b the host dot ceiling here is the ceiling in the migration, not one I remembered", () => {
    // The regex cannot express "at most one subdomain level", so the limit lives twice: in SQL as a
    // comparison, and here as a constant. Pinning the two against each other is the only reason a
    // future edit to one shows up as a red test rather than as a tenant that resolves for one party
    // and not the other.
    const sql = readFileSync(migrationPath, "utf8");
    const m = sql.match(/length\(p_host\) - length\(replace\(p_host, '\.', ''\)\)\) > (\d+)/);
    expect(m, "the migration's host dot-limit clause was not found").not.toBeNull();
    expect(HOST_MAX_DOTS).toBe(Number(m[1]));
  });

  it("10 a valid request passes", () => {
    expect(validateRequest(VALID)).toEqual([]);
  });

  it("11 a reserved slug is refused here, before anything is dialled", () => {
    for (const slug of RESERVED_SLUGS) {
      expect(validateRequest({ ...VALID, slug }).join(" "), slug).toMatch(/reserved/i);
    }
  });

  it("12 a slug the merged CHECK rejects is named, not sent", () => {
    const errors = validateRequest({ ...VALID, slug: "Acme Surveys" });
    expect(errors.join(" ")).toMatch(/slug/);
  });

  it("13 a single-character slug is refused (the merged CHECK needs two)", () => {
    expect(validateRequest({ ...VALID, slug: "a" }).join(" ")).toMatch(/slug/);
  });

  it("14 a host with two subdomain levels is refused, as tenancy_core:41-44 defines an exact host", () => {
    expect(validateRequest({ ...VALID, host: "acme.surveys.terraoi.app" }).join(" ")).toMatch(/host/);
  });

  it("15 a host with a scheme or port is refused rather than normalized away", () => {
    const errors = validateRequest({ ...VALID, host: "https://acme.terraoi.app:8443" });
    expect(errors.join(" ")).toMatch(/host/);
  });

  it("16 en-GB is accepted: Company1 is a UK tenant, and the widened CHECK stores it (#67)", () => {
    expect(validateRequest({ ...VALID, locale: "en-GB" })).toEqual([]);
    expect(validateRequest({ ...VALID, locale: "es-419" })).toEqual([]);
  });

  it("16b en-Gbr is refused here, as the widened CHECK refuses it, rather than reaching the table as a raw 23514", () => {
    for (const locale of ["en-Gbr", "en-gb", "EN", "en_US", "e"]) {
      expect(validateRequest({ ...VALID, locale }).join(" "), locale).toMatch(/locale/);
    }
  });

  it("17 a three-level IANA zone is accepted (#67)", () => {
    expect(validateRequest({ ...VALID, timezone: "America/Argentina/Buenos_Aires" })).toEqual([]);
    expect(validateRequest({ ...VALID, timezone: "Europe/London" })).toEqual([]);
  });

  it("17b a dotted segment, a fourth level and an over-long zone are refused, as the widened CHECK refuses them", () => {
    for (const timezone of ["Europe/Lon.don", "A/B/C/D", "../etc", "Europe//London",
      `Etc/${"a".repeat(TIMEZONE_MAX_LENGTH - 3)}`]) {
      expect(validateRequest({ ...VALID, timezone }).join(" "), timezone).toMatch(/timezone/);
    }
    // The over-long one is refused by the floor's length clause itself, not by the Intl layer behind
    // it (that layer runs only once the floor passes), so dropping the length check still goes red.
    const overLong = `Etc/${"a".repeat(TIMEZONE_MAX_LENGTH - 3)}`;
    expect(validateRequest({ ...VALID, timezone: overLong }).join(" ")).toMatch(/organisations\.timezone CHECK/);
    // The boundary itself is accepted by the floor: 64 characters is the ceiling, not past it. It is
    // asserted on the floor (RULES.timezone and TIMEZONE_MAX_LENGTH) because validateRequest now also
    // asks Intl, and Intl knows no zone called Etc/aaa...a (test 17c).
    const boundary = `Etc/${"a".repeat(TIMEZONE_MAX_LENGTH - 4)}`;
    expect(boundary).toHaveLength(TIMEZONE_MAX_LENGTH);
    expect(RULES.timezone.test(boundary)).toBe(true);
    expect(boundary.length <= TIMEZONE_MAX_LENGTH).toBe(true);
  });

  // The contract (docs/contracts/tenancy-and-context.md, Locale and timezone; the #67 ruling) puts a
  // real-value check on the application: Intl, stricter than the CHECK floor and never looser.
  it("16c a locale Intl would rewrite is refused, and the message names the canonical form to give instead", () => {
    for (const [locale, canonical] of [["iw", "he"], ["eng", "en"], ["en-UK", "en-GB"]]) {
      const errors = validateRequest({ ...VALID, locale });
      expect(errors, locale).toHaveLength(1);
      expect(errors[0], locale).toMatch(/locale/);
      expect(errors[0], locale).toContain(`"${canonical}"`);
    }
    for (const locale of ["en", "en-GB", "es-419"]) {
      expect(validateRequest({ ...VALID, locale }), locale).toEqual([]);
    }
  });

  it("17c a zone the floor accepts but Intl does not know is refused, with one timezone error", () => {
    for (const timezone of ["Europe/Lndon", "Factory", "posixrules", "localtime",
      `Etc/${"a".repeat(TIMEZONE_MAX_LENGTH - 4)}`]) {
      expect(RULES.timezone.test(timezone), timezone).toBe(true);
      const errors = validateRequest({ ...VALID, timezone });
      expect(errors, timezone).toHaveLength(1);
      expect(errors[0], timezone).toMatch(/timezone/);
    }
    for (const timezone of ["UTC", "Etc/GMT+5", "Europe/London", "America/Argentina/Buenos_Aires"]) {
      expect(validateRequest({ ...VALID, timezone }), timezone).toEqual([]);
    }
  });

  it("17d a floor-failing locale or zone gets the floor's error only, not a second one from Intl", () => {
    expect(validateRequest({ ...VALID, locale: "en_US" })).toHaveLength(1);
    expect(validateRequest({ ...VALID, timezone: "Europe/Lon.don" })).toHaveLength(1);
  });

  it("17e the Intl layer only refuses: a request it accepts is sent as typed, never canonicalised", () => {
    const request = { ...VALID, locale: "en-GB", timezone: "Europe/London" };
    const before = { ...request };
    expect(validateRequest(request)).toEqual([]);
    expect(request).toEqual(before);
  });

  // #408 N1: new Intl.DateTimeFormat ignores case, so `europe/london` constructed a formatter and was
  // stored as typed. The supervisor's rule: refuse when Intl's resolved zone equals the input ignoring
  // case but differs in case. Never exact equality, since Intl resolves some valid links to another
  // name (Europe/Kyiv -> Europe/Kiev, US/Eastern -> America/New_York on this Node).
  it("17f a zone that differs from Intl's resolved zone only by case is refused, naming the cased form", () => {
    for (const [timezone, cased] of [["europe/london", "Europe/London"], ["EUROPE/LONDON", "Europe/London"],
      ["utc", "UTC"], ["Utc", "UTC"], ["etc/gmt+5", "Etc/GMT+5"]]) {
      expect(RULES.timezone.test(timezone), timezone).toBe(true);
      const errors = validateRequest({ ...VALID, timezone });
      expect(errors, timezone).toHaveLength(1);
      expect(errors[0], timezone).toMatch(/timezone/);
      expect(errors[0], timezone).toContain(`"${cased}"`);
    }
    for (const timezone of ["Europe/Kyiv", "US/Eastern", "Etc/UTC", "GMT", "Europe/London", "UTC"]) {
      expect(validateRequest({ ...VALID, timezone }), timezone).toEqual([]);
    }
  });

  // #408 N2: Intl.getCanonicalLocales checks form, not a registry, so an unassigned but well-formed
  // tag passes. The script must say what it checks and no more.
  it("16d a well-formed locale no registry assigns (xx-XX) is accepted, and the wording claims only form", () => {
    expect(validateRequest({ ...VALID, locale: "xx-XX" })).toEqual([]);
    const source = readFileSync(path.join(here, "provision-tenant.mjs"), "utf8");
    expect(source).not.toMatch(/locale Intl recognises/);
    expect(source).toMatch(/not a well-formed locale/);
  });

  it("18 an empty reason is refused", () => {
    expect(validateRequest({ ...VALID, reason: "   " }).join(" ")).toMatch(/reason/);
  });

  it("19 a value carrying SQL punctuation is refused by shape, so nothing reaches a query that must escape it", () => {
    const hostile = "acme'; drop table public.organisations; --";
    const errors = validateRequest({ ...VALID, slug: hostile });
    expect(errors.join(" ")).toMatch(/slug/);
    // And the host too, since a host is the other string that names a real thing.
    expect(validateRequest({ ...VALID, host: "acme.terraoi.app'; drop —" }).join(" ")).toMatch(/host/);
  });

  it("20 over-long values are refused before the database sees them", () => {
    expect(validateRequest({ ...VALID, displayName: "x".repeat(201) }).join(" ")).toMatch(/display.name/i);
    expect(validateRequest({ ...VALID, reason: "y".repeat(501) }).join(" ")).toMatch(/reason/);
  });
});

describe("connectFromEnv", () => {
  it("21 a missing binding fails closed with a named reason", () => {
    const r = connectFromEnv({});
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("not_configured");
    expect(r.message).toMatch(/CONTROL_PLANE_DB/);
  });

  it("22 the message never repeats the credential it was given", () => {
    const dsn = dsnWith("hunter2");
    const r = connectFromEnv({ CONTROL_PLANE_DB: "   " });
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r)).not.toContain("hunter2");
    const good = connectFromEnv({ CONTROL_PLANE_DB: dsn });
    expect(good.ok).toBe(true);
    // ok:true carries the value where it is needed and nowhere else; nothing in the failure path does.
    expect(JSON.stringify(connectFromEnv({}))).not.toContain(SCHEME + "ql:");
  });
});

const provisionRow = (overrides = {}) => [{
  organisation_id: "9b8d0000-0000-4000-8000-000000000001",
  status: "provisioning",
  host: VALID.host,
  roles: 2,
  permissions: 6,
  members: 0,
  ...overrides,
}];

describe("provisionTenant", () => {
  it("23 calls toi_control.provision_tenant_v1 with exactly the seven parameters, in order", async () => {
    const query = vi.fn(async () => provisionRow({ organisation_id: "11111111-1111-4111-8111-111111111111" }));
    const r = await provisionTenant({ request: VALID, query });
    expect(r.ok).toBe(true);
    // One call: the RPC returns the read-back (B2); no follow-up SELECT on public tables.
    expect(query).toHaveBeenCalledTimes(1);
    const [sqlText, params] = query.mock.calls[0];
    expect(sqlText).toMatch(/toi_control\.provision_tenant_v1\(/);
    expect(sqlText).not.toMatch(/from public\./i);
    expect((sqlText.match(/\$/g) || []).length).toBe(7);
    expect(params).toEqual([VALID.slug, VALID.host, VALID.displayName, VALID.locale,
      VALID.timezone, VALID.reason, VALID.requestedBy]);
  });

  it("24 uses the RPC's returned columns as the read-back instead of trusting a second SELECT", async () => {
    const query = vi.fn(async () => provisionRow({
      organisation_id: "9b8d0000-0000-4000-8000-000000000001",
      host: "acme-surveys.terraoi.app",
    }));
    const r = await provisionTenant({ request: VALID, query });
    expect(r.ok).toBe(true);
    expect(r.readBack).toEqual({
      organisationId: "9b8d0000-0000-4000-8000-000000000001",
      status: "provisioning",
      host: "acme-surveys.terraoi.app",
      roles: 2,
      permissions: 6,
      members: 0,
    });
  });

  it("25 a member row appearing after provisioning is reported, not celebrated", async () => {
    const query = vi.fn(async () => provisionRow({
      organisation_id: "9b8d0000-0000-4000-8000-000000000002",
      members: 1,
    }));
    const r = await provisionTenant({ request: VALID, query });
    expect(r.ok).toBe(false);
    expect(r.problem).toMatch(/membership|operational access/i);
  });

  it("26 a status other than provisioning is refused as a problem, since a half-state is the failure mode", async () => {
    const query = vi.fn(async () => provisionRow({
      organisation_id: "9b8d0000-0000-4000-8000-000000000003",
      status: "active",
    }));
    const r = await provisionTenant({ request: VALID, query });
    expect(r.ok).toBe(false);
    expect(r.problem).toMatch(/active|status/i);
  });

  it("27 a missing organisation id on the return row is an error, never an empty success", async () => {
    const query = vi.fn(async () => []);
    const r = await provisionTenant({ request: VALID, query });
    expect(r.ok).toBe(false);
    expect(r.problem).toMatch(/organisation id|nothing to report/i);
  });

  it("28 a database refusal keeps its SQLSTATE and loses its text", async () => {
    const error = Object.assign(new Error('p_host must be an exact normalized host with at most one subdomain level (tenancy_core:41-44) at "provision_tenant_v1"'), { code: "22023" });
    const query = vi.fn(async () => {
      throw error;
    });
    const r = await provisionTenant({ request: VALID, query });
    expect(r.ok).toBe(false);
    expect(r.sqlState).toBe("22023");
    expect(r.problem).not.toMatch(/tenancy_core|provision_tenant_v1/);
  });

  it("29 a connection failure is reported as unavailable, not as a provisioning failure", async () => {
    const query = vi.fn(async () => {
      throw Object.assign(new Error("connect ECONNREFUSED db.example.test:5432"), { code: "ECONNREFUSED" });
    });
    const r = await provisionTenant({ request: VALID, query });
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("unavailable");
  });

  it("30 the script sends no credential of its own beyond the connection it was handed", async () => {
    const calls = [];
    const query = vi.fn(async (sqlText, params) => {
      calls.push({ sqlText, params });
      return provisionRow({ organisation_id: "9b8d0000-0000-4000-8000-000000000005" });
    });
    await provisionTenant({ request: VALID, query });
    const joined = calls.map((c) => c.sqlText + " " + JSON.stringify(c.params)).join("\n");
    for (const secret of ["CONTROL_PLANE_DB", "password", "token", "key"]) {
      expect(joined.toLowerCase()).not.toContain(secret.toLowerCase());
    }
    expect(joined).not.toMatch(/p_actor|actor_role/i);
  });
});

describe("run", () => {
  const env = { CONTROL_PLANE_DB: dsnWith("supersecretvalue") };

  it("31 exits 2 without dialling when the arguments are invalid", async () => {
    const connect = vi.fn();
    const out = [];
    const code = await run({
      argv: ["--slug", "admin", "--host", "admin.terraoi.app", "--name", "X",
        "--reason", "because", "--requested-by", "ops@terraoi.test"],
      env,
      connect,
      log: (l) => out.push(l),
    });
    expect(code).toBe(2);
    expect(connect).not.toHaveBeenCalled();
    expect(out.join("\n")).toMatch(/reserved/);
  });

  it("31b a misspelled zone exits 2 without dialling, so it is never provisioned", async () => {
    const connect = vi.fn();
    const out = [];
    const code = await run({
      argv: ["--slug", "acme-surveys", "--host", "acme-surveys.terraoi.app", "--name", "Acme Surveys",
        "--timezone", "Europe/Lndon", "--reason", "because", "--requested-by", "ops@terraoi.test"],
      env,
      connect,
      log: (l) => out.push(l),
    });
    expect(code).toBe(2);
    expect(connect).not.toHaveBeenCalled();
    expect(out.join("\n")).toMatch(/timezone/);
  });

  it("31c a zone in the wrong case exits 2 with one timezone error and dials nothing (#408 N1)", async () => {
    const connect = vi.fn();
    const out = [];
    const code = await run({
      argv: ["--slug", "acme-surveys", "--host", "acme-surveys.terraoi.app", "--name", "Acme Surveys",
        "--timezone", "europe/london", "--reason", "because", "--requested-by", "ops@terraoi.test"],
      env,
      connect,
      log: (l) => out.push(l),
    });
    expect(code).toBe(2);
    expect(connect).not.toHaveBeenCalled();
    const errors = out.filter((l) => l.startsWith("error: "));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/timezone/);
    expect(errors[0]).toContain('"Europe/London"');
  });

  it("31d an accepted non-canonical zone and a region locale reach provision_tenant_v1 as typed (#408 N3)", async () => {
    // US/Eastern is a valid link Intl resolves to America/New_York; en-GB is canonical. Neither may be
    // rewritten on the way to the definer: the Intl layer only refuses.
    const query = vi.fn(async () => provisionRow({
      organisation_id: "9b8d0000-0000-4000-8000-000000000008",
      host: "acme.terraoi.app",
    }));
    const code = await run({
      argv: ["--slug", "acme", "--host", "acme.terraoi.app", "--name", "Acme",
        "--timezone", "US/Eastern", "--locale", "en-GB",
        "--reason", "pilot", "--requested-by", "ops@terraoi.test"],
      env,
      connect: () => ({ query, end: vi.fn() }),
      log: () => {},
    });
    expect(code).toBe(0);
    expect(query).toHaveBeenCalledTimes(1);
    const [sqlText, params] = query.mock.calls[0];
    expect(sqlText).toMatch(/toi_control\.provision_tenant_v1\(/);
    expect(params[3]).toBe("en-GB");
    expect(params[4]).toBe("US/Eastern");
  });

  it("32 exits 2 with not_configured when the binding is absent, and names the variable", async () => {
    const connect = vi.fn();
    const out = [];
    const code = await run({
      argv: ["--slug", "acme", "--host", "acme.terraoi.app", "--name", "Acme",
        "--reason", "pilot", "--requested-by", "ops@terraoi.test"],
      env: {},
      connect,
      log: (l) => out.push(l),
    });
    expect(code).toBe(2);
    expect(connect).not.toHaveBeenCalled();
    expect(out.join("\n")).toMatch(/CONTROL_PLANE_DB/);
  });

  it("33 never prints the credential, in the success path or anywhere", async () => {
    const query = vi.fn(async () => provisionRow({
      organisation_id: "9b8d0000-0000-4000-8000-000000000006",
      host: "acme.terraoi.app",
    }));
    const out = [];
    const code = await run({
      argv: ["--slug", "acme", "--host", "acme.terraoi.app", "--name", "Acme",
        "--reason", "pilot", "--requested-by", "ops@terraoi.test"],
      env,
      connect: () => ({ query, end: vi.fn() }),
      log: (l) => out.push(l),
    });
    expect(code).toBe(0);
    const printed = out.join("\n");
    expect(printed).not.toContain("supersecretvalue");
    expect(printed).not.toContain("toi_provisioner");
    expect(printed).toMatch(/9b8d0000-0000-4000-8000-000000000006/);
  });

  it("34 exits 1 on a database refusal, and the printed line carries the code not the driver text", async () => {
    const out = [];
    const code = await run({
      argv: ["--slug", "acme-two", "--host", "acme-two.terraoi.app", "--name", "Acme Two",
        "--reason", "pilot", "--requested-by", "ops@terraoi.test"],
      env,
      connect: () => ({
        query: vi.fn(async () => {
          throw Object.assign(new Error("duplicate key value violates unique constraint \"tenant_domains_host_key\" Detail: Key (host)=(acme-two.terraoi.app) already exists."), { code: "23505" });
        }),
        end: vi.fn(),
      }),
      log: (l) => out.push(l),
    });
    expect(code).toBe(1);
    const printed = out.join("\n");
    expect(printed).toMatch(/23505/);
    expect(printed).not.toMatch(/tenant_domains_host_key|Detail:/);
  });

  it("35 closes the connection on every path, including the failure ones", async () => {
    const end = vi.fn();
    await run({
      argv: ["--slug", "acme", "--host", "acme.terraoi.app", "--name", "Acme",
        "--reason", "pilot", "--requested-by", "ops@terraoi.test"],
      env,
      connect: () => ({
        query: vi.fn(async () => {
          throw Object.assign(new Error("boom"), { code: "23503" });
        }),
        end,
      }),
      log: () => {},
    });
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("36 connectWithPostgres is exported so the CLI main path can pass connect when CONTROL_PLANE_DB is set", async () => {
    // Round 1 B2: previously `run()` was invoked with no `connect`, so `:296` threw once the DSN
    // was present. The program entry now passes `connectWithPostgres`; this pins the export and that
    // `run` actually uses the connect it is given (without opening a real socket).
    expect(typeof connectWithPostgres).toBe("function");
    const query = vi.fn(async () => provisionRow({
      organisation_id: "9b8d0000-0000-4000-8000-000000000007",
      host: "acme.terraoi.app",
    }));
    const end = vi.fn();
    const connect = vi.fn(() => ({ query, end }));
    const code = await run({
      argv: ["--slug", "acme", "--host", "acme.terraoi.app", "--name", "Acme",
        "--reason", "pilot", "--requested-by", "ops@terraoi.test"],
      env,
      connect,
      log: () => {},
    });
    expect(code).toBe(0);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(connect).toHaveBeenCalledWith(env.CONTROL_PLANE_DB, env);
    expect(query).toHaveBeenCalledTimes(1);
    expect(end).toHaveBeenCalledTimes(1);
  });

});

// ---------------------------------------------------------------- E3: entitlements through T-311's definer
// #193 E3: provisioning entitles services and expert versions only by calling
// toi_control.entitle_tenant_service_v1 (granted to toi_control_plane), never by writing T-311's tables.
// Without this slice a script-provisioned tenant has no tenant_services row, permittedServiceKeys is
// empty, and chat refuses every turn.
const ORG = "9b8d0000-0000-4000-8000-0000000000e3";
const BASE_ARGV = ["--slug", "acme", "--host", "acme.terraoi.app", "--name", "Acme",
  "--reason", "pilot", "--requested-by", "ops@terraoi.test"];

const entitleRow = (overrides = {}) => [{
  organisation_id: ORG,
  service_key: "uav-compliance",
  service_enabled: true,
  expert_key: null,
  expert_version: null,
  expert_enabled: false,
  ...overrides,
}];

// Answers provision_tenant_v1 with a healthy row and each entitle call with a read-back that echoes
// its own parameters, unless `onEntitle` says otherwise.
const scriptedQuery = (onEntitle) => vi.fn(async (sqlText, params) => {
  if (/provision_tenant_v1/.test(sqlText)) return provisionRow({ organisation_id: ORG });
  if (onEntitle) return onEntitle(params);
  const [organisationId, serviceKey, expertKey, expertVersion] = params;
  return entitleRow({
    organisation_id: organisationId,
    service_key: serviceKey,
    expert_key: expertKey,
    expert_version: expertVersion,
    expert_enabled: expertKey !== null,
  });
});

const sqlError = (code, text) => Object.assign(new Error(text), { code });

describe("parseArgs and planEntitlements: --service and --expert", () => {
  it("37 --service is repeatable, kept apart from the provisioning request, and absent means none", () => {
    const parsed = parseArgs([...BASE_ARGV, "--service", "uav-compliance", "--service", "gpr"]);
    expect(parsed.ok).toBe(true);
    expect(parsed.entitlements).toEqual({ services: ["uav-compliance", "gpr"], experts: [] });
    expect(parsed.request).not.toHaveProperty("services");
    expect(parseArgs(BASE_ARGV).entitlements).toEqual({ services: [], experts: [] });
  });

  it("38 --expert is repeatable and needs a value", () => {
    const parsed = parseArgs([...BASE_ARGV, "--service", "gpr", "--expert", "gpr:gpr-expert@1.0.0"]);
    expect(parsed.ok).toBe(true);
    expect(parsed.entitlements.experts).toEqual(["gpr:gpr-expert@1.0.0"]);
    const bare = parseArgs([...BASE_ARGV, "--service"]);
    expect(bare.ok).toBe(false);
    expect(bare.errors.join(" ")).toMatch(/--service needs a value/);
  });

  it("39 plans one service-only call per service, and one pinned call per expert in place of it", () => {
    const planned = planEntitlements({
      services: ["uav-compliance", "gpr"],
      experts: ["gpr:gpr-expert@1.0.0"],
    });
    expect(planned.ok).toBe(true);
    expect(planned.plan).toEqual([
      { serviceKey: "uav-compliance", expertKey: null, expertVersion: null },
      { serviceKey: "gpr", expertKey: "gpr-expert", expertVersion: "1.0.0" },
    ]);
    expect(planEntitlements({ services: [], experts: [] })).toEqual({ ok: true, plan: [] });
  });

  it("40 an expert naming a service that was not given with --service is refused before anything is dialled", () => {
    const planned = planEntitlements({ services: ["uav-compliance"], experts: ["gpr:gpr-expert@1.0.0"] });
    expect(planned.ok).toBe(false);
    expect(planned.errors.join(" ")).toMatch(/gpr.*--service/);
  });

  it("41 an expert spec that is not <service>:<expert>@<version> is refused", () => {
    for (const spec of ["gpr-expert@1.0.0", "gpr:gpr-expert", "gpr:gpr-expert@", "gpr:GPR@1.0.0", "gpr:gpr-expert@1.0.0'; --"]) {
      const planned = planEntitlements({ services: ["gpr"], experts: [spec] });
      expect(planned.ok, spec).toBe(false);
      expect(planned.errors.join(" "), spec).toMatch(/--expert/);
    }
  });

  it("42 a service key the merged CHECK rejects is refused by shape", () => {
    const planned = planEntitlements({ services: ["UAV Compliance"], experts: [] });
    expect(planned.ok).toBe(false);
    expect(planned.errors.join(" ")).toMatch(/service/);
  });

  it("43 a repeated service or a second version of one expert is refused, since the definer would let the last one win silently", () => {
    expect(planEntitlements({ services: ["gpr", "gpr"], experts: [] }).ok).toBe(false);
    const twoVersions = planEntitlements({
      services: ["gpr"],
      experts: ["gpr:gpr-expert@1.0.0", "gpr:gpr-expert@1.1.0"],
    });
    expect(twoVersions.ok).toBe(false);
    expect(twoVersions.errors.join(" ")).toMatch(/gpr-expert/);
  });

  it("44 the key and version shapes here are the shapes in T-311's migration, character for character", () => {
    const sql = readFileSync(expertsMigrationPath, "utf8");
    const definerService = sql.match(/p_service_key !~ '(.*?)'/);
    expect(definerService, "entitle_tenant_service_v1's service-key check was not found").not.toBeNull();
    expect(ENTITLEMENT_RULES.serviceKey.source).toBe(definerService[1]);
    const expertKey = sql.match(/check \(expert_key ~ '(.*?)'\)/);
    expect(expertKey, "expert_definitions.expert_key CHECK was not found").not.toBeNull();
    expect(ENTITLEMENT_RULES.expertKey.source).toBe(expertKey[1]);
    const version = sql.match(/create table public\.expert_definitions[\s\S]*?check \(version ~ '(.*?)'\)/);
    expect(version, "expert_definitions.version CHECK was not found").not.toBeNull();
    expect(ENTITLEMENT_RULES.expertVersion.source).toBe(version[1]);
  });
});

describe("entitleTenant", () => {
  const PLAN = [
    { serviceKey: "uav-compliance", expertKey: null, expertVersion: null },
    { serviceKey: "gpr", expertKey: "gpr-expert", expertVersion: "1.0.0" },
  ];
  const call = (query, plan = PLAN) => entitleTenant({
    organisationId: ORG, plan, reason: VALID.reason, requestedBy: VALID.requestedBy, query,
  });

  it("45 calls toi_control.entitle_tenant_service_v1 once per entitlement, by full signature, with the read-back organisation id", async () => {
    const query = scriptedQuery();
    const r = await call(query);
    expect(r.ok).toBe(true);
    expect(query).toHaveBeenCalledTimes(2);
    for (const [sqlText] of query.mock.calls) {
      expect(sqlText).toMatch(/toi_control\.entitle_tenant_service_v1\(\$1::uuid, \$2::text, \$3::text, \$4::text, '\{\}'::uuid\[\], \$5::text, \$6::text\)/);
      expect(sqlText).not.toMatch(/(insert|update|delete)\s/i);
      expect(sqlText).not.toMatch(/public\.tenant_(services|experts)/);
    }
    expect(query.mock.calls[0][1]).toEqual([ORG, "uav-compliance", null, null, VALID.reason, VALID.requestedBy]);
    expect(query.mock.calls[1][1]).toEqual([ORG, "gpr", "gpr-expert", "1.0.0", VALID.reason, VALID.requestedBy]);
    expect(r.entitled).toEqual([
      { serviceKey: "uav-compliance", expertKey: null, expertVersion: null },
      { serviceKey: "gpr", expertKey: "gpr-expert", expertVersion: "1.0.0" },
    ]);
  });

  it("46 an unknown service (23503) is a typed refusal that keeps the code and loses the driver text, and stops the run", async () => {
    const query = vi.fn(async () => {
      throw sqlError("23503", "no such service_key: uav-compliance at entitle_tenant_service_v1");
    });
    const r = await call(query);
    expect(r.ok).toBe(false);
    expect(r.sqlState).toBe("23503");
    expect(r.kind).toBe("unknown_reference");
    expect(r.failed).toEqual(PLAN[0]);
    expect(r.entitled).toEqual([]);
    expect(r.problem).not.toMatch(/entitle_tenant_service_v1|no such service_key/);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("47 a withdrawn expert version (23514) is its own typed refusal, and what was already entitled is reported", async () => {
    const query = scriptedQuery((params) => {
      if (params[2] === "gpr-expert") throw sqlError("23514", "cannot entitle withdrawn expert version gpr-expert@1.0.0");
      return entitleRow();
    });
    const r = await call(query);
    expect(r.ok).toBe(false);
    expect(r.sqlState).toBe("23514");
    expect(r.kind).toBe("withdrawn_expert");
    expect(r.problem).toMatch(/withdrawn/);
    expect(r.failed).toEqual(PLAN[1]);
    expect(r.entitled).toEqual([PLAN[0]]);
  });

  it("48 an expert that belongs to another service (22023, #83) is a typed refusal", async () => {
    const query = vi.fn(async () => {
      throw sqlError("22023", "expert uav-expert belongs to service uav-compliance, not gpr (#83)");
    });
    const r = await call(query, [{ serviceKey: "gpr", expertKey: "uav-expert", expertVersion: "1.0.0" }]);
    expect(r.ok).toBe(false);
    expect(r.sqlState).toBe("22023");
    expect(r.kind).toBe("refused_entitlement");
    expect(r.problem).toMatch(/#83/);
    expect(r.problem).not.toMatch(/belongs to service uav-compliance/);
  });

  it("48b a SQLSTATE the definer does not name (42501 from require_control_plane) is still a refusal that keeps its code", async () => {
    const query = vi.fn(async () => {
      throw sqlError("42501", "caller is not a control-plane login");
    });
    const r = await call(query);
    expect(r.ok).toBe(false);
    expect(r.sqlState).toBe("42501");
    expect(r.kind).toBe("refused");
    expect(r).not.toHaveProperty("reason");
    expect(r.failed).toEqual(PLAN[0]);
    expect(r.entitled).toEqual([]);
    expect(r.problem).toMatch(/\(42501\)$/);
    expect(r.problem).not.toMatch(/control-plane login/);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("49 a connection failure is unavailable, not a refusal", async () => {
    const query = vi.fn(async () => {
      throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
    });
    const r = await call(query);
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("unavailable");
  });

  it("50 the returned read-back is checked: no row, another organisation, another service or a disabled service fails", async () => {
    for (const [label, rows] of [
      ["no row", []],
      ["other org", entitleRow({ organisation_id: "9b8d0000-0000-4000-8000-0000000000ff" })],
      ["other service", entitleRow({ service_key: "gpr" })],
      ["disabled", entitleRow({ service_enabled: false })],
    ]) {
      const r = await call(vi.fn(async () => rows), [PLAN[0]]);
      expect(r.ok, label).toBe(false);
      expect(r.problem, label).toMatch(/read back/i);
      expect(r.failed, label).toEqual(PLAN[0]);
    }
  });

  it("51 a pinned expert must come back enabled at exactly the requested version", async () => {
    for (const [label, rows] of [
      ["not enabled", entitleRow({ service_key: "gpr", expert_key: "gpr-expert", expert_version: "1.0.0", expert_enabled: false })],
      ["other version", entitleRow({ service_key: "gpr", expert_key: "gpr-expert", expert_version: "0.9.0", expert_enabled: true })],
      ["no expert", entitleRow({ service_key: "gpr" })],
      ["other expert", entitleRow({ service_key: "gpr", expert_key: "gpr-expert-2", expert_version: "1.0.0", expert_enabled: true })],
    ]) {
      const r = await call(vi.fn(async () => rows), [PLAN[1]]);
      expect(r.ok, label).toBe(false);
      expect(r.failed, label).toEqual(PLAN[1]);
    }
  });
});

describe("run with entitlements", () => {
  const env = { CONTROL_PLANE_DB: dsnWith("supersecretvalue") };

  it("52 provisions, then entitles with the read-back organisation id, and prints what was entitled", async () => {
    const query = scriptedQuery();
    const out = [];
    const code = await run({
      argv: [...BASE_ARGV, "--service", "uav-compliance", "--service", "gpr", "--expert", "gpr:gpr-expert@1.0.0"],
      env,
      connect: () => ({ query, end: vi.fn() }),
      log: (l) => out.push(l),
    });
    expect(code).toBe(0);
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls[0][0]).toMatch(/provision_tenant_v1/);
    expect(query.mock.calls[1][1][0]).toBe(ORG);
    expect(query.mock.calls[2][1][0]).toBe(ORG);
    // The run's own --reason and --requested-by reach the definer, not a constant (test 45 pins this
    // only for a caller of entitleTenant).
    expect(query.mock.calls[1][1].slice(4)).toEqual(["pilot", "ops@terraoi.test"]);
    expect(query.mock.calls[2][1].slice(4)).toEqual(["pilot", "ops@terraoi.test"]);
    const printed = out.join("\n");
    expect(printed).toMatch(/entitled service uav-compliance/);
    expect(printed).toMatch(/entitled service gpr with expert gpr-expert@1\.0\.0/);
    expect(printed).toMatch(/no collection bindings/);
    expect(printed).not.toContain("supersecretvalue");
  });

  it("53 an invalid entitlement exits 2 without dialling", async () => {
    const connect = vi.fn();
    const out = [];
    const code = await run({
      argv: [...BASE_ARGV, "--service", "uav-compliance", "--expert", "gpr:gpr-expert@1.0.0"],
      env,
      connect,
      log: (l) => out.push(l),
    });
    expect(code).toBe(2);
    expect(connect).not.toHaveBeenCalled();
    expect(out.join("\n")).toMatch(/--service/);
  });

  it("54 a failed provisioning makes no entitlement call", async () => {
    const query = vi.fn(async () => {
      throw sqlError("23505", "duplicate key");
    });
    const code = await run({
      argv: [...BASE_ARGV, "--service", "uav-compliance"],
      env,
      connect: () => ({ query, end: vi.fn() }),
      log: () => {},
    });
    expect(code).toBe(1);
    expect(query).toHaveBeenCalledTimes(1);
  });

  it("55 a refused entitlement exits 1, prints the code not the driver text, and closes the connection", async () => {
    const end = vi.fn();
    const out = [];
    const code = await run({
      argv: [...BASE_ARGV, "--service", "no-such-service"],
      env,
      connect: () => ({
        query: scriptedQuery(() => {
          throw sqlError("23503", "no such service_key: no-such-service");
        }),
        end,
      }),
      log: (l) => out.push(l),
    });
    expect(code).toBe(1);
    expect(end).toHaveBeenCalledTimes(1);
    const printed = out.join("\n");
    expect(printed).toMatch(/23503/);
    expect(printed).toMatch(/no-such-service/);
    expect(printed).not.toMatch(/no such service_key/);
  });

  it("56 with no --service the run still succeeds and says the tenant has no service yet", async () => {
    const query = scriptedQuery();
    const out = [];
    const code = await run({
      argv: BASE_ARGV,
      env,
      connect: () => ({ query, end: vi.fn() }),
      log: (l) => out.push(l),
    });
    expect(code).toBe(0);
    expect(query).toHaveBeenCalledTimes(1);
    expect(out.join("\n")).toMatch(/no service entitled/i);
  });
});

// A close failure must not replace the result (the #357 N3 pattern, fixed in src/ by #371 and #372):
// provision_tenant_v1 and entitle_tenant_service_v1 may already have committed, and a rejected
// end() would otherwise turn exit 0 or 1 into an unhandled top-level rejection whose message and
// stack node prints. The close error's text is not logged (it can carry connection detail).
describe("run when the client fails to close", () => {
  const env = { CONTROL_PLANE_DB: dsnWith("supersecretvalue") };
  const closeError = () => new Error("secret-dsn-detail: connection to toi_provisioner@db.internal reset");
  const closeWarnings = (out) => out.filter((l) => /did not close cleanly/.test(l));

  it("57 a completed provisioning still exits 0 and logs one sanitized close warning", async () => {
    const end = vi.fn().mockRejectedValue(closeError());
    const out = [];
    const code = await run({
      argv: [...BASE_ARGV, "--service", "uav-compliance"],
      env,
      connect: () => ({ query: scriptedQuery(), end }),
      log: (l) => out.push(l),
    });
    expect(code).toBe(0);
    expect(end).toHaveBeenCalledTimes(1);
    const printed = out.join("\n");
    expect(printed).toMatch(new RegExp(`provisioned tenant ${ORG}`));
    expect(printed).toMatch(/entitled service uav-compliance/);
    expect(closeWarnings(out)).toHaveLength(1);
    expect(printed).not.toMatch(/secret-dsn-detail|toi_provisioner|db\.internal|supersecretvalue/);
  });

  it("58 a provisioning failure still exits 1 with its own error line, not the close error", async () => {
    const end = vi.fn().mockRejectedValue(closeError());
    const out = [];
    const code = await run({
      argv: BASE_ARGV,
      env,
      connect: () => ({
        query: vi.fn(async () => {
          throw sqlError("23505", "duplicate key");
        }),
        end,
      }),
      log: (l) => out.push(l),
    });
    expect(code).toBe(1);
    expect(end).toHaveBeenCalledTimes(1);
    expect(out[0]).toBe("error: the database refused the provisioning call (23505)");
    expect(closeWarnings(out)).toHaveLength(1);
    expect(out.join("\n")).not.toMatch(/secret-dsn-detail|toi_provisioner|db\.internal/);
  });

  it("59 an entitlement failure still exits 1 and keeps its resume hint", async () => {
    const end = vi.fn().mockRejectedValue(closeError());
    const out = [];
    const code = await run({
      argv: [...BASE_ARGV, "--service", "no-such-service"],
      env,
      connect: () => ({
        query: scriptedQuery(() => {
          throw sqlError("23503", "no such service_key: no-such-service");
        }),
        end,
      }),
      log: (l) => out.push(l),
    });
    expect(code).toBe(1);
    expect(end).toHaveBeenCalledTimes(1);
    const printed = out.join("\n");
    expect(printed).toMatch(/23503/);
    expect(printed).toMatch(/re-running the same command resumes it/);
    expect(closeWarnings(out)).toHaveLength(1);
    expect(printed).not.toMatch(/secret-dsn-detail|toi_provisioner|db\.internal/);
  });
});

// ---------------------------------------------------------------- #460: activation by the owner (ADR-0025)
// Activation is a separate, owner-run mode of the same script. It calls toi_control.activate_tenant_v1
// and nothing else, and it never provisions.
const activationMigrationPath = path.join(
  migrationsDir,
  readdirSync(migrationsDir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .filter((f) => readFileSync(path.join(migrationsDir, f), "utf8")
      .includes("create or replace function toi_control.activate_tenant_v1("))
    .at(-1) ?? "missing_activate_tenant.sql",
);

const ACTIVATE_ARGV = ["--activate", "--slug", "act-one", "--admin-email", "  First-Admin@Act-One.test ",
  "--reason", "owner activates the provisioned tenant", "--requested-by", "ops@terraoi.test"];

const ACTIVATE_REQUEST = { slug: "act-one", adminEmail: "  First-Admin@Act-One.test ",
  reason: "owner activates the provisioned tenant", requestedBy: "ops@terraoi.test" };

const TOKEN_HASH = "a".repeat(64);

const activateRow = (overrides = {}) => [{
  organisation_id: "9b8d0000-0000-4000-8000-000000000132",
  status: "active",
  invitation_id: "9b8d0000-0000-4000-8000-000000000232",
  admin_email: "first-admin@act-one.test",
  invitation_status: "pending",
  invitation_expires_at: "2026-12-31T00:00:00.000Z",
  members: 0,
  outcome: "activated",
  host: "act-one.terraoi.app",
  ...overrides,
}];

describe("activation mode (#460, ADR-0025)", () => {
  const env = { CONTROL_PLANE_DB: dsnWith("supersecretvalue") };

  it("60 --activate takes a slug, the named admin address, a reason and a requested-by, and nothing else", () => {
    const parsed = parseArgs(ACTIVATE_ARGV);
    expect(parsed.ok).toBe(true);
    expect(parsed.mode).toBe("activate");
    expect(parsed.request).toEqual(ACTIVATE_REQUEST);
  });

  it("61 --activate refuses provisioning flags, and --admin-email without --activate is refused", () => {
    const mixed = parseArgs([...ACTIVATE_ARGV, "--host", "act-one.terraoi.app"]);
    expect(mixed.ok).toBe(false);
    expect(mixed.errors.join(" ")).toMatch(/--host/);
    const stray = parseArgs([...BASE_ARGV, "--admin-email", "first-admin@act-one.test"]);
    expect(stray.ok).toBe(false);
    expect(stray.errors.join(" ")).toMatch(/--admin-email/);
    const missing = parseArgs(["--activate", "--slug", "act-one", "--reason", "r", "--requested-by", "ops@terraoi.test"]);
    expect(missing.ok).toBe(false);
    expect(missing.errors.join(" ")).toMatch(/--admin-email/);
  });

  it("62 the admin-address rule in this script is the one in the activation migration", () => {
    const sql = readFileSync(activationMigrationPath, "utf8");
    // To the last quote on the line: the rule itself contains a doubled quote.
    const m = sql.match(/v_email !~ '(.*)'$/m);
    expect(m, "activate_tenant_v1's address rule was not found").not.toBeNull();
    expect(ACTIVATION_EMAIL_RULE.source).toBe(m[1]);
    const invite = readFileSync(path.join(migrationsDir,
      readdirSync(migrationsDir).filter((f) => f.endsWith("_tenant_invitations.sql")).sort().at(-1)), "utf8");
    const inviteRule = invite.match(/v_email !~ '(.*)'$/m);
    expect(m[1], "the activation address rule is invite_member_v1's").toBe(inviteRule[1]);
  });

  it("63 activateTenant calls toi_control.activate_tenant_v1 once, with the slug and the address, and no SELECT", async () => {
    const query = vi.fn(async () => activateRow());
    const r = await activateTenant({ request: ACTIVATE_REQUEST, tokenHash: TOKEN_HASH, query });
    expect(r.ok).toBe(true);
    expect(query).toHaveBeenCalledTimes(1);
    const [sqlText, params] = query.mock.calls[0];
    expect(sqlText).toMatch(/toi_control\.activate_tenant_v1\(/);
    expect(sqlText).not.toMatch(/from public\./i);
    expect(sqlText).not.toMatch(/resume_tenant_v1|provision_tenant_v1/);
    expect(params).toEqual(["act-one", "  First-Admin@Act-One.test ",
      "owner activates the provisioned tenant", "ops@terraoi.test", TOKEN_HASH]);
    expect(r.readBack).toEqual({
      organisationId: "9b8d0000-0000-4000-8000-000000000132",
      status: "active",
      invitationId: "9b8d0000-0000-4000-8000-000000000232",
      adminEmail: "first-admin@act-one.test",
      invitationStatus: "pending",
      invitationExpiresAt: "2026-12-31T00:00:00.000Z",
      members: 0,
      outcome: "activated",
      host: "act-one.terraoi.app",
    });
  });

  it("64 a read-back that is not an active tenant with a pending admin invitation and no member is a failure", async () => {
    for (const bad of [
      { status: "provisioning" },
      { members: 1 },
      { invitation_status: "accepted" },
      { admin_email: "someone-else@act-one.test" },
      { invitation_id: null },
      { outcome: "something-else" },
      { outcome: "unchanged" },
      { host: null },
      { host: "act-one.terraoi.app/evil" },
    ]) {
      const r = await activateTenant({ request: ACTIVATE_REQUEST, tokenHash: TOKEN_HASH, query: vi.fn(async () => activateRow(bad)) });
      expect(r.ok, JSON.stringify(bad)).toBe(false);
    }
    const none = await activateTenant({ request: ACTIVATE_REQUEST, tokenHash: TOKEN_HASH, query: vi.fn(async () => []) });
    expect(none.ok).toBe(false);
  });

  it("65 a database refusal keeps its SQLSTATE and loses its text", async () => {
    const query = vi.fn(async () => {
      throw sqlError("22023", "only a tenant in provisioning is activated here Detail: secret");
    });
    const r = await activateTenant({ request: ACTIVATE_REQUEST, tokenHash: TOKEN_HASH, query });
    expect(r.ok).toBe(false);
    expect(r.sqlState).toBe("22023");
    expect(r.problem).not.toMatch(/Detail: secret/);
  });

  it("66 run --activate dials only activate_tenant_v1 and reports the pending invitation", async () => {
    const query = vi.fn(async () => activateRow());
    const out = [];
    const code = await run({
      argv: ACTIVATE_ARGV,
      env,
      connect: () => ({ query, end: vi.fn() }),
      log: (l) => out.push(l),
    });
    expect(code).toBe(0);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toMatch(/toi_control\.activate_tenant_v1\(/);
    const printed = out.join("\n");
    expect(printed).toMatch(/activated tenant 9b8d0000-0000-4000-8000-000000000132/);
    expect(printed).toMatch(/pending admin invitation for first-admin@act-one\.test/);
    expect(printed).toMatch(/no email/i);
    expect(printed).not.toContain("supersecretvalue");
  });

  it("67 a malformed admin address exits 2 without dialling", async () => {
    const connect = vi.fn();
    const out = [];
    const code = await run({
      argv: ["--activate", "--slug", "act-one", "--admin-email", "not-an-address",
        "--reason", "owner activates", "--requested-by", "ops@terraoi.test"],
      env,
      connect,
      log: (l) => out.push(l),
    });
    expect(code).toBe(2);
    expect(connect).not.toHaveBeenCalled();
    expect(out.join("\n")).toMatch(/admin-email/);
  });

  it("69 the link opens the invitation page the emailed link opens", () => {
    const templates = readFileSync(new URL("../src/platform/notifications/email-templates.ts", import.meta.url), "utf8");
    expect(templates).toContain(`invite: "${INVITATION_PATH}",`);
  });

  it("70 the link is printed once, on the tenant's own host, and the database gets only the hash", async () => {
    const links = [];
    for (const outcome of ["activated", "reissued"]) {
      const query = vi.fn(async () => activateRow({ outcome }));
      const out = [];
      expect(await run({ argv: ACTIVATE_ARGV, env, connect: () => ({ query, end: vi.fn() }), log: (l) => out.push(l) })).toBe(0);
      const link = out.join("\n").match(/https:\/\/act-one\.terraoi\.app\/invitation#([A-Za-z0-9_-]{43})(?=\n|$)/);
      expect(link, outcome).not.toBeNull();
      expect(out.join("\n").split(link[1])).toHaveLength(2);
      expect(query.mock.calls[0][1][4]).toBe(createHash("sha256").update(link[1]).digest("hex"));
      expect(JSON.stringify(query.mock.calls)).not.toContain(link[1]);
      links.push(link[1]);
    }
    expect(links[0]).not.toBe(links[1]);
  });

  it("71 a run that fails prints no link", async () => {
    const refused = vi.fn(async () => { throw sqlError("22023", "already has a membership"); });
    const mismatched = vi.fn(async () => activateRow({ members: 1 }));
    for (const query of [refused, mismatched]) {
      const out = [];
      expect(await run({ argv: ACTIVATE_ARGV, env, connect: () => ({ query, end: vi.fn() }), log: (l) => out.push(l) })).toBe(1);
      expect(out.join("\n")).not.toContain("/invitation#");
      expect(out.join("\n")).not.toContain(query.mock.calls[0][1][4]);
    }
  });

  it("68 a plain provisioning run still only provisions and points the owner at --activate", async () => {
    const query = vi.fn(async () => provisionRow({ organisation_id: ORG }));
    const out = [];
    const code = await run({
      argv: BASE_ARGV,
      env,
      connect: () => ({ query, end: vi.fn() }),
      log: (l) => out.push(l),
    });
    expect(code).toBe(0);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toMatch(/toi_control\.provision_tenant_v1\(/);
    expect(out.join("\n")).toMatch(/--activate/);
  });
});
