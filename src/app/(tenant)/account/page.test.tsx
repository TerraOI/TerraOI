// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ROUTED_HOST_HEADER } from "@/platform/tenancy/page-host";

let requestHeaders = new Headers();
vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`NEXT_REDIRECT:${path}`);
  },
}));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    throw new Error("no Cloudflare context in tests");
  },
}));
const buildDisplayNameView = vi.fn();
vi.mock("@/platform/identity/display-name", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/identity/display-name")>()),
  buildDisplayNameView: (...args: unknown[]) => buildDisplayNameView(...args),
}));
vi.mock("@/platform/identity/adapters", () => ({ buildIdentityPorts: () => ({}) }));

import AccountPage from "./page";

afterEach(() => {
  cleanup();
  buildDisplayNameView.mockReset();
});

const FORM = { kind: "form", name: null, csrfToken: "csrf-test-token", joined: false, outcome: null };

async function renderPage(view: unknown, params: { joined?: string; outcome?: string } = {}, stamp = "company1.terraoi.app") {
  requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: stamp, cookie: "a=1" });
  buildDisplayNameView.mockResolvedValue(view);
  render(await AccountPage({ searchParams: Promise.resolve(params) }));
}
const input = () => screen.getByLabelText("Your name") as HTMLInputElement;

describe("/account", () => {
  it("shows the stored name in one field that posts to /auth/display-name", async () => {
    await renderPage({ ...FORM, name: "Ana Synthetic", outcome: "saved" }, { outcome: "saved" });
    expect(input().value).toBe("Ana Synthetic");
    const form = input().closest("form") as HTMLFormElement;
    expect([form.getAttribute("method"), form.getAttribute("action")]).toEqual(["post", "/auth/display-name"]);
    expect(Object.fromEntries(new FormData(form))).toEqual({ csrf_token: "csrf-test-token", display_name: "Ana Synthetic" });
    expect(screen.getByRole("status").textContent).toBe("Your name was saved.");
    expect(screen.queryByRole("link", { name: "Skip for now" })).toBeNull();
    // TenantShell already renders the page's <main>.
    expect(document.querySelector("main")).toBeNull();
  });

  it("lets someone who just joined skip the name", async () => {
    await renderPage({ ...FORM, joined: true }, { joined: "1" });
    expect(screen.getByRole("link", { name: "Skip for now" }).getAttribute("href")).toBe("/");
    expect(new FormData(input().closest("form") as HTMLFormElement).get("joined")).toBe("1");
  });

  it("asks the view about the routed host, with the query it got, and fails closed on a malformed stamp", async () => {
    await renderPage(FORM, { joined: "1", outcome: "invalid" });
    const seen = () => buildDisplayNameView.mock.lastCall?.[0] as { request: Request; joined: unknown; outcome: unknown };
    expect(seen().request.url).toBe("https://company1.terraoi.app/account");
    expect(seen().request.headers.get("cookie")).toBe("a=1");
    expect([seen().joined, seen().outcome]).toEqual(["1", "invalid"]);
    cleanup();
    await renderPage(FORM, {}, "company2.terraoi.app, evil.example");
    expect(seen().request.url).toBe("invalid:");
  });

  it("follows the view's redirect, and shows no form when the service is down", async () => {
    const response = new Response(null, { status: 303, headers: { location: "https://company1.terraoi.app/login" } });
    await expect(renderPage({ kind: "redirect", response })).rejects.toThrow("NEXT_REDIRECT:https://company1.terraoi.app/login");
    await renderPage({ kind: "unavailable" });
    expect(screen.queryByRole("textbox")).toBeNull();
  });
});
