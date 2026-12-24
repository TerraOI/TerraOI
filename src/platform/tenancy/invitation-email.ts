import type { TenantContext } from "@/contracts/tenant-context";
import { brandSourceReader, type BrandSourceEnv } from "@/platform/branding/brand-source";
import { loadTenantBrand } from "@/platform/branding/load-tenant-brand";
import { readStoredReplyTo } from "@/platform/branding/stored-reply-to";
import { sendEmail } from "@/platform/notifications/email";
import { emailBrandFields } from "@/platform/notifications/email-branding";
import { composeEmail } from "@/platform/notifications/email-templates";
import { createPostmarkTransport } from "@/platform/notifications/postmark-adapter";

import type { FetchImpl, TenantRpcConfig } from "./tenant-rpc";

/**
 * Sends the invitation email (#558): the tenant's brand and reply-to, the invite template and the email
 * port, for the host the admin is on.
 *
 * True only when the provider accepted the message. Every other ending is the same `false`, so the page
 * cannot say more than "not sent" and an address is never described. The email port logs its own closed
 * reason codes; nothing here logs the address or the token.
 */

/** `EMAIL_FROM_ADDRESS` must be on `EMAIL_SENDING_DOMAIN`, the domain verified with the provider (#64). */
export interface InvitationEmailEnv {
  POSTMARK_SERVER_TOKEN?: string;
  EMAIL_FROM_ADDRESS?: string;
  EMAIL_SENDING_DOMAIN?: string;
}

export interface SendInvitationEmailInput {
  context: TenantContext;
  accessToken: string;
  to: string;
  /** The invitation's one-time token, for the link. */
  token: string;
}

export function invitationEmailSender(
  env: InvitationEmailEnv & Partial<BrandSourceEnv>,
  rpc: TenantRpcConfig,
  fetchImpl?: FetchImpl,
): (input: SendInvitationEmailInput) => Promise<boolean> {
  const fetchOption = fetchImpl === undefined ? {} : { fetchImpl };
  return async ({ context, accessToken, to, token }) => {
    const { host } = context;
    const notSent = (step: string): false => {
      console.error("invitation email not sent", { host, step });
      return false;
    };
    try {
      const [resolved, replyTo] = await Promise.all([
        loadTenantBrand({ host, readSource: brandSourceReader(env, fetchOption) }),
        readStoredReplyTo(context, accessToken, rpc),
      ]);
      // The platform brand stands in for a tenant with no brand. When the read failed we do not know
      // that, and the email would carry our name to a customer's new user.
      if (resolved.fallback?.reason === "source_error") return notSent("brand");
      if (!replyTo.ok) return notSent("reply_to");

      const fields = emailBrandFields(resolved.brand, "invite", host, replyTo.replyTo);
      const result = await sendEmail(
        composeEmail("invite", fields, to, { invitationToken: token }),
        createPostmarkTransport({
          fromAddress: env.EMAIL_FROM_ADDRESS ?? "",
          sendingDomain: env.EMAIL_SENDING_DOMAIN ?? "",
          tenantHost: host,
          credential: () => env.POSTMARK_SERVER_TOKEN,
          ...fetchOption,
        }),
      );
      return result.status === "sent";
    } catch {
      return notSent("compose");
    }
  };
}
