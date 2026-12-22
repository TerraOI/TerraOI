// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

let requestHeaders = new Headers();
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));
vi.mock("next/font/google", () => ({ Inter: () => ({ className: "inter-cls", variable: "inter-var" }) }));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    throw new Error("no Cloudflare context in tests");
  },
}));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`NEXT_REDIRECT:${path}`);
  },
}));

// #530: the host lookup is the only identity port `/` uses. No session or membership is read here.
const findHost = vi.fn();
const findMembership = vi.fn();
vi.mock("@/platform/identity/adapters", () => ({
  buildIdentityPorts: () => ({ findHost, findMembership }),
}));

import type { HostRecord } from "@/platform/tenancy/resolve-tenant-context";
import { ROUTED_HOST_HEADER } from "@/platform/tenancy/page-host";

import Home from "./page";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  findHost.mockReset();
  findMembership.mockReset();
});

async function renderFor(headers: Record<string, string>) {
  requestHeaders = new Headers(headers);
  render(await Home());
}

const landingHeading = () =>
  screen.queryByRole("heading", { level: 1, name: "AI operations for air, surface, and subsurface." });
const unknownHeading = () => screen.queryByRole("heading", { level: 1, name: "Workspace not found" });

describe("/ host gating", () => {
  it.each(["terraoi.app", "www.terraoi.app"])("serves the landing page on %s", async (host) => {
    await renderFor({ host });
    expect(landingHeading()).toBeTruthy();
    expect(unknownHeading()).toBeNull();
  });

  it.each([
    ["a tenant host", { host: "company1.terraoi.app" }],
    ["the admin host", { host: "admin.terraoi.app" }],
    ["an unrelated host", { host: "evil.test" }],
    ["a preview alias", { host: "terraoi.terraoi.workers.dev" }],
    ["an explicit port", { host: "terraoi.app:8443" }],
    ["a missing host", {}],
    ["a spoofed X-Forwarded-Host", { host: "company1.terraoi.app", "x-forwarded-host": "terraoi.app" }],
  ])("shows the unknown-address page for %s", async (_label, headers) => {
    await renderFor(headers);
    expect(unknownHeading()).toBeTruthy();
    expect(landingHeading()).toBeNull();
    expect(document.body.textContent).not.toContain("Talk to us about a pilot");
  });
});

describe("/ on a tenant host (#530)", () => {
  const active: HostRecord = { organisationId: "00000000-0000-4000-8000-000000000001", organisationStatus: "active" };
  const tenant = { host: "company1.terraoi.app", [ROUTED_HOST_HEADER]: "company1.terraoi.app" };

  it("redirects a live tenant's / to /chat, reading only the host record", async () => {
    findHost.mockResolvedValue(active);
    await expect(renderFor(tenant)).rejects.toThrow("NEXT_REDIRECT:/chat");
    expect(findHost).toHaveBeenCalledWith("company1.terraoi.app");
    // /chat keeps its own sign-in and membership gate; / must not read either.
    expect(findMembership).not.toHaveBeenCalled();
  });

  it("shows the unknown-address page for a host with no tenant", async () => {
    findHost.mockResolvedValue(null);
    await renderFor({ [ROUTED_HOST_HEADER]: "nobody.terraoi.app" });
    expect(unknownHeading()).toBeTruthy();
  });

  it.each(["provisioning", "suspended", "archived", "deleting"] as const)(
    "shows the unknown-address page for a %s tenant",
    async (organisationStatus) => {
      findHost.mockResolvedValue({ ...active, organisationStatus });
      await renderFor(tenant);
      expect(unknownHeading()).toBeTruthy();
    },
  );

  it("fails closed to the unknown-address page when the host lookup throws", async () => {
    findHost.mockRejectedValue(new Error("SUPABASE_URL and SUPABASE_ANON_KEY bindings are required"));
    await renderFor(tenant);
    expect(unknownHeading()).toBeTruthy();
  });

  it.each([
    ["the admin host", "admin.terraoi.app"],
    ["a preview alias", "terraoi.terraoi.workers.dev"],
    ["a folded stamp", "company1.terraoi.app, evil.test"],
  ])("never looks up %s", async (_label, routed) => {
    await renderFor({ [ROUTED_HOST_HEADER]: routed });
    expect(unknownHeading()).toBeTruthy();
    expect(findHost).not.toHaveBeenCalled();
  });

  it("ignores Host and X-Forwarded-Host when the proxy stamp is missing", async () => {
    findHost.mockResolvedValue(active);
    await renderFor({ host: "company1.terraoi.app", "x-forwarded-host": "company1.terraoi.app" });
    expect(unknownHeading()).toBeTruthy();
    expect(findHost).not.toHaveBeenCalled();
  });
});
