// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readChatPageState = vi.fn();
vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: vi.fn() }),
  redirect: (location: string) => {
    throw new Error(`NEXT_REDIRECT:${location}`);
  },
}));
vi.mock("@/platform/chat/adapters", () => ({
  chatEnv: () => ({ SUPABASE_URL: "https://ref.example.test", SUPABASE_ANON_KEY: "sb_publishable_test" }),
  chatPostgrestBase: (env: { SUPABASE_URL: string }) => `${env.SUPABASE_URL}/rest/v1`,
  DEV_HOST_OPTIONS: {},
  readChatPageState: (...args: unknown[]) => readChatPageState(...args),
}));

import PublishedDocumentsPage from "./page";

const ORG = "10000000-0000-4000-8000-000000000001";
const ID = "71000000-0000-4000-8000-000000000001";
const row = {
  source_id: "61000000-0000-4000-8000-000000000001",
  source_version_id: ID,
  collection_name: "UAV reference",
  project_name: null,
  kind: "upload",
  filename: "synthetic.pdf",
  published_at: "2026-12-20T09:30:00+00:00",
  excerpt: "Synthetic text.",
  authority: "unclassified",
  authority_choices: ["unclassified", "vendor_manual"],
  has_more: true,
};
const fetchMock = vi.fn();
const show = async (query: Record<string, string | string[]> = {}) =>
  render(await PublishedDocumentsPage({ searchParams: Promise.resolve(query) }));
const text = () => document.body.textContent ?? "";
const asked = () => JSON.parse(fetchMock.mock.calls.at(-1)![1].body);

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  readChatPageState.mockResolvedValue({ kind: "ready", context: { organisationId: ORG }, accessToken: "user-token" });
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  vi.unstubAllGlobals();
});

describe("published documents page (#708)", () => {
  it("shows the newest page with the reviewer's own token, and a link to the older ones", async () => {
    fetchMock.mockResolvedValue(Response.json([row]));
    await show();
    expect(asked()).toEqual({ p_organisation_id: ORG });
    expect(fetchMock.mock.calls[0]![1].headers.authorization).toBe("Bearer user-token");
    expect(text()).toContain("synthetic.pdf");
    expect(text()).not.toContain("user-token");
    expect(screen.getByRole("link", { name: "Older documents" }).getAttribute("href")).toBe(`/knowledge/review/published?before=${ID}`);
    expect(screen.queryByRole("link", { name: "Newest documents" })).toBeNull();
  });

  it("shows the page after a version, and no link past the last one", async () => {
    fetchMock.mockResolvedValue(Response.json([{ ...row, has_more: false }]));
    await show({ before: ID });
    expect(asked()).toEqual({ p_organisation_id: ORG, p_before: ID });
    expect(screen.queryByRole("link", { name: "Older documents" })).toBeNull();
    expect(screen.getByRole("link", { name: "Newest documents" })).toBeTruthy();
  });

  it.each([["x"], [[ID, ID]]])("reads the first page for a place it does not know: %s", async (before) => {
    fetchMock.mockResolvedValue(Response.json([]));
    await show({ before });
    expect(asked()).toEqual({ p_organisation_id: ORG });
  });

  it("tells a refusal from an outage, and neither from an empty list", async () => {
    fetchMock.mockResolvedValue(Response.json({ code: "42501", message: "internal words" }, { status: 403 }));
    await show();
    expect(text()).toContain("do not have permission to review documents");
    expect(text()).not.toContain("internal words");
    cleanup();
    fetchMock.mockResolvedValue(new Response(null, { status: 500 }));
    await show();
    expect(text()).toContain("temporarily unavailable");
    expect(text()).not.toContain("No published documents");
  });

  it("sends a signed-out visitor to sign in, and tells a blocked one why", async () => {
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "no_session", message: "x" });
    await expect(show()).rejects.toThrow("NEXT_REDIRECT:/login");
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "not_a_member", message: "No access here." });
    await show();
    expect(text()).toContain("No access here.");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
