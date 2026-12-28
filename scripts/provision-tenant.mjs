#!/usr/bin/env node
// T-304 — F05 tenant provisioning, by script and not by an admin UI (plan §15.0: "Tenant provisioning
// by script (F05), not an admin UI"). It is the operator's entry point to three database functions:
// `toi_control.provision_tenant_v1`, added by supabase/migrations/*_lifecycle_switches.sql, and then
// T-311's `toi_control.entitle_tenant_service_v1`. It is a *thin* one: it validates what it was
// given, dials those calls, and trusts each function's returned read-back (Round 1 B2) rather than
// SELECTing tenancy tables the control-plane login cannot see. The third is a separate mode:
// `--activate` calls `toi_control.activate_tenant_v1` (#460, ADR-0025) and nothing else. It makes the
// first admin's one-time token (#558), gives the database only the hash and prints the link once.
//
// Four properties this file exists to keep, each pinned in provision-tenant.test.mjs:
//
// 1. **The rules here are the rules in the migration, not a paraphrase of them.** `RULES` and
//    `RESERVED_SLUGS` are compared character-for-character against the SQL off disk (tests 8-9c).
// 2. **No credential passes through a string this file writes.** The DSN arrives in
//    `CONTROL_PLANE_DB` and is handed to the driver and nowhere else (tests 22, 30, 33). AGENTS §4.6.
// 3. **A provisioning run reports what the database ended up with.** The RPC returns status, host,
//    role count, permission count and membership count; a membership row, a non-provisioning status,
//    or no row at all is a failure (tests 24-27).
// 4. **Entitlements go through T-311's definer and nowhere else** (#193 E3). `--service` and `--expert`
//    become one `toi_control.entitle_tenant_service_v1` call each, with the organisation id the
//    provisioning read-back returned; each call's own read-back is checked like the one above, and a
//    refusal keeps its SQLSTATE and loses the driver text (tests 37-56).
import { createHash, randomBytes } from "node:crypto";
import { pathToFileURL } from "node:url";
import postgres from "postgres";

import { DatabaseCaError, verifiedTls } from "./owner-db.mjs";

// ---------------------------------------------------------------- the rules, mirrored from the SQL
export const RULES = {
  slug: /^[a-z0-9][a-z0-9-]{1,62}$/,
  host: /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9]))+$/,
  // #67: the widened organisations CHECKs (20261203210000), which provision_tenant_v1 checks exactly.
  locale: /^[a-z]{2,3}(-([A-Z]{2}|[0-9]{3}))?$/,
  timezone: /^[A-Za-z][A-Za-z0-9_+-]*(\/[A-Za-z0-9_+-]+){0,2}$/,
};

export const RESERVED_SLUGS = ["admin", "platform", "staging", "www", "terraoi"];

export const HOST_MAX_DOTS = 2;

// The timezone CHECK's length ceiling; a regex alone cannot say it (tests 9b, 9c).
export const TIMEZONE_MAX_LENGTH = 64;

const LIMITS = { displayName: 200, reason: 500, requestedBy: 200 };

const USAGE = [
  "usage: node scripts/provision-tenant.mjs \\",
  "     --slug <tenant-slug>       lowercase, 2-63, dashes not at either end",
  "     --host <exact-host>        one host, no scheme, at most one subdomain level below the zone",
  "     --name <display-name>      up to 200 characters",
  "     --locale <locale>          default en; a language with an optional region, e.g. en-GB, es-419",
  "     --timezone <IANA-name>     default UTC; up to three levels and 64 characters, e.g. Europe/London",
  "     --reason <text>            required: why this tenant is being created",
  "     --requested-by <text>      required: who asked, recorded as named and not verified",
  "     --service <service-key>    repeatable: entitle the tenant to this active service (T-311)",
  "     --expert <service>:<expert>@<version>",
  "                                repeatable, optional: also pin that registered expert version for",
  "                                a service given with --service. Pins carry no collection bindings,",
  "                                and re-pinning an expert here resets its bindings to none.",
  "",
  "entitlements are made only through toi_control.entitle_tenant_service_v1 (#193 E3), after provisioning,",
  "with the same --reason and --requested-by. With no --service the tenant has no service and chat refuses.",
  "reads CONTROL_PLANE_DB (a DSN for a login that is IN ROLE toi_control_plane); never prints it.",
  "reads SUPABASE_DB_CA_FILE, the CA certificate file from the Supabase dashboard, and refuses to connect",
  "to a server whose certificate or host name does not check out against it (#873).",
  "",
  "usage: node scripts/provision-tenant.mjs --activate \\",
  "     --slug <tenant-slug>       a tenant this script provisioned",
  "     --admin-email <address>    the person who will be its first admin",
  "     --reason <text>            required, recorded with the activation",
  "     --requested-by <text>      required: who asked, recorded as named and not verified",
  "",
  "--activate makes the tenant active and writes a pending admin invitation, valid for 7 days. It sends no",
  "email and creates no member. It prints the invitation link once: send it to that person, who becomes the",
  "admin by opening it and signing in with that address. Only a hash of the link's token is stored, so a lost",
  "link cannot be shown again. Run it again for a new link or a corrected address, which cancels the earlier",
  "link; it refuses once anyone has joined the tenant.",
  "stopping a tenant is suspend_tenant_v1, and it is not this script.",
].join("\n");

const FLAGS = {
  "--slug": "slug",
  "--host": "host",
  "--name": "displayName",
  "--locale": "locale",
  "--timezone": "timezone",
  "--reason": "reason",
  "--requested-by": "requestedBy",
};

const ACTIVATE_FLAGS = {
  "--slug": "slug",
  "--admin-email": "adminEmail",
  "--reason": "reason",
  "--requested-by": "requestedBy",
};

// Flags that may repeat. They feed the entitlement plan, not the provisioning request, so the request
// stays exactly the seven parameters provision_tenant_v1 takes.
const REPEATABLE = {
  "--service": "services",
  "--expert": "experts",
};

/**
 * Structure only: which flags were given, exactly once, with a value. Semantics are
 * `validateRequest`'s job, so a caller can validate a request it built some other way.
 */
export function parseArgs(argv) {
  const activate = argv.includes("--activate");
  const flags = activate ? ACTIVATE_FLAGS : FLAGS;
  const repeatables = activate ? {} : REPEATABLE;
  const errors = [];
  const request = activate ? {} : { locale: "en", timezone: "UTC" };
  const entitlements = { services: [], experts: [] };
  const seen = new Set();

  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (activate && token === "--activate") continue;
    const repeatable = token in repeatables;
    if (!(token in flags) && !repeatable) {
      errors.push(`unknown or misplaced argument${activate ? " with --activate" : ""}: ${token}`);
      continue;
    }
    if (!repeatable && seen.has(token)) {
      errors.push(`${token} given more than once — the last value would win silently, so nothing is accepted`);
      continue;
    }
    seen.add(token);
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      errors.push(`${token} needs a value`);
      continue;
    }
    i += 1;
    if (repeatable) entitlements[REPEATABLE[token]].push(value);
    else request[flags[token]] = value;
  }

  const requiredFields = activate
    ? ["slug", "adminEmail", "reason", "requestedBy"]
    : ["slug", "host", "displayName", "reason", "requestedBy"];
  for (const required of requiredFields) {
    if (request[required] === undefined) {
      errors.push(`missing ${Object.keys(flags).find((f) => flags[f] === required)}`);
    }
  }

  if (errors.length > 0) return { ok: false, errors };
  if (activate) return { ok: true, mode: "activate", request };
  return { ok: true, mode: "provision", request, entitlements };
}

// ---------------------------------------------------------------- real values, by Intl
// The CHECKs above are a coarse floor. docs/contracts/tenancy-and-context.md (Locale and timezone, the
// #67 ruling) puts the real-value check on the application: Intl.getCanonicalLocales for locale and a
// timeZone construction for timezone, which "may be stricter, never looser". So this layer is kept
// apart from RULES (which must equal the SQL, tests 9-9c), runs only on a value the floor accepted,
// and only ever refuses: it never rewrites what the operator typed. Node's ICU zone list can differ
// from Postgres's tzdata, so it refuses only what Intl rejects outright or spells differently only by
// case. The locale check is of form, not a registry: getCanonicalLocales accepts an unassigned but
// well-formed tag such as xx-XX.

/**
 * A locale that is not well formed, or that Intl would canonicalise to something else (iw → he,
 * eng → en, en-UK → en-GB), is refused. No language or region registry is consulted, so xx-XX passes.
 */
function intlLocaleProblem(locale) {
  let canonical;
  try {
    [canonical] = Intl.getCanonicalLocales(locale);
  } catch (error) {
    if (error instanceof RangeError) return `locale "${locale}" is not a well-formed locale (Intl.getCanonicalLocales refuses it)`;
    throw error;
  }
  if (canonical !== locale) {
    return `locale "${locale}" is not in canonical form: Intl.getCanonicalLocales gives "${canonical}", so give that instead (nothing is rewritten for you)`;
  }
  return null;
}

/**
 * A zone Intl cannot construct a formatter for (Europe/Lndon, Factory, posixrules) is refused. So is
 * one whose resolved zone equals it ignoring case but differs in case (europe/london, utc), because
 * Intl matches zone names case-insensitively and the value would be stored as typed. Exact equality
 * is never required: Intl resolves some valid links to another name (Europe/Kyiv → Europe/Kiev,
 * US/Eastern → America/New_York). Remaining gap: a lowercase link that resolves to a different name
 * (etc/utc → UTC, us/eastern → America/New_York) still passes, since nothing here lists every link.
 */
function intlTimezoneProblem(timezone) {
  let resolved;
  try {
    resolved = new Intl.DateTimeFormat("en", { timeZone: timezone }).resolvedOptions().timeZone;
  } catch (error) {
    if (error instanceof RangeError) {
      return `timezone "${timezone}" is not a zone Intl knows (new Intl.DateTimeFormat refuses it): check the spelling against the IANA list, e.g. Europe/London`;
    }
    throw error;
  }
  if (resolved !== timezone && resolved.toLowerCase() === timezone.toLowerCase()) {
    return `timezone "${timezone}" differs from the zone Intl resolves it to only by case: give "${resolved}" instead (nothing is rewritten for you)`;
  }
  return null;
}

export function validateRequest(request) {
  const errors = [];

  if (typeof request.slug !== "string" || !RULES.slug.test(request.slug)) {
    errors.push("slug must match the organisations.slug CHECK: lowercase letters, digits and dashes, 2-63 characters, no dash at either end");
  } else if (RESERVED_SLUGS.includes(request.slug)) {
    errors.push(`slug "${request.slug}" is reserved: it names a tenant_domains.kind class, the plan §214 apex alias, or the zone label itself`);
  }

  if (typeof request.host !== "string" || !RULES.host.test(request.host)) {
    errors.push("host must be an exact normalized hostname per tenancy_core:41-44: lowercase labels, no scheme, no port, no path, at least one dot");
  } else if ((request.host.match(/\./g) || []).length > HOST_MAX_DOTS) {
    errors.push("host has too many subdomain levels: the merged CHECK allows at most one below the zone, so acme.surveys.terraoi.app is not an exact tenant host");
  }

  if (typeof request.displayName !== "string" || !/^\S(.*\S)?$/.test(request.displayName)) {
    errors.push("display name must not be empty and must not start or end with whitespace (organisations.display_name CHECK)");
  } else if (request.displayName.length > LIMITS.displayName) {
    errors.push(`display name must be at most ${LIMITS.displayName} characters`);
  }

  if (typeof request.locale !== "string" || !RULES.locale.test(request.locale)) {
    errors.push("locale must match the organisations.locale CHECK: a two- or three-letter lowercase language, optionally a two-capital or three-digit region (en, en-GB, es-419)");
  } else {
    const problem = intlLocaleProblem(request.locale);
    if (problem) errors.push(problem);
  }

  if (typeof request.timezone !== "string" || !RULES.timezone.test(request.timezone)
    || request.timezone.length > TIMEZONE_MAX_LENGTH) {
    errors.push(`timezone must match the organisations.timezone CHECK: an IANA-shaped name of up to three levels and ${TIMEZONE_MAX_LENGTH} characters, letters, digits, _ + - only (UTC, Europe/London, America/Argentina/Buenos_Aires)`);
  } else {
    const problem = intlTimezoneProblem(request.timezone);
    if (problem) errors.push(problem);
  }

  errors.push(...attributionProblems(request));
  return errors;
}

/** The reason and requested-by rules, the same for provisioning and activation. */
function attributionProblems(request) {
  const errors = [];
  if (typeof request.reason !== "string" || request.reason.trim() === "") {
    errors.push("reason is required: §972 asks for attribution per action, and an unattributed tenant creation is a mystery waiting to be reviewed");
  } else if (request.reason.length > LIMITS.reason) {
    errors.push(`reason must be at most ${LIMITS.reason} characters`);
  }

  if (typeof request.requestedBy !== "string" || request.requestedBy.trim() === "") {
    errors.push("requested-by is required (the human who asked; the database records it and cannot verify it)");
  } else if (request.requestedBy.length > LIMITS.requestedBy) {
    errors.push(`requested-by must be at most ${LIMITS.requestedBy} characters`);
  }

  return errors;
}

// ---------------------------------------------------------------- activation (#460, ADR-0025)
// The address rule in activate_tenant_v1, which is invite_member_v1's (test 62). The doubled quote is
// how the SQL literal spells one quote; inside a character class it changes nothing.
export const ACTIVATION_EMAIL_RULE =
  /^[^\s@,;<>":''\\]+@[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?(\.[A-Za-z0-9]([A-Za-z0-9-]{0,62}[A-Za-z0-9])?)+$/;

/** As the function stores it: `lower(btrim(...))`, and btrim removes spaces only. */
const canonicalAddress = (address) => address.replace(/^ +| +$/g, "").toLowerCase();

export function validateActivation(request) {
  const errors = [];
  if (typeof request.slug !== "string" || !RULES.slug.test(request.slug)) {
    errors.push("slug must match the organisations.slug CHECK: lowercase letters, digits and dashes, 2-63 characters");
  }
  const address = typeof request.adminEmail === "string" ? canonicalAddress(request.adminEmail) : "";
  if (address.length < 3 || address.length > 254 || !ACTIVATION_EMAIL_RULE.test(address)) {
    errors.push("admin-email must be one plain address, up to 254 characters");
  }
  errors.push(...attributionProblems(request));
  return errors;
}

// The function's SQLSTATEs. As for entitlements, the driver text is dropped and the code is kept.
const ACTIVATE_REFUSALS = {
  "22023":
    "the tenant is suspended, archived or deleting, has or once had a member, or has no active domain or admin role; or an input is malformed",
  "23503": "no such tenant",
  "42501": "this login is not a control-plane login",
};

const ACTIVATE_OUTCOMES = ["activated", "reissued"];

/** The page an invitation link opens (`EMAIL_LINK_PATHS.invite`, test 69). The token stays after the `#`. */
export const INVITATION_PATH = "/invitation";

/** The token `src/platform/identity/invitation-token.ts` makes: 32 random bytes, stored only as a hash. */
export function newInvitationToken() {
  const token = randomBytes(32).toString("base64url");
  return { token, hash: createHash("sha256").update(token, "utf8").digest("hex") };
}

function activationMismatch(b, request) {
  if (b.status !== "active") return `the tenant is ${b.status}, not active`;
  if (b.members !== 0) return `${b.members} membership row(s) exist, and activation must create none (F05)`;
  if (!b.invitationId || b.invitationStatus !== "pending") return "there is no pending admin invitation";
  if (b.adminEmail !== canonicalAddress(request.adminEmail)) return "the invitation is for another address";
  if (typeof b.host !== "string" || !RULES.host.test(b.host)) return "there is no host for the invitation link";
  if (!ACTIVATE_OUTCOMES.includes(b.outcome)) return "the outcome is not one this script knows";
  return null;
}

/** One `activate_tenant_v1` call, and a check of what it says the database ended up with. */
export async function activateTenant({ request, tokenHash, query }) {
  let row;
  try {
    const rows = await query(
      "select organisation_id, status, invitation_id, admin_email, invitation_status, invitation_expires_at, " +
        "members, outcome, host from toi_control.activate_tenant_v1($1, $2, $3, $4, $5)",
      [request.slug, request.adminEmail, request.reason, request.requestedBy, tokenHash],
    );
    row = rows?.[0];
  } catch (error) {
    if (isSqlState(error?.code)) {
      const why = ACTIVATE_REFUSALS[error.code];
      return {
        ok: false,
        sqlState: error.code,
        problem: `the database refused the activation (${error.code})${why ? `: ${why}` : ""}`,
      };
    }
    return { ok: false, reason: "unavailable", problem: "the control-plane database could not be reached" };
  }
  if (!row?.organisation_id) {
    return { ok: false, problem: "activation returned no organisation id, so there is nothing to read back" };
  }

  const expires = row.invitation_expires_at;
  const readBack = {
    organisationId: row.organisation_id,
    status: row.status,
    invitationId: row.invitation_id ?? null,
    adminEmail: row.admin_email,
    invitationStatus: row.invitation_status,
    invitationExpiresAt: expires instanceof Date ? expires.toISOString() : expires,
    members: Number(row.members ?? 0),
    outcome: row.outcome,
    host: row.host ?? null,
  };
  const mismatch = activationMismatch(readBack, request);
  if (mismatch) return { ok: false, readBack, problem: `activation did not read back as asked: ${mismatch}` };
  return { ok: true, readBack };
}

const ACTIVATE_REPORT = {
  activated: (id) => `activated tenant ${id}`,
  reissued: (id) => `tenant ${id} was already active; its first-admin invitation was written again, and any earlier link no longer works`,
};

async function runActivation({ request, client, log }) {
  const invitation = newInvitationToken();
  const result = await activateTenant({ request, tokenHash: invitation.hash, query: client.query });
  if (!result.ok) {
    log(`error: ${result.problem}`);
    if (result.readBack) log(`state read back: ${JSON.stringify(result.readBack)}`);
    return 1;
  }
  const b = result.readBack;
  log(ACTIVATE_REPORT[b.outcome](b.organisationId));
  log(`pending admin invitation for ${b.adminEmail}, valid until ${b.invitationExpiresAt}; membership rows ${b.members}`);
  log("no email is sent. Send this link to that person only. It is shown once; run --activate again for a new one:");
  log(`https://${b.host}${INVITATION_PATH}#${invitation.token}`);
  return 0;
}

// ---------------------------------------------------------------- entitlements, mirrored from T-311's SQL
// The definer's own service-key check and the expert_definitions key/version CHECKs (test 44).
export const ENTITLEMENT_RULES = {
  serviceKey: /^[a-z0-9][a-z0-9-]{0,63}$/,
  expertKey: /^[a-z0-9][a-z0-9-]{0,63}$/,
  expertVersion: /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/,
};

const EXPERT_SPEC = /^([^:@]*):([^@]*)@(.*)$/;

const describeEntitlement = (e) =>
  e.expertKey === null
    ? `service ${e.serviceKey}`
    : `service ${e.serviceKey} with expert ${e.expertKey}@${e.expertVersion}`;

/**
 * Turns `--service` and `--expert` values into the ordered list of definer calls: one per expert pin,
 * and one service-only call for each service that has no pin (a pin entitles its service too).
 * Everything the definer would refuse by shape, and every repeat it would resolve silently, is
 * refused here before anything is dialled.
 */
export function planEntitlements({ services, experts }) {
  const errors = [];
  const seenServices = new Set();
  for (const key of services) {
    if (!ENTITLEMENT_RULES.serviceKey.test(key)) {
      errors.push(`--service "${key}" must match the service_key shape: lowercase letters, digits and dashes, 1-64 characters, no leading dash`);
    } else if (seenServices.has(key)) {
      errors.push(`--service ${key} given more than once`);
    }
    seenServices.add(key);
  }

  const pins = [];
  const seenExperts = new Set();
  for (const spec of experts) {
    const m = EXPERT_SPEC.exec(spec);
    if (!m || !ENTITLEMENT_RULES.serviceKey.test(m[1]) || !ENTITLEMENT_RULES.expertKey.test(m[2])
      || !ENTITLEMENT_RULES.expertVersion.test(m[3])) {
      errors.push(`--expert "${spec}" must be <service>:<expert>@<version> in the expert_definitions key and version shapes`);
      continue;
    }
    const [, serviceKey, expertKey, expertVersion] = m;
    if (!seenServices.has(serviceKey)) {
      errors.push(`--expert ${expertKey}@${expertVersion} names service ${serviceKey}, which was not given with --service`);
    }
    if (seenExperts.has(expertKey)) {
      errors.push(`--expert ${expertKey} given more than once: the definer keeps one enabled version per expert, so the last would win silently`);
    }
    seenExperts.add(expertKey);
    pins.push({ serviceKey, expertKey, expertVersion });
  }

  if (errors.length > 0) return { ok: false, errors };

  const plan = [];
  for (const serviceKey of services) {
    const forService = pins.filter((p) => p.serviceKey === serviceKey);
    if (forService.length === 0) plan.push({ serviceKey, expertKey: null, expertVersion: null });
    else plan.push(...forService);
  }
  return { ok: true, plan };
}

const ENTITLE_SQL =
  "select organisation_id, service_key, service_enabled, expert_key, expert_version, expert_enabled " +
  "from toi_control.entitle_tenant_service_v1($1::uuid, $2::text, $3::text, $4::text, '{}'::uuid[], $5::text, $6::text)";

// The definer's SQLSTATEs (20261120218000_experts_and_prompts.sql, entitle_tenant_service_v1). The
// driver text is dropped because it echoes database state; the code and our own input are kept.
const ENTITLE_REFUSALS = {
  "23503": { kind: "unknown_reference", why: "no such service, expert version or organisation" },
  "23514": { kind: "withdrawn_expert", why: "that expert version is withdrawn and cannot be entitled" },
  "22023": {
    kind: "refused_entitlement",
    why: "the service is not active, the organisation is archived or deleting, or the expert belongs to another service (#83)",
  },
};

function readBackMismatch(row, organisationId, e) {
  if (!row) return "it returned no row to read back";
  if (row.organisation_id !== organisationId) return "the read back names another organisation";
  if (row.service_key !== e.serviceKey) return `the read back names service ${row.service_key}`;
  if (row.service_enabled !== true) return "the read back shows the service not enabled";
  if (e.expertKey !== null
    && (row.expert_key !== e.expertKey || row.expert_version !== e.expertVersion || row.expert_enabled !== true)) {
    return "the read back does not show that expert version enabled";
  }
  return null;
}

/**
 * One `entitle_tenant_service_v1` call per planned entitlement, in order, stopping at the first
 * failure. `entitled` always lists what the database confirmed before that point.
 */
export async function entitleTenant({ organisationId, plan, reason, requestedBy, query }) {
  const entitled = [];
  for (const e of plan) {
    let row;
    try {
      const rows = await query(ENTITLE_SQL,
        [organisationId, e.serviceKey, e.expertKey, e.expertVersion, reason, requestedBy]);
      row = rows?.[0];
    } catch (error) {
      if (isSqlState(error?.code)) {
        const known = ENTITLE_REFUSALS[error.code];
        return {
          ok: false,
          sqlState: error.code,
          kind: known?.kind ?? "refused",
          failed: e,
          entitled,
          problem: `the database refused entitling ${describeEntitlement(e)} (${error.code})` +
            (known ? `: ${known.why}` : ""),
        };
      }
      return {
        ok: false,
        reason: "unavailable",
        failed: e,
        entitled,
        problem: `the control-plane database could not be reached while entitling ${describeEntitlement(e)}`,
      };
    }
    const mismatch = readBackMismatch(row, organisationId, e);
    if (mismatch) {
      return { ok: false, failed: e, entitled, problem: `entitling ${describeEntitlement(e)} did not read back as asked: ${mismatch}` };
    }
    entitled.push(e);
  }
  return { ok: true, entitled };
}

export const BINDING = "CONTROL_PLANE_DB";

export function connectFromEnv(env) {
  const dsn = typeof env?.[BINDING] === "string" ? env[BINDING].trim() : "";
  if (dsn === "") {
    return {
      ok: false,
      reason: "not_configured",
      message:
        `${BINDING} is not set. It must hold the DSN of a login that is IN ROLE toi_control_plane. ` +
        "Creating that login, its password and its binding are §20.8 human steps (the #75 split), and this script will not run without them.",
    };
  }
  return { ok: true, dsn };
}

/**
 * Default driver for the CLI path: short-lived `postgres` client (same shape as the intake /
 * session adapters). Tests inject `connect` and never dial a real DSN. The server's certificate and
 * host name are always verified, whatever the DSN's sslmode says (#873, owner-db.mjs).
 */
export function connectWithPostgres(dsn, env) {
  const sql = postgres(dsn, { ssl: verifiedTls(env), prepare: false, max: 1 });
  return {
    async query(text, params = []) {
      return await sql.unsafe(text, params);
    },
    async end() {
      await sql.end({ timeout: 5 });
    },
  };
}

const isSqlState = (code) => typeof code === "string" && /^[0-9A-Z]{5}$/.test(code);

export async function provisionTenant({ request, query }) {
  let row;
  try {
    const rows = await query(
      "select organisation_id, status, host, roles, permissions, members " +
        "from toi_control.provision_tenant_v1($1, $2, $3, $4, $5, $6, $7)",
      [request.slug, request.host, request.displayName, request.locale, request.timezone,
        request.reason, request.requestedBy],
    );
    row = rows?.[0];
  } catch (error) {
    if (isSqlState(error?.code)) {
      return { ok: false, sqlState: error.code, problem: `the database refused the provisioning call (${error.code})` };
    }
    return { ok: false, reason: "unavailable", problem: "the control-plane database could not be reached" };
  }

  if (!row?.organisation_id) {
    return { ok: false, problem: "provisioning returned no organisation id, so there is nothing to read back" };
  }

  const readBack = {
    organisationId: row.organisation_id,
    status: row.status,
    host: row.host ?? null,
    roles: Number(row.roles ?? 0),
    permissions: Number(row.permissions ?? 0),
    members: Number(row.members ?? 0),
  };

  if (readBack.members > 0) {
    return {
      ok: false,
      readBack,
      problem: `F05 says a platform administrator gains no operational access, yet ${readBack.members} membership row(s) exist for this tenant`,
    };
  }
  if (readBack.status !== "provisioning") {
    return {
      ok: false,
      readBack,
      problem: `expected the new tenant to be in status provisioning and found ${readBack.status}; a half-provisioned tenant must not be reported as created`,
    };
  }
  if (readBack.roles !== 2 || readBack.permissions !== 6) {
    return {
      ok: false,
      readBack,
      problem: `expected the two default roles and six permission areas the merged seed uses and found ${readBack.roles}/${readBack.permissions}`,
    };
  }

  return { ok: true, readBack };
}

export async function run({ argv, env, connect = connectWithPostgres, log = console.log }) {
  if (argv.includes("--help") || argv.length === 0) {
    log(USAGE);
    return 0;
  }

  const parsed = parseArgs(argv);
  if (!parsed.ok) {
    for (const e of parsed.errors) log(`error: ${e}`);
    log(USAGE);
    return 2;
  }

  const activating = parsed.mode === "activate";
  const problems = activating ? validateActivation(parsed.request) : validateRequest(parsed.request);
  const planned = activating ? { ok: true, plan: [] } : planEntitlements(parsed.entitlements);
  if (!planned.ok) problems.push(...planned.errors);
  if (problems.length > 0) {
    for (const p of problems) log(`error: ${p}`);
    return 2;
  }

  const binding = connectFromEnv(env);
  if (!binding.ok) {
    log(`error: ${binding.message}`);
    return 2;
  }

  let client;
  try {
    client = connect(binding.dsn, env);
  } catch (error) {
    if (!(error instanceof DatabaseCaError)) throw error;
    log(`error: ${error.message}.`);
    return 2;
  }
  try {
    if (activating) return await runActivation({ request: parsed.request, client, log });
    const result = await provisionTenant({ request: parsed.request, query: client.query });
    if (!result.ok) {
      log(`error: ${result.problem}`);
      if (result.readBack) log(`state read back: ${JSON.stringify(result.readBack)}`);
      return 1;
    }
    const b = result.readBack;
    log(`provisioned tenant ${b.organisationId} (slug ${parsed.request.slug}, host ${b.host})`);
    log(`status ${b.status}; roles ${b.roles}; permission areas ${b.permissions}; membership rows ${b.members}`);
    if (planned.plan.length === 0) {
      log("no service entitled: chat refuses every turn for this tenant until it is entitled (re-run with --service <key>).");
    } else {
      const ent = await entitleTenant({
        organisationId: b.organisationId,
        plan: planned.plan,
        reason: parsed.request.reason,
        requestedBy: parsed.request.requestedBy,
        query: client.query,
      });
      for (const e of ent.entitled) log(`entitled ${describeEntitlement(e)}`);
      if (!ent.ok) {
        log(`error: ${ent.problem}`);
        log("the tenant is provisioned but not fully entitled; re-running the same command resumes it and repeats each entitlement.");
        return 1;
      }
      if (planned.plan.some((e) => e.expertKey !== null)) {
        log("pinned experts carry no collection bindings; binding collections is a separate entitle_tenant_service_v1 call (T-117 owner step 7).");
      }
    }
    log("next: the owner activates the tenant and names its first admin with --activate (resume_tenant_v1 is for a suspended tenant, not a new one).");
    return 0;
  } finally {
    await closeQuietly(client, log);
  }
}

// A close failure must not replace the result (the #357 N3 pattern, as in #371 and #372):
// provision_tenant_v1 and entitle_tenant_service_v1 may already have committed, and a rejected
// end() would turn exit 0 or 1 into an unhandled rejection whose message and stack node prints.
// The error text is not logged (it can carry connection detail).
export async function closeQuietly(client, log) {
  try {
    await client.end();
  } catch {
    log("warning: the control-plane client did not close cleanly; the result above stands.");
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await run({
    argv: process.argv.slice(2),
    env: process.env,
    connect: connectWithPostgres,
  });
}
