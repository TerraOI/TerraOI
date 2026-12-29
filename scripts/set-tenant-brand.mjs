#!/usr/bin/env node
// T-103 (#560, owner decision 2026-12-24): for the pilot, the owner sets a tenant's brand with this script.
//
// It reads a brand file and its logo files, refuses any brand that the app would refuse, and shows what it
// will send. With --apply it makes one call to `toi_control.set_tenant_brand_v1` (ADR-0012), which checks the
// brand again, writes it and records the change in one transaction.
//
// The rules are the app's own code (`src/platform/branding/`, `src/platform/notifications/email.ts`,
// `src/contracts/tenant-brand.ts`), not a copy.
// The database refuses a few more things, such as "<" in a name. The connection string is never printed.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";

import { requireAppModule } from "./app-modules.mjs";
import { DatabaseCaError } from "./owner-db.mjs";
import { RULES, closeQuietly, connectFromEnv, connectWithPostgres } from "./provision-tenant.mjs";

const { TenantBrand } = requireAppModule("contracts/tenant-brand.ts");
const { parseTenantBrand } = requireAppModule("platform/branding/tenant-brand.ts");
const { ACCENT_CONTRAST_MIN_RATIO, CONTRAST_MIN_RATIO, assetFactProblem, parseHexColor, svgBytesLookScripted } =
  requireAppModule("platform/branding/brand-rules.ts");
const { brandTextIsSendable, replyToIsSendable, senderDisplayNameIsSendable } = requireAppModule("platform/notifications/email.ts");

const USAGE = [
  "usage: node scripts/set-tenant-brand.mjs \\",
  "     --slug <tenant-slug>       a tenant that provision-tenant.mjs created",
  "     --brand <file.json>        the brand file; keep it and its logo files outside the repository",
  "     --reason <text>            required, up to 500 characters, recorded with the change",
  "     --requested-by <text>      required, up to 200: who asked, recorded as named and not verified",
  "     --apply                    send it; without this it only checks the brand and shows what it would send",
  "",
  "the brand file is one JSON object. It replaces the whole brand, so give every field each time:",
  '     mode                       "powered" (shows TerraOI attribution) or "customer" (does not)',
  "     displayName, reportOwner, emailSenderName, descriptor, tagline (may be empty), supportLabel",
  "     documentPrefix             2-12 capitals, digits, dots or dashes, e.g. CO1",
  "     primary, onPrimary, accent colors as #RRGGBB",
  "     optional                   legalName, emailReplyTo, supportUrl (https),",
  "                                logo and favicon: the names of .svg, .png or .ico files next to the brand",
  "                                file, lowercase, up to 64 KiB each",
  "",
  "reads CONTROL_PLANE_DB (a DSN for a login that is IN ROLE toi_control_plane); never prints it.",
  "reads SUPABASE_DB_CA_FILE, the CA certificate file from the Supabase dashboard (#873).",
].join("\n");

const FLAGS = { "--slug": "slug", "--brand": "brandFile", "--reason": "reason", "--requested-by": "requestedBy" };

/** An unknown argument is not repeated: a DSN pasted in the wrong place must not reach the terminal log. */
export function parseArgs(argv) {
  const errors = [];
  const request = { apply: false };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "--apply") {
      request.apply = true;
    } else if (!Object.hasOwn(FLAGS, flag)) {
      errors.push(`argument ${i + 1} is not a flag this script knows`);
    } else if (FLAGS[flag] in request) {
      errors.push(`${flag} given more than once`);
    } else if (argv[i + 1] === undefined || argv[i + 1].startsWith("--")) {
      errors.push(`${flag} needs a value`);
    } else {
      request[FLAGS[flag]] = argv[i + 1];
      i += 1;
    }
  }
  const textUpTo = (value, limit) => (value ?? "").trim() !== "" && value.length <= limit;
  if (!RULES.slug.test(request.slug ?? "")) errors.push("--slug is required, as the tenant's slug: lowercase letters, digits and dashes");
  if (!textUpTo(request.brandFile, Infinity)) errors.push("--brand is required: the path of the brand file");
  if (!textUpTo(request.reason, 500)) errors.push("--reason is required, up to 500 characters");
  if (!textUpTo(request.requestedBy, 200)) errors.push("--requested-by is required, up to 200 characters");
  return errors.length > 0 ? { ok: false, errors } : { ok: true, request };
}

// ---------------------------------------------------------------- the brand file
/** The `tenant_brand_assets.name` CHECK: one lowercase file name, so never a path. */
export const ASSET_NAME = /^[a-z0-9][a-z0-9._-]{0,99}\.(svg|png|ico)$/;
const CONTENT_TYPES = { svg: "image/svg+xml", png: "image/png", ico: "image/x-icon" };

const AssetFileName = z.string().regex(ASSET_NAME, "must be a lowercase .svg, .png or .ico file name, without a folder");

/** The contract's fields, without the version, which the database sets. An unknown field is refused. */
const BrandFile = TenantBrand
  .omit({ logoPath: true, faviconPath: true, configVersion: true })
  .partial({ legalName: true, emailReplyTo: true, supportUrl: true })
  .extend({ logo: AssetFileName.nullish(), favicon: AssetFileName.nullish() });

/** `parseTenantBrand`'s reasons, for the person who wrote the file. */
const REASONS = {
  mode_not_allowed: 'mode must be "powered" or "customer"',
  contrast:
    `not enough contrast: onPrimary on primary needs ${CONTRAST_MIN_RATIO}:1, and accent on white needs ${ACCENT_CONTRAST_MIN_RATIO}:1`,
  placeholder: "a field still holds a placeholder, such as {{company}} or Customer Brand",
  support_url: "the support link must be a plain https address without a user name or password",
};

/** The app's check needs some tenant host. No rule for a brand depends on which one. */
const ANY_TENANT_HOST = "tenant.terraoi.app";

/**
 * What the app's emails refuse although its pages accept it. With such a brand every email goes out as TerraOI.
 * The app allows a link to the tenant's own host in these texts. This refuses that too: `supportUrl` is for links.
 */
function emailProblems(brand) {
  const problems = [];
  if (!senderDisplayNameIsSendable(brand.emailSenderName)) {
    problems.push('emailSenderName: emails cannot use a sender name with < > " \\ @ ; or :');
  }
  for (const field of ["displayName", "emailSenderName", "supportLabel"]) {
    if (!brandTextIsSendable(brand[field], ANY_TENANT_HOST)) {
      problems.push(`${field}: emails cannot use a text with a web address or a control character in it`);
    }
  }
  if (brand.emailReplyTo && !replyToIsSendable(brand.emailReplyTo)) problems.push("emailReplyTo: emails cannot use this address");
  return problems;
}

/** Reads and checks a brand file and the files it names. Gives what to send, or every problem found. */
export function readBrandFile(file) {
  const refuse = (...problems) => ({ ok: false, problems });
  let input;
  try {
    input = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  } catch (error) {
    return refuse(error instanceof SyntaxError ? "the brand file is not valid JSON" : "the brand file could not be read");
  }

  // The app reads #007f78 as #007F78 and the contract holds only that form, so that form is sent.
  for (const color of ["primary", "onPrimary", "accent"]) {
    const normalized = parseHexColor(input?.[color]);
    if (normalized !== null) input[color] = normalized;
  }
  const parsed = BrandFile.safeParse(input);
  if (!parsed.success) {
    return refuse(...parsed.error.issues.map((issue) => [issue.path.join("."), issue.message].filter(Boolean).join(": ")));
  }
  const { logo, favicon, ...fields } = parsed.data;

  const problems = [];
  const assets = [];
  const facts = {};
  for (const [slot, name] of Object.entries({ logo, favicon })) {
    if (!name) continue;
    let bytes;
    try {
      bytes = readFileSync(path.join(path.dirname(file), name));
    } catch {
      problems.push(`${slot}: ${name} could not be read next to the brand file`);
      continue;
    }
    const contentType = CONTENT_TYPES[name.split(".").at(-1)];
    const fact = { path: name, bytes: bytes.length, containsScript: contentType === "image/svg+xml" && svgBytesLookScripted(bytes) };
    const problem = assetFactProblem(fact);
    if (problem !== null) problems.push(`${slot}: ${problem}`);
    else facts[slot] = fact;
    if (!assets.some((asset) => asset.name === name)) assets.push({ name, contentType, bytes });
  }

  const brand = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null && value !== undefined));
  const source = Object.fromEntries(Object.entries(brand).filter(([key]) => key !== "legalName"));
  const checked = parseTenantBrand(ANY_TENANT_HOST, { ...source, ...facts, showPoweredBy: brand.mode === "powered" });
  if (!checked.ok) problems.push(...new Set(checked.reasons.map((reason) => REASONS[reason] ?? `the app refuses it: ${reason}`)));
  problems.push(...emailProblems(brand));
  if (problems.length > 0) return refuse(...problems);

  if (logo) brand.logoName = logo;
  if (favicon) brand.faviconName = favicon;
  return { ok: true, brand, assets };
}

// ---------------------------------------------------------------- the one call
// The digit keeps out Node socket codes with the same shape, such as EPIPE.
const isSqlState = (code) => typeof code === "string" && /^(?=.*\d)[0-9A-Z]{5}$/.test(code);

const REFUSALS = {
  "22023": "the tenant is archived or being deleted, or the brand or one of its files is not allowed",
  "23503": "no such tenant",
  "42501": "this login is not a control-plane login",
};

/** The driver text is dropped, because it can carry the row or the connection. A constraint name is ours. */
function describeFailure(error) {
  if (!isSqlState(error?.code)) {
    return "the connection failed, so it is not known whether the brand was set. Running this again is safe: it writes the same brand as a new version.";
  }
  const why = error.code === "23514" && /^[a-z0-9_]+$/.test(error.constraint_name ?? "")
    ? `the rule ${error.constraint_name} does not allow this brand`
    : REFUSALS[error.code];
  return `the database refused (${error.code})${why ? `: ${why}` : ""}. The earlier brand, if any, is unchanged.`;
}

/**
 * The jsonb arguments go through `::text`: for a parameter it knows to be jsonb, the driver would encode the
 * string a second time, and the database would get one JSON string in place of an object.
 */
const SET_SQL =
  "select organisation_id, status, host, config_version " +
  "from toi_control.set_tenant_brand_v1($1, $2::text::jsonb, $3::text::jsonb, $4, $5)";

function show({ request, brand, assets, log }) {
  log(`tenant: ${request.slug}`);
  log(`reason: ${request.reason}`);
  log(`requested by: ${request.requestedBy}`);
  log(`brand: ${JSON.stringify(brand, null, 2)}`);
  if (assets.length === 0) log("files: none");
  for (const { name, contentType, bytes } of assets) {
    log(`file: ${name}, ${contentType}, ${bytes.length} bytes, SHA-256 ${createHash("sha256").update(bytes).digest("hex")}`);
  }
  if (brand.logoName && !brand.logoName.endsWith(".png")) log("note: emails will not show the logo, because it is not a PNG file.");
}

export async function run({ argv, env, connect = connectWithPostgres, log = console.log }) {
  if (argv.length === 0 || argv.includes("--help")) {
    log(USAGE);
    return 0;
  }
  const refuse = (...problems) => {
    for (const problem of problems) log(`error: ${problem}`);
    log("Nothing was sent.");
    return 2;
  };

  const parsed = parseArgs(argv);
  if (!parsed.ok) return refuse(...parsed.errors);
  const { request } = parsed;
  const read = readBrandFile(request.brandFile);
  if (!read.ok) return refuse(...read.problems);
  const { brand, assets } = read;

  show({ request, brand, assets, log });
  if (!request.apply) {
    log("DRY RUN, nothing was sent. Run it again with --apply to set this brand.");
    return 0;
  }

  const binding = connectFromEnv(env);
  if (!binding.ok) return refuse(binding.message);
  let client;
  try {
    client = connect(binding.dsn, env);
  } catch (error) {
    if (!(error instanceof DatabaseCaError)) throw error;
    return refuse(error.message);
  }
  try {
    const sent = assets.map(({ name, contentType, bytes }) => ({ name, contentType, contentBase64: bytes.toString("base64") }));
    const [row] = await client.query(SET_SQL,
      [request.slug, JSON.stringify(brand), JSON.stringify(sent), request.reason, request.requestedBy]);
    const version = Number(row?.config_version);
    if (!row?.organisation_id || !Number.isInteger(version) || version < 1) {
      log("error: the database did not answer with a tenant and a new version, so check the tenant's brand before you go on.");
      return 1;
    }
    log(`set brand version ${version} for tenant ${row.organisation_id}`);
    if (row.status !== "active") log(`the tenant is ${row.status}: nobody sees the brand until the tenant is active.`);
    else if (row.host) log(`check it at https://${row.host}/`);
    return 0;
  } catch (error) {
    log(`error: ${describeFailure(error)}`);
    return 1;
  } finally {
    await closeQuietly(client, log);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await run({ argv: process.argv.slice(2), env: process.env });
}
