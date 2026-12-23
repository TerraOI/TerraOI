import { z } from "zod";

import { TenantBrand } from "@/contracts/tenant-brand";
import type { TenantContext } from "@/contracts/tenant-context";
import { withTenantRpc, type TenantRpcConfig, type TenantRpcFailure } from "@/platform/tenancy/tenant-rpc";

/**
 * T-204 email slice, #771 N2: the server-side reader of a tenant's stored reply-to.
 *
 * `emailBrandFields` (`src/platform/notifications/email-branding.ts`) takes the reply-to as a separate
 * server-side value stamped with the host it was read for, because `LoadedBrand` deliberately has none
 * (ADR-0004 §4). This is the reader that produces that value, so no caller has to build it by hand:
 *
 * - **The organisation comes from `TenantContext` and nowhere else.** There is no argument for it;
 *   `withTenantRpc` puts the context's organisation into `p_organisation_id`, and the merged
 *   membership check inside `get_tenant_brand_v1` decides (AGENTS.md §4.1, FAQ-0011).
 * - **The host stamp is the context's host**, the same F01-resolved host the email is sent for. It is
 *   not sent to the database and selects nothing.
 * - **Only the address leaves the row.** `legal_name`, `config_version` and every other column are
 *   dropped here. The address itself is server-side only and must never reach a browser.
 * - **A failed read is never "none stored".** No row (`[]`), a `null` column and the column's `''` mean
 *   no reply-to. A refusal, an outage, a successful response with an empty or `null` body, a row for
 *   another organisation or a value the brand contract refuses is a named failure, so a caller cannot
 *   send a tenant email that quietly lost its reply-to.
 *
 * Limits. It needs the signed-in user's access token, so it serves emails sent on behalf of a signed-in
 * member (invite, knowledge). It cannot serve reset or magic-link emails, which have no session. It
 * has no production caller: which packet sends the invitation email is #558.
 */

/** The merged member read of the caller's own tenant brand row (`20261116210000_brand_config.sql`). */
export const TENANT_BRAND_READ_RPC = "get_tenant_brand_v1";

/** The same shape as `StoredReplyTo` in `email-branding.ts`, which is what consumes it. */
export interface TenantStoredReplyTo {
  host: string;
  address: string | null;
}

export type StoredReplyToFailure = TenantRpcFailure["kind"] | "invalid_row";

export type StoredReplyToOutcome = { ok: true; replyTo: TenantStoredReplyTo } | { ok: false; reason: StoredReplyToFailure };

/** The RPC returns a table: `[]` or one row, never an empty body. Only these two columns are read; the rest is dropped. */
const BrandRows = z
  .array(z.looseObject({ organisation_id: z.string(), email_reply_to: z.string().nullable() }))
  .max(1);

/**
 * @param ctx The request's tenant context: the only source of the organisation and of the host stamp.
 * @param token The signed-in user's access token, passed per call (ADR-0003 §7).
 */
export async function readStoredReplyTo(
  ctx: TenantContext,
  token: string | null | undefined,
  config: TenantRpcConfig,
): Promise<StoredReplyToOutcome> {
  const host = ctx?.host;
  // A context with no host cannot stamp the value, so nothing is dialled.
  if (typeof host !== "string" || host.length === 0) return { ok: false, reason: "not_configured" };

  const outcome = await withTenantRpc(ctx, TENANT_BRAND_READ_RPC, {}, token, config);
  if (!outcome.ok) return { ok: false, reason: outcome.kind };

  const rows = BrandRows.safeParse(outcome.data);
  if (!rows.success) return { ok: false, reason: "invalid_row" };
  const row = rows.data[0];
  if (row === undefined) return { ok: true, replyTo: { host, address: null } };
  // The database scopes the row; this is the second lock, so a wrong row is refused rather than used.
  if (row.organisation_id.toLowerCase() !== ctx.organisationId.toLowerCase()) return { ok: false, reason: "invalid_row" };

  // The column's '' is "none approved" (ADR-0001's single mapping, `TenantBrand.emailReplyTo`).
  if (row.email_reply_to === null || row.email_reply_to === "") return { ok: true, replyTo: { host, address: null } };
  const address = TenantBrand.shape.emailReplyTo.safeParse(row.email_reply_to);
  if (!address.success) return { ok: false, reason: "invalid_row" };
  return { ok: true, replyTo: { host, address: address.data } };
}
