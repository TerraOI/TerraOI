// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

let pathname = "/";
vi.mock("next/navigation", () => ({ usePathname: () => pathname }));
vi.mock("next/font/google", () => ({
  Inter: () => ({ className: "inter-cls", variable: "inter-var" }),
}));

import { company1Customer, company1Powered, terraoiBrand } from "@/components/auth/fixtures";
import { CUSTOMER_HOST, customerLoaded } from "@/components/brand/customer-mode-fixtures";
import { scanCustomerModePage } from "@/components/brand/customer-mode-scan";
import { BRAND_FACT_MARKERS } from "@/contracts/tenant-brand";
import { TenantFrame } from "./tenant-frame";
import { TenantShell } from "./tenant-shell";

afterEach(() => {
  cleanup();
  pathname = "/";
});

const TENANT_HOST = CUSTOMER_HOST;

describe("tagline contrast (#454)", () => {
  // The brand check holds onPrimary on primary to 4.5:1 (#116). Opacity would take the tagline below what it checked.
  it.each(["tenant-shell/tenant-shell.module.css", "auth/sign-in.module.css"])("%s does not fade the tagline", (file) => {
    const css = readFileSync(join(process.cwd(), "src/components", file), "utf8");
    const rules = [...css.matchAll(/\.tagline\s*\{([^}]*)\}/g)].map((m) => m[1] as string);
    expect(rules.length).toBeGreaterThan(0);
    for (const rule of rules) expect(rule).not.toMatch(/opacity|color/);
  });
});

describe("TenantShell customer mode (#65 remove-then-scan, ADR-0004 §7)", () => {
  it("names no provider outside the islands and shows the real host as the routing island", () => {
    const { container } = render(
      <TenantShell brand={company1Customer} host={TENANT_HOST} csrfToken="csrf-shell">
        <p>Workspace body</p>
      </TenantShell>,
    );
    const island = screen.getByRole("banner").querySelector(`[data-brand-fact="${BRAND_FACT_MARKERS.routing}"]`);
    expect(island?.textContent).toBe(TENANT_HOST);
    expect(scanCustomerModePage(customerLoaded(), "shell", container)).toEqual({ ok: true, reasons: [] });
  });

  it("labels the routing island as the workspace address outside the island, as login does (#405 N4)", () => {
    const { container } = render(
      <TenantShell brand={company1Customer} host={TENANT_HOST}>
        <p>Workspace body</p>
      </TenantShell>,
    );
    const island = screen.getByRole("banner").querySelector(`[data-brand-fact="${BRAND_FACT_MARKERS.routing}"]`);
    expect(island?.textContent).toBe(TENANT_HOST);
    expect(island?.parentElement?.textContent).toBe(`Workspace address: ${TENANT_HOST}`);
    expect(scanCustomerModePage(customerLoaded(), "shell", container)).toEqual({ ok: true, reasons: [] });
  });

  it("shows the host at full opacity, so a brand pair that just meets AA stays above it (#405 N3)", () => {
    // jsdom applies no CSS, so the rule is checked on the stylesheet itself (vitest runs from the repo root).
    const css = readFileSync(join(process.cwd(), "src/components/tenant-shell/tenant-shell.module.css"), "utf8");
    const host = css.match(/\n\.host \{([^}]*)\}/)?.[1];
    expect(host).toBeDefined();
    expect(host).not.toMatch(/opacity/);
  });

  it("fails the routing assertion when the shell is rendered without the host", () => {
    const { container } = render(
      <TenantShell brand={company1Customer}>
        <p>Workspace body</p>
      </TenantShell>,
    );
    expect(scanCustomerModePage(customerLoaded(), "shell", container)).toEqual({
      ok: false,
      reasons: ["no routing island showing the host"],
    });
  });
});

describe("TenantShell", () => {
  it("shows only this workspace's brand, with no services or projects invented", () => {
    render(
      <TenantShell brand={company1Customer}>
        <p>Workspace body</p>
      </TenantShell>,
    );
    expect(screen.getByRole("banner").textContent).toContain("Company1");
    expect(screen.getByText("Workspace body")).toBeTruthy();
    expect(screen.getByText("No services are available.")).toBeTruthy();
    expect(screen.getByText("No projects are available.")).toBeTruthy();
    expect(document.body.textContent).not.toContain("TerraOI");
    expect(document.body.textContent).not.toContain("Company2");
  });

  it("shows the powered-by line only when the brand asks for it", () => {
    render(
      <TenantShell brand={company1Powered}>
        <p>Workspace body</p>
      </TenantShell>,
    );
    expect(screen.getByText("Powered by TerraOI")).toBeTruthy();
  });

  it("posts sign-out to the auth route with the issued CSRF token", () => {
    render(
      <TenantShell brand={company1Customer} csrfToken="csrf-shell">
        <p>Workspace body</p>
      </TenantShell>,
    );
    const form = screen.getByRole("button", { name: "Sign out" }).closest("form");
    expect(form?.getAttribute("action")).toBe("/auth/sign-out");
    expect(form?.getAttribute("method")).toBe("post");
    expect((form?.querySelector('input[name="csrf_token"]') as HTMLInputElement).value).toBe("csrf-shell");
  });

  it("omits sign-out when no CSRF token was issued", () => {
    render(
      <TenantShell brand={company1Customer}>
        <p>Workspace body</p>
      </TenantShell>,
    );
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
  });
});

/** The region the phone-width nav toggle opens and closes, found through its own aria-controls. */
function navRegion(toggle: HTMLElement): HTMLElement {
  const id = toggle.getAttribute("aria-controls");
  expect(id).toBeTruthy();
  const region = document.getElementById(id as string);
  expect(region).toBeTruthy();
  return region as HTMLElement;
}

describe("TenantShell collapsible nav (T-203, plan §9.3 'navigation collapses')", () => {
  it("puts services and projects behind a toggle that starts closed", () => {
    render(
      <TenantShell brand={company1Customer}>
        <p>Workspace body</p>
      </TenantShell>,
    );
    const nav = screen.getByRole("navigation", { name: "Workspace" });
    const toggle = screen.getByRole("button", { name: "Workspace menu" });
    expect(nav.contains(toggle)).toBe(true);
    expect(toggle.getAttribute("type")).toBe("button");
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    const region = navRegion(toggle);
    expect(region.dataset.open).toBe("false");
    expect(region.contains(screen.getByText("No services are available."))).toBe(true);
    expect(region.contains(screen.getByText("No projects are available."))).toBe(true);
  });

  it("opens and closes the nav, keeping aria-expanded in step", () => {
    render(
      <TenantShell brand={company1Customer}>
        <p>Workspace body</p>
      </TenantShell>,
    );
    const toggle = screen.getByRole("button", { name: "Workspace menu" });
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(navRegion(toggle).dataset.open).toBe("true");
    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(navRegion(toggle).dataset.open).toBe("false");
  });

  it("keeps sign-out in the banner, reachable while the nav is closed", () => {
    render(
      <TenantShell brand={company1Customer} csrfToken="csrf-shell">
        <p>Workspace body</p>
      </TenantShell>,
    );
    const region = navRegion(screen.getByRole("button", { name: "Workspace menu" }));
    const signOut = screen.getByRole("button", { name: "Sign out" });
    expect(region.dataset.open).toBe("false");
    expect(region.contains(signOut)).toBe(false);
    expect(screen.getByRole("banner").contains(signOut)).toBe(true);
  });

  it("keeps the powered-by line outside the collapsible region, so it shows while closed", () => {
    render(
      <TenantShell brand={company1Powered}>
        <p>Workspace body</p>
      </TenantShell>,
    );
    const region = navRegion(screen.getByRole("button", { name: "Workspace menu" }));
    const powered = screen.getByText("Powered by TerraOI");
    expect(region.dataset.open).toBe("false");
    expect(region.contains(powered)).toBe(false);
    expect(screen.getByRole("navigation", { name: "Workspace" }).contains(powered)).toBe(true);
  });

  it.each([
    ["terraoi", terraoiBrand],
    ["powered", company1Powered],
    ["customer", company1Customer],
  ])("%s mode links to the legal page outside the collapsible region, on the tenant's own origin", (_mode, brand) => {
    render(
      <TenantShell brand={brand}>
        <p>Workspace body</p>
      </TenantShell>,
    );
    const link = screen.getByRole("link", { name: "Legal information" });
    expect(link.getAttribute("href")).toBe("/legal");
    expect(navRegion(screen.getByRole("button", { name: "Workspace menu" })).contains(link)).toBe(false);
  });

  it("hides the closed region only below 768px and the toggle only from 768px", () => {
    // jsdom applies no CSS, so the width split is checked on the stylesheet itself (vitest runs from the repo root).
    const css = readFileSync(join(process.cwd(), "src/components/tenant-shell/tenant-shell.module.css"), "utf8");
    const phone = css.match(/@media \(max-width: 767px\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
    const wide = css.match(/@media \(min-width: 768px\) \{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(phone).toMatch(/\.navBody\[data-open="false"\]\s*\{\s*display: none;/);
    expect(wide).toMatch(/\.navToggle\s*\{\s*display: none;/);
    expect(css.replace(phone, "")).not.toMatch(/\.navBody\[data-open="false"\]/);
  });
});

describe("TenantShell workspace links (#658, plan §9.1)", () => {
  const LINKS = [
    ["Assistant", "/chat"],
    ["Forms", "/forms"],
    ["Add a document", "/knowledge/upload"],
    ["Review documents", "/knowledge/review"],
    ["Review eval cases", "/evals"],
    ["Admin", "/admin"],
    ["Your account", "/account"],
  ];
  const shell = () => (
    <TenantShell brand={company1Customer}>
      <p>Workspace body</p>
    </TenantShell>
  );
  const current = () =>
    screen
      .getAllByRole("link")
      .filter((link) => link.hasAttribute("aria-current"))
      .map((link) => [link.textContent, link.getAttribute("aria-current")]);

  it("links to every area of the workspace, inside the collapsible menu", () => {
    render(shell());
    const region = navRegion(screen.getByRole("button", { name: "Workspace menu" }));
    const links = Array.from(region.querySelectorAll("a"), (link) => [link.textContent, link.getAttribute("href")]);
    expect(links).toEqual(LINKS);
  });

  it.each(LINKS)("marks %s as the current page on %s, and only that one", (label, href) => {
    pathname = href!;
    render(shell());
    expect(current()).toEqual([[label, "page"]]);
  });

  it.each([
    ["/admin/members", [["Admin", "true"]]],
    ["/forms/some-template", [["Forms", "true"]]],
    ["/evals/marking", [["Review eval cases", "true"]]],
    ["/evals/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/evidence", [["Review eval cases", "true"]]],
    ["/administrator", []],
    ["/evaluation", []],
    ["/knowledge/submissions", []],
  ])("on %s marks the area it belongs to, if any", (path, expected) => {
    pathname = path;
    render(shell());
    expect(current()).toEqual(expected);
  });

  it("closes the phone menu once a link has led to another page", () => {
    pathname = "/chat";
    const { rerender } = render(shell());
    const toggle = screen.getByRole("button", { name: "Workspace menu" });
    fireEvent.click(toggle);
    rerender(shell());
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    pathname = "/forms";
    rerender(shell());
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("TenantFrame", () => {
  it("shows an invited person no workspace menu before they sign in (#558)", () => {
    pathname = "/invitation";
    render(
      <TenantFrame brand={company1Customer} csrfToken="csrf-shell">
        <p>invitation-body</p>
      </TenantFrame>,
    );
    expect(screen.getByText("invitation-body")).toBeTruthy();
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  it("leaves the login page without workspace chrome", () => {
    pathname = "/login";
    render(
      <TenantFrame brand={company1Customer} csrfToken="csrf-shell">
        <h1>Sign in to Company1</h1>
      </TenantFrame>,
    );
    expect(screen.getByRole("heading", { name: "Sign in to Company1" })).toBeTruthy();
    expect(screen.queryByText("No services are available.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Sign out" })).toBeNull();
  });

  it("wraps every other tenant route in the shell", () => {
    pathname = "/chat";
    render(
      <TenantFrame brand={company1Customer}>
        <p>Chat later</p>
      </TenantFrame>,
    );
    expect(screen.getByText("Chat later")).toBeTruthy();
    expect(screen.getByText("No services are available.")).toBeTruthy();
  });

  it("hands the host to the shell, so every tenant route shows the routing island", () => {
    pathname = "/chat";
    const { container } = render(
      <TenantFrame brand={company1Customer} host={TENANT_HOST}>
        <p>Chat later</p>
      </TenantFrame>,
    );
    expect(scanCustomerModePage(customerLoaded(), "shell", container)).toEqual({ ok: true, reasons: [] });
  });
});
