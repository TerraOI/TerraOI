import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { TenantBrand, type BrandMode } from "@/contracts/tenant-brand";
import { BRAND_KIT_VERSION, PLATFORM_BRAND_HOST, platformBrand } from "@/platform/branding/kit-brand";
import { loadTenantBrand } from "@/platform/branding/load-tenant-brand";
import { parseTenantBrand, type BrandSource, type LoadedBrand } from "@/platform/branding/tenant-brand";

import { replyToIsSendable, sendEmail, tenantEmailLink } from "./email";
import { EMAIL_SURFACES, POWERED_BY_TEXT, emailBrandFields, type EmailSurface, type StoredReplyTo } from "./email-branding";
import { fakeEmailTransportWith } from "./email-fixtures";
import { EMAIL_LINK_PATHS, composeEmail, renderEmail } from "./email-templates";

/**
 * T-204 email slice: invite, reset, magic-link and knowledge emails carry the tenant's display name,
 * colours, logo and the per-mode attribution, and a brand that is not valid yields the platform brand
 * with nothing of the tenant left in it. The last blocks send through the real port (`sendEmail`) and
 * its fake transport, and assert the sender, the tenant's stored reply-to and the link host on what the
 * transport received. That the From domain is really verified is T-004's human step, not proven here.
 *
 * The caller passes the host the email is sent for (the same F01-resolved host the transport's link
 * scan uses, #64), so a fallback stays on that host's origin and never on a global site URL.
 */

function source(overrides: Partial<BrandSource> = {}): BrandSource {
  return {
    mode: "customer",
    displayName: "Company1",
    descriptor: "Operational Intelligence",
    tagline: "Company1 operations.",
    logo: { path: "1/company1-logo.png", bytes: 4096 },
    primary: "#183B66",
    onPrimary: "#FFFFFF",
    accent: "#637D99",
    showPoweredBy: false,
    supportLabel: "Contact your workspace administrator",
    reportOwner: "Company1",
    emailSenderName: "Company1 Workspace",
    documentPrefix: "C1OPS",
    ...overrides,
  };
}

const TENANT_HOST = "company1.terraoi.app";
/** An invitation has no link without its token (#558); the other surfaces need nothing. */
const inputFor = (surface: EmailSurface) =>
  surface === "invite" ? { invitationToken: "invitation-token-0123456789-abcdefghijklmno" } : {};

/** The platform logo from the build-time kit copy (#118), as PNG, absolute on the host the email is for. */
function platformLogoOn(host: string): string {
  return `https://${host}/brand/v${BRAND_KIT_VERSION}/png/terraoi-logo-color.png`;
}

function tenantBrand(mode: "powered" | "customer"): LoadedBrand {
  const parsed = parseTenantBrand(TENANT_HOST, source({ mode, showPoweredBy: mode === "powered" }));
  if (!parsed.ok) throw new Error(`fixture brand refused: ${parsed.reasons.join(", ")}`);
  return parsed.brand;
}

const MODES: readonly BrandMode[] = ["terraoi", "powered", "customer"];

function brandForMode(mode: BrandMode): LoadedBrand {
  return mode === "terraoi" ? platformBrand() : tenantBrand(mode);
}

function hostForMode(mode: BrandMode): string {
  return mode === "terraoi" ? PLATFORM_BRAND_HOST : TENANT_HOST;
}

const TABLE: readonly (readonly [BrandMode, EmailSurface])[] = MODES.flatMap((mode) =>
  EMAIL_SURFACES.map((surface) => [mode, surface] as const),
);

describe("email brand fields, one row per mode per email surface", () => {
  it.each(TABLE)("%s mode, %s email", (mode, surface) => {
    const brand = brandForMode(mode);
    const fields = emailBrandFields(brand, surface, hostForMode(mode));

    expect(fields.fallback).toBe(false);
    expect(fields.surface).toBe(surface);
    expect(fields.mode).toBe(mode);
    expect(fields.displayName).toBe(brand.displayName);
    expect(fields.senderDisplayName).toBe(brand.emailSenderName);
    expect(fields.primary).toBe(brand.primary);
    expect(fields.onPrimary).toBe(brand.onPrimary);
    expect(fields.accent).toBe(brand.accent);
    expect(fields.origin).toBe(`https://${brand.host}`);

    if (mode === "powered") {
      expect(fields.attributionText).toBe(POWERED_BY_TEXT);
      expect(fields.attributionHtml).toContain(POWERED_BY_TEXT);
    } else {
      expect(fields.attributionText).toBe("");
      expect(fields.attributionHtml).toBe("");
    }

    if (mode === "terraoi") {
      expect(fields.logoUrl).toBe(platformLogoOn(PLATFORM_BRAND_HOST));
    } else {
      // Absolute and on the tenant's own origin, so the link scan in email.ts accepts it.
      expect(fields.logoUrl).toBe(`https://${TENANT_HOST}/brand-assets/1/company1-logo.png`);
    }
  });

  // Outlook shows no SVG, so there would be an empty or broken image above the tenant's name.
  it.each(["svg", "ico"])("a tenant logo stored as .%s is left out, and the rest of its brand stays", (extension) => {
    const brand = { ...tenantBrand("customer"), logoPath: `1/company1-logo.${extension}` };
    for (const surface of EMAIL_SURFACES) {
      const fields = emailBrandFields(brand, surface, TENANT_HOST);
      expect(fields.fallback).toBe(false);
      expect(fields.logoUrl).toBeNull();
      const { html } = renderEmail(surface, fields, inputFor(surface));
      expect(html).not.toContain("<img");
      expect(html).toContain(">Company1</p>");
    }
  });

  it("customer mode puts no provider identity in any field", () => {
    for (const surface of EMAIL_SURFACES) {
      const fields = emailBrandFields(tenantBrand("customer"), surface, TENANT_HOST);
      const strings = [
        fields.displayName,
        fields.senderDisplayName,
        fields.supportLabel,
        fields.attributionText,
        fields.attributionHtml,
      ];
      // The origin and the logo URL on it are routing facts (ADR-0004 category 2): not scanned.
      for (const value of strings) expect(value, surface).not.toMatch(/terraoi/i);
    }
  });
});

// `fallback` is true here: the brand is valid, but it is the platform brand standing in for the
// tenant's, which is what the flag reports (the loader's `ResolvedBrand.fallback` is set too).
describe("the loader's own fallback is a valid brand, on the tenant's origin", () => {
  const platform = platformBrand();

  it.each(EMAIL_SURFACES)("a tenant with no brand row, %s email", async (surface) => {
    // The real F04 output for a tenant with nothing configured: the kit platform brand stamped with
    // the tenant host. Links in this email must stay on that host, or email.ts refuses them.
    const resolved = await loadTenantBrand({ host: TENANT_HOST });
    expect(resolved.fallback?.reason).toBe("no_brand_row");

    const fields = emailBrandFields(resolved.brand, surface, TENANT_HOST);
    expect(fields.fallback).toBe(true);
    expect(fields.mode).toBe("terraoi");
    expect(fields.origin).toBe(`https://${TENANT_HOST}`);
    // A link built by the port's own tenant-host builder sits on this origin, so email.ts accepts it.
    const link = tenantEmailLink(new URL(fields.origin).hostname, "/auth/confirm");
    expect(link?.startsWith(`${fields.origin}/`)).toBe(true);
    expect(fields.displayName).toBe(platform.displayName);
    expect(fields.senderDisplayName).toBe(platform.emailSenderName);
    expect(fields.logoUrl).toBe(platformLogoOn(TENANT_HOST));
    expect(fields.attributionText).toBe("");
    // The rendered email carries that absolute URL, on the one origin its links may use.
    expect(renderEmail(surface, fields, inputFor(surface)).html).toContain(`<img src="${platformLogoOn(TENANT_HOST)}"`);
  });

  it("a tenant whose stored brand is invalid gets the same platform brand on its own origin", async () => {
    const resolved = await loadTenantBrand({ host: TENANT_HOST, readSource: () => ({ mode: "customer" }) });
    expect(resolved.fallback?.reason).toBe("invalid_brand");
    const fields = emailBrandFields(resolved.brand, "invite", TENANT_HOST);
    expect(fields.fallback).toBe(true);
    expect(fields.origin).toBe(`https://${TENANT_HOST}`);
  });

  it("terraoi mode on a tenant host is the platform brand on the tenant origin", () => {
    const fields = emailBrandFields({ ...platform, host: TENANT_HOST }, "magicLink", TENANT_HOST);
    expect(fields.fallback).toBe(true);
    expect(fields.mode).toBe("terraoi");
    expect(fields.origin).toBe(`https://${TENANT_HOST}`);
  });
});

describe("fail closed: an invalid brand yields the platform brand, whole, on the caller's origin", () => {
  const good = tenantBrand("customer");
  const platform = platformBrand();

  const BAD: readonly (readonly [string, unknown])[] = [
    ["null", null],
    ["undefined", undefined],
    ["a string", "company1"],
    ["an empty object", {}],
    ["a missing display name", { ...good, displayName: undefined }],
    ["an invalid colour", { ...good, primary: "red" }],
    ["an unknown extra key", { ...good, replyTo: "x@evil.example" }],
    ["customer mode on the platform host", { ...good, host: "terraoi.app" }],
    ["a workers.dev alias host", { ...good, host: "company1.example.workers.dev" }],
    ["another tenant's host", { ...good, host: "company2.terraoi.app" }],
    // The exact value the pre-fix builder fell back to for every tenant email (Round 2 B1).
    ["the platform brand on the platform host", platform],
    ["a mode that is not a mode", { ...good, mode: "enterprise" }],
    ["powered mode with attribution off", { ...good, mode: "powered", showPoweredBy: false }],
    ["customer mode with attribution on", { ...good, showPoweredBy: true }],
    ["terraoi mode carrying tenant text", { ...platform, host: TENANT_HOST, displayName: "Company1" }],
    ["terraoi mode carrying tenant colours", { ...platform, host: TENANT_HOST, primary: "#183B66" }],
    ["a sender name the transport refuses", { ...good, emailSenderName: "Company1 <x@evil.example>" }],
    ["a sender name with header punctuation", { ...good, emailSenderName: "Company1: Support" }],
    // Text the port would refuse once rendered: `displayName` is in the subject and the body,
    // `supportLabel` and the sender name are in the body, and the body's links must be the tenant's.
    ["a support label with a link off the tenant host", { ...good, supportLabel: "Need help? https://support.acme.example" }],
    ["a support label with a protocol-relative link", { ...good, supportLabel: "Need help? //support.acme.example" }],
    ["a support label with a control character", { ...good, supportLabel: "Contact\u0007your administrator" }],
    ["a display name with a tab", { ...good, displayName: "Acme\tOperations" }],
    ["a display name with a line break", { ...good, displayName: "Acme\nOperations" }],
    ["a display name with a link off the tenant host", { ...good, displayName: "Acme http://acme.example" }],
    ["a sender name with a protocol-relative link", { ...good, emailSenderName: "Acme //acme.example" }],
  ];

  it.each(BAD)("%s", (_name, candidate) => {
    for (const surface of EMAIL_SURFACES) {
      const fields = emailBrandFields(candidate, surface, TENANT_HOST);
      expect(fields.fallback).toBe(true);
      expect(fields.mode).toBe("terraoi");
      expect(fields.displayName).toBe(platform.displayName);
      expect(fields.senderDisplayName).toBe(platform.emailSenderName);
      // The fallback stays on the host the email is sent for: never a global site URL (#64).
      expect(fields.origin).toBe(`https://${TENANT_HOST}`);
      expect(fields.logoUrl).toBe(platformLogoOn(TENANT_HOST));
      expect(fields.attributionText).toBe("");
      expect(fields.attributionHtml).toBe("");
      // Nothing of the tenant's configuration rides along; the origin is a routing fact, not scanned,
      // and neither is that same origin at the front of the logo URL.
      const logoPath = fields.logoUrl?.replace(`https://${TENANT_HOST}/`, "/");
      const serialized = JSON.stringify({ ...fields, origin: undefined, logoUrl: logoPath });
      expect(serialized).not.toMatch(/company1/i);
      expect(serialized).not.toContain("#183B66");
    }
  });

  it("a link on the tenant's own host in the support label is still the tenant's brand", () => {
    const fields = emailBrandFields({ ...good, supportLabel: `Help: https://${TENANT_HOST}/help` }, "invite", TENANT_HOST);
    expect(fields.fallback).toBe(false);
    expect(fields.supportLabel).toBe(`Help: https://${TENANT_HOST}/help`);
  });

  it("a tenant brand handed to a platform-host email falls back on the platform origin", () => {
    const fields = emailBrandFields(good, "reset", PLATFORM_BRAND_HOST);
    expect(fields.fallback).toBe(true);
    expect(fields.origin).toBe(`https://${PLATFORM_BRAND_HOST}`);
    expect(JSON.stringify(fields)).not.toMatch(/company1/i);
  });

  // The brand is stamped with exactly the host the email is for, so only the host class can refuse it:
  // a tenant mode belongs on a tenant host, never on TerraOI's own or the admin surface.
  it.each([
    ["customer", "the platform host", PLATFORM_BRAND_HOST],
    ["powered", "the staging host", "staging.terraoi.app"],
    ["customer", "the admin host", "admin.terraoi.app"],
  ] as const)("%s mode stamped with %s, for an email on that host, falls back", (mode, _name, host) => {
    const candidate = { ...tenantBrand(mode), host };
    for (const surface of EMAIL_SURFACES) {
      const fields = emailBrandFields(candidate, surface, host);
      expect(fields.fallback).toBe(true);
      expect(fields.mode).toBe("terraoi");
      expect(fields.displayName).toBe(platform.displayName);
      expect(fields.senderDisplayName).toBe(platform.emailSenderName);
      expect(fields.origin).toBe(`https://${host}`);
      expect(fields.logoUrl).toBe(platformLogoOn(host));
      expect(fields.attributionText).toBe("");
      expect(JSON.stringify(fields)).not.toMatch(/company1/i);
      expect(JSON.stringify(fields)).not.toContain("#183B66");
    }
  });

  it("platform mode never carries tenant fields, even when handed a logo path", () => {
    const fields = emailBrandFields({ ...platform, logoPath: "1/logo.svg" }, "invite", PLATFORM_BRAND_HOST);
    // A platform brand with a logo is still the platform's own: the URL is on the platform origin.
    expect(fields.origin).toBe("https://terraoi.app");
    expect(fields.logoUrl === null || fields.logoUrl.startsWith("https://terraoi.app/")).toBe(true);
    expect(JSON.stringify(fields)).not.toMatch(/company1/i);
  });

  it.each([
    ["an empty host", ""],
    ["a workers.dev alias", "company1.example.workers.dev"],
    ["an IP literal", "127.0.0.1"],
    ["a host with a path", "company1.terraoi.app/evil"],
  ])("refuses to build an email for %s rather than invent an origin", (_name, host) => {
    expect(() => emailBrandFields(good, "invite", host)).toThrow(/host/);
  });
});

const FROM = "no-reply@mail.terraoi.app";
const SENDING_DOMAIN = "mail.terraoi.app";
const REPLY_TO = "workspace-help@company1.example";
const RECIPIENT = "member@company1.example";
const NOTIFICATIONS = ["invite", "reset", "knowledge"] as const satisfies readonly EmailSurface[];

function stored(address: string | null, host = TENANT_HOST): StoredReplyTo {
  return { host, address };
}

/** Builds, composes and sends one email the way a caller would; returns what the transport received. */
async function deliver(surface: EmailSurface, candidate: unknown, replyTo?: unknown) {
  const fake = fakeEmailTransportWith({
    fromAddress: FROM,
    sendingDomain: SENDING_DOMAIN,
    tenantHost: TENANT_HOST,
    credential: "synthetic-provider-token",
  });
  // `unknown` on purpose: a stored value of the wrong shape must be refused, not trusted by type.
  const fields = emailBrandFields(candidate, surface, TENANT_HOST, replyTo as StoredReplyTo);
  const message = composeEmail(surface, fields, RECIPIENT, inputFor(surface));
  const result = await sendEmail(message, fake);
  expect(result.status).toBe("sent");
  expect(fake.sent).toHaveLength(1);
  return { fields, message, request: fake.sent[0]! };
}

describe("what the transport receives: tenant name, verified sender, reply-to and tenant link", () => {
  let errorSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    errorSpy.mockRestore();
  });

  const TENANT_TABLE = (["powered", "customer"] as const).flatMap((mode) => NOTIFICATIONS.map((surface) => [mode, surface] as const));

  it.each(TENANT_TABLE)("%s mode, %s email", async (mode, surface) => {
    const { fields, request } = await deliver(surface, tenantBrand(mode), stored(REPLY_TO));
    expect(fields.fallback).toBe(false);
    expect(request.to).toBe(RECIPIENT);
    // The tenant's name in front of the one configured address, on the sending domain.
    expect(request.from).toBe(`"Company1 Workspace" <${FROM}>`);
    expect(request.from.endsWith(`@${SENDING_DOMAIN}>`)).toBe(true);
    for (const part of [request.subject, request.text, request.html]) expect(part).toContain("Company1");
    expect(request.replyTo).toBe(REPLY_TO);
    // Every URL in the email, not only the action link, is on the tenant's own host.
    const urls = `${request.text}\n${request.html}`.match(/https?:\/\/[^\s"<]+/g) ?? [];
    expect(urls.map((url) => url.split("#")[0])).toContain(`https://${TENANT_HOST}${EMAIL_LINK_PATHS[surface]}`);
    for (const url of urls) expect(new URL(url).host).toBe(TENANT_HOST);
  });

  it.each(NOTIFICATIONS)("%s: no stored reply-to means no replyTo key at all", async (surface) => {
    for (const none of [undefined, null, stored(null)]) {
      const { fields, message, request } = await deliver(surface, tenantBrand("customer"), none);
      expect(fields.fallback).toBe(false);
      expect(fields.replyTo).toBeNull();
      expect(message).not.toHaveProperty("replyTo");
      expect(request).not.toHaveProperty("replyTo");
    }
  });

  it.each(NOTIFICATIONS)("%s: a platform brand carries no tenant reply-to", async (surface) => {
    const absent = (await loadTenantBrand({ host: TENANT_HOST })).brand;
    for (const candidate of [absent, null, { ...tenantBrand("customer"), primary: "red" }]) {
      const { fields, message, request } = await deliver(surface, candidate, stored(REPLY_TO));
      expect(fields.fallback).toBe(true);
      expect(message).not.toHaveProperty("replyTo");
      expect(JSON.stringify(request)).not.toContain(REPLY_TO);
    }
    const own = emailBrandFields(platformBrand(), surface, PLATFORM_BRAND_HOST, stored(REPLY_TO, PLATFORM_BRAND_HOST));
    expect(own.fallback).toBe(false);
    expect(own.replyTo).toBeNull();
  });

  // Refused like every other bad brand value: the whole platform brand, never the tenant brand with
  // one field dropped. The email still goes out, and nothing of the refused value is in it.
  const REFUSED: readonly (readonly [string, unknown])[] = [
    ["another tenant's reply-to", stored("evil@company2.example", "company2.terraoi.app")],
    ["another tenant's empty reply-to", stored(null, "company2.terraoi.app")],
    ["no host stamp", { address: "evil@company1.example" }],
    ["a bare address", "evil@company1.example"],
    ["an unknown extra key", { ...stored(REPLY_TO), bcc: "evil@company1.example" }],
    ["an empty string", stored("")],
    ["not an address", stored("evil")],
    ["CRLF and a Bcc header", stored("ops@company1.example\r\nBcc: evil@other.example")],
    ["a leading CRLF", stored("\r\nevil@other.example")],
    ["a trailing CRLF", stored("evil@company1.example\r\n")],
    ["a trailing LF", stored("evil@company1.example\n")],
    ["a NUL in the local part", stored("evil\u0000x@company1.example")],
    ["a display name with an address", stored("Ops<evil@other.example>")],
    ["two addresses", stored("evil@company1.example,other@other.example")],
    ["an over-long address", stored(`evil${"x".repeat(250)}@company1.example`)],
  ];

  it.each(REFUSED)("%s is refused whole and never reaches the transport", async (_name, replyTo) => {
    for (const surface of NOTIFICATIONS) {
      const { fields, message, request } = await deliver(surface, tenantBrand("customer"), replyTo);
      expect(fields.fallback).toBe(true);
      expect(fields.displayName).toBe(platformBrand().displayName);
      expect(fields.replyTo).toBeNull();
      expect(message).not.toHaveProperty("replyTo");
      expect(request).not.toHaveProperty("replyTo");
      expect(JSON.stringify(request)).not.toMatch(/evil|bcc/i);
    }
  });

  // #771 N1: the brand contract and the transport must agree on which stored addresses can be sent.
  const storedShape = TenantBrand.shape.emailReplyTo;

  it.each([
    ["an apostrophe in the local part", "o'brien@co.example", "o'brien@co.example"],
    ["only apostrophes before the @", "''@co.example", "''@co.example"],
    ["mixed case", "D'Arcy.Ops@Co.Example", "d'arcy.ops@co.example"],
  ])("a stored address the contract accepts is sent: %s", async (_name, address, onTheWire) => {
    expect(storedShape.safeParse(address).success).toBe(true);
    for (const surface of NOTIFICATIONS) {
      const { fields, request } = await deliver(surface, tenantBrand("customer"), stored(address));
      expect(fields.fallback).toBe(false);
      expect(fields.displayName).toBe("Company1");
      expect(fields.replyTo).toBe(address);
      expect(request.replyTo).toBe(onTheWire);
    }
  });

  // What is left of the disagreement, on purpose: the contract (and the column CHECK) accept these, and
  // the transport refuses them because each can re-open a header field or names a domain that does not
  // normalize the same way everywhere. Closing this gap means narrowing the contract, which needs an ADR.
  it.each([
    ["a comma", "evil,x@company1.example"],
    ["a semicolon", "evil;x@company1.example"],
    ["a quoted local part", "\"evil\"@company1.example"],
    ["a colon", "evil:x@company1.example"],
    ["a backslash", "evil\\x@company1.example"],
    ["angle brackets", "evil<x>@company1.example"],
    ["an apostrophe in the domain", "evil@comp'any1.example"],
    ["a non-ASCII domain", "evil@compañy1.example"],
    ["an underscore in the domain", "evil@company_1.example"],
  ])("a stored address the contract accepts but a header cannot carry is still refused whole: %s", async (_name, address) => {
    expect(storedShape.safeParse(address).success).toBe(true);
    const { fields, request } = await deliver("invite", tenantBrand("customer"), stored(address));
    expect(fields.fallback).toBe(true);
    expect(fields.replyTo).toBeNull();
    expect(JSON.stringify(request)).not.toMatch(/evil/);
  });

  // The other direction: the port alone would take these, but a stored value must also be a contract value.
  it.each([
    ["a one-letter last label", "evil@company1.x"],
    ["padding the port would trim", " evil@company1.example "],
  ])("an address only the transport accepts is not a stored reply-to: %s", async (_name, address) => {
    expect(replyToIsSendable(address)).toBe(true);
    expect(storedShape.safeParse(address).success).toBe(false);
    const { fields, request } = await deliver("invite", tenantBrand("customer"), stored(address));
    expect(fields.fallback).toBe(true);
    expect(JSON.stringify(request)).not.toMatch(/evil/);
  });

  it("a support address is never used as a reply-to, and a caller cannot add one while composing", async () => {
    const brand = { ...tenantBrand("customer"), supportLabel: "support@company1.example", supportUrl: "https://company1.example/support" };
    const { fields, request } = await deliver("invite", brand);
    expect(fields.fallback).toBe(false);
    expect(request.text).toContain("support@company1.example");
    expect(request).not.toHaveProperty("replyTo");

    const extra: object = { ...inputFor("invite"), replyTo: "support@company1.example" };
    expect(composeEmail("invite", fields, RECIPIENT, extra)).not.toHaveProperty("replyTo");
  });

  it("an unresolved placeholder in the reply-to is refused at render", () => {
    const fields = emailBrandFields(tenantBrand("customer"), "invite", TENANT_HOST, stored("{{support}}@company1.example"));
    expect(() => composeEmail("invite", fields, RECIPIENT, inputFor("invite"))).toThrow("email template refused (placeholder)");
  });

  it.each([
    ["CRLF", "ops@company1.example\r\nBcc: evil@other.example"],
    ["a NUL", "ops\u0000x@company1.example"],
  ])("the port refuses %s in hand-built fields too, before the transport", async (_name, replyTo) => {
    const fake = fakeEmailTransportWith({ fromAddress: FROM, sendingDomain: SENDING_DOMAIN, tenantHost: TENANT_HOST, credential: "synthetic-provider-token" });
    const fields = { ...emailBrandFields(tenantBrand("customer"), "invite", TENANT_HOST), replyTo };
    expect(await sendEmail(composeEmail("invite", fields, RECIPIENT, inputFor("invite")), fake)).toEqual({ status: "rejected", reason: "recipient" });
    expect(fake.sent).toHaveLength(0);
  });
});
