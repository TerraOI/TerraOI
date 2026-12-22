// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import type { TenantContext } from "@/contracts/tenant-context";
import { answeredFixture, RUN_ID } from "@/platform/chat/chat-fixtures";
import type { StoredConversation } from "@/platform/chat/store";
import { createFrameChannel, sseResponse } from "@/platform/chat/stream";

/**
 * "New conversation" on `/chat` itself. The link goes to the address the employee is already on, so
 * the server renders the same page again and nothing in its output says the panel should start over.
 */

const CONVERSATION: StoredConversation = {
  id: "4a000000-0000-4000-8000-000000000001",
  expertKey: "gpr-field-officer",
  projectId: null,
  status: "open",
  createdAt: "2026-11-25 09:00:00+00",
  lastActivityAt: "2026-11-25 09:05:00+00",
};

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
// #659: the workspace refreshes the server-rendered history through the app router; no router is
// mounted in this test, so only `useRouter` is stood in for.
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock("@/platform/chat/adapters", () => ({
  chatEnv: () => ({}),
  chatPostgrestBase: () => undefined,
  DEV_HOST_OPTIONS: {},
  readChatPageState: async () => ({
    kind: "ready",
    context: { organisationId: "11111111-1111-4111-8111-111111111111" } as TenantContext,
    accessToken: null,
  }),
}));
vi.mock("@/platform/chat/conversation-list", () => ({
  chatHistoryStore: () => ({}),
  readChatHistory: async () => ({ conversations: [CONVERSATION], active: null, notice: null }),
}));
// As `next/link` does for an unmodified click on an in-app link: no document load, then `onNavigate`.
vi.mock("next/link", () => ({
  default: ({ href, children, onNavigate, ...rest }: { href: string; children: React.ReactNode; onNavigate?: () => void }) => (
    <a
      href={href}
      {...rest}
      onClick={(event) => {
        event.preventDefault();
        onNavigate?.();
      }}
    >
      {children}
    </a>
  ),
}));

import ChatPage from "./page";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("New conversation on /chat (no conversation open)", () => {
  it("drops the turns on screen and asks under a new conversation id, although the server's output is the same", async () => {
    const sent: Array<{ conversationId?: unknown }> = [];
    let channel = createFrameChannel();
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      sent.push(JSON.parse(String(init?.body)) as { conversationId?: unknown });
      return sseResponse(channel).response;
    });

    const view = render(await ChatPage());
    // The page has no expert catalog yet (#297), so the Ask button stays disabled: the form is
    // submitted directly, which is what the button does once an expert exists.
    const ask = (text: string) => {
      fireEvent.change(view.container.querySelector("textarea") as HTMLTextAreaElement, { target: { value: text } });
      fireEvent.submit(view.container.querySelector("form") as HTMLFormElement);
    };

    ask("Was grid four surveyed twice?");
    const answer = answeredFixture(RUN_ID);
    channel.push({ kind: "answer", answer, persisted: true });
    channel.close();
    await screen.findByText(answer.summary);

    fireEvent.click(screen.getByRole("link", { name: "New conversation" }));
    // The same address again: the server sends the same page, as a soft navigation does.
    view.rerender(await ChatPage());

    expect(screen.queryByText(answer.summary)).toBeNull();
    expect(screen.queryByText("Was grid four surveyed twice?")).toBeNull();

    channel = createFrameChannel();
    ask("And the reserve margin?");
    await waitFor(() => expect(sent).toHaveLength(2));
    expect(sent[1]?.conversationId).not.toBe(sent[0]?.conversationId);
    channel.close();
  });
});
