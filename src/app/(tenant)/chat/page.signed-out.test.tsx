// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

/**
 * `/` on a live tenant sends everyone to `/chat`, so a visitor without a session lands here first.
 * They go on to `/login`, as `/forms` and `/admin` send them (#530); every other refusal stays on
 * the page's own notice, which names no tenant and offers no sign-in that could not help.
 */

const readChatPageState = vi.fn();
// As `next/navigation` does: `redirect` never returns.
const redirect = vi.fn((location: string): never => {
  throw new Error(`NEXT_REDIRECT:${location}`);
});

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({ redirect: (location: string) => redirect(location) }));
vi.mock("@/platform/chat/adapters", () => ({
  chatEnv: () => ({}),
  chatPostgrestBase: () => undefined,
  DEV_HOST_OPTIONS: {},
  readChatPageState: (...args: unknown[]) => readChatPageState(...args),
}));

import ChatPage from "./page";

afterEach(() => {
  cleanup();
  readChatPageState.mockReset();
  redirect.mockClear();
});

describe("chat page without a session", () => {
  it("sends a signed-out visitor to /login instead of a notice with no way forward", async () => {
    readChatPageState.mockResolvedValue({
      kind: "blocked",
      reason: "no_session",
      message: "Please sign in to continue.",
    });

    await expect(ChatPage()).rejects.toThrow("NEXT_REDIRECT:/login");

    expect(redirect).toHaveBeenCalledTimes(1);
    expect(redirect).toHaveBeenCalledWith("/login");
  });

  it.each([
    ["missing_host", "This address is not recognized."],
    ["not_a_member", "You do not have access to this workspace."],
    ["membership_not_active", "Your access to this workspace has ended."],
    ["backend_failure", "The service is temporarily unavailable. Please try again."],
  ])("keeps the notice for %s and does not redirect", async (reason, message) => {
    readChatPageState.mockResolvedValue({ kind: "blocked", reason, message });

    render(await ChatPage());

    expect(redirect).not.toHaveBeenCalled();
    expect(screen.getByRole("status").textContent).toBe(message);
  });
});
