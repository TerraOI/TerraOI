// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const request = vi.hoisted(() => ({ headers: new Headers() }));
vi.mock("next/headers", () => ({ headers: async () => request.headers }));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => ({
    env: { SUPABASE_URL: "https://synthetic.supabase.co", SUPABASE_ANON_KEY: "synthetic-anon-key" },
  }),
}));

import AdminLayout from "./layout";

/** `load_public_brand`'s out-parameters for a synthetic tenant. */
const ROW = {
  mode: "customer",
  display_name: "Company1 Geotechnics",
  descriptor: "Operational Intelligence",
  tagline: "Field data, answered",
  primary_color: "#007F78",
  on_primary_color: "#FFFFFF",
  accent_color: "#A48748",
  logo_path: "1/logo.svg",
  logo_bytes: 43,
  favicon_path: "1/favicon.ico",
  favicon_bytes: 4,
  support_label: "Contact your workspace administrator",
  support_url: null,
  report_owner: "Company1 Geotechnics",
  email_sender_name: "Company1 Geotechnics",
  document_prefix: "CO1",
  show_powered_by: false,
};

const fetchMock = vi.fn<typeof fetch>();
const rows = (payload: unknown[]) =>
  fetchMock.mockImplementation(async () => new Response(JSON.stringify(payload), { status: 200 }));
const askedHosts = () => fetchMock.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).p_host);

/** Client-supplied host claims that must never choose the brand (AGENTS.md §4.1). */
const FOREIGN = { host: "company2.terraoi.app", "x-forwarded-host": "company2.terraoi.app" };

async function renderAdmin() {
  render(await AdminLayout({ children: <p>admin page</p> }));
}

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "error").mockImplementation(() => {});
  request.headers = new Headers({ ...FOREIGN, "x-toi-routed-host": "company1.terraoi.app" });
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("AdminLayout brand fallback banner (T-202, #62)", () => {
  it("shows no banner when the tenant brand loaded", async () => {
    rows([ROW]);
    await renderAdmin();
    expect(screen.getByText("admin page")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
    expect(askedHosts()).toEqual(["company1.terraoi.app"]);
  });

  it("shows the banner over the page when the brand fell back, for the proxy-stamped host", async () => {
    rows([]);
    await renderAdmin();
    expect(screen.getByRole("status").textContent).toContain("has not configured branding");
    expect(screen.getByText("admin page")).toBeTruthy();
    expect(askedHosts()).toEqual(["company1.terraoi.app"]);
  });

  it("reads nothing from client host headers when the proxy stamped no host", async () => {
    rows([ROW]);
    request.headers = new Headers(FOREIGN);
    await renderAdmin();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toContain("not a recognized workspace address");
  });
});
