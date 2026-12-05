// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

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
      draftSubmissionId: DRAFT_ID,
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
