// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { AnswerFeedback, CORRECTION_MAX } from "./feedback";

const RUN_ID = "85a00000-0000-4000-8000-000000000001";
const ANSWER = "Maximum sustained wind is 12 m/s [1].";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function stubFetch(handler: (body: Record<string, unknown>) => Response | Promise<Response>) {
  const calls: Array<{ url: string; init?: RequestInit; body: Record<string, unknown> }> = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    calls.push({ url, init, body });
    return handler(body);
  });
  return calls;
}

const saved = () => Response.json({ ok: true, message: "Thanks, your feedback was saved." });

function renderWithAnswer(props: Partial<React.ComponentProps<typeof AnswerFeedback>> = {}) {
  return render(
    <div>
      <p data-testid="answer">{ANSWER}</p>
      <AnswerFeedback runId={RUN_ID} {...props} />
    </div>,
  );
}

const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;

describe("AnswerFeedback (T-302 PR-2)", () => {
  it("one rating sends one request keyed to the run and leaves the answer untouched", async () => {
    const calls = stubFetch(saved);
    renderWithAnswer();
    const answerBefore = screen.getByTestId("answer");
    fireEvent.click(button("Useful"));

    await waitFor(() => expect(button("Useful").getAttribute("aria-pressed")).toBe("true"));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("/chat/feedback");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.body).toEqual({ runId: RUN_ID, kind: "useful" });
    expect(JSON.stringify(calls[0]?.body)).not.toMatch(/organisation|organization|tenant/i);
    expect(screen.getByTestId("answer")).toBe(answerBefore);
    expect(screen.getByTestId("answer").textContent).toBe(ANSWER);
  });

  it("Suggest correction sends its text with the rating and never into the answer", async () => {
    const calls = stubFetch(saved);
    renderWithAnswer();
    expect(screen.queryByLabelText("Your correction")).toBeNull();
    fireEvent.click(button("Suggest correction"));
    fireEvent.change(screen.getByLabelText("Your correction"), { target: { value: "  It is 10 m/s.  " } });
    fireEvent.click(button("Send correction"));

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.body).toEqual({ runId: RUN_ID, kind: "suggest_correction", correctionText: "It is 10 m/s." });
    await waitFor(() => expect(button("Suggest correction").getAttribute("aria-pressed")).toBe("true"));
    expect(screen.getByTestId("answer").textContent).toBe(ANSWER);
    expect(screen.getByTestId("answer").textContent).not.toContain("10 m/s.");
  });

  it("rating again updates which rating is shown as current", async () => {
    const calls = stubFetch(saved);
    renderWithAnswer();
    fireEvent.click(button("Useful"));
    await waitFor(() => expect(button("Useful").getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(button("Incorrect"));
    await waitFor(() => expect(button("Incorrect").getAttribute("aria-pressed")).toBe("true"));
    expect(button("Useful").getAttribute("aria-pressed")).toBe("false");
    expect(calls.map((c) => c.body.kind)).toEqual(["useful", "incorrect"]);
  });

  it("blocks empty and oversized correction text before any request", () => {
    const calls = stubFetch(saved);
    renderWithAnswer();
    fireEvent.click(button("Suggest correction"));
    const send = button("Send correction");
    expect(send.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Your correction"), { target: { value: "   " } });
    expect(send.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Your correction"), { target: { value: "x".repeat(CORRECTION_MAX + 1) } });
    expect(send.disabled).toBe(true);
    expect(screen.getByRole("alert").textContent).toContain("4000");
    fireEvent.click(send);
    expect(calls).toHaveLength(0);
    fireEvent.change(screen.getByLabelText("Your correction"), { target: { value: "x".repeat(CORRECTION_MAX) } });
    expect(send.disabled).toBe(false);
  });

  it("shows a pending state that disables every control while a request is in flight", async () => {
    let release: (r: Response) => void = () => undefined;
    stubFetch(() => new Promise<Response>((resolve) => (release = resolve)));
    renderWithAnswer();
    expect(screen.getByRole("status").textContent).toBe(""); // #659: mounted before its text
    fireEvent.click(button("Useful"));
    await waitFor(() => expect(button("Incorrect").disabled).toBe(true));
    expect(screen.getByRole("status").textContent).toContain("Saving");
    release(saved());
    await waitFor(() => expect(button("Incorrect").disabled).toBe(false));
  });

  it("a failure shows a safe failed state, keeps the previous rating, and leaks nothing", async () => {
    let first = true;
    stubFetch(() => {
      if (first) {
        first = false;
        return saved();
      }
      return Response.json({ ok: false, error: "unavailable", message: "SQLSTATE 42501 organisation org-1" }, { status: 503 });
    });
    renderWithAnswer();
    fireEvent.click(button("Useful"));
    await waitFor(() => expect(button("Useful").getAttribute("aria-pressed")).toBe("true"));
    fireEvent.click(button("Incorrect"));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe("Your feedback could not be saved. Please try again.");
    expect(document.body.textContent).not.toMatch(/SQLSTATE|org-1/);
    expect(button("Useful").getAttribute("aria-pressed")).toBe("true");
    expect(button("Incorrect").getAttribute("aria-pressed")).toBe("false");
  });

  it("a network error is a failed state, and a disabled component sends nothing", async () => {
    vi.stubGlobal("fetch", async () => {
      throw new Error("offline");
    });
    renderWithAnswer();
    fireEvent.click(button("Incorrect"));
    expect((await screen.findByRole("alert")).textContent).toContain("could not be saved");
    cleanup();

    const calls = stubFetch(saved);
    renderWithAnswer({ disabled: true });
    fireEvent.click(button("Useful"));
    expect(calls).toHaveLength(0);
    expect(button("Suggest correction").disabled).toBe(true);
  });

  it("under a refusal offers only Incorrect and Suggest correction, named, focusable and operable (#446)", async () => {
    const calls = stubFetch(saved);
    renderWithAnswer({ refused: true });
    const group = screen.getByRole("group", { name: "Rate this answer" });
    const buttons = within(group).getAllByRole("button") as HTMLButtonElement[];
    expect(buttons.map((b) => b.textContent)).toEqual(["Incorrect", "Suggest correction"]);
    for (const control of buttons) {
      // Native buttons in the tab order: Enter and Space activate them without any key handler.
      expect(control.tagName).toBe("BUTTON");
      expect(control.tabIndex).toBe(0);
      expect(control.getAttribute("aria-pressed")).toBe("false");
      control.focus();
      expect(document.activeElement).toBe(control);
    }

    fireEvent.click(button("Incorrect"));
    expect(screen.getByRole("status").textContent).toContain("Saving");
    await waitFor(() => expect(button("Incorrect").getAttribute("aria-pressed")).toBe("true"));

    fireEvent.click(button("Suggest correction"));
    expect(button("Suggest correction").getAttribute("aria-expanded")).toBe("true");
    const field = screen.getByRole("textbox", { name: "Your correction" });
    field.focus();
    expect(document.activeElement).toBe(field);
    fireEvent.change(field, { target: { value: "The manual covers this." } });
    fireEvent.click(button("Send correction"));
    await waitFor(() => expect(button("Suggest correction").getAttribute("aria-pressed")).toBe("true"));
    expect(calls.map((c) => c.body)).toEqual([
      { runId: RUN_ID, kind: "incorrect" },
      { runId: RUN_ID, kind: "suggest_correction", correctionText: "The manual covers this." },
    ]);
  });

  it("returns focus to Suggest correction when a saved correction closes the editor under it", async () => {
    stubFetch(saved);
    renderWithAnswer();
    fireEvent.click(button("Suggest correction"));
    fireEvent.change(screen.getByLabelText("Your correction"), { target: { value: "It is 10 m/s." } });
    const send = button("Send correction");
    send.focus();
    fireEvent.click(send);

    await waitFor(() => expect(screen.queryByLabelText("Your correction")).toBeNull());
    // The effect that moves focus runs after the commit that removes the editor.
    await waitFor(() => expect(document.activeElement).toBe(button("Suggest correction")));
    expect(button("Suggest correction").getAttribute("aria-pressed")).toBe("true");
  });

  /** A save that has not answered yet. Disabled controls lose focus at the next frame, as in a browser. */
  function heldSave() {
    let answer: (response: Response) => void = () => {};
    stubFetch(() => new Promise<Response>((resolve) => { answer = resolve; }));
    return { answer: (response: Response) => answer(response) };
  }
  const focusLost = () => waitFor(() => expect(document.activeElement).toBe(document.body));

  it("gives focus back to the rating that was pressed, after the save disabled it", async () => {
    const save = heldSave();
    renderWithAnswer();
    button("Incorrect").focus();
    fireEvent.click(button("Incorrect"));
    await focusLost();
    save.answer(saved());
    await waitFor(() => expect(button("Incorrect").getAttribute("aria-pressed")).toBe("true"));
    await waitFor(() => expect(document.activeElement).toBe(button("Incorrect")));
  });

  it("gives focus back to the correction when it fails, with the text kept", async () => {
    const save = heldSave();
    renderWithAnswer();
    fireEvent.click(button("Suggest correction"));
    const field = screen.getByLabelText("Your correction") as HTMLTextAreaElement;
    fireEvent.change(field, { target: { value: "It is 10 m/s." } });
    field.focus();
    fireEvent.click(button("Send correction"));
    await focusLost();
    save.answer(Response.json({ ok: false }, { status: 503 }));
    await screen.findByRole("alert");
    await waitFor(() => expect(document.activeElement).toBe(field));
    expect(field.value).toBe("It is 10 m/s.");
  });

  it("never takes focus from where the employee moved it during a save", async () => {
    const save = heldSave();
    renderWithAnswer();
    const elsewhere = document.body.appendChild(document.createElement("input"));
    try {
      fireEvent.click(button("Suggest correction"));
      fireEvent.change(screen.getByLabelText("Your correction"), { target: { value: "It is 10 m/s." } });
      button("Send correction").focus();
      fireEvent.click(button("Send correction"));
      await focusLost();
      elsewhere.focus();
      save.answer(saved());
      await waitFor(() => expect(screen.queryByLabelText("Your correction")).toBeNull());
      await screen.findByText("Thanks, your feedback was saved.");
      expect(document.activeElement).toBe(elsewhere);
    } finally {
      elsewhere.remove();
    }
  });

  it("offers no Save as knowledge control yet", () => {
    renderWithAnswer();
    expect(screen.queryByRole("button", { name: /save as knowledge/i })).toBeNull();
  });
});
