import { hasUnresolvedPlaceholder, parseHexColor } from "@/platform/branding/brand-rules";

import { tenantEmailLink, type EmailMessage } from "./email";
import type { EmailBrandFields, EmailSurface } from "./email-branding";

/**
 * T-204 email templates: the subject, plain-text and HTML bodies of the invite, reset, magic-link and
 * knowledge emails, rendered from the brand fields `emailBrandFields` built (plan §5.1, §16
 * white-label email; WHITE-LABEL.md email rules). Which brand and which attribution a mode gets is
 * decided there, by `brand-modes.ts`; this file only renders what the fields say.
 *
 * Pure: no I/O, no request state, no caller. Sending is `sendEmail` in `email.ts` (T-105); invites are
 * sent by `tenancy/invitation-email.ts` (T-202, #558), and reset and magic-link mail is still sent by GoTrue.
 *
 * Rules (each one has a test in `email-templates.test.ts`):
 *   * **Tenant text is escaped in HTML** (#319 review N1). Display name, sender name and support label
 *     are plain text; the contract allows `<`, `>` and `"` in them.
 *   * **Links are the brand origin plus a fixed path per surface** (#64, plan §4.1 step 6), built by the
 *     port's own `tenantEmailLink`, so an origin that is not a tenant host renders nothing. A caller may
 *     add only the query parameters its surface names, percent-encoded.
 *   * **Refuse rather than repair.** An unresolved `{{placeholder}}`, a colour that is not `#RRGGBB`, a
 *     logo off the origin or fields built for another surface throw `EmailTemplateError` with a closed
 *     code and no tenant text.
 *   * **A fallback is a flag.** `fallback` mirrors `fields.fallback` so the caller can raise the
 *     packet's admin-visible note (#319 review N3); it carries nothing of the tenant.
 *   * **The knowledge notification discloses no source** (plan §7.2 step 9): it has no input for one.
 */

/** The only path each surface's action link may take. `/auth/callback` is the sign-in completion route. */
export const EMAIL_LINK_PATHS = {
  invite: "/invitation",
  reset: "/auth/callback",
  magicLink: "/auth/callback",
  knowledge: "/chat",
} as const satisfies Record<EmailSurface, string>;

/** Query parameter names a caller may add, per surface: the two `/auth/callback` reads. */
const LINK_PARAM_NAMES: Readonly<Record<EmailSurface, readonly string[]>> = {
  invite: [],
  reset: ["state", "code"],
  magicLink: ["state", "code"],
  knowledge: [],
};

/** An invitation token as `identity/invitation-token.ts` makes it. */
const INVITATION_TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export interface EmailTemplateInput {
  /**
   * The invitation's one-time token (#558): required for `invite`, refused for any other surface. It goes
   * after the `#`, which browsers never send, so it cannot land in a request log.
   */
  invitationToken?: string;
  /** Query parameters for the surface's fixed link path; names from `LINK_PARAM_NAMES` only. */
  linkParams?: Readonly<Record<string, string>>;
}

export interface RenderedEmail {
  subject: string;
  text: string;
  html: string;
  /** True when the platform brand stood in for the tenant's: the caller's cue for the admin note. */
  fallback: boolean;
}

export const EMAIL_TEMPLATE_REFUSALS = ["surface", "origin", "link", "placeholder", "colour", "logo"] as const;
export type EmailTemplateRefusal = (typeof EMAIL_TEMPLATE_REFUSALS)[number];

/** A closed code and a fixed message: never the refused value, which may be tenant configuration. */
export class EmailTemplateError extends Error {
  readonly code: EmailTemplateRefusal;

  constructor(code: EmailTemplateRefusal) {
    super(`email template refused (${code})`);
    this.name = "EmailTemplateError";
    this.code = code;
  }
}

function escapeHtml(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

interface Copy {
  subject: string;
  intro: string;
  action: string;
  outro: string;
}

/** The wording per surface. `name` is the tenant display name, as plain text. */
function copyFor(surface: EmailSurface, name: string): Copy {
  switch (surface) {
    case "invite":
      return {
        subject: `You're invited to ${name}`,
        intro: `You have been invited to the ${name} workspace. Open this link and sign in with this email address to accept the invitation. The link works for 7 days.`,
        action: "Accept invitation",
        outro: "If you were not expecting this invitation, you can ignore this email.",
      };
    case "reset":
      return {
        subject: `Reset your ${name} password`,
        intro: `Someone asked to reset the password for your ${name} account. Use this link to choose a new one.`,
        action: "Reset password",
        outro: "If you did not ask for this, you can ignore this email. Your password stays the same.",
      };
    case "magicLink":
      return {
        subject: `Your sign-in link for ${name}`,
        intro: `Use this link to sign in to ${name}. It works once and expires soon.`,
        action: "Sign in",
        outro: "If you did not ask for this, you can ignore this email.",
      };
    case "knowledge":
      return {
        subject: `New knowledge in ${name}`,
        intro: `There is new or updated knowledge in your ${name} workspace. Sign in to see what changed.`,
        action: "Open workspace",
        outro: "You get this email because you follow updates in this workspace.",
      };
  }
}

/** `https://<host>` and nothing else; the host must be one `tenantEmailLink` accepts. */
function originHost(origin: string): string {
  const match = /^https:\/\/([a-z0-9.-]+)$/.exec(origin);
  if (match === null) throw new EmailTemplateError("origin");
  return match[1] as string;
}

function actionLink(surface: EmailSurface, host: string, input: EmailTemplateInput): string {
  const allowed = LINK_PARAM_NAMES[surface];
  const query: string[] = [];
  for (const [name, value] of Object.entries(input.linkParams ?? {})) {
    if (!allowed.includes(name) || typeof value !== "string") throw new EmailTemplateError("link");
    query.push(`${name}=${encodeURIComponent(value)}`);
  }
  const token = input.invitationToken;
  if (surface === "invite" ? token === undefined || !INVITATION_TOKEN_SHAPE.test(token) : token !== undefined) {
    throw new EmailTemplateError("link");
  }
  const fragment = token === undefined ? "" : `#${token}`;
  const path = `${EMAIL_LINK_PATHS[surface]}${query.length === 0 ? "" : `?${query.join("&")}`}${fragment}`;
  const link = tenantEmailLink(host, path);
  if (link === null) throw new EmailTemplateError("origin");
  return link;
}

function colour(value: string): string {
  const parsed = parseHexColor(value);
  if (parsed === null) throw new EmailTemplateError("colour");
  return parsed;
}

export function renderEmail(surface: EmailSurface, fields: EmailBrandFields, input: EmailTemplateInput = {}): RenderedEmail {
  if (fields.surface !== surface) throw new EmailTemplateError("surface");
  for (const text of [fields.displayName, fields.senderDisplayName, fields.supportLabel, fields.attributionText, fields.replyTo ?? ""]) {
    // No reply-to and an empty attribution are normal values, not placeholders.
    if (text !== "" && hasUnresolvedPlaceholder(text)) throw new EmailTemplateError("placeholder");
  }

  const host = originHost(fields.origin);
  const link = actionLink(surface, host, input);
  const primary = colour(fields.primary);
  const onPrimary = colour(fields.onPrimary);
  const accent = colour(fields.accent);
  if (fields.logoUrl !== null && !fields.logoUrl.startsWith(`${fields.origin}/`)) throw new EmailTemplateError("logo");

  const copy = copyFor(surface, fields.displayName);
  const footer = [fields.supportLabel, fields.attributionText].filter((line) => line.length > 0);

  const text = [fields.displayName, "", copy.intro, "", link, "", copy.outro, "", ...footer, ""].join("\n");

  const name = escapeHtml(fields.displayName);
  const href = escapeHtml(link);
  const logo =
    fields.logoUrl === null
      ? ""
      : `<img src="${escapeHtml(fields.logoUrl)}" alt="${name}" height="40" style="display:block;margin:0 0 16px;">`;
  const html = [
    "<!DOCTYPE html>",
    // Without the viewport a phone lays the page out about 980 px wide.
    '<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head>',
    '<body style="margin:0;padding:24px;font-family:Arial,Helvetica,sans-serif;color:#1F2937;background:#FFFFFF;">',
    '<div style="max-width:560px;margin:0 auto;">',
    logo,
    `<p style="margin:0 0 16px;font-size:18px;font-weight:bold;">${name}</p>`,
    `<p style="margin:0 0 16px;">${escapeHtml(copy.intro)}</p>`,
    `<p style="margin:0 0 16px;"><a href="${href}" style="display:inline-block;padding:12px 20px;background:${primary};color:${onPrimary};text-decoration:none;border-radius:4px;">${escapeHtml(copy.action)}</a></p>`,
    `<p style="margin:0 0 16px;font-size:13px;overflow-wrap:anywhere;word-break:break-word;">If the button does not work, copy this address into your browser: ${href}</p>`,
    `<p style="margin:0 0 16px;font-size:13px;">${escapeHtml(copy.outro)}</p>`,
    // The accent is held to 3:1, enough for a rule but not for text (#116), so it draws the line only.
    `<p style="margin:24px 0 0;padding:12px 0 0;border-top:2px solid ${accent};font-size:12px;">From ${escapeHtml(fields.senderDisplayName)}. ${escapeHtml(fields.supportLabel)}</p>`,
    // The attribution is rendered from its text, escaped like the rest: `attributionHtml` is not
    // interpolated, so no field of this object is ever trusted as markup.
    fields.attributionText === "" ? "" : `<p style="margin:8px 0 0;font-size:12px;">${escapeHtml(fields.attributionText)}</p>`,
    "</div></body></html>",
  ]
    .filter((line) => line.length > 0)
    .join("\n");

  return { subject: copy.subject, text, html, fallback: fields.fallback };
}

/**
 * The `EmailMessage` that `sendEmail` takes for one surface. The reply-to comes only from the fields, and
 * the key is absent, not empty, when there is none.
 */
export function composeEmail(surface: EmailSurface, fields: EmailBrandFields, to: string, input: EmailTemplateInput = {}): EmailMessage {
  const { subject, text, html } = renderEmail(surface, fields, input);
  return {
    to,
    subject,
    text,
    html,
    senderDisplayName: fields.senderDisplayName,
    ...(fields.replyTo === null ? {} : { replyTo: fields.replyTo }),
  };
}
