// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { ROUTED_HOST_HEADER } from "@/platform/tenancy/page-host";

let requestHeaders = new Headers();
let searchParams: { outcome?: string | string[] } = {};

vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));
vi.mock("next/navigation", () => ({
  redirect: (path: string) => {
    throw new Error(`NEXT_REDIRECT:${path}`);
  },
}));
vi.mock("next/font/google", () => ({
  Inter: () => ({ className: "inter-cls", variable: "inter-var" }),
}));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    throw new Error("no Cloudflare context in tests");
  },
}));

const buildLoginView = vi.fn();
vi.mock("@/platform/identity/login-view", () => ({
  buildLoginView: (...args: unknown[]) => buildLoginView(...args),
}));
// The surface tests stub the gate; the composition tests below hand the real gate these fake ports.
let identityPorts: unknown = { mocked: true };
vi.mock("@/platform/identity/adapters", () => ({
  buildIdentityPorts: () => identityPorts,
}));

import type { LoginViewPorts } from "@/platform/identity/login-view";
import { handlePasswordResetRequest, type PasswordResetPorts } from "@/platform/identity/password-reset";
import { issueSession } from "@/platform/identity/session";
import { handleSignOut } from "@/platform/identity/sign-out";
import { createTokenCipher, type SessionStore, type StoredSession } from "@/platform/identity/session-store";

import LoginPage, { loginPageRequest, renderLoginSurface } from "./page";

afterEach(() => {
  cleanup();
  requestHeaders = new Headers();
  searchParams = {};
  buildLoginView.mockReset();
  identityPorts = { mocked: true };
  vi.unstubAllEnvs();
});

async function renderPage(headers: Record<string, string>, outcome?: string) {
  requestHeaders = new Headers(headers);
  searchParams = outcome === undefined ? {} : { outcome };
  render(await LoginPage({ searchParams: Promise.resolve(searchParams) }));
}

describe("loginPageRequest (ADR-0006 page host)", () => {
  it("builds https URL from the proxy stamp and forwards the cookie", () => {
    const headersList = new Headers({
      [ROUTED_HOST_HEADER]: "company1.terraoi.app",
      cookie: "a=1",
    });
    const request = loginPageRequest(headersList, "/login?outcome=link_sent");
    expect(request.url).toBe("https://company1.terraoi.app/login?outcome=link_sent");
    expect(request.headers.get("cookie")).toBe("a=1");
  });

  it("fails closed to invalid: when the proxy did not stamp a host", () => {
    expect(loginPageRequest(new Headers()).url).toBe("invalid:");
  });

  it("fails closed to invalid: when the stamped host is folded or otherwise not bare", () => {
    const headersList = new Headers({
      [ROUTED_HOST_HEADER]: "company2.terraoi.app, evil.example",
    });
    expect(loginPageRequest(headersList).url).toBe("invalid:");
    expect(() => loginPageRequest(headersList)).not.toThrow();
  });
});

describe("/login surface selection", () => {
  it("shows the unknown-address page when the gate says so", async () => {
    buildLoginView.mockResolvedValue({ kind: "unknown_address" });
    await renderPage({ [ROUTED_HOST_HEADER]: "nosuch.terraoi.app" });
    expect(screen.getByRole("heading", { name: "Workspace not found" })).toBeTruthy();
    expect(screen.queryByLabelText("Work email")).toBeNull();
  });

  it("shows the unknown-address page for a suspended tenant", async () => {
    buildLoginView.mockResolvedValue({ kind: "tenant_not_live" });
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });
    expect(screen.getByRole("heading", { name: "Workspace not found" })).toBeTruthy();
  });

  it("wires the magic-link form to POST /auth/magic-link with the CSRF token", async () => {
    buildLoginView.mockResolvedValue({
      kind: "sign_in",
      csrfToken: "csrf-test-token",
      outcome: null,
    });
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });
    expect(screen.getByRole("heading", { name: /^Sign in to / })).toBeTruthy();
    const form = screen.getByLabelText("Work email").closest("form");
    expect(form?.getAttribute("action")).toBe("/auth/magic-link");
    expect(form?.getAttribute("method")).toBe("post");
    const csrf = form?.querySelector('input[name="csrf_token"]') as HTMLInputElement | null;
    expect(csrf?.value).toBe("csrf-test-token");
  });

  it("hides the magic-link form when CSRF cannot be issued", async () => {
    buildLoginView.mockResolvedValue({ kind: "sign_in", csrfToken: null, outcome: null });
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });
    expect(screen.queryByLabelText("Work email")).toBeNull();
    expect(screen.getByRole("status").textContent).toMatch(/temporarily unavailable/i);
  });

  it("shows the one bad-link message after ?outcome=link_invalid and keeps the form to ask again (#44)", async () => {
    buildLoginView.mockResolvedValue({ kind: "sign_in", csrfToken: "csrf-test-token", outcome: "link_invalid" });
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" }, "link_invalid");
    expect(screen.getByRole("status").textContent).toBe("That sign-in link is not valid or has expired. Request a new one.");
    expect(screen.getByLabelText("Work email").closest("form")?.getAttribute("action")).toBe("/auth/magic-link");
  });

  it("keeps the form after an untrusted ?outcome=unavailable, so the user can retry", async () => {
    // A service fault during the last attempt redirects here with `unavailable`; the gate did not
    // fail, it issued a token, so the page shows the status and still lets the user retry.
    buildLoginView.mockResolvedValue({
      kind: "sign_in",
      csrfToken: "csrf-test-token",
      outcome: "unavailable",
    });
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" }, "unavailable");
    expect(screen.getByLabelText("Work email").closest("form")?.getAttribute("action")).toBe("/auth/magic-link");
    expect(screen.getByRole("status").textContent).toMatch(/temporarily unavailable/i);
  });

  it("shows check-email after a link_sent outcome", async () => {
    buildLoginView.mockResolvedValue({
      kind: "sign_in",
      csrfToken: "csrf-test-token",
      outcome: "link_sent",
    });
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" }, "link_sent");
    expect(screen.getByRole("heading", { name: "Check your email" })).toBeTruthy();
    expect(screen.queryByLabelText("Work email")).toBeNull();
  });

  it("shows no-access for a non-member session", async () => {
    buildLoginView.mockResolvedValue({ kind: "no_access", reason: "not_a_member" });
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });
    expect(screen.getByRole("heading", { name: "No access" })).toBeTruthy();
    expect(screen.queryByLabelText("Work email")).toBeNull();
  });

  it("does not promote a sign_in view carrying not_a_member to the no-access page", async () => {
    // A bare `?outcome=not_a_member` is query input. The real non-member case is `kind: "no_access"`,
    // which the gate returns only from a live session plus the membership read.
    buildLoginView.mockResolvedValue({
      kind: "sign_in",
      csrfToken: "csrf-test-token",
      outcome: "not_a_member",
    });
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" }, "not_a_member");
    expect(screen.queryByRole("heading", { name: "No access" })).toBeNull();
    expect(screen.getByRole("heading", { name: /^Sign in to / })).toBeTruthy();
    expect(screen.getByLabelText("Work email")).toBeTruthy();
  });

  // T-201: the password method posts to `POST /auth/password` (handlePasswordSignIn), which reads
  // `csrf_token`, `email` and `password` (signin-request.ts, password-signin.ts).
  it("wires the password form to POST /auth/password with the same CSRF token", async () => {
    buildLoginView.mockResolvedValue({ kind: "sign_in", csrfToken: "csrf-test-token", outcome: null });
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });
    const form = screen.getByLabelText("Password").closest("form");
    expect(form?.getAttribute("action")).toBe("/auth/password");
    expect(form?.getAttribute("method")).toBe("post");
    const csrf = form?.querySelector('input[name="csrf_token"]') as HTMLInputElement | null;
    expect(csrf?.value).toBe("csrf-test-token");
    expect(form?.querySelector('input[name="email"]')).toBeTruthy();
    expect(form?.querySelector('input[name="password"][type="password"]')).toBeTruthy();
  });

  it("keeps the magic-link form first, ahead of the password form", async () => {
    buildLoginView.mockResolvedValue({ kind: "sign_in", csrfToken: "csrf-test-token", outcome: null });
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });
    const actions = [...document.querySelectorAll("form")].map((form) => form.getAttribute("action"));
    expect(actions).toEqual(["/auth/magic-link", "/auth/password", "/auth/password-reset"]);
  });

  it("renders neither form when CSRF cannot be issued", async () => {
    buildLoginView.mockResolvedValue({ kind: "sign_in", csrfToken: null, outcome: null });
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });
    expect(document.querySelector("form")).toBeNull();
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(screen.queryByText("Forgot password?")).toBeNull();
  });

  it("wires the reset form to POST /auth/password-reset with the same CSRF token (#590)", async () => {
    buildLoginView.mockResolvedValue({ kind: "sign_in", csrfToken: "csrf-test-token", outcome: null });
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });
    expect(screen.getByText("Forgot password?")).toBeTruthy();
    const form = screen.getByLabelText("Email address").closest("form");
    expect(form?.getAttribute("action")).toBe("/auth/password-reset");
    expect(form?.getAttribute("method")).toBe("post");
    expect((form?.querySelector('input[name="csrf_token"]') as HTMLInputElement | null)?.value).toBe("csrf-test-token");
  });

  it("shows invalid_credentials and keeps both forms, the password one open", async () => {
    buildLoginView.mockResolvedValue({
      kind: "sign_in",
      csrfToken: "csrf-test-token",
      outcome: "invalid_credentials",
    });
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" }, "invalid_credentials");
    expect(screen.getByRole("status").textContent).toBe("Email or password is incorrect.");
    expect(screen.getByLabelText("Work email").closest("form")?.getAttribute("action")).toBe("/auth/magic-link");
    expect(screen.getByLabelText("Password").closest("form")?.getAttribute("action")).toBe("/auth/password");
    expect(screen.getByLabelText("Password").closest("details")?.open).toBe(true);
  });

  it.each([
    ["no-access", { kind: "no_access", reason: "not_a_member" }],
    ["unknown-address", { kind: "unknown_address" }],
    ["check-email", { kind: "sign_in", csrfToken: "csrf-test-token", outcome: "link_sent" }],
  ])("the %s page renders no password form", async (_name, view) => {
    buildLoginView.mockResolvedValue(view);
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(document.querySelector('form[action="/auth/password"]')).toBeNull();
  });

  it("redirects signed-in members away from /login", async () => {
    await expect(
      renderLoginSurface({ view: { kind: "signed_in" }, host: "company1.terraoi.app" }),
    ).rejects.toThrow("NEXT_REDIRECT:/");
  });

  it("passes the search-param outcome into buildLoginView", async () => {
    buildLoginView.mockResolvedValue({
      kind: "sign_in",
      csrfToken: "csrf-test-token",
      outcome: "rate_limited",
    });
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" }, "rate_limited");
    expect(buildLoginView).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "rate_limited" }),
    );
    expect(screen.getByRole("status").textContent).toMatch(/Too many requests/i);
  });
});

describe("/login routing island (#65 category 2, ADR-0004 §7)", () => {
  const routingIslands = () => [...document.querySelectorAll('[data-brand-fact="routing"]')];

  it.each([
    ["sign-in", { kind: "sign_in", csrfToken: "csrf-test-token", outcome: null }],
    ["check-email", { kind: "sign_in", csrfToken: "csrf-test-token", outcome: "link_sent" }],
    ["no-access", { kind: "no_access", reason: "not_a_member" }],
  ])("the %s page shows the proxy-stamped host as the one routing island", async (_name, view) => {
    buildLoginView.mockResolvedValue(view);
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app", host: "company2.terraoi.app" });
    expect(routingIslands().map((island) => island.textContent)).toEqual(["company1.terraoi.app"]);
  });

  it("shows no routing island when the proxy stamped no host", async () => {
    buildLoginView.mockResolvedValue({ kind: "sign_in", csrfToken: null, outcome: null });
    await renderPage({ host: "company1.terraoi.app" });
    expect(screen.getByRole("heading", { name: /^Sign in to / })).toBeTruthy();
    expect(routingIslands()).toHaveLength(0);
  });

  it("leaves the TerraOI-branded unknown-address page without a host (PR #20 ruling)", async () => {
    buildLoginView.mockResolvedValue({ kind: "unknown_address" });
    await renderPage({ [ROUTED_HOST_HEADER]: "nosuch.terraoi.app" });
    expect(routingIslands()).toHaveLength(0);
  });
});

// #172 review N2, extended (ports 35f87fd by wyuinline): the page and the real gate together, with
// only the ports faked. These pin what the page renders for what the gate decides, so a change on
// either side that re-opens a forged surface fails here rather than only in a unit test of one half.
describe("LoginPage → real buildLoginView composition", () => {
  const SECRET = "synthetic-test-secret-not-a-real-key-0000000000";
  const NOW = 1_800_000_000;
  const CIPHER = { currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-0000000000" } };
  const C1 = "11111111-1111-4111-8111-111111111111";
  const OUTSIDER = "00000000-0000-4000-8000-0000000000b1";

  function memoryStore(): SessionStore {
    const rows = new Map<string, StoredSession>();
    return {
      async insert({ sessionKey, session }) {
        rows.set(sessionKey, session);
      },
      async find({ sessionKey }) {
        return rows.get(sessionKey) ?? null;
      },
      async revoke(sessionKey, at) {
        const row = rows.get(sessionKey);
        if (row) rows.set(sessionKey, { ...row, revokedAt: at });
      },
      async replaceTokens() {
        return false;
      },
    };
  }

  function fakePorts(overrides: Partial<LoginViewPorts> = {}): LoginViewPorts {
    return {
      now: () => NOW,
      signingSecret: () => SECRET,
      // A wired sign-in carrier by default; the unwired carrier is its own case below.
      sessionStore: () => memoryStore(),
      tokenCipher: () => createTokenCipher(CIPHER),
      tokenRefresher: () => ({ refresh: async () => null }),
      findHost: async (host) =>
        host === "company1.terraoi.app" ? { organisationId: C1, organisationStatus: "active" } : null,
      findMembership: async () => null,
      policyRevision: async () => 1,
      entraSignInAvailable: async () => false,
      ...overrides,
    };
  }

  async function useRealGate(ports: LoginViewPorts) {
    const actual = await vi.importActual<typeof import("@/platform/identity/login-view")>(
      "@/platform/identity/login-view",
    );
    identityPorts = ports;
    buildLoginView.mockImplementation(actual.buildLoginView);
  }

  /** No posting surface of any sign-in method: no form that posts, no Microsoft start, no fields. */
  function expectNoPostingSurface() {
    expect(document.querySelector("form")).toBeNull();
    expect(screen.queryByLabelText("Work email")).toBeNull();
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(screen.queryByText("Sign in with Microsoft")).toBeNull();
  }

  // #590: the form the page renders, sent to the real handler, then the page its answer leads to.
  it("known, unknown and badly formed reset addresses all lead to the same check-email page, with no address in the URL", async () => {
    const known = "worker@company1.test";
    const sent: string[] = [];
    const resetPorts: PasswordResetPorts = {
      now: () => NOW,
      signingSecret: () => SECRET,
      findHost: async () => ({ organisationId: C1, organisationStatus: "active" }),
      rateLimitKey: async ({ host, material }) => `${host}|${material}`,
      allowIpRequest: async () => true,
      allowEmailRequest: async () => true,
      allowRequest: async () => true,
      // The provider refuses a repeat email only when the address has an account (#764).
      sendPasswordRecovery: async ({ email }) => {
        sent.push(email);
        return email === known ? "throttled" : "accepted";
      },
      revokeUserSessions: async () => true,
    };
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await useRealGate(fakePorts());
      const pages: string[] = [];
      const locations: string[] = [];
      for (const address of [known, "nobody@example.test", "not-an-address"]) {
        await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });
        const field = screen.getByLabelText("Email address") as HTMLInputElement;
        field.value = address;
        const form = field.closest("form")!;
        const url = new URL(form.getAttribute("action")!, "https://company1.terraoi.app");
        expect(url.href).toBe("https://company1.terraoi.app/auth/password-reset");
        const body = new URLSearchParams([...new FormData(form)].map(([name, value]) => [name, String(value)]));
        const response = await handlePasswordResetRequest({
          request: new Request(url, {
            method: form.method,
            headers: { origin: url.origin, "content-type": "application/x-www-form-urlencoded" },
            body: body.toString(),
          }),
          ports: resetPorts,
        });
        expect(response.status).toBe(303);
        const location = new URL(response.headers.get("location")!);
        locations.push(location.href);
        cleanup();
        await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" }, location.searchParams.get("outcome")!);
        pages.push(document.body.innerHTML);
        expect(screen.getByRole("heading", { name: "Check your email" })).toBeTruthy();
        cleanup();
      }
      expect(sent).toEqual([known, "nobody@example.test"]);
      expect(locations).toEqual(Array(3).fill("https://company1.terraoi.app/login?outcome=link_sent"));
      expect(new Set(pages).size).toBe(1);
    } finally {
      log.mockRestore();
    }
  });

  const microsoftForm = () => document.querySelector('form[action="/auth/entra"]');

  // #557: the button is a POST form behind this host's CSRF token, and shows only on the read's yes.
  it("posts Microsoft sign-in to /auth/entra with the CSRF token the email form carries", async () => {
    const asked: string[] = [];
    await useRealGate(fakePorts({ entraSignInAvailable: async (host) => { asked.push(host); return true; } }));
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app", host: "company2.terraoi.app", "x-forwarded-host": "company2.terraoi.app" });
    const form = microsoftForm();
    expect(form?.getAttribute("method")).toBe("post");
    expect(form?.contains(screen.getByRole("button", { name: "Sign in with Microsoft" }))).toBe(true);
    const token = (form?.querySelector('input[name="csrf_token"]') as HTMLInputElement | null)?.value;
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    const emailForm = screen.getByLabelText("Work email").closest("form");
    expect((emailForm?.querySelector('input[name="csrf_token"]') as HTMLInputElement | null)?.value).toBe(token);
    expect([...(form?.querySelectorAll("input") ?? [])].map((input) => input.name)).toEqual(["csrf_token"]);
    expect(asked).toEqual(["company1.terraoi.app"]);
  });

  it.each([
    ["the tenant has no issuers", async () => false],
    ["the read fails", async () => { throw new Error("read down"); }],
  ] satisfies Array<[string, () => Promise<boolean>]>)("hides Microsoft when %s, and keeps the other methods", async (_name, entraSignInAvailable) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await useRealGate(fakePorts({ entraSignInAvailable }));
      await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });
      expect(screen.queryByText("Sign in with Microsoft")).toBeNull();
      expect(microsoftForm()).toBeNull();
      expect(screen.getByLabelText("Work email")).toBeTruthy();
      expect(screen.getByLabelText("Password")).toBeTruthy();
      expect(screen.getByRole("status").textContent).toBe("");
    } finally {
      log.mockRestore();
    }
  });

  it.each([
    ["an unknown host", "nosuch.terraoi.app", {}],
    ["no CSRF token", "company1.terraoi.app", { signingSecret: () => null }],
  ] satisfies Array<[string, string, Partial<LoginViewPorts>]>)("hides Microsoft for %s, even if the read would say yes", async (_name, host, overrides) => {
    await useRealGate(fakePorts({ entraSignInAvailable: async () => true, ...overrides }));
    await renderPage({ [ROUTED_HOST_HEADER]: host });
    expectNoPostingSurface();
  });

  it("a missing proxy stamp fails closed as unknown_address through the real gate", async () => {
    await useRealGate(fakePorts());
    await renderPage({});
    expect(screen.getByRole("heading", { name: "Workspace not found" })).toBeTruthy();
    expectNoPostingSurface();
  });

  it("a forged ?outcome=not_a_member with no session shows the sign-in form, not no-access", async () => {
    await useRealGate(fakePorts());
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" }, "not_a_member");
    expect(screen.queryByRole("heading", { name: "No access" })).toBeNull();
    expect(screen.getByRole("heading", { name: /^Sign in to / })).toBeTruthy();
    expect(screen.getByLabelText("Work email").closest("form")?.getAttribute("action")).toBe("/auth/magic-link");
  });

  it("a live session with no membership row is what reaches no-access, which offers only sign-out (#551)", async () => {
    const store = memoryStore();
    const session = await issueSession({
      userId: OUTSIDER,
      host: "company1.terraoi.app",
      now: NOW,
      secureTransport: true,
      store,
      cipher: createTokenCipher(CIPHER),
      tokens: { accessToken: "synthetic-access-token", refreshToken: "synthetic-refresh-token", expiresAt: NOW + 3600 },
    });
    await useRealGate(fakePorts({ sessionStore: () => store }));
    await renderPage({
      [ROUTED_HOST_HEADER]: "company1.terraoi.app",
      cookie: `${session.cookie.name}=${session.cookie.value}`,
    });
    expect(screen.getByRole("heading", { name: "No access" })).toBeTruthy();
    expect(screen.queryByLabelText("Work email")).toBeNull();
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(screen.queryByText("Sign in with Microsoft")).toBeNull();
    expect([...document.querySelectorAll("form")].map((form) => form.getAttribute("action"))).toEqual(["/auth/sign-out"]);

    // The page's own token ends the session, and the browser is sent back to sign in.
    const csrf = (document.querySelector('input[name="csrf_token"]') as HTMLInputElement).value;
    const response = await handleSignOut({
      request: new Request("https://company1.terraoi.app/auth/sign-out", {
        method: "POST",
        headers: {
          origin: "https://company1.terraoi.app",
          "content-type": "application/x-www-form-urlencoded",
          cookie: `${session.cookie.name}=${session.cookie.value}`,
        },
        body: new URLSearchParams({ csrf_token: csrf }).toString(),
      }),
      ports: fakePorts({ sessionStore: () => store }),
    });
    expect(response.status).toBe(303);
    expect((await store.find({ sessionKey: session.sessionKey, host: "company1.terraoi.app", now: NOW }))?.revokedAt).toBe(NOW);
  });

  it("a host lookup failure renders unavailable with no form that would post into it", async () => {
    await useRealGate(
      fakePorts({
        findHost: async () => {
          throw new Error("database down");
        },
      }),
    );
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });
    expect(screen.getByRole("status").textContent).toMatch(/temporarily unavailable/i);
    expectNoPostingSurface();
  });

  it("a live session whose membership read fails still offers the form, so the user can sign in again", async () => {
    // An expired session JWT makes the membership read fail while the host read works; the sign-in
    // POST reads only the host, so withholding the form here would lock the user out for the session.
    const store = memoryStore();
    const session = await issueSession({
      userId: OUTSIDER,
      host: "company1.terraoi.app",
      now: NOW,
      secureTransport: true,
      store,
      cipher: createTokenCipher(CIPHER),
      tokens: { accessToken: "synthetic-access-token", refreshToken: "synthetic-refresh-token", expiresAt: NOW + 3600 },
    });
    await useRealGate(
      fakePorts({
        sessionStore: () => store,
        findMembership: async () => {
          throw new Error("JWT expired");
        },
      }),
    );
    await renderPage({
      [ROUTED_HOST_HEADER]: "company1.terraoi.app",
      cookie: `${session.cookie.name}=${session.cookie.value}`,
    });
    expect(screen.getByRole("status").textContent).toMatch(/temporarily unavailable/i);
    const form = screen.getByLabelText("Work email").closest("form");
    expect(form?.getAttribute("action")).toBe("/auth/magic-link");
    expect((form?.querySelector('input[name="csrf_token"]') as HTMLInputElement | null)?.value).toMatch(
      /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
    );
  });

  // `completeMagicLink` refuses with `unavailable` when the store or the cipher is missing, so a form
  // here would only send a link whose callback is known to fail.
  it.each([
    ["no session store", { sessionStore: () => null }],
    ["no token cipher", { tokenCipher: () => null }],
  ] satisfies Array<[string, Partial<LoginViewPorts>]>)(
    "an unwired sign-in carrier (%s) renders unavailable with no form",
    async (_name, overrides) => {
      await useRealGate(fakePorts(overrides));
      await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });
      expect(screen.getByRole("status").textContent).toMatch(/temporarily unavailable/i);
      expectNoPostingSurface();
    },
  );

  it("an untrusted ?outcome=unavailable on a healthy host still offers the form", async () => {
    await useRealGate(fakePorts());
    await renderPage({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" }, "unavailable");
    expect(screen.getByRole("status").textContent).toMatch(/temporarily unavailable/i);
    const form = screen.getByLabelText("Work email").closest("form");
    expect(form?.getAttribute("action")).toBe("/auth/magic-link");
    expect((form?.querySelector('input[name="csrf_token"]') as HTMLInputElement | null)?.value).toMatch(
      /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/,
    );
  });
});
