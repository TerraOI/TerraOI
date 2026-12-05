// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

vi.mock("next/font/google", () => ({
  Inter: () => ({ className: "inter-cls", variable: "inter-var" }),
}));

import { company1Customer } from "@/components/auth/fixtures";
import { scanCustomerModePage } from "@/components/brand/customer-mode-scan";
import { TenantShell } from "@/components/tenant-shell/tenant-shell";
import { parseTenantBrand, type LoadedBrand } from "@/platform/branding/tenant-brand";

import { ChatPanel } from "./chat-panel";

/**
 * T-204's "chat empty/error" surfaces in `customer` mode, inside the tenant shell they render in:
 * the #65 remove-then-scan check (ADR-0004 §7 "Test rule") finds no provider identity outside the
 * marked islands, and the shell's routing island shows the real host.
 */

const TENANT_HOST = "company1.terraoi.app";
const EXPERTS = [{ key: "gpr-field-officer", label: "gpr-field-officer" }];

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** The validated customer-mode brand the scan reads its mode and host from (synthetic Company1). */
function customerLoaded(): LoadedBrand {
  const parsed = parseTenantBrand(TENANT_HOST, {
    mode: "customer",
    displayName: company1Customer.name,
    descriptor: "Operational Intelligence",
    tagline: company1Customer.tagline,
    primary: company1Customer.primary,
    onPrimary: company1Customer.onPrimary,
    accent: company1Customer.accent,
    showPoweredBy: false,
    supportLabel: company1Customer.supportLabel,
    reportOwner: "Company1",
    emailSenderName: "Company1 Workspace",
    documentPrefix: "C1OPS",
  });
  if (!parsed.ok) throw new Error(`fixture brand refused: ${parsed.reasons.join(", ")}`);
  return parsed.brand;
}

describe("chat in customer mode (#65 remove-then-scan)", () => {
  it("the empty chat names no provider outside the islands and shows the host", () => {
    const { container } = render(
      <TenantShell brand={company1Customer} host={TENANT_HOST}>
        <ChatPanel experts={[]} />
      </TenantShell>,
    );
    expect(container.querySelectorAll("li")).toHaveLength(0);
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
