// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("next/font/google", () => ({
  Inter: () => ({ className: "inter-cls", variable: "inter-var" }),
}));

import { company1Customer } from "@/components/auth/fixtures";
import { CUSTOMER_HOST, customerLoaded } from "@/components/brand/customer-mode-fixtures";
import { scanCustomerModePage } from "@/components/brand/customer-mode-scan";
import { TenantShell } from "@/components/tenant-shell/tenant-shell";

import { ChatPanel } from "./chat-panel";

/**
 * T-204's "chat empty/error" surfaces in `customer` mode, inside the tenant shell they render in:
 * the #65 remove-then-scan check (ADR-0004 §7 "Test rule") finds no provider identity outside the
 * marked islands, and the shell's routing island shows the real host.
 */

const TENANT_HOST = CUSTOMER_HOST;
const EXPERTS = [{ key: "gpr-field-officer", label: "gpr-field-officer" }];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("chat in customer mode (#65 remove-then-scan)", () => {
  it("the empty chat names no provider outside the islands and shows the host", () => {
    const { container } = render(
      <TenantShell brand={company1Customer} host={TENANT_HOST}>
        <ChatPanel experts={[]} />
      </TenantShell>,
    );
    // No message in the chat; the shell's own menu is a list too, outside <main>.
    expect(screen.getByRole("main").querySelectorAll("li")).toHaveLength(0);
    expect(scanCustomerModePage(customerLoaded(), "chatEmpty", container)).toEqual({ ok: true, reasons: [] });
  });

  it("a failed answer names no provider outside the islands and shows the host", async () => {
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ message: "The assistant could not answer just now." }), {
          status: 503,
          headers: { "content-type": "application/json" },
        }),
    );
    const { container } = render(
      <TenantShell brand={company1Customer} host={TENANT_HOST}>
        <ChatPanel experts={EXPERTS} />
      </TenantShell>,
    );
    fireEvent.change(container.querySelector("textarea") as HTMLTextAreaElement, { target: { value: "q?" } });
    fireEvent.click(container.querySelector('button[type="submit"]') as HTMLButtonElement);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("The assistant could not answer just now."));
    expect(scanCustomerModePage(customerLoaded(), "chatError", container)).toEqual({ ok: true, reasons: [] });
  });

  it("the same chat without the host fails the routing assertion", () => {
    const { container } = render(
      <TenantShell brand={company1Customer}>
        <ChatPanel experts={[]} />
      </TenantShell>,
    );
    expect(scanCustomerModePage(customerLoaded(), "chatEmpty", container)).toEqual({
      ok: false,
      reasons: ["no routing island showing the host"],
    });
  });
});
