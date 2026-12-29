// T-103 (#560): tests for scripts/set-tenant-brand.mjs. Written before the script. No database is contacted.
//
// "A brand set by the script loads in the app" is proved in two halves that share literals, because no test
// here has a database. pgTAP suite 188 sends its $brand$ and $assets$ to the real function and checks that
// the tenant's host then shows its $row$ and $file$. The tests below check that the script sends exactly
// those two, and that the app's own reader and loader accept exactly those answers.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { brandSourceReader, readBrandAsset } from "../src/platform/branding/brand-source.ts";
import { loadTenantBrand } from "../src/platform/branding/load-tenant-brand.ts";
import { emailBrandFields } from "../src/platform/notifications/email-branding.ts";
import { CA_FILE_VAR } from "./owner-db.mjs";
import { ASSET_NAME, readBrandFile, run } from "./set-tenant-brand.mjs";

const at = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const suite = readFileSync(at("../supabase/tests/database/188_owner_tenant_brand.test.sql"), "utf8");
/** A literal from suite 188: the first $tag$...$tag$ that opens a JSON value. */
const literal = (tag) => JSON.parse(suite.match(new RegExp(`\\$${tag}\\$([\\[{][\\s\\S]*?)\\$${tag}\\$`))[1]);
const SENT = { brand: literal("brand"), assets: literal("assets") };

const LOGO = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path d="M4 4h16v16H4z"/></svg>';
const FAVICON = Buffer.from([0, 0, 1, 0]);
/** The brand file that must become SENT. */
const FILE = {
  mode: "customer",
  displayName: "Company1 Geotechnics",
  legalName: "Company1 Geotechnics Pty Ltd",
  descriptor: "Operational Intelligence",
  tagline: "Field data, answered",
  reportOwner: "Company1 Geotechnics",
  emailSenderName: "Company1 Answers",
  emailReplyTo: "help@company1.example",
  documentPrefix: "CO1",
  supportLabel: "Company1 help desk",
  supportUrl: "https://support.company1.example/help",
  primary: "#007F78",
  onPrimary: "#FFFFFF",
  accent: "#A48748",
  logo: "logo.svg",
  favicon: "favicon.ico",
};

let dir;
beforeAll(() => {
  dir = mkdtempSync(path.join(tmpdir(), "tenant-brand-"));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
beforeEach(() => {
  writeFileSync(path.join(dir, "logo.svg"), LOGO);
  writeFileSync(path.join(dir, "favicon.ico"), FAVICON);
});

const write = (content) => {
  const file = path.join(dir, "brand.json");
  writeFileSync(file, typeof content === "string" ? content : JSON.stringify(content));
  return file;
};
const without = (...keys) => Object.fromEntries(Object.entries(FILE).filter(([key]) => !keys.includes(key)));
const argv = (file, ...more) =>
  ["--slug", "company1", "--brand", file, "--reason", "pilot brand", "--requested-by", "owner@terraoi.test", ...more];

const DSN = ["post", "gres://owner_login:synthetic-password@db.example.test:5432/postgres"].join("");
const ANSWER = {
  organisation_id: "11111111-1111-4111-8111-111111111111",
  status: "active",
  host: "company1.terraoi.app",
  config_version: "1",
};

/** Runs the script with a fake client. `answer` is the row, or the error the database gives. */
async function attempt(args, { answer = ANSWER, env = { CONTROL_PLANE_DB: DSN }, end = async () => {} } = {}) {
  const lines = [];
  const queries = [];
  let connected = 0;
  const code = await run({
    argv: args,
    env,
    log: (line) => lines.push(line),
    connect: () => {
      connected += 1;
      return {
        query: async (text, params) => {
          queries.push({ text, params });
          if (answer instanceof Error) throw answer;
          return answer === null ? [] : [answer];
        },
        end,
      };
    },
  });
  return { code, out: lines.join("\n"), queries, connected };
}

describe("a brand set by the script loads in the app (with pgTAP 188)", () => {
  it("sends exactly the brand and files that suite 188 stores", async () => {
    const { code, queries } = await attempt(argv(write(FILE), "--apply"));
    expect(code).toBe(0);
    expect(queries).toHaveLength(1);
    expect(queries[0].text).toContain("toi_control.set_tenant_brand_v1($1, $2::text::jsonb, $3::text::jsonb, $4, $5)");
    const [slug, brand, assets, reason, requestedBy] = queries[0].params;
    expect({ slug, reason, requestedBy }).toEqual({ slug: "company1", reason: "pilot brand", requestedBy: "owner@terraoi.test" });
    expect(JSON.parse(brand)).toEqual(SENT.brand);
    expect(JSON.parse(assets)).toEqual(SENT.assets);
  });

  const env = { SUPABASE_URL: "https://project.example.test", SUPABASE_ANON_KEY: "synthetic-anon-key" };
  const answering = (row) => async () => new Response(JSON.stringify([row]), { status: 200 });

  it("and the app shows the row that suite 188 reads back as the tenant's own brand", async () => {
    const readSource = brandSourceReader(env, { fetchImpl: answering(literal("row")) });
    const { brand, origin, fallback } = await loadTenantBrand({ host: "company1.terraoi.app", readSource });
    expect({ origin, fallback }).toEqual({ origin: "tenant", fallback: null });
    expect(brand).toMatchObject({
      displayName: FILE.displayName, primary: FILE.primary, supportUrl: FILE.supportUrl,
      logoPath: "1/logo.svg", faviconPath: "1/favicon.ico", showPoweredBy: false,
    });
  });

  it("and serves the logo's own bytes", async () => {
    const asset = await readBrandAsset(env, { host: "company1.terraoi.app", configVersion: "1", name: "logo.svg" },
      { fetchImpl: answering(literal("file")) });
    expect(Buffer.from(asset.bytes).toString()).toBe(LOGO);
  });
});

describe("what it shows before it sends", () => {
  it("without --apply it shows everything it would send and does not connect", async () => {
    const { code, out, connected } = await attempt(argv(write(FILE)));
    expect(code).toBe(0);
    expect(connected).toBe(0);
    expect(out).toMatch(/DRY RUN, nothing was sent/);
    for (const [key, value] of Object.entries(SENT.brand)) expect(out).toContain(`${JSON.stringify(key)}: ${JSON.stringify(value)}`);
    expect(out).toContain("logo.svg, image/svg+xml, 91 bytes");
    expect(out).toContain("favicon.ico, image/x-icon, 4 bytes");
    for (const said of ["company1", "pilot brand", "owner@terraoi.test"]) expect(out).toContain(said);
  });

  it("says when emails will not show the logo", async () => {
    const note = /emails will not show the logo/;
    expect((await attempt(argv(write(FILE)))).out).toMatch(note);
    writeFileSync(path.join(dir, "logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect((await attempt(argv(write({ ...FILE, logo: "logo.png" })))).out).not.toMatch(note);
    expect((await attempt(argv(write(without("logo"))))).out).not.toMatch(note);
  });

  it("with --apply it shows the same first, then the new version and where to look", async () => {
    const dry = await attempt(argv(write(FILE)));
    const { out } = await attempt(argv(write(FILE), "--apply"), { answer: { ...ANSWER, config_version: "4" } });
    const shown = dry.out.slice(0, dry.out.indexOf("DRY RUN"));
    expect(out.startsWith(shown)).toBe(true);
    expect(out).toContain("brand version 4");
    expect(out).toContain("https://company1.terraoi.app/");
  });

  it("says that a tenant which is not active does not show it yet", async () => {
    const { out } = await attempt(argv(write(FILE), "--apply"), { answer: { ...ANSWER, status: "provisioning" } });
    expect(out).toMatch(/provisioning.*active/);
  });

  it("the optional fields may be left out or null", async () => {
    const optional = ["legalName", "emailReplyTo", "supportUrl", "logo", "favicon"];
    const { code, queries } = await attempt(argv(write({ ...without(...optional), legalName: null }), "--apply"));
    expect(code).toBe(0);
    const brand = JSON.parse(queries[0].params[1]);
    for (const key of [...optional, "logoName", "faviconName"]) expect(brand).not.toHaveProperty(key);
    expect(queries[0].params[2]).toBe("[]");
  });

  it("reads a file saved with a byte order mark, and sends colors in the one form the app uses", async () => {
    const { code, queries } = await attempt(argv(write(`\uFEFF${JSON.stringify({ ...FILE, primary: "#007f78" })}`), "--apply"));
    expect(code).toBe(0);
    expect(JSON.parse(queries[0].params[1]).primary).toBe("#007F78");
  });
});

describe("a brand the app would refuse is refused before connecting", () => {
  it.each([
    ["not JSON", "{", /not valid JSON/],
    ["a list", "[]", /expected object/i],
    ["a missing field", without("supportLabel"), /supportLabel/],
    ["a field nobody knows", { ...FILE, supportURL: "https://x.example" }, /supportURL/],
    ["the platform's own mode", { ...FILE, mode: "terraoi" }, /mode/],
    ["an unfilled placeholder", { ...FILE, displayName: "{{company}}" }, /placeholder/],
    ["the kit's own placeholder", { ...FILE, reportOwner: "Customer Brand" }, /placeholder/],
    ["a color name", { ...FILE, primary: "teal" }, /primary/],
    ["white text on a light color", { ...FILE, primary: "#EEEEEE" }, /contrast/],
    ["a pale accent", { ...FILE, accent: "#F5F5F5" }, /contrast/],
    ["a name of 81 characters", { ...FILE, displayName: "a".repeat(81) }, /displayName/],
    ["a support link without https", { ...FILE, supportUrl: "http://company1.example" }, /supportUrl/],
    ["a support link with a password", { ...FILE, supportUrl: "https://a:b@company1.example/" }, /support link/],
    ["a support link of 401 characters", { ...FILE, supportUrl: `https://company1.example/${"a".repeat(376)}` }, /supportUrl/],
    ["a reply-to that is not an address", { ...FILE, emailReplyTo: "help" }, /emailReplyTo/],
    ["a lowercase document prefix", { ...FILE, documentPrefix: "co1" }, /documentPrefix/],
    ["a logo outside the folder", { ...FILE, logo: "../logo.svg" }, /logo: .*without a folder/],
    ["a logo with capitals in its name", { ...FILE, logo: "Logo.svg" }, /logo: .*lowercase/],
    ["a logo of another type", { ...FILE, logo: "logo.html" }, /logo/],
    ["a logo that is not there", { ...FILE, logo: "absent.svg" }, /absent\.svg/],
  ])("%s", async (_what, content, reason) => {
    const { code, out, connected } = await attempt(argv(write(content), "--apply"));
    expect(code).toBe(2);
    expect(connected).toBe(0);
    expect(out).toMatch(reason);
    expect(out).toMatch(/nothing was sent/i);
  });

  it.each([
    ["a script in the logo", "<svg><script>1</script></svg>", /script/],
    ["a link in the logo", '<svg><a href="https://x.example"/></svg>', /script/],
    ["a logo over 64 KiB", `<svg>${" ".repeat(65_536)}</svg>`, /65536/],
    ["an empty logo", "", /size/],
  ])("%s", async (_what, logo, reason) => {
    writeFileSync(path.join(dir, "logo.svg"), logo);
    const { code, out, connected } = await attempt(argv(write(FILE), "--apply"));
    expect(code).toBe(2);
    expect(connected).toBe(0);
    expect(out).toMatch(reason);
  });

  // The pages would show each of these brands, but every email would go out under TerraOI's name.
  it.each([
    ["a sender name with a colon", { emailSenderName: "Company1: Answers" }, /emailSenderName/],
    ["a sender name with an @", { emailSenderName: "Answers @ Company1" }, /emailSenderName/],
    ["a web address in the support label", { supportLabel: "Help: https://support.company1.example/" }, /supportLabel.*web address/],
    ["a web address in the name", { displayName: "Company1 //company1.example" }, /displayName.*web address/],
  ])("%s, which the app's emails refuse", async (_what, change, reason) => {
    const host = "company1.terraoi.app";
    const row = { ...literal("row"), display_name: change.displayName ?? FILE.displayName,
      email_sender_name: change.emailSenderName ?? FILE.emailSenderName, support_label: change.supportLabel ?? FILE.supportLabel };
    const readSource = brandSourceReader({ SUPABASE_URL: "https://project.example.test", SUPABASE_ANON_KEY: "synthetic-anon-key" },
      { fetchImpl: async () => new Response(JSON.stringify([row]), { status: 200 }) });
    const { brand, fallback } = await loadTenantBrand({ host, readSource });
    expect(fallback).toBeNull();
    expect(emailBrandFields(brand, "invite", host).displayName).toBe("TerraOI");

    const { code, out, connected } = await attempt(argv(write({ ...FILE, ...change }), "--apply"));
    expect(code).toBe(2);
    expect(connected).toBe(0);
    expect(out).toMatch(reason);
  });

  it("a reply-to with a comma, which the app's emails refuse", async () => {
    const { code, out } = await attempt(argv(write({ ...FILE, emailReplyTo: "help,x@company1.example" }), "--apply"));
    expect(code).toBe(2);
    expect(out).toMatch(/emailReplyTo: emails cannot use this address/);
  });

  it("names every problem at once", async () => {
    const { out } = await attempt(argv(write({ ...FILE, mode: "terraoi", displayName: "{{company}}", primary: "#EEEEEE" }), "--apply"));
    expect(out).toMatch(/mode/);
    expect(out).toMatch(/placeholder/);
    expect(out).toMatch(/contrast/);
  });

  it("a brand file that cannot be read", () => {
    expect(readBrandFile(path.join(dir, "absent.json"))).toMatchObject({ ok: false });
  });

  it("the file-name rule is the one in the database", () => {
    const migrations = at("../supabase/migrations/");
    const sql = readFileSync(path.join(migrations, readdirSync(migrations).find((f) => f.endsWith("_brand_config.sql"))), "utf8");
    expect(ASSET_NAME.source).toBe(sql.match(/name text not null check \(name ~ '([^']+)'\)/)[1]);
  });
});

describe("the command line", () => {
  const good = () => argv(write(FILE), "--apply");
  const replace = (flag, value) => good().flatMap((arg, i, all) => (arg === flag ? (value === undefined ? [] : [arg, value]) : all[i - 1] === flag ? [] : [arg]));

  it.each([
    ["no slug", () => replace("--slug"), /--slug/],
    ["a malformed slug", () => replace("--slug", "Company 1"), /--slug/],
    ["no brand file", () => replace("--brand"), /--brand/],
    ["no reason", () => replace("--reason"), /--reason/],
    ["a blank reason", () => replace("--reason", "  "), /--reason/],
    ["a reason of 501 characters", () => replace("--reason", "r".repeat(501)), /--reason/],
    ["no requester", () => replace("--requested-by"), /--requested-by/],
    ["a requester of 201 characters", () => replace("--requested-by", "w".repeat(201)), /--requested-by/],
    ["a flag twice", () => [...good(), "--slug", "company2"], /--slug given more than once/],
    ["a flag without a value", () => [...replace("--slug"), "--slug"], /--slug needs a value/],
  ])("refuses %s", async (_what, args, reason) => {
    const { code, out, connected } = await attempt(args());
    expect(code).toBe(2);
    expect(connected).toBe(0);
    expect(out).toMatch(reason);
  });

  it("does not repeat an argument it does not know, which could be a connection string", async () => {
    const { code, out } = await attempt([...good(), DSN]);
    expect(code).toBe(2);
    expect(out).not.toContain("synthetic-password");
  });

  it.each([[[]], [["--help"]]])("%j prints the usage", async (args) => {
    const { code, out } = await attempt(args);
    expect(code).toBe(0);
    expect(out).toContain("usage: node scripts/set-tenant-brand.mjs");
  });

  it("without CONTROL_PLANE_DB it says so and does not connect", async () => {
    const { code, out, connected } = await attempt(good(), { env: {} });
    expect(code).toBe(2);
    expect(connected).toBe(0);
    expect(out).toContain("CONTROL_PLANE_DB");
  });

  it("without the CA file the real client refuses to connect (#873)", async () => {
    const lines = [];
    const code = await run({ argv: good(), env: { CONTROL_PLANE_DB: DSN }, log: (line) => lines.push(line) });
    expect(code).toBe(2);
    expect(lines.join("\n")).toContain(CA_FILE_VAR);
    expect(lines.join("\n")).not.toContain("synthetic-password");
  });

  it("runs under plain Node, where no bundler resolves the app's imports", () => {
    const child = spawnSync(process.execPath, [at("./set-tenant-brand.mjs"), ...argv(write(FILE))], { encoding: "utf8" });
    expect(child.stdout).toMatch(/DRY RUN, nothing was sent/);
    expect(child.status).toBe(0);
  });
});

describe("what the database answers", () => {
  const refusal = (code, more = {}) => Object.assign(new Error(`driver text ${DSN}`), { code, ...more });
  const apply = (answer, more) => attempt(argv(write(FILE), "--apply"), { answer, ...more });

  it.each([
    ["23503", {}, /no such tenant/],
    ["42501", {}, /not a control-plane login/],
    ["22023", {}, /archived/],
    ["23514", { constraint_name: "tenant_brands_names_are_plain_text" }, /tenant_brands_names_are_plain_text/],
    ["XX000", {}, /XX000/],
  ])("%s is a refusal that leaves the old brand, without the driver's text", async (code, more, reason) => {
    const result = await apply(refusal(code, more));
    expect(result.code).toBe(1);
    expect(result.out).toMatch(reason);
    expect(result.out).toMatch(/earlier brand, if any, is unchanged/);
    expect(result.out).not.toContain("driver text");
  });

  it.each(["ECONNREFUSED", "CONNECTION_CLOSED", "EPIPE", undefined])(
    "a lost connection (%s) does not claim that nothing changed", async (code) => {
      const result = await apply(refusal(code));
      expect(result.code).toBe(1);
      expect(result.out).toMatch(/not known whether/);
      expect(result.out).not.toMatch(/unchanged|driver text/);
    });

  it.each([null, { ...ANSWER, config_version: null }, { ...ANSWER, organisation_id: null }])(
    "an answer without a tenant and a version is a failure (%j)", async (answer) => {
      const result = await apply(answer);
      expect(result.code).toBe(1);
      expect(result.out).not.toMatch(/set brand version/);
    });

  it("a client that does not close cleanly does not change the result", async () => {
    const result = await apply(ANSWER, { end: async () => { throw new Error("close failed"); } });
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/set brand version 1/);
  });
});
