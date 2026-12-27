// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("next/font/google", () => ({
  Inter: () => ({ className: "inter-cls", variable: "inter-var" }),
}));

import { BRAND_FACT_MARKERS } from "@/contracts/tenant-brand";
import { SAFE_FAILURE_MESSAGE } from "@/platform/tenancy/resolve-tenant-context";

import { CUSTOMER_HOST, customerLoaded } from "@/components/brand/customer-mode-fixtures";
import { scanCustomerModePage } from "@/components/brand/customer-mode-scan";
import { CheckEmailPage } from "./check-email-page";
import { company1Customer, company1Powered, terraoiBrand } from "./fixtures";
import { NO_ACCESS_COPY, NoAccessPage } from "./no-access-page";
import { SignInPage } from "./sign-in-page";
import type { SignInBrand } from "./types";
import { UnknownAddressPage } from "./unknown-address-page";

afterEach(cleanup);

const TENANT_HOST = CUSTOMER_HOST;

function signIn(brand: SignInBrand, host?: string) {
  return (
    <SignInPage
      brand={brand}
      host={host}
      enabledMethods={["microsoft", "magic_link", "password"]}
      status="link_sent"
      magicLinkAction={() => {}}
      passwordAction={() => {}}
      passwordResetAction={() => {}}
      microsoftAction={() => {}}
    />
  );
}

describe("brand modes", () => {
  it("powered mode shows Powered by TerraOI", () => {
    render(signIn(company1Powered));
    expect(screen.getByText("Powered by TerraOI")).toBeTruthy();
  });

  it("terraoi mode shows no attribution line", () => {
    render(signIn(terraoiBrand));
    expect(screen.getByRole("heading", { name: "Sign in to TerraOI" })).toBeTruthy();
    expect(screen.queryByText(/powered by/i)).toBeNull();
  });

  // #65 / ADR-0004 §7 "Test rule": remove the marked islands, assert no /terraoi/i in what is left,
  // and assert the routing island exists and shows the real host - so hiding the host cannot pass.
  const customerPages = [
    ["sign-in", (host?: string) => signIn(company1Customer, host)],
    ["no-access", (host?: string) => <NoAccessPage brand={company1Customer} host={host} />],
    ["check-email", (host?: string) => <CheckEmailPage brand={company1Customer} host={host} />],
  ] as const;

  it.each(customerPages)("customer mode %s page names no provider outside the islands and shows the host", (_name, page) => {
    const { container } = render(page(TENANT_HOST));
    const islands = container.querySelectorAll(`[data-brand-fact="${BRAND_FACT_MARKERS.routing}"]`);
    expect(islands).toHaveLength(1);
    expect(islands[0]?.textContent).toBe(TENANT_HOST);
    expect(scanCustomerModePage(customerLoaded(), "login", container)).toEqual({ ok: true, reasons: [] });
  });

  it.each(customerPages)("customer mode %s page without the host fails the routing assertion", (_name, page) => {
    const { container } = render(page());
    expect(container.querySelector("[data-brand-fact]")).toBeNull();
    expect(scanCustomerModePage(customerLoaded(), "login", container)).toEqual({
      ok: false,
      reasons: ["no routing island showing the host"],
    });
  });

  it.each([
    ["terraoi", terraoiBrand],
    ["powered", company1Powered],
    ["customer", company1Customer],
  ])("%s mode sign-in links to the legal page on the tenant's own origin", (_mode, brand) => {
    render(signIn(brand, TENANT_HOST));
    expect(screen.getByRole("link", { name: "Legal information" }).getAttribute("href")).toBe("/legal");
  });

  it.each(customerPages)("%s page links to the legal page once", (_name, page) => {
    render(page(TENANT_HOST));
    expect(screen.getAllByRole("link", { name: "Legal information" }).map((link) => link.getAttribute("href"))).toEqual(["/legal"]);
  });

  it("logo has the brand name as alt text", () => {
    render(signIn(company1Powered));
    expect(screen.getByRole("img", { name: "Company1" }).getAttribute("src")).toBe(company1Powered.logoUrl);
  });
});

describe("secondary pages", () => {
  it("no-access page uses the T-101 safe message", () => {
    expect(NO_ACCESS_COPY).toBe("You do not have access to this workspace.");
    // The copy is a local constant in the component; this pins it to the tenancy source of truth.
    expect(NO_ACCESS_COPY).toBe(SAFE_FAILURE_MESSAGE.not_a_member);
    render(<NoAccessPage brand={company1Powered} />);
    expect(screen.getByText(NO_ACCESS_COPY)).toBeTruthy();
    expect(screen.getByText(company1Powered.supportLabel)).toBeTruthy();
  });

  it("no-access page offers sign-out when it was given a token, and nothing to press when not (#551)", () => {
    const { rerender } = render(<NoAccessPage brand={company1Powered} csrfToken="csrf-no-access" />);
    const form = screen.getByRole("button", { name: "Sign out" }).closest("form");
    expect(form?.getAttribute("action")).toBe("/auth/sign-out");
    expect(form?.getAttribute("method")).toBe("post");
    expect((form?.querySelector('input[name="csrf_token"]') as HTMLInputElement).value).toBe("csrf-no-access");
    rerender(<NoAccessPage brand={company1Powered} />);
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("check-email page shows the non-enumerating link text", () => {
    render(<CheckEmailPage brand={company1Powered} />);
    expect(screen.getByText("If this address can sign in, we've sent a link.")).toBeTruthy();
  });

  it("unknown-address page is TerraOI-branded and names no tenant", () => {
    // Supervisor ruling 2026-11-05 (PR #20): this page carries TerraOI branding.
    const { container } = render(<UnknownAddressPage />);
    expect(screen.getByText("This address is not recognized.")).toBeTruthy();
    expect(screen.getByText("TerraOI")).toBeTruthy();
    expect(container.innerHTML).not.toContain("Company1");
  });
});
