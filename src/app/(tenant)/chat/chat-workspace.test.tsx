// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { answeredFixture, RUN_ID } from "@/platform/chat/chat-fixtures";
import { createFrameChannel, sseResponse } from "@/platform/chat/stream";

const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh }) }));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import { ChatWorkspace } from "./chat-workspace";
import { ConversationHistory } from "./history";

/**
 * #659 item 1 (T-203): the history list is server-rendered, so a conversation started on this page
 * appears only when the server renders again. The workspace asks for that once an answer is
 * delivered, and "New conversation" is always offered, even before there is any history.
 */

const EXPERTS = [{ key: "gpr-field-officer", label: "gpr-field-officer" }];

beforeEach(() => refresh.mockClear());
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function ask(view: { container: HTMLElement }) {
  fireEvent.change(view.container.querySelector("textarea") as HTMLTextAreaElement, { target: { value: "Was grid four surveyed twice?" } });
  fireEvent.click(view.container.querySelector('button[type="submit"]') as HTMLButtonElement);
}

it("gives the panel the question limit the server sent (#681)", () => {
  const view = render(<ChatWorkspace conversations={[]} experts={EXPERTS} notice={null} maxQuestionChars={5} />);
  fireEvent.change(view.container.querySelector("textarea") as HTMLTextAreaElement, { target: { value: "sixsix" } });
  expect(screen.getByText("6 of 5 characters")).toBeTruthy();
});

describe("conversation history (#659 item 1)", () => {
  it("offers New conversation even when there is no history yet", () => {
    render(<ConversationHistory conversations={[]} activeId={null} />);
    expect(screen.getByText("No conversations yet.")).toBeTruthy();
    const link = screen.getByRole("link", { name: "New conversation" });
    expect(link.getAttribute("href")).toBe("/chat");
    expect(link.getAttribute("aria-current")).toBe("page");
  });

  it("refreshes the server-rendered list once, after an answer is delivered", async () => {
    const channel = createFrameChannel();
    vi.stubGlobal("fetch", async () => sseResponse(channel).response);
    const view = render(<ChatWorkspace conversations={[]} experts={EXPERTS} notice={null} maxQuestionChars={2000} />);
    ask(view);
    // The question is shown and the stream is open: nothing is stored as an answer yet.
    await screen.findByText("Was grid four surveyed twice?");
    expect(refresh).not.toHaveBeenCalled();
    const answer = answeredFixture(RUN_ID);
    channel.push({ kind: "answer", answer, persisted: true });
    channel.close();
    await screen.findByText(answer.summary);
    await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    // The panel keeps its transcript across the refresh: its key does not change.
    expect(screen.getByText("Was grid four surveyed twice?")).toBeTruthy();
  });

  it("does not refresh after a failed ask", async () => {
    vi.stubGlobal("fetch", async () =>
      new Response(JSON.stringify({ ok: false, message: "The assistant could not answer just now." }), {
        status: 503,
        headers: { "content-type": "application/json" },
      }),
    );
    const view = render(<ChatWorkspace conversations={[]} experts={EXPERTS} notice={null} maxQuestionChars={2000} />);
    ask(view);
    await screen.findByText("The assistant could not answer just now.");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("does not refresh when the stream ends without an answer", async () => {
    const channel = createFrameChannel();
    vi.stubGlobal("fetch", async () => sseResponse(channel).response);
    const view = render(<ChatWorkspace conversations={[]} experts={EXPERTS} notice={null} maxQuestionChars={2000} />);
    ask(view);
    channel.close();
    await screen.findByText(/The connection stopped/);
    expect(refresh).not.toHaveBeenCalled();
  });
});
