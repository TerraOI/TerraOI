// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { ROUTED_HOST_HEADER } from "@/platform/tenancy/page-host";

let requestHeaders = new Headers();
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));
vi.mock("next/navigation", () => ({ usePathname: () => "/legal" }));
vi.mock("next/font/google", () => ({ Inter: () => ({ className: "inter-cls", variable: "inter-var" }) }));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    throw new Error("no Cloudflare context in tests");
  },
}));

// The domain registry and the brand rows; the host resolver and the brand loader are the real ones.
const findHost = vi.fn();
vi.mock("@/platform/identity/adapters", () => ({
  buildIdentityPorts: () => ({ findHost, signingSecret: () => "s".repeat(64) }),
}));
let rows: Record<string, unknown> = {};
vi.mock("@/platform/branding/brand-source", async (original) => ({
  ...(await original<typeof import("@/platform/branding/brand-source")>()),
  brandSourceReader: () => (host: string) => rows[host],
}));

import { scanCustomerModePage } from "@/components/brand/customer-mode-scan";
import { checkProductContent } from "@/platform/branding/brand-modes";
import { parseTenantBrand, type LoadedBrand } from "@/platform/branding/tenant-brand";
import TenantLayout from "../layout";
import LegalPage, { generateMetadata } from "./page";

const HOST = "company1.terraoi.app";
const HOST_2 = "company2.terraoi.app";
const sentence = (name: string) => `TerraOI provides this workspace and handles its content on behalf of ${name}.`;

function row(name: string, mode: "powered" | "customer") {
  return {
    mode,
    displayName: name,
    descriptor: "Operational Intelligence",
    tagline: `${name} operations.`,
    favicon: { path: "7/favicon.png", bytes: 1024 },
    primary: "#183B66",
    onPrimary: "#FFFFFF",
    accent: "#637D99",
    showPoweredBy: mode === "powered",
    supportLabel: "Contact your workspace administrator",
    reportOwner: name,
    emailSenderName: `${name} Workspace`,
    documentPrefix: "C1OPS",
  };
}

function loaded(host: string, source: unknown): LoadedBrand {
  const parsed = parseTenantBrand(host, source);
  if (!parsed.ok) throw new Error(`fixture brand refused: ${parsed.reasons.join(", ")}`);
  return parsed.brand;
}

const islands = (kind: string) =>
  [...document.querySelectorAll(`[data-brand-fact="${kind}"]`)].map((island) => island.textContent);

/** The page inside the real (tenant) layout, as a visitor gets it. */
async function renderFor(headers: Record<string, string>) {
  requestHeaders = new Headers(headers);
  return render(await TenantLayout({ children: await LegalPage() }));
}

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  rows = { [HOST]: row("Company1", "customer"), [HOST_2]: row("Company2", "customer") };
  findHost.mockImplementation(async (host: string) =>
    host in rows ? { organisationId: "org", organisationStatus: "active" } : null,
  );
});

afterEach(() => {
  cleanup();
  findHost.mockReset();
  vi.restoreAllMocks();
});

describe("/legal on a tenant host (T-204, #65 category 3)", () => {
  it("customer mode: the legal island names the provider, and nothing outside the islands does", async () => {
    const { container } = await renderFor({ [ROUTED_HOST_HEADER]: HOST });
    expect(screen.getByRole("heading", { level: 1, name: "Legal information" })).toBeTruthy();
    expect(islands("legal")).toEqual([sentence("Company1")]);
    expect(islands("routing")).toEqual([HOST]);
    expect(scanCustomerModePage(loaded(HOST, rows[HOST]), "shell", container)).toEqual({ ok: true, reasons: [] });
  });

  it("powered mode: the same disclosure, beside the attribution line", async () => {
    rows[HOST] = row("Company1", "powered");
    await renderFor({ [ROUTED_HOST_HEADER]: HOST });
    expect(islands("legal")).toEqual([sentence("Company1")]);
    expect(screen.getByText("Powered by TerraOI")).toBeTruthy();
  });

  it.each([
    ["missing", undefined],
    ["invalid", { mode: "customer", displayName: "{{company}}" }],
  ])("terraoi mode: a tenant whose brand row is %s keeps the page and never discloses 'on behalf of TerraOI'", async (_name, source) => {
    rows[HOST] = source;
    await renderFor({ [ROUTED_HOST_HEADER]: HOST });
    expect(screen.getByRole("heading", { level: 1, name: "Legal information" })).toBeTruthy();
    expect(islands("legal")).toEqual([sentence("the organization that uses it")]);
    expect(islands("routing")).toEqual([HOST]);
  });

  it("stays readable when the domain registry cannot be read, as /login does", async () => {
    findHost.mockRejectedValue(new Error("registry down"));
    await renderFor({ [ROUTED_HOST_HEADER]: HOST });
    expect(islands("legal")).toEqual([sentence("Company1")]);
  });

  it("shows a draft note that does not name the provider", async () => {
    await renderFor({ [ROUTED_HOST_HEADER]: HOST });
    const note = screen.getByRole("note").textContent;
    expect(note).toBe("Draft: this page is awaiting owner approval and may change.");
  });

  it("is one page without the workspace shell, so a signed-out visitor sees no sign-out or menu", async () => {
    await renderFor({ [ROUTED_HOST_HEADER]: HOST });
    expect(screen.getAllByRole("main")).toHaveLength(1);
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  it("titles the page with the tenant's product and names no provider in any metadata", async () => {
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: HOST });
    const metadata = await generateMetadata();
    expect(metadata.title).toBe("Legal information | Company1");
    expect(metadata.icons).toEqual({ icon: "/brand-assets/7/favicon.png" });
    expect(checkProductContent(loaded(HOST, rows[HOST]), "metadata", JSON.stringify(metadata)).ok).toBe(true);
  });
});

describe("/legal host selection (ADR-0006: the proxy stamp only)", () => {
  it.each([
    [HOST, HOST_2, "Company1", "Company2"],
    [HOST_2, HOST, "Company2", "Company1"],
  ])("a request stamped %s with client headers for %s shows only its own tenant", async (stamp, hostile, own, other) => {
    const { container } = await renderFor({ [ROUTED_HOST_HEADER]: stamp, host: hostile, "x-forwarded-host": hostile });
    expect(islands("legal")).toEqual([sentence(own)]);
    expect(islands("routing")).toEqual([stamp]);
    expect(container.innerHTML).not.toMatch(new RegExp(other, "i"));
    expect((await generateMetadata()).title).toBe(`Legal information | ${own}`);
  });

  it.each([
    ["no stamp but a tenant Host", { host: HOST }],
    ["a folded stamp", { [ROUTED_HOST_HEADER]: `${HOST}, evil.example` }],
    ["the platform host", { [ROUTED_HOST_HEADER]: "terraoi.app" }],
    ["the admin host", { [ROUTED_HOST_HEADER]: "admin.terraoi.app" }],
    ["an unregistered workspace", { [ROUTED_HOST_HEADER]: "nosuch.terraoi.app" }],
    ["a foreign host", { [ROUTED_HOST_HEADER]: "evil.test" }],
  ])("shows the unknown-address page and no tenant content for %s", async (_name, headers) => {
    const { container } = await renderFor(headers);
    expect(screen.getByRole("heading", { level: 1, name: "Workspace not found" })).toBeTruthy();
    expect(islands("legal")).toEqual([]);
    expect(container.innerHTML).not.toMatch(/company1|Legal information/i);
    expect(JSON.stringify(await generateMetadata())).not.toMatch(/company1|Legal information/i);
  });

  it("shows the unknown-address page for a suspended tenant, as /login does", async () => {
    findHost.mockResolvedValue({ organisationId: "org", organisationStatus: "suspended" });
    await renderFor({ [ROUTED_HOST_HEADER]: HOST });
    expect(screen.getByRole("heading", { level: 1, name: "Workspace not found" })).toBeTruthy();
    expect(islands("legal")).toEqual([]);
  });
});
