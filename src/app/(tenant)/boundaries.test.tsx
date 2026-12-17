// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ReactNode } from "react";

let pathname = "/chat";
vi.mock("next/navigation", () => ({ usePathname: () => pathname }));
vi.mock("next/font/google", () => ({
  Inter: () => ({ className: "inter-cls", variable: "inter-var" }),
}));

import { company1Customer, company1Powered } from "@/components/auth/fixtures";
import type { SignInBrand } from "@/components/auth/types";
import { TenantFrame } from "@/components/tenant-shell/tenant-frame";
import { checkProductContent, type BrandSurface } from "@/platform/branding/brand-modes";
import { parseTenantBrand, type LoadedBrand } from "@/platform/branding/tenant-brand";
import TenantError from "./error";
import TenantNotFound from "./not-found";

/**
 * T-204 "error boundaries" (plan §5.1 line 271, §16 white-label row "errors"): the tenant error and
 * not-found boundaries render inside the (tenant) layout, so the shell keeps the host's brand, and
 * the boundary itself adds no provider identity, no routing island of its own and no thrown text.
 */

const TENANT_HOST = "company1.terraoi.app";

/** The validated customer-mode brand the shell fixture projects (synthetic Company1). */
function customerBrand(): LoadedBrand {
  const parsed = parseTenantBrand(TENANT_HOST, {
    mode: "customer",
    displayName: "Company1",
    descriptor: "Operational Intelligence",
    tagline: "Your operational workspace.",
    primary: "#183B66",
    onPrimary: "#FFFFFF",
    accent: "#637D99",
    showPoweredBy: false,
    supportLabel: "Contact your workspace administrator",
    reportOwner: "Company1",
    emailSenderName: "Company1 Workspace",
    documentPrefix: "C1OPS",
  });
  if (!parsed.ok) throw new Error(`fixture brand refused: ${parsed.reasons.join(", ")}`);
  return parsed.brand;
}

/** #65 remove-then-scan: strip the marked islands from a clone, then scan what is left. */
function identityOutsideIslands(brand: LoadedBrand, surface: BrandSurface, page: Element) {
  const stripped = page.cloneNode(true) as Element;
  for (const island of [...stripped.querySelectorAll("[data-brand-fact]")]) island.remove();
  return checkProductContent(brand, surface, stripped.innerHTML);
}

function inTenantLayout(brand: SignInBrand, boundary: ReactNode) {
  return render(<TenantFrame brand={brand}>{boundary}</TenantFrame>);
}

/** A thrown server error as Next forwards it: message, digest and a stack naming internals. */
function leakyError(): Error {
  const error = new Error("relation tenant_brands: password=hunter2 at db.internal");
  error.stack = "Error: relation tenant_brands\n    at loadTenantBrand (src/platform/branding/load-tenant-brand.ts:42:7)";
  return Object.assign(error, { digest: "digest-4815162342" });
}

afterEach(() => {
  cleanup();
  pathname = "/chat";
});

const boundaries: [string, () => ReactNode][] = [
  ["error", () => <TenantError error={leakyError()} reset={() => {}} retry={() => {}} />],
  ["not-found", () => <TenantNotFound />],
];

describe("(tenant) error boundary", () => {
  it("shows one fixed sentence and a retry button that calls Next's retry", () => {
    const retry = vi.fn();
    inTenantLayout(company1Customer, <TenantError error={leakyError()} reset={() => {}} retry={retry} />);
    expect(screen.getByRole("heading", { name: "Something went wrong" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["an Error with a digest and stack", leakyError()],
    ["a thrown string", "token=abc123 leaked"],
    ["a thrown object", { message: "token=abc123 leaked", digest: "digest-4815162342" }],
  ])("never puts the thrown value's text, digest or stack in the DOM (%s)", (_label, thrown) => {
    inTenantLayout(company1Customer, <TenantError error={thrown} reset={() => {}} retry={() => {}} />);
    const html = document.body.innerHTML;
    for (const leak of ["hunter2", "tenant_brands", "db.internal", "digest-4815162342", "load-tenant-brand", "abc123"]) {
      expect(html).not.toContain(leak);
    }
  });
});

describe("(tenant) not-found boundary", () => {
  it("says the page was not found and links back to the workspace", () => {
    inTenantLayout(company1Customer, <TenantNotFound />);
    expect(screen.getByRole("heading", { name: "Page not found" })).toBeTruthy();
    expect(screen.getByRole("link", { name: "Back to the workspace" }).getAttribute("href")).toBe("/chat");
  });
});

describe.each(boundaries)("(tenant) %s boundary brand modes", (_name, boundary) => {
  it("renders inside the tenant shell, so the workspace keeps its own brand", () => {
    inTenantLayout(company1Customer, boundary());
    expect(screen.getByRole("banner").textContent).toContain("Company1");
    expect(screen.getByRole("main").textContent).not.toBe("");
  });

  it("customer mode: no provider identity outside the islands, and no routing island of its own", () => {
    const { container } = inTenantLayout(company1Customer, boundary());
    const verdict = identityOutsideIslands(customerBrand(), "shell", container);
    expect(verdict.references).toEqual([]);
    expect(verdict.ok).toBe(true);
    // The shell carries the one routing island (#405); a second one here would fail its scan.
    const main = screen.getByRole("main");
    expect(main.querySelectorAll("[data-brand-fact]")).toHaveLength(0);
    expect(main.textContent).not.toMatch(/terraoi/i);
  });

  it("powered mode keeps the shell's attribution line", () => {
    inTenantLayout(company1Powered, boundary());
    expect(screen.getByText("Powered by TerraOI")).toBeTruthy();
  });
});
