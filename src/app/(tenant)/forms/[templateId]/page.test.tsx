// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { SEEDED_FORM_TEMPLATE_ROWS } from "@/platform/forms/seeded-template-fixtures";
import { extractFormFields, mapFormTemplateRow } from "@/platform/forms/template-schema";
import { ROUTED_HOST_HEADER } from "@/platform/tenancy/page-host";

let requestHeaders = new Headers();

vi.mock("next/headers", () => ({ headers: async () => requestHeaders }));
vi.mock("next/navigation", () => ({
  redirect: (location: string) => {
    throw new Error(`NEXT_REDIRECT:${location}`);
  },
}));
vi.mock("@opennextjs/cloudflare", () => ({
  getCloudflareContext: () => {
    throw new Error("no Cloudflare context in tests");
  },
}));

const buildFormDetailView = vi.fn();
vi.mock("@/platform/forms/forms-service", async () => {
  const actual = await vi.importActual<typeof import("@/platform/forms/forms-service")>(
    "@/platform/forms/forms-service",
  );
  return {
    ...actual,
    buildFormDetailView: (...args: unknown[]) => buildFormDetailView(...args),
  };
});

import FormDetailPage from "./page";

const uav = mapFormTemplateRow(SEEDED_FORM_TEMPLATE_ROWS[0]!);
const DRAFT_ID = "aa000000-0000-4000-8000-0000000000d1";
const FOREIGN_ID = "aa000000-0000-4000-8000-0000000000f2";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  requestHeaders = new Headers();
  buildFormDetailView.mockReset();
});

function pageProps(query: Record<string, string>) {
  return { params: Promise.resolve({ templateId: uav.id }), searchParams: Promise.resolve(query) };
}

describe("FormDetailPage", () => {
  it("forwards ?draft= to the service and renders the reopened draft's values (#220 N1)", async () => {
    buildFormDetailView.mockResolvedValue({
      kind: "ready",
      host: "company1.terraoi.app",
      template: uav,
      fields: extractFormFields(uav),
      csrfToken: "csrf-123",
      draft: { submissionId: DRAFT_ID, revision: 2 },
      initialValues: { airframe_check: "Saved before reload", battery_pct: 77, weather_notes: "Calm" },
    });
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });

    render(await FormDetailPage(pageProps({ draft: DRAFT_ID })));

    const call = buildFormDetailView.mock.calls[0]?.[0] as { draftSubmissionId?: string; templateId: string };
    expect(call.draftSubmissionId).toBe(DRAFT_ID);
    expect(call.templateId).toBe(uav.id);
    expect((screen.getByLabelText(/airframe check/i) as HTMLTextAreaElement).value).toBe("Saved before reload");
    expect(screen.getByRole("status").textContent).toContain(DRAFT_ID);
  });

  it("renders no form for a supersedes id the service refuses, such as another tenant's (#220 N2)", async () => {
    buildFormDetailView.mockResolvedValue({ kind: "not_found", message: "That submission cannot be corrected here." });
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });

    render(await FormDetailPage(pageProps({ supersedes: FOREIGN_ID })));

    const call = buildFormDetailView.mock.calls[0]?.[0] as { supersedesSubmissionId?: string };
    expect(call.supersedesSubmissionId).toBe(FOREIGN_ID);
    expect(screen.getByRole("status").textContent).toBe("That submission cannot be corrected here.");
    expect(document.querySelector("form")).toBeNull();
  });
});

/**
 * A link that changes only the query string re-renders this page in place, so React keeps the form's
 * state unless the page gives it a new identity. `rerender` reproduces that navigation.
 */
describe("FormDetailPage, moving between a form's query strings", () => {
  const VALUES = { airframe_check: "As submitted", battery_pct: 77, weather_notes: "Calm" };

  async function pageFor(query: Record<string, string>, view: Record<string, unknown>) {
    buildFormDetailView.mockResolvedValue({
      kind: "ready",
      host: "company1.terraoi.app",
      template: uav,
      fields: extractFormFields(uav),
      csrfToken: "csrf-123",
      ...view,
    });
    requestHeaders = new Headers({ [ROUTED_HOST_HEADER]: "company1.terraoi.app" });
    return FormDetailPage(pageProps(query));
  }

  const airframe = () => (screen.getByLabelText(/airframe check/i) as HTMLTextAreaElement).value;
  const typeAirframe = (value: string) =>
    fireEvent.change(screen.getByLabelText(/airframe check/i), { target: { value } });

  it("opens the correction after a draft is submitted, although the submission keeps the draft's id", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: true, state: "submitted", submissionId: DRAFT_ID }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      ),
    );
    const { rerender } = render(
      await pageFor({ draft: DRAFT_ID }, { draft: { submissionId: DRAFT_ID, revision: 2 }, initialValues: VALUES }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Submit form" }));
    const link = await screen.findByRole("link", { name: /create correction/i });
    expect(link.getAttribute("href")).toBe(`/forms/${uav.id}?supersedes=${DRAFT_ID}`);

    rerender(await pageFor({ supersedes: DRAFT_ID }, { supersedesSubmissionId: DRAFT_ID, initialValues: VALUES }));

    expect(screen.queryByRole("heading", { name: "Form submitted" })).toBeNull();
    expect(screen.getByRole("note").textContent).toContain(DRAFT_ID);
    expect(airframe()).toBe("As submitted");
  });

  it("opens a draft over a fresh form, and a fresh form over a draft, without carrying values across", async () => {
    const { rerender } = render(await pageFor({}, {}));
    typeAirframe("Typed into the fresh form");

    rerender(await pageFor({ draft: DRAFT_ID }, { draft: { submissionId: DRAFT_ID, revision: 2 }, initialValues: VALUES }));
    expect(airframe()).toBe("As submitted");
    expect(screen.getByRole("status").textContent).toContain(DRAFT_ID);

    rerender(await pageFor({}, {}));
    expect(airframe()).toBe("");
    // #659: the draft region stays mounted; no banner means it says nothing.
    expect(screen.getByRole("status").textContent).toBe("");
  });

  it.each([
    ["fresh form", {}, {}],
    ["draft", { draft: DRAFT_ID }, { draft: { submissionId: DRAFT_ID, revision: 2 }, initialValues: VALUES }],
    ["correction", { supersedes: FOREIGN_ID }, { supersedesSubmissionId: FOREIGN_ID, initialValues: VALUES }],
  ])("keeps typed values when the same %s re-renders", async (_label, query, view) => {
    const { rerender } = render(await pageFor(query as Record<string, string>, view));
    typeAirframe("Still typing");

    rerender(await pageFor(query as Record<string, string>, { ...view, csrfToken: "csrf-456" }));
    expect(airframe()).toBe("Still typing");
  });
});
