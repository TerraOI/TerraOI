import { cache } from "react";

import type { BrandFallbackReason } from "./tenant-brand";

/** The reasons that mean a tenant's brand degraded. `unknown_host` names no tenant, so it is not one. */
export type DegradedBrandReason = Exclude<BrandFallbackReason, "unknown_host">;

/**
 * The `brand.fallback` server event (ADR-0004 §7, #62): event, host and reason, never row contents or
 * error text. The caller passes only a host `parseHost` accepted. `no_brand_row` is a warning, because
 * it is normal until a tenant sets its branding up; the other reasons are faults.
 *
 * `cache` makes it one line per host and reason within a server-component request, where metadata,
 * layout and page each load the brand. Route handlers have no such scope and log once per load.
 */
export const logBrandFallback = cache((host: string, reason: DegradedBrandReason): void => {
  try {
    const write = reason === "no_brand_row" ? console.warn : console.error;
    write("brand.fallback", { event: "brand.fallback", host, reason });
  } catch {
    // A failing log sink must not take down the page that is rendering the fallback.
  }
});
