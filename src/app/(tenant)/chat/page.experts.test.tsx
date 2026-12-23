// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { ServiceKey } from "@/contracts/keys";
import type { TenantContext } from "@/contracts/tenant-context";
import type { ExpertGrant } from "@/platform/chat/deps";

/**
 * T-117 PR-8 / T-203: the `/chat` page offers the experts the server resolved, and only those. The
 * catalog and the tenancy read are stood in for; the picker's own filter (`readExpertPicker`) is real.
 */

const ORG_COMPANY1 = "11111111-1111-4111-8111-111111111111";
const PAGE_TOKEN = "synthetic-page-access-token";

const state = {
  context: null as TenantContext | null,
  grants: [] as ExpertGrant[] | Error,
  catalogBuiltWith: [] as unknown[],
  grantsReadFor: [] as TenantContext[],
};

function contextWith(permittedServiceKeys: string[]): TenantContext {
  return {
    organisationId: ORG_COMPANY1,
    host: "company1.terraoi.app",
    userId: "00000000-0000-4000-8000-0000000000a2",
    membershipId: "6a000000-0000-4000-8000-000000000001",
    membershipStatus: "active",
    roles: ["member"],
    permittedServiceKeys: permittedServiceKeys.map((key) => ServiceKey.parse(key)),
    permittedProjectIds: [],
    policyRevision: 1,
    resolvedAt: "2026-11-20T12:00:00.000Z",
  } as TenantContext;
}

vi.mock("next/headers", () => ({ headers: async () => new Headers() }));
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock("@/platform/chat/adapters", () => ({
  chatEnv: () => ({}),
  chatPostgrestBase: () => undefined,
  DEV_HOST_OPTIONS: {},
  readChatPageState: async () => ({ kind: "ready", context: state.context, accessToken: PAGE_TOKEN }),
}));
vi.mock("@/platform/chat/conversation-list", () => ({
  chatHistoryStore: () => ({}),
  readChatHistory: async () => ({ conversations: [], active: null, notice: null }),
}));
vi.mock("@/platform/chat/expert-picker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/chat/expert-picker")>()),
  chatPickerCatalog: (accessToken: unknown) => {
    state.catalogBuiltWith.push(accessToken);
    return {
      async grants(context: TenantContext) {
        state.grantsReadFor.push(context);
        if (state.grants instanceof Error) throw state.grants;
        return state.grants;
      },
    };
  },
}));

import ChatPage from "./page";

const UAV = { expertKey: "uav-expert", serviceKey: "uav-compliance", projectIds: [] } as unknown as ExpertGrant;
const GPR = { expertKey: "gpr-expert", serviceKey: "gpr", projectIds: [] } as unknown as ExpertGrant;

function options(): { value: string; text: string }[] {
  const select = screen.getByRole("combobox") as HTMLSelectElement;
  return [...select.options].map((option) => ({ value: option.value, text: option.text }));
}

afterEach(() => {
  cleanup();
  state.context = null;
  state.grants = [];
  state.catalogBuiltWith = [];
  state.grantsReadFor = [];
});

describe("/chat expert picker", () => {
  it("offers the experts the caller's services permit, by label, read with the page's own token and context", async () => {
    state.context = contextWith(["uav-compliance"]);
    state.grants = [UAV, GPR];

    render(await ChatPage());

    expect(options()).toEqual([{ value: "uav-expert", text: "UAV compliance and operations" }]);
    expect(state.catalogBuiltWith).toEqual([PAGE_TOKEN]);
    expect(state.grantsReadFor).toEqual([state.context]);
  });

  it("never lists an expert whose service is not permitted, and the Ask button stays off with none", async () => {
    state.context = contextWith([]);
    state.grants = [UAV, GPR];

    const view = render(await ChatPage());

    expect(options()).toEqual([]);
    expect((screen.getByRole("button", { name: "Ask" }) as HTMLButtonElement).disabled).toBe(true);
    expect(view.container.textContent).not.toMatch(/uav-expert|gpr-expert/);
  });

  it("renders an empty picker when the catalog cannot be read, and prints nothing of the failure", async () => {
    state.context = contextWith(["uav-compliance"]);
    state.grants = new Error("PGRST301 synthetic-backend-detail list_authorized_experts_v1");

    const view = render(await ChatPage());

    expect(options()).toEqual([]);
    expect(view.container.textContent).not.toMatch(/PGRST|synthetic-backend-detail|list_authorized/);
  });
});
