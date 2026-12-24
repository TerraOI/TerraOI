// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  NO_AUDIENCE_MESSAGE,
  PROPOSED_TEXT_MAX,
  SUBMIT_HINT,
  SUBMISSION_FAILED_MESSAGE,
  SubmissionReview,
  type AudienceOption,
  type CitedSource,
  type SubmissionReviewProps,
} from "./submission-review";

afterEach(cleanup);

const SOURCES: CitedSource[] = [
  { title: "UAV Wind Limits", locator: "section 4.2" },
  { title: "Site A Survey Notes", locator: "page 7" },
];
// The server's containment decision (FAQ-0018): a Site A source rules out the tenant-wide audience.
const AUDIENCES: AudienceOption[] = [
  { id: "aud-site-a", label: "Site A team", allowed: true },
  {
    id: "aud-company",
    label: "Whole company",
    allowed: false,
    refusedReason: "A cited source is limited to one project",
  },
];

function setup(props: Partial<SubmissionReviewProps> = {}) {
  const onSubmit = vi.fn(async () => ({ ok: true as const }));
  const view = render(<SubmissionReview
      sources={SOURCES}
      audiences={AUDIENCES}
      proposedText="Fly below 12 m/s."
      onProposedTextChange={() => undefined}
      onSubmit={onSubmit}
      {...props}
    />);
  return { onSubmit, container: view.container };
}

const submitButton = () => screen.getByRole("button", { name: "Submit for review" }) as HTMLButtonElement;
const confirmBox = () => screen.getByRole("checkbox") as HTMLInputElement;

describe("SubmissionReview (T-302)", () => {
  it("shows each cited source by title and locator", () => {
    setup();
    expect(screen.getByText("UAV Wind Limits (section 4.2)")).toBeTruthy();
    expect(screen.getByText("Site A Survey Notes (page 7)")).toBeTruthy();
  });

  it("lets an option the server allowed be picked, confirmed and submitted", async () => {
    const { onSubmit } = setup();
    expect(submitButton().disabled).toBe(true);
    expect(confirmBox().disabled).toBe(true);

    fireEvent.click(screen.getByLabelText("Site A team"));
    expect(submitButton().disabled).toBe(true);
    fireEvent.click(confirmBox());
    expect(submitButton().disabled).toBe(false);

    fireEvent.click(submitButton());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(1));
    expect(onSubmit).toHaveBeenCalledWith({ audienceId: "aud-site-a" });
    expect(await screen.findByText(/Submitted/)).toBeTruthy();
  });

  it("disables an option the server refused, shows its reason, and cannot submit it", () => {
    const { onSubmit } = setup();
    const wide = screen.getByLabelText(/Whole company/) as HTMLInputElement;
    expect(wide.disabled).toBe(true);
    expect(screen.getByText(/A cited source is limited to one project/)).toBeTruthy();
    fireEvent.click(wide);
    expect(submitButton().disabled).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("treats a missing or non-boolean `allowed` as not allowed (fail-closed)", () => {
    const odd = [
      { id: "aud-missing", label: "Missing flag" },
      { id: "aud-string", label: "String flag", allowed: "true" },
      { id: "aud-one", label: "Numeric flag", allowed: 1 },
    ] as unknown as AudienceOption[];
    const { onSubmit } = setup({ audiences: odd });
    for (const label of ["Missing flag", "String flag", "Numeric flag"]) {
      const input = screen.getByLabelText(new RegExp(label)) as HTMLInputElement;
      expect(input.disabled).toBe(true);
      fireEvent.click(input);
    }
    expect(submitButton().disabled).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    expect(screen.getByText(NO_AUDIENCE_MESSAGE)).toBeTruthy();
  });

  it("shows the server's refusal when no audience can be justified", () => {
    const refusal = "Your answer cites sources from more than one project";
    const { onSubmit } = setup({
      audiences: AUDIENCES.map((option) => ({ ...option, allowed: false })),
      refusal,
    });
    expect(screen.getByText(refusal)).toBeTruthy();
    expect(screen.getByLabelText(/Site A team/).matches(":disabled")).toBe(true);
    expect(submitButton().disabled).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("refuses every option while a server refusal is present, even one marked allowed", () => {
    setup({ refusal: "Your answer cites sources from more than one project" });
    expect(screen.getByLabelText(/Site A team/).matches(":disabled")).toBe(true);
  });

  it("never renders cited source ids or audience ids", () => {
    const sources = [
      { title: "UAV Wind Limits", locator: "section 4.2", id: "src-7f3a-secret" },
    ] as unknown as CitedSource[];
    const { container } = setup({ sources });
    fireEvent.click(screen.getByLabelText("Site A team"));
    fireEvent.click(confirmBox());
    expect(container.innerHTML).not.toMatch(/src-7f3a-secret|aud-site-a|aud-company/);
  });

  it("clears the confirmation when the audience changes", () => {
    setup({ audiences: [...AUDIENCES, { id: "aud-b", label: "Site B", allowed: true }] });
    fireEvent.click(screen.getByLabelText("Site A team"));
    fireEvent.click(confirmBox());
    fireEvent.click(screen.getByLabelText("Site B"));
    expect(confirmBox().checked).toBe(false);
    expect(submitButton().disabled).toBe(true);
  });

  it("cannot be submitted when no sources are cited", () => {
    setup({ sources: [] });
    expect(screen.getByText(/cites no sources/)).toBeTruthy();
    expect(screen.getByLabelText(/Site A team/).matches(":disabled")).toBe(true);
  });

  it("disables everything while pending", async () => {
    let release: (outcome: { ok: true }) => void = () => undefined;
    const onSubmit = vi.fn(() => new Promise<{ ok: true }>((resolve) => (release = resolve)));
    setup({ onSubmit });
    fireEvent.click(screen.getByLabelText("Site A team"));
    fireEvent.click(confirmBox());
    expect(screen.getByRole("status").textContent).toBe(""); // #659: mounted before its text
    fireEvent.click(submitButton());
    await waitFor(() => expect(screen.getByRole("status").textContent).toMatch(/Submitting/));
    expect(submitButton().disabled).toBe(true);
    fireEvent.click(submitButton());
    expect(onSubmit).toHaveBeenCalledTimes(1);
    release({ ok: true });
    await screen.findByText(/Submitted/);
  });

  it("shows safe text and allows a retry when the submit fails or throws", async () => {
    const onSubmit = vi
      .fn()
      .mockRejectedValueOnce(new Error("pg: relation knowledge_submissions secret-detail"))
      .mockResolvedValueOnce({ ok: false });
    setup({ onSubmit });
    fireEvent.click(screen.getByLabelText("Site A team"));
    fireEvent.click(confirmBox());
    fireEvent.click(submitButton());
    expect((await screen.findByRole("alert")).textContent).toBe(SUBMISSION_FAILED_MESSAGE);
    expect(document.body.textContent).not.toMatch(/secret-detail|pg:/);
    expect(submitButton().disabled).toBe(false);
    fireEvent.click(submitButton());
    await waitFor(() => expect(onSubmit).toHaveBeenCalledTimes(2));
  });

  const describedBy = (element: HTMLElement) =>
    (element.getAttribute("aria-describedby") ?? "").split(" ").filter(Boolean).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");

  it("ties the too-long message to the text box, and only while the text is too long (#744 N3)", () => {
    setup({ proposedText: "x".repeat(PROPOSED_TEXT_MAX + 1) });
    const box = screen.getByLabelText("Text to save");
    expect(box.getAttribute("aria-invalid")).toBe("true");
    expect(describedBy(box)).toBe(screen.getByRole("alert").textContent);
    cleanup();
    setup();
    expect(screen.getByLabelText("Text to save").hasAttribute("aria-invalid")).toBe(false);
    expect(screen.getByLabelText("Text to save").hasAttribute("aria-describedby")).toBe(false);
  });

  it("says why the submit button is disabled, step by step, and says nothing once it can be used (#744 N3)", () => {
    setup();
    expect(describedBy(submitButton())).toBe(SUBMIT_HINT.chooseAudience);
    fireEvent.click(screen.getByLabelText("Site A team"));
    expect(describedBy(submitButton())).toBe(SUBMIT_HINT.confirmAudience);
    fireEvent.click(confirmBox());
    expect(submitButton().disabled).toBe(false);
    expect(submitButton().hasAttribute("aria-describedby")).toBe(false);
    cleanup();
    setup({ proposedText: "  " });
    expect(describedBy(submitButton())).toBe(SUBMIT_HINT.noText);
    cleanup();
    setup({ proposedText: "x".repeat(PROPOSED_TEXT_MAX + 1) });
    expect(describedBy(submitButton())).toBe(SUBMIT_HINT.tooLong);
    cleanup();
    setup({ refusal: "The cited sources span two projects." });
    expect(describedBy(submitButton())).toBe(SUBMIT_HINT.cannotSave);
  });

  describe("focus after a failed submit (#836)", () => {
    /** A submit that has not answered yet. Disabled controls lose focus at the next frame, as in a browser. */
    function heldSubmit() {
      let answer: (outcome: { ok: boolean }) => void = () => undefined;
      let fail: (reason: unknown) => void = () => undefined;
      const onSubmit = vi.fn(
        () =>
          new Promise<{ ok: boolean }>((resolve, reject) => {
            answer = resolve;
            fail = reject;
          }) as Promise<{ ok: true } | { ok: false }>,
      );
      setup({ onSubmit });
      fireEvent.click(screen.getByLabelText("Site A team"));
      fireEvent.click(confirmBox());
      return { onSubmit, answer: (o: { ok: boolean }) => answer(o), fail: (r: unknown) => fail(r) };
    }
    const focusLost = () => waitFor(() => expect(document.activeElement).toBe(document.body));

    it("moves focus to the error when the submit fails and focus is on the page body", async () => {
      const save = heldSubmit();
      submitButton().focus();
      fireEvent.click(submitButton());
      await focusLost();
      save.answer({ ok: false });
      const alert = await screen.findByRole("alert");
      await waitFor(() => expect(document.activeElement).toBe(alert));
    });

    it("moves focus to the error when the submit throws and focus is on the page body", async () => {
      const save = heldSubmit();
      confirmBox().focus();
      fireEvent.submit(screen.getByRole("form", { name: "Save as knowledge" }));
      await focusLost();
      save.fail(new Error("offline"));
      const alert = await screen.findByRole("alert");
      await waitFor(() => expect(document.activeElement).toBe(alert));
    });

    it("never takes focus from where the employee moved it during a submit", async () => {
      const save = heldSubmit();
      const elsewhere = document.body.appendChild(document.createElement("input"));
      try {
        submitButton().focus();
        fireEvent.click(submitButton());
        await focusLost();
        elsewhere.focus();
        save.answer({ ok: false });
        await screen.findByRole("alert");
        await waitFor(() => expect(submitButton().disabled).toBe(false));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(document.activeElement).toBe(elsewhere);
      } finally {
        elsewhere.remove();
      }
    });
  });

  it("honours disabled", () => {
    setup({ disabled: true });
    expect(screen.getByLabelText("Site A team").matches(":disabled")).toBe(true);
    expect(submitButton().disabled).toBe(true);
  });
});
