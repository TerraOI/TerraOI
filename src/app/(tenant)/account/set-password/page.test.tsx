// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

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

const buildSetPasswordView = vi.fn();
vi.mock("@/platform/identity/set-password", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/identity/set-password")>()),
  buildSetPasswordView: (...args: unknown[]) => buildSetPasswordView(...args),
}));
// The surface tests stub the view; the composition tests below hand the real one these fake ports.
let identityPorts: unknown = { mocked: true };
vi.mock("@/platform/identity/adapters", () => ({
  buildIdentityPorts: () => identityPorts,
}));

import type { SetPasswordPorts } from "@/platform/identity/set-password";

import SetPasswordPage from "./page";

afterEach(() => {
  cleanup();
  requestHeaders = new Headers();
  buildSetPasswordView.mockReset();
  identityPorts = { mocked: true };
});

async function renderPage(headers: Record<string, string>, outcome?: string) {
  requestHeaders = new Headers(headers);
  render(await SetPasswordPage({ searchParams: Promise.resolve(outcome === undefined ? {} : { outcome }) }));
}

function requestSeen(): Request {
  return (buildSetPasswordView.mock.calls[0]?.[0] as { request: Request }).request;
}

const FORM_VIEW = { kind: "form", host: "company1.terraoi.app", csrfToken: "csrf-test-token", outcome: null };

describe("/account/set-password page request (ADR-0006 rule 2)", () => {
  it("builds the request from the proxy stamp and forwards the cookie", async () => {
    buildSetPasswordView.mockResolvedValue(FORM_VIEW);
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app", cookie: "a=1" });
    expect(requestSeen().url).toBe("https://company1.terraoi.app/account/set-password");
    expect(requestSeen().headers.get("cookie")).toBe("a=1");
  });

  it("fails closed to invalid: when the proxy did not stamp a host, whatever Host says", async () => {
    buildSetPasswordView.mockResolvedValue(FORM_VIEW);
    await renderPage({ host: "company1.terraoi.app" });
    expect(requestSeen().url).toBe("invalid:");
  });

  it.each([
    ["folded", "company2.terraoi.app, evil.example"],
    ["with a path", "company1.terraoi.app/x"],
    ["with userinfo", "u@company1.terraoi.app"],
  ])("fails closed to invalid: instead of throwing when the stamp is %s", async (_name, stamp) => {
    buildSetPasswordView.mockResolvedValue(FORM_VIEW);
    await renderPage({ [ROUTED_HOST_HEADER]: stamp });
    expect(requestSeen().url).toBe("invalid:");
  });
});

describe("/account/set-password surface", () => {
  it("renders the form posting to /auth/set-password with the CSRF token, and no nested main landmark", async () => {
    buildSetPasswordView.mockResolvedValue(FORM_VIEW);
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });
    expect(screen.getByRole("heading", { name: "Choose a new password" })).toBeTruthy();
    const form = screen.getByLabelText("New password").closest("form");
    expect(form?.getAttribute("action")).toBe("/auth/set-password");
    expect(form?.getAttribute("method")).toBe("post");
    expect((form?.querySelector('input[name="csrf_token"]') as HTMLInputElement | null)?.value).toBe("csrf-test-token");
    // #626: saving signs this session out too, so the page says a sign-in follows.
    expect(screen.getByText(/Set a new password, then sign in with it\./)).toBeTruthy();
    // TenantShell already renders the page's <main>; a second one is an invalid nested landmark.
    expect(document.querySelector("main")).toBeNull();
  });

  it("shows the rejected message", async () => {
    buildSetPasswordView.mockResolvedValue({ ...FORM_VIEW, outcome: "rejected" });
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" }, "rejected");
    expect(buildSetPasswordView).toHaveBeenCalledWith(expect.objectContaining({ outcome: "rejected" }));
    expect(screen.getByRole("status").textContent).toMatch(/at least 10 characters/);
  });

  it("follows the view's redirect", async () => {
    buildSetPasswordView.mockResolvedValue({
      kind: "redirect",
      response: new Response(null, { status: 303, headers: { location: "/login?outcome=unavailable" } }),
    });
    await expect(renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" })).rejects.toThrow(
      "NEXT_REDIRECT:/login?outcome=unavailable",
    );
  });

  it("falls back to /login when the redirect carries no location", async () => {
    buildSetPasswordView.mockResolvedValue({ kind: "redirect", response: new Response(null, { status: 404 }) });
    await expect(renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" })).rejects.toThrow("NEXT_REDIRECT:/login");
  });
});

// The page and the real view together, with only the ports faked (as the /login composition tests do).
describe("SetPasswordPage → real buildSetPasswordView composition", () => {
  const SECRET = "synthetic-test-secret-not-a-real-key-0000000000";
  const C1 = "11111111-1111-4111-8111-111111111111";

  function fakePorts(): SetPasswordPorts {
    return {
      now: () => 1_800_000_000,
      signingSecret: () => SECRET,
      sessionStore: () => ({
        async insert() {},
        async find() {
          return null;
        },
        async revoke() {},
        async replaceTokens() {
          return false;
        },
      }),
      tokenCipher: () => null,
      tokenRefresher: () => ({ refresh: async () => null }),
      findHost: async (host) =>
        host === "company1.terraoi.app" ? { organisationId: C1, organisationStatus: "active" } : null,
      updatePassword: async () => "rejected",
      rateLimitKey: async ({ host, material }) => `${host}|${material}`,
      allowIpRequest: async () => true,
      allowRequest: async () => true,
    };
  }

  async function useRealView() {
    const actual = await vi.importActual<typeof import("@/platform/identity/set-password")>(
      "@/platform/identity/set-password",
    );
    identityPorts = fakePorts();
    buildSetPasswordView.mockImplementation(actual.buildSetPasswordView);
  }

  function expectNoForm() {
    expect(document.querySelector("form")).toBeNull();
    expect(screen.queryByLabelText("New password")).toBeNull();
  }

  it("an ordinary visit with no session and no recovery grant is sent to login, never shown the form", async () => {
    await useRealView();
    await expect(renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" })).rejects.toThrow(/^NEXT_REDIRECT:.*\/login/);
    expectNoForm();
  });

  it("a malformed host stamp fails closed through the real view: no 500, no form", async () => {
    await useRealView();
    let thrown: unknown = null;
    try {
      await renderPage({ [ROUTED_HOST_HEADER]: "company2.terraoi.app, evil.example", cookie: "a=1" });
    } catch (error) {
      thrown = error;
    }
    // Either a redirect or a rendered page is a closed failure; a TypeError from `new Request` is not.
    if (thrown !== null) expect(String(thrown)).toMatch(/NEXT_REDIRECT:/);
    expectNoForm();
  });

  it("a missing host stamp fails closed through the real view", async () => {
    await useRealView();
    let thrown: unknown = null;
    try {
      await renderPage({ host: "company1.terraoi.app" });
    } catch (error) {
      thrown = error;
    }
    if (thrown !== null) expect(String(thrown)).toMatch(/NEXT_REDIRECT:/);
    expectNoForm();
  });
});
