// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readChatPageState = vi.fn();
const pageHeaders = new Headers({ "x-toi-routed-host": "company1.terraoi.app" });
vi.mock("next/headers", () => ({ headers: async () => pageHeaders }));
vi.mock("next/navigation", () => ({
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

const clientProps = vi.fn();
vi.mock("@/components/knowledge/document-upload", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/knowledge/document-upload")>();
  return {
    DocumentUpload: (props: Parameters<typeof actual.DocumentUpload>[0]) => {
      clientProps(props);
      return actual.DocumentUpload(props);
    },
  };
});

import DocumentUploadPage from "./page";

const ORG = "10000000-0000-4000-8000-000000000001";
const fetchMock = vi.fn();
const text = () => document.body.textContent ?? "";

beforeEach(() => {
  vi.stubGlobal("fetch", fetchMock);
  readChatPageState.mockResolvedValue({ kind: "ready", context: { organisationId: ORG }, accessToken: "user-token" });
});
afterEach(() => {
  cleanup();
  fetchMock.mockReset();
  clientProps.mockReset();
  vi.unstubAllGlobals();
});

describe("document upload page", () => {
  it("offers the collections the server returns for this member, and leaks no token", async () => {
    fetchMock.mockResolvedValue(
      Response.json([{ id: "51000000-0000-4000-8000-000000000001", name: "UAV reference", data_class: "public", project_name: null }]),
    );
    render(await DocumentUploadPage());
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("https://ref.example.test/rest/v1/rpc/list_upload_collections_v1");
    expect(init.headers.authorization).toBe("Bearer user-token");
    expect(JSON.parse(init.body)).toEqual({ p_organisation_id: ORG });
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe("Add a document");
    expect(screen.getByRole("option", { name: "UAV reference" })).toBeTruthy();
    expect(text()).not.toContain("user-token");
    // The client component gets the collections and nothing else, so no token can ride along as a prop.
    expect(clientProps).toHaveBeenCalled();
    for (const [props] of clientProps.mock.calls) {
      expect(props).toEqual({
        collections: [
          { id: "51000000-0000-4000-8000-000000000001", name: "UAV reference", dataClass: "public", projectName: null },
        ],
      });
    }
  });

  it("shows no form to a member with nowhere to upload", async () => {
    fetchMock.mockResolvedValue(Response.json([]));
    render(await DocumentUploadPage());
    expect(text()).toContain("do not have permission to add documents");
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("does not call an outage a missing permission", async () => {
    fetchMock.mockResolvedValue(new Response(null, { status: 500 }));
    render(await DocumentUploadPage());
    expect(text()).toContain("temporarily unavailable");
    expect(text()).not.toContain("permission");
  });

  it("sends a signed-out visitor to sign in, and tells a blocked one why", async () => {
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "no_session", message: "x" });
    await expect(DocumentUploadPage()).rejects.toThrow("NEXT_REDIRECT:/login");
    readChatPageState.mockResolvedValue({ kind: "blocked", reason: "not_a_member", message: "No access here." });
    render(await DocumentUploadPage());
    expect(text()).toContain("No access here.");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
