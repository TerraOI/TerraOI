// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  SUBMISSION_FAILED_MESSAGE,
  SubmissionReview,
  type AudienceOption,
  type CitedSource,
  type SubmissionReviewProps,
} from "./submission-review";

afterEach(cleanup);

const SOURCES: CitedSource[] = [
  { title: "UAV Wind Limits", locator: "section 4.2", audienceBreadth: 2 },
  { title: "Site A Survey Notes", locator: "page 7", audienceBreadth: 1 },
];
const AUDIENCES: AudienceOption[] = [
  { id: "aud-site-a", label: "Site A team", breadth: 1 },
  { id: "aud-company", label: "Whole company", breadth: 3 },
];

function setup(props: Partial<SubmissionReviewProps> = {}) {
  const onSubmit = vi.fn(async () => ({ ok: true as const }));
  render(<SubmissionReview sources={SOURCES} audiences={AUDIENCES} onSubmit={onSubmit} {...props} />);
  return onSubmit;
}

const submitButton = () => screen.getByRole("button", { name: "Submit for review" }) as HTMLButtonElement;
const confirmBox = () => screen.getByRole("checkbox") as HTMLInputElement;

describe("SubmissionReview (T-302)", () => {
  it("shows each cited source by title and locator", () => {
    setup();
    expect(screen.getByText("UAV Wind Limits (section 4.2)")).toBeTruthy();
    expect(screen.getByText("Site A Survey Notes (page 7)")).toBeTruthy();
  });

  it("keeps submit disabled until an audience is chosen and confirmed", async () => {
    const onSubmit = setup();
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

  it("refuses an audience wider than the narrowest cited source", () => {
    const onSubmit = setup();
    const wide = screen.getByLabelText(/Whole company/) as HTMLInputElement;
    expect(wide.disabled).toBe(true);
    fireEvent.click(wide);
    expect(submitButton().disabled).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("refuses an audience whose breadth is not a number, or when a source's breadth is not (fail-closed)", () => {
    const onSubmit = setup({ audiences: [{ id: "aud-nan", label: "Unknown reach", breadth: Number.NaN }] });
    const nan = screen.getByLabelText(/Unknown reach/) as HTMLInputElement;
    expect(nan.disabled).toBe(true);
    fireEvent.click(nan);
    expect(submitButton().disabled).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
    cleanup();

    setup({ sources: [...SOURCES, { title: "Odd", locator: "p 1", audienceBreadth: Number.NaN }] });
    expect(screen.getByLabelText(/Site A team/).matches(":disabled")).toBe(true);
  });

  it("clears the confirmation when the audience changes", () => {
    setup({ audiences: [...AUDIENCES, { id: "aud-b", label: "Site B", breadth: 1 }] });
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

  it("honours disabled", () => {
    setup({ disabled: true });
    expect(screen.getByLabelText("Site A team").matches(":disabled")).toBe(true);
    expect(submitButton().disabled).toBe(true);
  });
});
