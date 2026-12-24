// @vitest-environment jsdom
import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ROUTED_HOST_HEADER } from "@/platform/tenancy/page-host";
import type { AdminMembersView } from "@/platform/tenancy/admin-service";

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" }),
}));
vi.mock("next/navigation", () => ({
  redirect: (location: string) => {
    throw new Error(`NEXT_REDIRECT:${location}`);
  },
  // The invite form on this page refreshes the route after a successful invite.
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    throw new Error("no Cloudflare context in tests");
  },
}));

const buildAdminMembersView = vi.fn<() => Promise<AdminMembersView>>();
vi.mock("@/platform/tenancy/admin-service", async () => ({
  ...(await vi.importActual<typeof import("@/platform/tenancy/admin-service")>(
    "@/platform/tenancy/admin-service",
  )),
  buildAdminMembersView: () => buildAdminMembersView(),
}));

import AdminMembersPage from "./page";

const EMPTY_COPY = "No pending invitations.";
/** The owner's wording on #558. It is fixed, so it says nothing about what happened to the email. */
const RESEND_HINT = "If they haven't received it, check the address and send the invitation again.";

type Ready = Extract<AdminMembersView, { kind: "ready" }>;

async function renderWith(invitations: Ready["invitations"]) {
  buildAdminMembersView.mockResolvedValue({
    kind: "ready",
    host: "company1.terraoi.app",
    csrfToken: "csrf-token-1",
    invitations,
  });
  render(await AdminMembersPage());
  return within(screen.getByRole("region", { name: "Invitations" }));
}

const ROW = {
  id: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
  email: "field.tech@company1.test",
  roleId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
  createdAt: "2026-12-10T14:05:00.123Z",
  expiresAt: "2026-12-17T14:05:00.123Z",
  expired: false,
};

afterEach(() => {
  cleanup();
  buildAdminMembersView.mockReset();
});

describe("AdminMembersPage invitations (T-202, #179 ruling)", () => {
  it("lists each invitation with its state and UTC dates, beside the existing forms", async () => {
    const section = await renderWith({
      kind: "listed",
      items: [
        ROW,
        { ...ROW, id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", email: "old@company1.test", expired: true },
      ],
    });

    const items = section.getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toContain("field.tech@company1.test");
    expect(items[0]?.textContent).toContain(ROW.roleId);
    expect(items[0]?.textContent).toContain("2026-12-10 14:05 UTC");
    expect(items[0]?.textContent).toContain("2026-12-17 14:05 UTC");
    expect(within(items[0]!).getByText("Pending")).toBeTruthy();
    expect(within(items[0]!).queryByText("Expired")).toBeNull();
    expect(within(items[1]!).getByText("Expired")).toBeTruthy();
    expect(within(items[1]!).queryByText("Pending")).toBeNull();
    // Read only: no resend or cancel is specified.
    expect(section.queryAllByRole("button")).toHaveLength(0);
    expect(screen.getByRole("button", { name: "Send invitation" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Grant role" })).toBeTruthy();
  });

  it("shows the fixed resend hint on every pending invitation, and not on an expired one (#558)", async () => {
    const section = await renderWith({
      kind: "listed",
      items: [
        ROW,
        { ...ROW, id: "ffffffff-ffff-4fff-8fff-ffffffffffff", email: "second@company1.test" },
        { ...ROW, id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee", email: "old@company1.test", expired: true },
      ],
    });

    const items = section.getAllByRole("listitem");
    expect(items.map((item) => within(item).queryAllByText(RESEND_HINT).length)).toEqual([1, 1, 0]);
  });

  it("says there are none only when the read returned none", async () => {
    const section = await renderWith({ kind: "listed", items: [] });
    expect(section.getByText(EMPTY_COPY)).toBeTruthy();
    expect(section.queryByRole("list")).toBeNull();
  });

  it.each(["no_access", "unavailable"] as const)(
    "%s shows the view's message and never the empty-list copy",
    async (kind) => {
      const section = await renderWith({ kind, message: `message for ${kind}` });
      expect(section.getByRole("status").textContent).toBe(`message for ${kind}`);
      expect(section.queryByText(EMPTY_COPY)).toBeNull();
      expect(section.queryByRole("list")).toBeNull();
    },
  );

  it("a caller with no access to the workspace gets the page refusal and no invitations section", async () => {
    buildAdminMembersView.mockResolvedValue({ kind: "no_access", message: "No access." });
    render(await AdminMembersPage());
    expect(screen.getByRole("status").textContent).toBe("No access.");
    expect(screen.queryByRole("region", { name: "Invitations" })).toBeNull();
  });
});
