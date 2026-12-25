import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { BrandMode } from "@/contracts/tenant-brand";
import { CONTRAST_MIN_RATIO, contrastRatio } from "@/platform/branding/brand-rules";
import { platformBrandForHost, PLATFORM_BRAND_HOST } from "@/platform/branding/kit-brand";
import { parseTenantBrand, type BrandSource, type LoadedBrand } from "@/platform/branding/tenant-brand";

import { sendEmail } from "./email";
import { EMAIL_SURFACES, POWERED_BY_TEXT, emailBrandFields, type EmailBrandFields, type EmailSurface } from "./email-branding";
import { fakeEmailTransportWith } from "./email-fixtures";
import { EMAIL_LINK_PATHS, EmailTemplateError, renderEmail } from "./email-templates";

/**
 * T-204 email templates: the invite, reset, magic-link and knowledge emails rendered from the validated
 * brand fields (`email-branding.ts`). What the packet's email box needs from a template is checked
 * here against the real port (`sendEmail`) and its fake transport, so "the link is on the tenant
 * host" and "the sender name is the tenant's" are the transport's own verdicts, not a re-statement.
 *
 * The reply-to and the composed `EmailMessage` are covered in `email-branding.test.ts`. Not covered:
 * that the From domain is really verified (T-004's human step, #64) and any caller (invites are T-201;
 * reset and magic-link mail is still sent by GoTrue).
 */

const TENANT_HOST = "company1.terraoi.app";
const FROM = "no-reply@mail.terraoi.app";
const DOMAIN = "mail.terraoi.app";

function source(overrides: Partial<BrandSource> = {}): BrandSource {
  return {
    mode: "customer",
    displayName: "Company1",
    descriptor: "Operational Intelligence",
    tagline: "Company1 operations.",
    logo: { path: "1/company1-logo.svg", bytes: 4096 },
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

function tenantBrand(mode: "powered" | "customer", overrides: Partial<BrandSource> = {}): LoadedBrand {
  const parsed = parseTenantBrand(TENANT_HOST, source({ mode, showPoweredBy: mode === "powered", ...overrides }));
  if (!parsed.ok) throw new Error(`fixture brand refused: ${parsed.reasons.join(", ")}`);
  return parsed.brand;
}

/**
 * Every email is sent for a tenant host (the port refuses any other), so `terraoi` mode on an email is
 * the loader's fallback: the kit platform brand stamped with the tenant host.
 */
function fieldsFor(mode: BrandMode, surface: EmailSurface): EmailBrandFields {
  const brand = mode === "terraoi" ? platformBrandForHost(TENANT_HOST) : tenantBrand(mode);
  return emailBrandFields(brand, surface, TENANT_HOST);
}

function transport() {
  return fakeEmailTransportWith({
    fromAddress: FROM,
    sendingDomain: DOMAIN,
    tenantHost: TENANT_HOST,
    credential: "synthetic-provider-token",
  });
}

/** The tenant host is a routing fact (ADR-0004 category 2): it stays visible and is not scanned. */
function withoutRoutingHost(value: string): string {
  return value.split(TENANT_HOST).join("");
}

const INVITATION_TOKEN = "invitation-token-0123456789-abcdefghijklmno";
/** An invitation has no link without its token; the other surfaces need nothing. */
const inputFor = (surface: EmailSurface) => (surface === "invite" ? { invitationToken: INVITATION_TOKEN } : {});

const MODES: readonly BrandMode[] = ["terraoi", "powered", "customer"];
const TABLE = MODES.flatMap((mode) => EMAIL_SURFACES.map((surface) => [mode, surface] as const));

let errorSpy: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  errorSpy.mockRestore();
});

describe("every mode and surface renders an email the port sends", () => {
  it.each(TABLE)("%s mode, %s email", async (mode, surface) => {
    const fields = fieldsFor(mode, surface);
    const email = renderEmail(
      surface,
      fields,
      surface === "magicLink" || surface === "reset" ? { linkParams: { state: "n0nce", code: "c0de" } } : inputFor(surface),
    );

    const fake = transport();
    const result = await sendEmail(
      {
        to: "member@company1.example",
        subject: email.subject,
        text: email.text,
        html: email.html,
        senderDisplayName: fields.senderDisplayName,
      },
      fake,
    );
    // The port's link_host and sender rules are the verdict: a link off the tenant host, or a sender
    // name the transport refuses, would be `rejected` here and nothing would reach the fake.
    expect(result).toEqual({
      status: "sent",
      providerMessageId: "synthetic-message-id",
    });
    expect(fake.sent).toHaveLength(1);
    expect(fake.sent[0]?.from).toBe(`"${fields.senderDisplayName}" <${FROM}>`);

    // The tenant display name is in every part, and the action link is the surface's fixed path on
    // the tenant's own origin.
    for (const part of [email.subject, email.text, email.html]) expect(part).toContain(fields.displayName);
    const link = `https://${TENANT_HOST}${EMAIL_LINK_PATHS[surface]}`;
    expect(email.text).toContain(link);
    expect(email.html).toContain(`href="${link}`);

    if (mode === "powered") {
      expect(email.text).toContain(POWERED_BY_TEXT);
      expect(email.html).toContain(POWERED_BY_TEXT);
    } else {
      expect(email.text).not.toContain(POWERED_BY_TEXT);
      expect(email.html).not.toContain(POWERED_BY_TEXT);
    }

    expect(email.fallback).toBe(mode === "terraoi");
  });

  it.each(EMAIL_SURFACES)("customer mode: no provider identity in the %s subject, text or HTML", (surface) => {
    const email = renderEmail(surface, fieldsFor("customer", surface), inputFor(surface));
    for (const part of [email.subject, email.text, email.html]) {
      expect(withoutRoutingHost(part), surface).not.toMatch(/terraoi/i);
    }
    // The real host is still shown: customer mode hides attribution, not routing.
    expect(email.text).toContain(TENANT_HOST);
  });

  it("customer mode logo is on the tenant origin and carries the tenant name as alt text", () => {
    const email = renderEmail("invite", fieldsFor("customer", "invite"), inputFor("invite"));
    expect(email.html).toContain(`src="https://${TENANT_HOST}/brand-assets/1/company1-logo.svg"`);
    expect(email.html).toContain('alt="Company1"');
  });

  it("the knowledge notification names no source, title or count (plan §7.2 step 9)", () => {
    const fields = fieldsFor("customer", "knowledge");
    const email = renderEmail("knowledge", fields, {});
    // The input type has no field for a source at all; a caller that forces one in is refused.
    expect(() =>
      renderEmail("knowledge", fields, {
        linkParams: { source: "Confidential QC report.pdf" },
      }),
    ).toThrow(EmailTemplateError);
    expect(email.text).not.toMatch(/\.pdf|report/i);
  });
});

describe("links come only from the brand origin plus a fixed path per surface", () => {
  it("the path table is fixed and every path is absolute on the origin", () => {
    expect(EMAIL_LINK_PATHS).toEqual({
      invite: "/invitation",
      reset: "/auth/callback",
      magicLink: "/auth/callback",
      knowledge: "/chat",
    });
  });

  it("magic-link and reset parameters are percent-encoded and HTML-escaped", () => {
    const fields = fieldsFor("customer", "magicLink");
    const email = renderEmail("magicLink", fields, {
      linkParams: { state: "a b", code: 'x&y"<z>' },
    });
    const link = `https://${TENANT_HOST}/auth/callback?state=a%20b&code=x%26y%22%3Cz%3E`;
    expect(email.text).toContain(link);
    expect(email.html).toContain(`href="${link.replace(/&/g, "&amp;")}"`);
  });

  it("the invitation link carries its token after the #, where no server sees it", () => {
    const email = renderEmail("invite", fieldsFor("customer", "invite"), inputFor("invite"));
    const link = `https://${TENANT_HOST}/invitation#${INVITATION_TOKEN}`;
    expect(email.text).toContain(link);
    expect(email.html).toContain(`href="${link}"`);
  });

  it("refuses an invitation without a whole token, and a token on any other surface", () => {
    const invite = fieldsFor("customer", "invite");
    for (const invitationToken of [undefined, "", "short", `${INVITATION_TOKEN}&`, `${INVITATION_TOKEN.slice(1)}/`]) {
      expect(() => renderEmail("invite", invite, { invitationToken })).toThrow(EmailTemplateError);
    }
    for (const surface of ["reset", "magicLink", "knowledge"] as const) {
      expect(() => renderEmail(surface, fieldsFor("customer", surface), inputFor("invite"))).toThrow(EmailTemplateError);
    }
  });

  it.each([
    ["an unknown parameter name", "magicLink", { redirect: "https://evil.example" }],
    ["a parameter on a surface that takes none", "invite", { state: "n0nce" }],
    ["a parameter on the knowledge surface", "knowledge", { code: "c0de" }],
    ["a non-string value", "reset", { code: 42 as unknown as string }],
  ] as const)("refuses %s", (_name, surface, linkParams) => {
    expect(() => renderEmail(surface, fieldsFor("customer", surface), { linkParams })).toThrow(EmailTemplateError);
  });

  it.each([
    ["the platform host", `https://${PLATFORM_BRAND_HOST}`],
    ["an origin with a path", `https://${TENANT_HOST}/evil`],
    ["an http origin", `http://${TENANT_HOST}`],
    ["a workers.dev alias", "https://company1.example.workers.dev"],
  ])("refuses fields whose origin is %s", (_name, origin) => {
    // No logo, so the origin check alone has to refuse it (the logo check would otherwise mask it).
    const fields = {
      ...fieldsFor("customer", "invite"),
      origin,
      logoUrl: null,
    };
    expect(() => renderEmail("invite", fields, inputFor("invite"))).toThrow(EmailTemplateError);
  });

  // Which tenant host is the right one is not the renderer's to know: `parseHost` classes any
  // well-formed host as a tenant (custom domains). The port holds the F01-resolved host and refuses a
  // link to any other, so an email rendered for another tenant's origin never reaches the transport.
  it("an email rendered for another tenant's origin is refused by the port, before sending", async () => {
    const fields = {
      ...fieldsFor("customer", "invite"),
      origin: "https://company2.terraoi.app",
      logoUrl: null,
    };
    const email = renderEmail("invite", fields, inputFor("invite"));
    expect(email.text).toContain(`https://company2.terraoi.app/invitation#${INVITATION_TOKEN}`);
    const fake = transport();
    const result = await sendEmail(
      {
        to: "member@company1.example",
        subject: email.subject,
        text: email.text,
        html: email.html,
        senderDisplayName: fields.senderDisplayName,
      },
      fake,
    );
    expect(result).toEqual({ status: "rejected", reason: "link_host" });
    expect(fake.sent).toHaveLength(0);
  });

  it.each([
    ["another host", "https://evil.example/logo.png"],
    ["a host that only starts with the origin", `https://${TENANT_HOST}.evil.example/logo.png`],
  ])("refuses a logo on %s", (_name, logoUrl) => {
    const fields = { ...fieldsFor("customer", "invite"), logoUrl };
    expect(() => renderEmail("invite", fields, inputFor("invite"))).toThrow(EmailTemplateError);
  });

  it("escapes the logo URL, so it cannot close its attribute", () => {
    const fields = {
      ...fieldsFor("customer", "invite"),
      logoUrl: `https://${TENANT_HOST}/brand-assets/x" onerror="alert(1)`,
    };
    const html = renderEmail("invite", fields, inputFor("invite")).html;
    expect(html).not.toContain('" onerror="');
    expect(html).toContain("&quot; onerror=&quot;");
  });

  it("refuses fields built for another surface", () => {
    expect(() => renderEmail("reset", fieldsFor("customer", "invite"), inputFor("invite"))).toThrow(EmailTemplateError);
  });

  it("refuses a colour that is not a hex colour, so no style can be smuggled in", () => {
    const fields = {
      ...fieldsFor("customer", "invite"),
      primary: "red;background:url(https://evil.example/x)",
    };
    expect(() => renderEmail("invite", fields, inputFor("invite"))).toThrow(EmailTemplateError);
  });
});

describe("an email is readable at phone width (#454)", () => {
  const cases = MODES.flatMap((mode) => EMAIL_SURFACES.map((surface) => ({ mode, surface })));

  it.each(cases)("$mode $surface: every text colour clears 4.5:1 on its background", ({ mode, surface }) => {
    const { html } = renderEmail(surface, fieldsFor(mode, surface), inputFor(surface));
    const styles = [...html.matchAll(/style="([^"]*)"/g)].map((m) => m[1] as string);
    const pairs = styles.flatMap((style) => {
      const text = /(?:^|;)color:([^;]+);/.exec(style)?.[1];
      return text === undefined ? [] : [{ text, background: /(?:^|;)background:([^;]+);/.exec(style)?.[1] ?? "#FFFFFF" }];
    });
    // The body text and the button at least: a scan that found no colour would prove nothing.
    expect(pairs.length).toBeGreaterThanOrEqual(2);
    for (const { text, background } of pairs) {
      expect(contrastRatio(text, background), `${text} on ${background}`).toBeGreaterThanOrEqual(CONTRAST_MIN_RATIO);
    }
  });

  it.each(cases)("$mode $surface: the printed link may wrap, and the page is laid out at the device's width", ({ mode, surface }) => {
    const { html } = renderEmail(surface, fieldsFor(mode, surface), inputFor(surface));
    const printed = html.split("\n").find((line) => line.includes("copy this address"));
    expect(printed).toContain("overflow-wrap:anywhere;word-break:break-word;");
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
  });
});

describe("tenant text is escaped in HTML, and an unresolved placeholder is refused", () => {
  const HOSTILE = [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    '"><a href="javascript:alert(1)">x</a>',
    "Company1 & Sons 'Ops'",
  ];

  it.each(HOSTILE)("display name and support label %s", (hostile) => {
    // The brand contract allows these characters (#319 review N1), so they arrive through the real
    // validator and builder, not a hand-made object.
    const brand = tenantBrand("customer", {
      displayName: hostile,
      supportLabel: hostile,
    });
    for (const surface of EMAIL_SURFACES) {
      const fields = emailBrandFields(brand, surface, TENANT_HOST);
      expect(fields.fallback).toBe(false);
      const email = renderEmail(surface, fields, inputFor(surface));
      expect(email.html).not.toContain(hostile);
      expect(email.html).not.toMatch(/<script|<img src=x|<a href="javascript/i);
      expect(email.html).toContain(
        hostile.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;"),
      );
      // Plain text is not markup: the name is shown as written.
      expect(email.text).toContain(hostile);
    }
  });

  it("an escaped sender display name in the HTML body", () => {
    const fields = {
      ...fieldsFor("customer", "invite"),
      senderDisplayName: "<b>Company1</b>",
    };
    const email = renderEmail("invite", fields, inputFor("invite"));
    expect(email.html).not.toContain("<b>Company1</b>");
  });

  it.each([
    ["displayName", "{{company}} Workspace"],
    ["supportLabel", "Contact {{ support }}"],
    ["senderDisplayName", "{{company}}"],
  ] as const)("refuses an unresolved placeholder in %s, naming no tenant text", (field, value) => {
    // `LoadedBrandSchema` does not re-run the placeholder rule, so such a brand reaches the builder.
    const fields = { ...fieldsFor("customer", "invite"), [field]: value };
    let thrown: unknown;
    try {
      renderEmail("invite", fields, inputFor("invite"));
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(EmailTemplateError);
    expect((thrown as EmailTemplateError).code).toBe("placeholder");
    expect((thrown as Error).message).not.toContain(value);
    expect((thrown as Error).message).not.toMatch(/company/i);
  });

  it("a placeholder in a real loaded brand, through the builder, is refused at render", () => {
    const brand = { ...tenantBrand("customer"), displayName: "{{company}}" };
    const fields = emailBrandFields(brand, "invite", TENANT_HOST);
    expect(fields.fallback).toBe(false);
    expect(() => renderEmail("invite", fields, inputFor("invite"))).toThrow(EmailTemplateError);
  });
});

describe("a fallback is reported to the caller as a flag, with nothing of the tenant in it", () => {
  it.each(EMAIL_SURFACES)("an invalid brand, %s email", (surface) => {
    const fields = emailBrandFields({ ...tenantBrand("customer"), primary: "red" }, surface, TENANT_HOST);
    const email = renderEmail(surface, fields, inputFor(surface));
    expect(email.fallback).toBe(true);
    // Nothing of the refused tenant brand rides along; only the routing host names the tenant.
    for (const part of [email.subject, email.text, email.html]) expect(withoutRoutingHost(part)).not.toMatch(/company1/i);
    expect(Object.keys(email).sort()).toEqual(["fallback", "html", "subject", "text"]);
  });

  it.each([
    ["a support label with a link off the tenant host", { supportLabel: "Need help? https://support.acme.example" }],
    ["a display name with a tab", { displayName: "Company1\tOperations" }],
  ])("%s falls back to an email the port still sends", async (_name, overrides) => {
    for (const surface of EMAIL_SURFACES) {
      const fields = emailBrandFields({ ...tenantBrand("customer"), ...overrides }, surface, TENANT_HOST);
      const email = renderEmail(surface, fields, inputFor(surface));
      const fake = transport();
      const result = await sendEmail(
        { to: "member@company1.example", subject: email.subject, text: email.text, html: email.html, senderDisplayName: fields.senderDisplayName },
        fake,
      );
      // Tenant text sent as-is would have the port refuse the whole message (`link_host` / `subject`),
      // and this tenant would receive no transactional email at all.
      expect(result).toEqual({ status: "sent", providerMessageId: "synthetic-message-id" });
      expect(email.fallback).toBe(true);
      expect(withoutRoutingHost(`${email.subject}${email.text}${email.html}`)).not.toMatch(/acme|company1/i);
    }
  });

  it("a valid tenant brand is not a fallback", () => {
    expect(renderEmail("invite", fieldsFor("powered", "invite"), inputFor("invite")).fallback).toBe(false);
  });
});
