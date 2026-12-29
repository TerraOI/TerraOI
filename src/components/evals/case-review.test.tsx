// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  CaseReview,
  type CaseReviewCase,
  type CaseReviewDecision,
  type CaseReviewOutcome,
} from "./case-review";

afterEach(cleanup);

const draft: CaseReviewCase = {
  id: "11111111-1111-4111-8111-111111111111",
  revision: 3,
  question: "What is the minimum standoff for the GPR survey?",
  expectedAnswerPoints: ["Keep 2 m clear of the slab edge", "Re-check after rain"],
  sourceVersion: "Survey procedure, version 3",
  locator: "section 4.2, page 7",
  caseType: "answerable",
  dataClass: "internal",
  origin: "agent_drafted",
};

const pilotDraft: CaseReviewCase = {
  id: "22222222-2222-4222-8222-222222222222",
  revision: 3,
  question: "Which antenna frequency suits the slab scan?",
  expectedAnswerPoints: ["Use the 1.6 GHz antenna"],
  sourceVersion: "Antenna guide, version 2",
  locator: "table 3",
  caseType: "needs_clarification",
  dataClass: "client_confidential",
  origin: "pilot",
};

const ok = async (): Promise<CaseReviewOutcome> => ({ ok: true });

function setup(onDecide: (input: CaseReviewDecision) => Promise<CaseReviewOutcome>) {
  render(<CaseReview cases={[draft]} onDecide={onDecide} />);
}

describe("CaseReview (T-303)", () => {
  it("shows question, answer points, source version, locator and case type", () => {
    setup(ok);
    expect(screen.getByText(draft.question)).toBeTruthy();
    expect(screen.getByText("Keep 2 m clear of the slab edge")).toBeTruthy();
    expect(screen.getByText("Re-check after rain")).toBeTruthy();
    expect(screen.getByText("Survey procedure, version 3")).toBeTruthy();
    expect(screen.getByText("section 4.2, page 7")).toBeTruthy();
    expect(screen.getByText("answerable")).toBeTruthy();
    expect(document.body.textContent).not.toContain(draft.id);
  });

  it("shows each case's data class and origin", () => {
    setup(ok);
    expect(screen.getByText("Data class")).toBeTruthy();
    expect(screen.getByText("Internal")).toBeTruthy();
    expect(screen.getByText("Origin")).toBeTruthy();
    expect(screen.getByText("Agent drafted")).toBeTruthy();
  });

  it("shows a pilot draft with its origin and data class (#102)", () => {
    render(<CaseReview cases={[draft, pilotDraft]} onDecide={ok} />);
    const pilotCard = screen.getByText(pilotDraft.question).closest("li");
    expect(pilotCard).toBeTruthy();
    expect(pilotCard?.textContent).toContain("Pilot feedback");
    expect(pilotCard?.textContent).toContain("Client confidential");
  });

  it("never puts a case id into the rendered HTML, including label wiring", () => {
    const { container } = render(<CaseReview cases={[draft, pilotDraft]} onDecide={ok} />);
    expect(container.innerHTML).not.toContain(draft.id);
    expect(container.innerHTML).not.toContain(pilotDraft.id);
    const inputs = screen.getAllByLabelText("Reason for rejecting");
    expect(inputs).toHaveLength(2);
    expect(inputs[0]?.id).not.toBe(inputs[1]?.id);
  });

  it("approves without a reason and sends no reviewer identity or time", async () => {
    const onDecide = vi.fn(ok);
    setup(onDecide);
    expect(screen.getByRole("status").textContent).toBe(""); // #659: mounted before its text
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(onDecide).toHaveBeenCalledTimes(1));
    expect(onDecide).toHaveBeenCalledWith({ caseId: draft.id, revision: 3, decision: "approve" });
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Approved"));
  });

  it("requires a reason to reject, then sends it", async () => {
    const onDecide = vi.fn(ok);
    setup(onDecide);
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect((await screen.findByRole("alert")).textContent).toContain("reason");
    expect(onDecide).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Reason for rejecting"), {
      target: { value: "  Wrong section cited  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    await waitFor(() => expect(onDecide).toHaveBeenCalledTimes(1));
    expect(onDecide).toHaveBeenCalledWith({
      caseId: draft.id, revision: 3,
      decision: "reject",
      reason: "Wrong section cited",
    });
  });

  it("keeps a reason that is too long and says so, because a browser would cut a paste to fit", () => {
    const onDecide = vi.fn(ok);
    setup(onDecide);
    const reason = screen.getByLabelText<HTMLInputElement>("Reason for rejecting");
    expect(reason.hasAttribute("maxlength")).toBe(false);
    fireEvent.change(reason, { target: { value: "x".repeat(2001) } });
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(screen.getByRole("alert").textContent).toBe("Shorten the reason to at most 2,000 characters.");
    expect(document.activeElement).toBe(reason);
    expect(reason.value).toHaveLength(2001);
    expect(onDecide).not.toHaveBeenCalled();
    fireEvent.change(reason, { target: { value: ` ${"x".repeat(2000)} ` } });
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  it("disables both buttons while a decision is pending", async () => {
    let release: (value: CaseReviewOutcome) => void = () => undefined;
    const onDecide = vi.fn(
      () => new Promise<CaseReviewOutcome>((resolve) => (release = resolve)),
    );
    setup(onDecide);
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => {
      const buttons = screen.getAllByRole("button") as HTMLButtonElement[];
      expect(buttons).toHaveLength(2);
      expect(buttons.every((b) => b.disabled)).toBe(true);
    });
    release({ ok: true });
    await waitFor(() => expect(screen.getByRole("status").textContent).not.toBe(""));
  });

  it("shows only the safe message on failure and keeps the case open", async () => {
    const onDecide = vi.fn(
      async (): Promise<CaseReviewOutcome> => ({
        ok: false,
        message: "You do not have permission to perform this action in this workspace.",
      }),
    );
    setup(onDecide);
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect((await screen.findByRole("alert")).textContent).toContain("do not have permission");
    expect((screen.getByRole("button", { name: "Approve" }) as HTMLButtonElement).disabled).toBe(
      false,
    );
  });

  it("shows a generic error when onDecide throws", async () => {
    setup(async () => {
      throw new Error("postgrest 500 supabase internal");
    });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).not.toMatch(/postgrest|supabase|500/i);
    expect(alert.textContent).toContain("could not be saved");
  });

  describe("focus after a decision (#836, #874)", () => {
    /** A decision that has not answered yet. Disabled controls lose focus at the next frame, as in a browser. */
    function heldDecision() {
      let answer: (outcome: CaseReviewOutcome) => void = () => undefined;
      let fail: (reason: unknown) => void = () => undefined;
      const onDecide = vi.fn(
        () =>
          new Promise<CaseReviewOutcome>((resolve, reject) => {
            answer = resolve;
            fail = reject;
          }),
      );
      setup(onDecide);
      return { onDecide, answer: (o: CaseReviewOutcome) => answer(o), fail: (r: unknown) => fail(r) };
    }
    const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
    const focusLost = () => waitFor(() => expect(document.activeElement).toBe(document.body));

    it("moves focus to the error when the decision is refused and focus is on the page body", async () => {
      const decision = heldDecision();
      button("Approve").focus();
      fireEvent.click(button("Approve"));
      await focusLost();
      decision.answer({ ok: false, message: "Not now." });
      const alert = await screen.findByRole("alert");
      await waitFor(() => expect(document.activeElement).toBe(alert));
    });

    it("moves focus to the error when the decision fails and focus is on the page body", async () => {
      const decision = heldDecision();
      const reason = screen.getByLabelText("Reason for rejecting") as HTMLInputElement;
      fireEvent.change(reason, { target: { value: "Wrong section cited" } });
      button("Reject").focus();
      fireEvent.click(button("Reject"));
      await focusLost();
      decision.fail(new Error("offline"));
      const alert = await screen.findByRole("alert");
      await waitFor(() => expect(document.activeElement).toBe(alert));
      expect(reason.value).toBe("Wrong section cited");
    });

    it("moves focus to the error when the reason field lost focus and the decision is refused", async () => {
      const decision = heldDecision();
      const reason = screen.getByLabelText("Reason for rejecting") as HTMLInputElement;
      fireEvent.change(reason, { target: { value: "Wrong section cited" } });
      reason.focus();
      fireEvent.click(button("Reject"));
      await focusLost();
      decision.answer({ ok: false, message: "Not now." });
      const alert = await screen.findByRole("alert");
      await waitFor(() => expect(document.activeElement).toBe(alert));
    });

    it("never takes focus from where the reviewer moved it during a decision", async () => {
      const decision = heldDecision();
      const elsewhere = document.body.appendChild(document.createElement("input"));
      try {
        button("Approve").focus();
        fireEvent.click(button("Approve"));
        await focusLost();
        elsewhere.focus();
        decision.answer({ ok: false, message: "Not now." });
        await screen.findByRole("alert");
        await waitFor(() => expect(button("Approve").disabled).toBe(false));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(document.activeElement).toBe(elsewhere);
      } finally {
        elsewhere.remove();
      }
    });

    it.each([
      ["Approve", "Approved."],
      ["Reject", "Rejected."],
    ])("moves focus to the confirmation when %s succeeds and focus is on the page body", async (name, message) => {
      const decision = heldDecision();
      fireEvent.change(screen.getByLabelText("Reason for rejecting"), { target: { value: "Wrong section cited" } });
      button(name).focus();
      fireEvent.click(button(name));
      await focusLost();
      decision.answer({ ok: true });
      const confirmation = await screen.findByText(message);
      await waitFor(() => expect(document.activeElement).toBe(confirmation));
      // Announced once: by the one status region, with no alert or second region of its own.
      expect(screen.getAllByRole("status")).toHaveLength(1);
      expect(screen.getByRole("status").contains(confirmation)).toBe(true);
      expect(confirmation.getAttribute("role")).toBeNull();
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("never takes focus from where the reviewer moved it when the decision succeeds", async () => {
      const decision = heldDecision();
      const elsewhere = document.body.appendChild(document.createElement("input"));
      try {
        button("Approve").focus();
        fireEvent.click(button("Approve"));
        await focusLost();
        elsewhere.focus();
        decision.answer({ ok: true });
        await screen.findByText("Approved.");
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(document.activeElement).toBe(elsewhere);
      } finally {
        elsewhere.remove();
      }
    });
  });

  it("shows an empty state when there is nothing to review", () => {
    render(<CaseReview cases={[]} onDecide={ok} />);
    expect(screen.getByText(/No cases are waiting/)).toBeTruthy();
  });
});

describe("CaseReview focus and blocked cases (T-303 page)", () => {
  it("moves focus to the outcome, and to the reason field when the reason is missing", async () => {
    setup(async () => {
      (document.activeElement as HTMLElement | null)?.blur();
      return ok();
    });
    fireEvent.click(screen.getByRole("button", { name: "Reject" }));
    const reason = screen.getByLabelText("Reason for rejecting");
    await waitFor(() => expect(document.activeElement).toBe(reason));
    expect(reason.getAttribute("aria-invalid")).toBe("true");
    const describedBy = reason.getAttribute("aria-describedby")?.split(" ") ?? [];
    expect(describedBy.map((id) => document.getElementById(id)?.textContent).join(" ")).toContain("Give a reason");

    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await screen.findByText("Approved.");
    await waitFor(() => expect(document.activeElement?.textContent).toBe("Approved."));
  });

  it("moves focus to the error when the decision is refused", async () => {
    setup(async () => {
      (document.activeElement as HTMLElement | null)?.blur();
      return { ok: false, message: "Refused." };
    });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("alert")));
  });

  it("shows why a case cannot be decided, with no controls", () => {
    render(<CaseReview cases={[{ ...draft, decisionBlocked: "You drafted this case." }]} onDecide={ok} />);
    expect(screen.getByText("You drafted this case.")).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByLabelText("Reason for rejecting")).toBeNull();
  });
});
