// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("next/font/google", () => ({
  Inter: () => ({ className: "inter-cls", variable: "inter-var" }),
}));

import { SignInPage } from "./sign-in-page";
import { company1Powered } from "./fixtures";
import type { SignInPageProps } from "./types";

afterEach(cleanup);

const noop = () => {};

function props(overrides: Partial<SignInPageProps> = {}): SignInPageProps {
  return {
    brand: company1Powered,
    enabledMethods: ["microsoft", "magic_link", "password"],
    status: "idle",
    magicLinkAction: noop,
    passwordAction: noop,
    microsoftAction: "/auth/entra",
    ...overrides,
  };
}

/** True when a precedes b in document order. */
function precedes(a: Node, b: Node): boolean {
  return Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
}

describe("SignInPage methods", () => {
  it("renders Microsoft, divider, email and password in order when all are enabled", () => {
    render(<SignInPage {...props({ csrfToken: "csrf-abc" })} />);
    const microsoft = screen.getByRole("button", { name: "Sign in with Microsoft" });
    const divider = screen.getByText("or");
    const email = screen.getByLabelText("Work email");
    const password = screen.getByText("Use a password instead");
    expect(precedes(microsoft, divider)).toBe(true);
    expect(precedes(divider, email)).toBe(true);
    expect(precedes(email, password)).toBe(true);
  });

  it("hides the divider and Microsoft when only magic link is enabled", () => {
    render(<SignInPage {...props({ enabledMethods: ["magic_link"], csrfToken: "csrf-abc" })} />);
    expect(screen.queryByText("or")).toBeNull();
    expect(screen.queryByText("Sign in with Microsoft")).toBeNull();
    expect(screen.getByLabelText("Work email")).toBeTruthy();
  });

  // T-131 box 4: the password wiring is passed in, so only `enabledMethods` can keep the option out.
  it.each([
    ["a function action", noop],
    ["a string action", "/auth/password"],
  ] as const)("offers no password option when only magic link is enabled, even with %s wired", (_label, passwordAction) => {
    const { container } = render(
      <SignInPage {...props({ enabledMethods: ["magic_link"], passwordAction, csrfToken: "csrf-abc" })} />,
    );
    expect(screen.queryByText("Use a password instead")).toBeNull();
    expect(screen.queryByLabelText("Password")).toBeNull();
    expect(container.querySelector('input[type="password"]')).toBeNull();
    expect(container.querySelector('form[action="/auth/password"]')).toBeNull();
    // The magic-link form is the only form on the page: no Microsoft form, no password form.
    expect(container.querySelectorAll("form")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Sign in with Microsoft" })).toBeNull();
    expect(screen.queryByText("or")).toBeNull();
    expect(screen.getByLabelText("Work email")).toBeTruthy();
  });

  it("does not render a method whose action is missing", () => {
    render(<SignInPage {...props({ enabledMethods: ["magic_link", "password"], passwordAction: undefined })} />);
    expect(screen.queryByText("Use a password instead")).toBeNull();
    expect(screen.queryByLabelText("Password")).toBeNull();
  });

  it("defines the font variable the stylesheet reads on the page root, and no unused font", () => {
    const { container } = render(<SignInPage {...props()} />);
    const root = container.firstElementChild as HTMLElement;
    expect(root.classList.contains("inter-var")).toBe(true);
    expect(root.classList.contains("mono-var")).toBe(false);
  });

  it("applies brand colors as CSS variables only", () => {
    const { container } = render(<SignInPage {...props()} />);
    const root = container.firstElementChild as HTMLElement;
    expect(root.style.getPropertyValue("--primary")).toBe("#183B66");
    for (const el of container.querySelectorAll<HTMLElement>("*")) {
      expect(el.style.backgroundColor).toBe("");
    }
  });
});

describe("SignInPage password reset (#590)", () => {
  const wired = { passwordAction: "/auth/password", passwordResetAction: "/auth/password-reset", csrfToken: "csrf-abc" };
  const resetForm = (container: HTMLElement) => container.querySelector('form[action="/auth/password-reset"]');

  it("offers a closed 'Forgot password?' control after the password form, inside the same section", () => {
    render(<SignInPage {...props(wired)} />);
    const control = screen.getByText("Forgot password?");
    expect(control.tagName).toBe("SUMMARY");
    expect(control.closest("details")?.open).toBe(false);
    const passwordForm = screen.getByLabelText("Password").closest("form")!;
    expect(precedes(passwordForm, control)).toBe(true);
    expect(passwordForm.contains(control)).toBe(false);
    expect(passwordForm.closest("details")?.contains(control)).toBe(true);
  });

  it("asks only for the email address and posts it with the CSRF token", () => {
    const { container } = render(<SignInPage {...props(wired)} />);
    const form = resetForm(container)!;
    expect(form.getAttribute("method")).toBe("post");
    expect([...form.querySelectorAll("input")].map((input) => [input.name, input.type])).toEqual([
      ["csrf_token", "hidden"],
      ["email", "email"],
    ]);
    expect((form.querySelector('input[name="csrf_token"]') as HTMLInputElement).value).toBe("csrf-abc");
    const email = screen.getByLabelText("Email address");
    expect(form.contains(email)).toBe(true);
    expect(email.getAttribute("autocomplete")).toBe("username");
    expect((email as HTMLInputElement).required).toBe(true);
    expect(form.contains(screen.getByRole("button", { name: "Email me a reset link", hidden: true }))).toBe(true);
  });

  it.each([
    ["the password method is not enabled", { enabledMethods: ["magic_link"] }],
    ["the password action is missing", { passwordAction: undefined }],
    ["the reset action is missing", { passwordResetAction: undefined }],
    ["the CSRF token is missing", { csrfToken: undefined }],
    ["the reset action is off-site", { passwordResetAction: "//evil.example/x" }],
  ] satisfies Array<[string, Partial<SignInPageProps>]>)("renders no reset control when %s", (_name, overrides) => {
    const { container } = render(<SignInPage {...props({ ...wired, ...overrides })} />);
    expect(screen.queryByText("Forgot password?")).toBeNull();
    expect(screen.queryByLabelText("Email address")).toBeNull();
    expect(resetForm(container)).toBeNull();
    expect(container.innerHTML).not.toContain("evil.example");
  });
});

describe("SignInPage string actions", () => {
  it("posts Microsoft and both email forms to their routes with the CSRF field", () => {
    const { container } = render(
      <SignInPage
        {...props({ magicLinkAction: "/auth/magic-link", passwordAction: "/auth/password", csrfToken: "csrf-abc" })}
      />,
    );
    const forms = [...container.querySelectorAll("form")];
    expect(forms.map((f) => [f.getAttribute("action"), f.getAttribute("method")])).toEqual([
      ["/auth/entra", "post"],
      ["/auth/magic-link", "post"],
      ["/auth/password", "post"],
    ]);
    for (const form of forms) {
      expect((form.querySelector('input[name="csrf_token"]') as HTMLInputElement).value).toBe("csrf-abc");
    }
  });

  it("drops a refused action and the divider that would lead to it", () => {
    render(
      <SignInPage
        {...props({ magicLinkAction: "//evil.example", passwordAction: "https://x", csrfToken: "csrf-abc" })}
      />,
    );
    expect(screen.getByRole("button", { name: "Sign in with Microsoft" })).toBeTruthy();
    expect(screen.queryByText("or")).toBeNull();
    expect(screen.queryByLabelText("Work email")).toBeNull();
    expect(screen.queryByText("Use a password instead")).toBeNull();
  });

  it.each(["//evil.example", "https://x", "javascript:alert(1)", "auth/entra", ""])(
    "refuses the Microsoft action %j, and the divider below it",
    (microsoftAction) => {
      render(<SignInPage {...props({ microsoftAction, csrfToken: "csrf-abc" })} />);
      expect(screen.queryByText("Sign in with Microsoft")).toBeNull();
      expect(screen.queryByText("or")).toBeNull();
      expect(screen.getByLabelText("Work email")).toBeTruthy();
    },
  );

  it("renders no string-action form when the CSRF token is missing", () => {
    const { container } = render(
      <SignInPage {...props({ magicLinkAction: "/auth/magic-link", passwordAction: "/auth/password" })} />,
    );
    expect(container.querySelector("form")).toBeNull();
    expect(screen.queryByText("Sign in with Microsoft")).toBeNull();
    expect(screen.queryByText("or")).toBeNull();
  });
});
