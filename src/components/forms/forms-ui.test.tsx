// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

import { SEEDED_FORM_TEMPLATE_ROWS } from "@/platform/forms/seeded-template-fixtures";
import { extractFormFields, mapFormTemplateRow } from "@/platform/forms/template-schema";

import { FormRenderer } from "./form-renderer";
import { FormTemplateList } from "./form-template-list";

const uavTemplate = mapFormTemplateRow(SEEDED_FORM_TEMPLATE_ROWS[0]!);
const gprTemplate = mapFormTemplateRow(SEEDED_FORM_TEMPLATE_ROWS[2]!);
const SUBMISSION_ID = "aa000000-0000-4000-8000-000000000001";
const SUPERSEDED_ID = "aa000000-0000-4000-8000-000000000000";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("FormTemplateList", () => {
  it("renders authorized templates with version, service, data class and link", () => {
    render(<FormTemplateList templates={[uavTemplate, gprTemplate]} />);

    expect(screen.getByRole("heading", { name: "Forms" })).toBeTruthy();
    expect(screen.getByText("UAV pre-flight check (synthetic)")).toBeTruthy();
    expect(screen.getByText("GPR field log (synthetic)")).toBeTruthy();

    const links = screen.getAllByRole("link", { name: /Open form/i });
    expect(links.map((el) => el.getAttribute("href"))).toEqual([
      `/forms/${uavTemplate.id}`,
      `/forms/${gprTemplate.id}`,
    ]);
  });

  it("renders an empty state when no templates are available", () => {
    render(<FormTemplateList templates={[]} />);
    expect(screen.getByText(/No forms are available/i)).toBeTruthy();
  });

  it("offers a Resume draft link per saved draft on its own template only (#220 N1)", () => {
    const draft = {
      id: SUBMISSION_ID,
      templateId: uavTemplate.id,
      templateVersion: "v1",
      revision: 1,
      values: {},
      supersedesSubmissionId: null,
      updatedAt: "2026-12-04T09:30:00.000Z",
    };
    render(<FormTemplateList templates={[uavTemplate, gprTemplate]} drafts={[draft]} />);

    const resume = screen.getAllByRole("link", { name: /Resume draft/i });
    expect(resume.map((el) => el.getAttribute("href"))).toEqual([`/forms/${uavTemplate.id}?draft=${SUBMISSION_ID}`]);
    expect(resume[0]?.textContent).toContain("2026-12-04 09:30 UTC");
  });
});

describe("FormRenderer", () => {
  it("renders fields in schema uiHints order and supports saving a draft then submitting", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, state: "draft", submissionId: SUBMISSION_ID, revision: 1 }), {
          status: 201,
          headers: { "content-type": "application/json" },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, state: "submitted", submissionId: SUBMISSION_ID }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <FormRenderer
        template={uavTemplate}
        fields={extractFormFields(uavTemplate)}
        csrfToken="csrf-123"
      />,
    );

    expect(screen.getByRole("heading", { name: uavTemplate.name })).toBeTruthy();
    expect(screen.getByText("Version v1")).toBeTruthy();

    const fieldNames = Array.from(document.querySelectorAll("form textarea, form input[type='number']")).map((el) =>
      el.getAttribute("name"),
    );
    expect(fieldNames).toEqual(["airframe_check", "battery_pct", "weather_notes"]);

    fireEvent.change(screen.getByLabelText(/airframe check/i), { target: { value: "Tether checked" } });
    fireEvent.change(screen.getByLabelText(/battery pct/i), { target: { value: "92" } });
    fireEvent.change(screen.getByLabelText(/weather notes/i), { target: { value: "Wind 4 m/s" } });

    expect(screen.getByRole("status").textContent).toBe(""); // #659: mounted before its text
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));

    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("Draft saved");
    });

    const firstBody = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(firstBody).toEqual({
      action: "draft",
      csrfToken: "csrf-123",
      templateId: uavTemplate.id,
      templateVersion: "v1",
      values: {
        airframe_check: "Tether checked",
        battery_pct: 92,
        weather_notes: "Wind 4 m/s",
      },
    });

    fireEvent.click(screen.getByRole("button", { name: "Submit form" }));

    await waitFor(() => {
      expect(screen.getByText(/Form submitted/i)).toBeTruthy();
    });

    const secondBody = JSON.parse(String(fetchMock.mock.calls[1]?.[1]?.body)) as Record<string, unknown>;
    expect(secondBody).toMatchObject({
      action: "submit",
      draft: { submissionId: SUBMISSION_ID, revision: 1 },
      templateId: uavTemplate.id,
      templateVersion: "v1",
    });

    // Once submitted, no in-place edit button; a linked correction link is offered instead.
    expect(screen.queryByRole("button", { name: "Save draft" })).toBeNull();
    const correctionLink = screen.getByRole("link", { name: /Create correction/i });
    expect(correctionLink.getAttribute("href")).toBe(`/forms/${uavTemplate.id}?supersedes=${SUBMISSION_ID}`);
  });

  it("shows correction context and surfaces server errors without clearing entered input", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: false,
          code: "tenancy",
          message: "You do not have permission to submit into this collection.",
        }),
        { status: 403, headers: { "content-type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <FormRenderer
        template={uavTemplate}
        fields={extractFormFields(uavTemplate)}
        csrfToken="csrf-123"
        supersedesSubmissionId={SUPERSEDED_ID}
      />,
    );

    expect(screen.getByText(new RegExp(SUPERSEDED_ID))).toBeTruthy();

    const airframeInput = screen.getByLabelText(/airframe check/i) as HTMLTextAreaElement;
    fireEvent.change(airframeInput, { target: { value: "Updated check" } });
    fireEvent.change(screen.getByLabelText(/battery pct/i), { target: { value: "88" } });
    fireEvent.change(screen.getByLabelText(/weather notes/i), { target: { value: "Dry" } });

    fireEvent.click(screen.getByRole("button", { name: "Submit form" }));

    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("permission");
    });
    expect(airframeInput.value).toBe("Updated check");
  });

  it("reopens a saved draft with its values and submits that draft without saving a new one (#220 N1)", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, state: "submitted", submissionId: SUBMISSION_ID }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <FormRenderer
        template={uavTemplate}
        fields={extractFormFields(uavTemplate)}
        csrfToken="csrf-123"
        initialValues={{ airframe_check: "Tether checked", battery_pct: 92, weather_notes: "Wind 4 m/s" }}
        draft={{ submissionId: SUBMISSION_ID, revision: 2 }}
      />,
    );

    expect((screen.getByLabelText(/airframe check/i) as HTMLTextAreaElement).value).toBe("Tether checked");
    expect((screen.getByLabelText(/battery pct/i) as HTMLInputElement).value).toBe("92");
    expect(screen.getByRole("status").textContent).toContain(SUBMISSION_ID);

    fireEvent.click(screen.getByRole("button", { name: "Submit form" }));
    await waitFor(() => {
      expect(screen.getByText(/Form submitted/i)).toBeTruthy();
    });
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({ action: "submit", draft: { submissionId: SUBMISSION_ID, revision: 2 } });
  });

  it("saving a reopened draft twice writes over it, each time at the revision it last saw (#677)", async () => {
    const saved = (revision: number) =>
      new Response(JSON.stringify({ ok: true, state: "draft", submissionId: SUBMISSION_ID, revision }), { status: 201 });
    const changed = "This draft was changed somewhere else. Open it again to see the latest version.";
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(saved(3))
      .mockResolvedValueOnce(saved(4))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: false, code: "draft_changed", message: changed }), { status: 409 }));
    vi.stubGlobal("fetch", fetchMock);
    render(
      <FormRenderer
        template={uavTemplate}
        fields={extractFormFields(uavTemplate)}
        csrfToken="csrf-123"
        initialValues={{ airframe_check: "Tether checked", battery_pct: 92, weather_notes: "Wind 4 m/s" }}
        draft={{ submissionId: SUBMISSION_ID, revision: 2 }}
      />,
    );
    const banner = () => screen.getByRole("status").textContent;
    for (const value of ["64", "65"]) {
      fireEvent.change(screen.getByLabelText(/battery pct/i), { target: { value } });
      expect(banner()).toBe("");
      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      await waitFor(() => expect(banner()).toContain("Draft saved"));
    }
    fireEvent.change(screen.getByLabelText(/battery pct/i), { target: { value: "66" } });
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    expect((await screen.findByRole("alert")).textContent).toBe(changed);
    expect(banner()).toBe("");
    expect((screen.getByLabelText(/battery pct/i) as HTMLInputElement).value).toBe("66");
    const sent = fetchMock.mock.calls.map(([, init]) => (JSON.parse(String((init as RequestInit).body)) as { draft: unknown }).draft);
    expect(sent).toEqual([2, 3, 4].map((revision) => ({ submissionId: SUBMISSION_ID, revision })));
  });

  it("an edit to a reopened draft submits the edited values, over the stored draft (#220 N1, #677)", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, state: "submitted", submissionId: SUPERSEDED_ID }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <FormRenderer
        template={uavTemplate}
        fields={extractFormFields(uavTemplate)}
        csrfToken="csrf-123"
        initialValues={{ airframe_check: "Tether checked", battery_pct: 92, weather_notes: "Wind 4 m/s" }}
        draft={{ submissionId: SUBMISSION_ID, revision: 2 }}
      />,
    );

    fireEvent.change(screen.getByLabelText(/battery pct/i), { target: { value: "64" } });
    fireEvent.click(screen.getByRole("button", { name: "Submit form" }));
    await waitFor(() => {
      expect(screen.getByText(/Form submitted/i)).toBeTruthy();
    });
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      action: "submit",
      draft: { submissionId: SUBMISSION_ID, revision: 2 },
      values: { airframe_check: "Tether checked", battery_pct: 64, weather_notes: "Wind 4 m/s" },
    });
  });

  describe("a draft id that arrives after the values changed", () => {
    const json = (body: unknown, status: number) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const SUBMITTED = { ok: true, state: "submitted", submissionId: SUPERSEDED_ID };
    const FILLED = { airframe_check: "Tether checked", battery_pct: 92, weather_notes: "Wind 4 m/s" };

    /** The first request is held open, so the test decides what happens before its response lands. */
    function renderWithHeldRequest() {
      let release!: (response: Response) => void;
      const fetchMock = vi
        .fn()
        .mockReturnValueOnce(new Promise<Response>((resolve) => (release = resolve)))
        .mockResolvedValueOnce(json(SUBMITTED, 200));
      vi.stubGlobal("fetch", fetchMock);
      render(
        <FormRenderer
          template={uavTemplate}
          fields={extractFormFields(uavTemplate)}
          csrfToken="csrf-123"
          initialValues={FILLED}
        />,
      );
      return { fetchMock, release: (response: Response) => release(response) };
    }

    const sentBody = (fetchMock: ReturnType<typeof vi.fn>, call: number) =>
      JSON.parse(String(fetchMock.mock.calls[call]?.[1]?.body)) as Record<string, unknown>;
    const idle = (name: string) =>
      waitFor(() => expect((screen.getByRole("button", { name }) as HTMLButtonElement).disabled).toBe(false));

    it("an edit made while a draft save is in flight is submitted, over the draft saved before it", async () => {
      const { fetchMock, release } = renderWithHeldRequest();

      fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      fireEvent.change(screen.getByLabelText(/battery pct/i), { target: { value: "64" } });
      release(json({ ok: true, state: "draft", submissionId: SUBMISSION_ID, revision: 1 }, 201));
      await idle("Save draft");
      // The saved draft holds 92; the screen says 64, so nothing claims the screen is saved.
      // #659: the region stays mounted; what must not appear is a "Draft saved" banner in it.
      const banner = screen.getByRole("status").textContent;

      fireEvent.click(screen.getByRole("button", { name: "Submit form" }));
      await waitFor(() => expect(screen.getByText(/Form submitted/i)).toBeTruthy());

      const body = sentBody(fetchMock, 1);
      expect(body).toMatchObject({
        action: "submit",
        draft: { submissionId: SUBMISSION_ID, revision: 1 },
        values: { ...FILLED, battery_pct: 64 },
      });
      expect(banner).toBe("");
    });

    it("a failed submit that left a draft behind is retried against that draft", async () => {
      const { fetchMock, release } = renderWithHeldRequest();

      fireEvent.click(screen.getByRole("button", { name: "Submit form" }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      release(json({ ok: false, code: "unavailable", message: "Try again.", draft: { submissionId: SUBMISSION_ID, revision: 1 } }, 503));
      await idle("Submit form");

      fireEvent.click(screen.getByRole("button", { name: "Submit form" }));
      await waitFor(() => expect(screen.getByText(/Form submitted/i)).toBeTruthy());
      expect(sentBody(fetchMock, 1)).toMatchObject({ action: "submit", draft: { submissionId: SUBMISSION_ID, revision: 1 } });
    });

    it("an edit made while that submit was in flight is submitted, over the draft it left behind", async () => {
      const { fetchMock, release } = renderWithHeldRequest();

      fireEvent.click(screen.getByRole("button", { name: "Submit form" }));
      await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
      fireEvent.change(screen.getByLabelText(/battery pct/i), { target: { value: "64" } });
      release(json({ ok: false, code: "unavailable", message: "Try again.", draft: { submissionId: SUBMISSION_ID, revision: 1 } }, 503));
      await idle("Submit form");

      fireEvent.click(screen.getByRole("button", { name: "Submit form" }));
      await waitFor(() => expect(screen.getByText(/Form submitted/i)).toBeTruthy());
      const body = sentBody(fetchMock, 1);
      expect(body).toMatchObject({
        action: "submit",
        draft: { submissionId: SUBMISSION_ID, revision: 1 },
        values: { ...FILLED, battery_pct: 64 },
      });
    });
  });

  it("moves focus to the confirmation that replaces the form, so it is read out (WCAG 4.1.3)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, state: "submitted", submissionId: SUBMISSION_ID }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    render(
      <FormRenderer
        template={uavTemplate}
        fields={extractFormFields(uavTemplate)}
        csrfToken="csrf-123"
        initialValues={{ airframe_check: "Tether checked", battery_pct: 92, weather_notes: "Wind 4 m/s" }}
      />,
    );
    // Nothing takes focus while the form is on screen.
    expect(document.activeElement).toBe(document.body);
    const submit = screen.getByRole("button", { name: "Submit form" });
    submit.focus();
    fireEvent.click(submit);

    // #659: the draft region is mounted too, so the confirmation is found by its text.
    const confirmation = await waitFor(() => {
      const found = screen.getAllByRole("status").find((el) => el.textContent?.includes("Form submitted"));
      expect(found).toBeDefined();
      return found as HTMLElement;
    });
    await waitFor(() => expect(document.activeElement).toBe(confirmation));
    // Focusable by script only: it is not a stop in the tab order.
    expect(confirmation.getAttribute("tabindex")).toBe("-1");
  });

  it("keeps text over a field's limit, sends nothing and says so, because a browser would cut a paste to fit", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const template = {
      ...uavTemplate,
      jsonSchema: { type: "object", properties: { site: { type: "string", maxLength: 50 }, notes: { type: "string", maxLength: 500 } } },
      uiHints: {},
    } as typeof uavTemplate;
    render(<FormRenderer template={template} fields={extractFormFields(template)} csrfToken="csrf-123" />);
    for (const [name, limit] of [["site", 50], ["notes", 500]] as const) {
      const box = document.querySelector(`[name="${name}"]`) as HTMLInputElement | HTMLTextAreaElement;
      expect(box.hasAttribute("maxlength")).toBe(false);
      fireEvent.change(box, { target: { value: "x".repeat(limit + 1) } });
    }
    fireEvent.click(screen.getByRole("button", { name: "Submit form" }));
    expect(await screen.findByText("Must be at most 50 characters.")).toBeTruthy();
    expect(screen.getByText("Must be at most 500 characters.")).toBeTruthy();
    expect((document.querySelector('[name="notes"]') as HTMLTextAreaElement).value).toHaveLength(501);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("prefills a linked correction with the submitted values and saves it as a new linked draft (#220 N2)", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, state: "draft", submissionId: SUBMISSION_ID, revision: 1 }), {
        status: 201,
        headers: { "content-type": "application/json" },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    render(
      <FormRenderer
        template={uavTemplate}
        fields={extractFormFields(uavTemplate)}
        csrfToken="csrf-123"
        supersedesSubmissionId={SUPERSEDED_ID}
        initialValues={{ airframe_check: "Original check", battery_pct: 80, weather_notes: "Dry" }}
      />,
    );

    expect((screen.getByLabelText(/weather notes/i) as HTMLTextAreaElement).value).toBe("Dry");
    fireEvent.change(screen.getByLabelText(/battery pct/i), { target: { value: "81" } });
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));

    await waitFor(() => {
      expect(screen.getByRole("status").textContent).toContain("Draft saved");
    });
    const body = JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      action: "draft",
      csrfToken: "csrf-123",
      templateId: uavTemplate.id,
      templateVersion: "v1",
      values: { airframe_check: "Original check", battery_pct: 81, weather_notes: "Dry" },
      supersedesSubmissionId: SUPERSEDED_ID,
    });
  });

  describe("focus after a failed save (#836)", () => {
    const json = (body: unknown, status: number) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    const FILLED = { airframe_check: "Tether checked", battery_pct: 92, weather_notes: "Wind 4 m/s" };

    /** A save that has not answered yet. Disabled controls lose focus at the next frame, as in a browser. */
    function heldSave() {
      let answer: (response: Response) => void = () => undefined;
      let fail: (reason: unknown) => void = () => undefined;
      vi.stubGlobal(
        "fetch",
        vi.fn(
          () =>
            new Promise<Response>((resolve, reject) => {
              answer = resolve;
              fail = reject;
            }),
        ),
      );
      render(
        <FormRenderer template={uavTemplate} fields={extractFormFields(uavTemplate)} csrfToken="csrf-123" initialValues={FILLED} />,
      );
      return { answer: (response: Response) => answer(response), fail: (reason: unknown) => fail(reason) };
    }
    const button = (name: string | RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
    const focusLost = () => waitFor(() => expect(document.activeElement).toBe(document.body));

    it("gives focus back to Submit form when the submit fails", async () => {
      const save = heldSave();
      button("Submit form").focus();
      fireEvent.click(button("Submit form"));
      await focusLost();
      save.answer(json({ ok: false, message: "Try again." }, 503));
      await screen.findByRole("alert");
      await waitFor(() => expect(document.activeElement).toBe(button("Submit form")));
    });

    it("gives focus back to Save draft when the server cannot be reached", async () => {
      const save = heldSave();
      button("Save draft").focus();
      fireEvent.click(button("Save draft"));
      await focusLost();
      save.fail(new Error("offline"));
      await screen.findByRole("alert");
      await waitFor(() => expect(document.activeElement).toBe(button("Save draft")));
    });

    it("gives focus back to the button that was pressed when a draft is saved", async () => {
      const save = heldSave();
      button("Save draft").focus();
      fireEvent.click(button("Save draft"));
      await focusLost();
      save.answer(json({ ok: true, state: "draft", submissionId: SUBMISSION_ID, revision: 1 }, 201));
      await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Draft saved"));
      await waitFor(() => expect(document.activeElement).toBe(button("Save draft")));
    });

    it("never takes focus from where the employee moved it during a save", async () => {
      const save = heldSave();
      button("Submit form").focus();
      fireEvent.click(button("Submit form"));
      await focusLost();
      const field = screen.getByLabelText(/weather notes/i);
      field.focus();
      save.answer(json({ ok: false, message: "Try again." }, 503));
      await screen.findByRole("alert");
      await waitFor(() => expect(button("Submit form").disabled).toBe(false));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.activeElement).toBe(field);
    });

    it("still moves focus to the confirmation when a held submit succeeds", async () => {
      const save = heldSave();
      button("Submit form").focus();
      fireEvent.click(button("Submit form"));
      await focusLost();
      save.answer(json({ ok: true, state: "submitted", submissionId: SUBMISSION_ID }, 200));
      const confirmation = await waitFor(() => {
        const found = screen.getAllByRole("status").find((el) => el.textContent?.includes("Form submitted"));
        expect(found).toBeDefined();
        return found as HTMLElement;
      });
      await waitFor(() => expect(document.activeElement).toBe(confirmation));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(document.activeElement).toBe(confirmation);
    });
  });
});

describe("FormRenderer: a number field whose text is not a number", () => {
  const logTemplate = {
    ...uavTemplate,
    jsonSchema: {
      type: "object",
      required: ["site"],
      properties: { site: { type: "string", maxLength: 50 }, depth_m: { type: "number" }, blows: { type: "integer" } },
    },
    uiHints: { site: { order: 1 }, depth_m: { order: 2 }, blows: { order: 3 } },
  } as typeof uavTemplate;

  const named = (name: string) => document.querySelector(`[name="${name}"]`) as HTMLInputElement;
  /** What a browser reports for "12-5" in a number field: an empty value and `badInput`. jsdom does not. */
  const setBadInput = (name: string, badInput: boolean) =>
    Object.defineProperty(named(name), "validity", { configurable: true, value: { badInput } });

  function open() {
    const fetchMock = vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () =>
      new Response(JSON.stringify({ ok: true, state: "draft", submissionId: SUBMISSION_ID, revision: 1 }), { status: 201 }),
    );
    vi.stubGlobal("fetch", fetchMock);
    render(<FormRenderer template={logTemplate} fields={extractFormFields(logTemplate)} csrfToken="csrf-123" />);
    return fetchMock;
  }

  it.each(["Save draft", "Submit form"])("%s sends nothing and marks the field, although it may be empty", async (button) => {
    const fetchMock = open();
    fireEvent.change(named("site"), { target: { value: "BH-1" } });
    setBadInput("depth_m", true);
    setBadInput("blows", true);
    fireEvent.click(screen.getByRole("button", { name: button }));

    expect(await screen.findByText("Enter a valid number.")).toBeTruthy();
    expect(screen.getByText("Enter a whole number.")).toBeTruthy();
    expect(screen.getByRole("alert").textContent).toContain("Check the highlighted fields");
    expect(named("depth_m").getAttribute("aria-invalid")).toBe("true");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("names it together with the other problems", async () => {
    open();
    setBadInput("depth_m", true);
    fireEvent.click(screen.getByRole("button", { name: "Submit form" }));
    expect(await screen.findByText("This field is required.")).toBeTruthy();
    expect(screen.getByText("Enter a valid number.")).toBeTruthy();
  });

  it.each(["Save draft", "Submit form"])("%s sends nothing when a whole number is too long to keep", async (button) => {
    const fetchMock = open();
    fireEvent.change(named("site"), { target: { value: "BH-1" } });
    fireEvent.change(named("blows"), { target: { value: "12345678901234567" } });
    fireEvent.click(screen.getByRole("button", { name: button }));

    expect(await screen.findByText("This number has too many digits to be saved exactly.")).toBeTruthy();
    expect(named("blows").value).toBe("12345678901234567");
    expect(named("blows").getAttribute("aria-invalid")).toBe("true");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("saves once the number is corrected, and still allows an empty optional field", async () => {
    const fetchMock = open();
    fireEvent.change(named("site"), { target: { value: "BH-1" } });
    setBadInput("depth_m", true);
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    await screen.findByText("Enter a valid number.");
    setBadInput("depth_m", false);
    fireEvent.change(named("depth_m"), { target: { value: "12.5" } });
    fireEvent.click(screen.getByRole("button", { name: "Save draft" }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1].body)).values).toEqual({ site: "BH-1", depth_m: 12.5 });
  });
});

describe("FormRenderer: a submit whose answer is lost", () => {
  const FILLED = { airframe_check: "Tether checked", battery_pct: 92, weather_notes: "Wind 4 m/s" };
  const json = (body: unknown, status: number) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  /** Answers as `handleFormAction` does: a submit without a draft saves a new one, and a captured draft is gone. */
  function open(submitAnswers: Array<"lost" | "unreadable" | "refused" | "sent">, props: { supersedesSubmissionId?: string } = {}) {
    const drafts = new Map<string, unknown>();
    const records: unknown[] = [];
    const sent: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { action: string; values: unknown; draft?: { submissionId: string } };
      sent.push(body);
      const id = body.draft?.submissionId ?? `aa000000-0000-4000-8000-00000000010${drafts.size + records.length}`;
      if (body.draft !== undefined && !drafts.has(id)) {
        return json({ ok: false, code: "draft_unavailable", message: "This draft was already submitted." }, 409);
      }
      drafts.set(id, body.values);
      if (body.action === "draft") return json({ ok: true, state: "draft", submissionId: id, revision: 1 }, 201);
      const answer = submitAnswers.shift();
      if (answer === "refused") return json({ ok: false, code: "tenancy", message: "No permission." }, 403);
      records.push(drafts.get(id));
      drafts.delete(id);
      if (answer === "lost") throw new TypeError("Failed to fetch");
      if (answer === "unreadable") return new Response("<html>", { status: 502 });
      return json({ ok: true, state: "submitted", submissionId: id }, 200);
    });
    render(
      <FormRenderer template={uavTemplate} fields={extractFormFields(uavTemplate)} csrfToken="csrf-123" initialValues={FILLED} {...props} />,
    );
    return { drafts, records, sent };
  }
  const submit = () => fireEvent.click(screen.getByRole("button", { name: "Submit form" }));

  it.each(["lost", "unreadable"] as const)("captures the form once when the first answer is %s and it is sent again", async (answer) => {
    const { records } = open([answer, "sent"]);
    submit();
    expect((await screen.findByRole("alert")).textContent).toContain("Please try again.");
    // It may have been submitted, so nothing says that it is still a private draft.
    expect(screen.getByRole("status").textContent).toBe("");
    submit();
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("already submitted"));
    expect(records).toEqual([FILLED]);
  });

  it("one click still submits: it saves the draft, then submits that draft with the same values", async () => {
    const { drafts, records, sent } = open(["sent"], { supersedesSubmissionId: SUPERSEDED_ID });
    submit();
    expect(await screen.findByText("Form submitted")).toBeTruthy();
    expect(sent.map(({ action, draft }) => ({ action, draft }))).toEqual([
      { action: "draft", draft: undefined },
      { action: "submit", draft: { submissionId: "aa000000-0000-4000-8000-000000000100", revision: 1 } },
    ]);
    for (const body of sent) expect(body).toMatchObject({ values: FILLED, supersedesSubmissionId: SUPERSEDED_ID });
    expect(records).toEqual([FILLED]);
    expect(drafts.size).toBe(0);
  });

  it("a refused submit says that the draft is saved, and the next one uses that draft", async () => {
    const { drafts, records } = open(["refused", "sent"]);
    submit();
    expect((await screen.findByRole("alert")).textContent).toBe("No permission.");
    expect(screen.getByRole("status").textContent).toContain("Draft saved");
    submit();
    expect(await screen.findByText("Form submitted")).toBeTruthy();
    expect(records).toEqual([FILLED]);
    expect(drafts.size).toBe(0);
  });
});

describe("FormRenderer field ids (#659 item 2)", () => {
  // Property names are not constrained (template-schema `extractFormFields`, the SQL guard): a name
  // with a space split `aria-describedby`, and `a` with help collided with a field named `a-help`.
  const oddTemplate = {
    ...uavTemplate,
    jsonSchema: {
      type: "object",
      required: ["flight notes", "a", "a-help"],
      properties: {
        "flight notes": { type: "string", maxLength: 100 },
        a: { type: "string", maxLength: 100 },
        "a-help": { type: "string", maxLength: 100 },
      },
    },
    uiHints: { a: { helpText: "Help for a." }, "a-help": { helpText: "Help for a-help." } },
  } as typeof uavTemplate;

  function idsNamedBy(element: Element): string[] {
    return (element.getAttribute("aria-describedby") ?? "").split(/\s+/).filter(Boolean);
  }

  it("links every field to its own help and error text, whatever its property name", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const view = render(
      <FormRenderer template={oddTemplate} fields={extractFormFields(oddTemplate)} csrfToken="csrf-123" />,
    );
    fireEvent.click(screen.getByRole("button", { name: /submit/i }));
    await waitFor(() => expect(view.container.querySelectorAll('[aria-invalid="true"]')).toHaveLength(3));

    const ids = Array.from(view.container.querySelectorAll("[id]")).map((element) => element.id);
    expect(new Set(ids).size).toBe(ids.length);

    for (const input of Array.from(view.container.querySelectorAll("input:not([type=hidden]), textarea"))) {
      const named = idsNamedBy(input);
      expect(named.length).toBeGreaterThan(0);
      for (const id of named) expect(view.container.querySelector(`[id="${CSS.escape(id)}"]`)).not.toBeNull();
      // Each label still names its own control.
      const label = view.container.querySelector(`label[for="${CSS.escape(input.id)}"]`);
      expect(label).not.toBeNull();
    }

    // The two help texts belong to their own fields, not to each other.
    const [aInput, aHelpInput] = ["a", "a-help"].map(
      (name) => view.container.querySelector(`[name="${name}"]`) as HTMLElement,
    );
    const helpOf = (input: HTMLElement) =>
      idsNamedBy(input)
        .map((id) => view.container.querySelector(`[id="${CSS.escape(id)}"]`)?.textContent ?? "")
        .filter((text) => text.startsWith("Help for"));
    expect(helpOf(aInput!)).toEqual(["Help for a."]);
    expect(helpOf(aHelpInput!)).toEqual(["Help for a-help."]);
    expect(fetch).not.toHaveBeenCalled();
  });
});
