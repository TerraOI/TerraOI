// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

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
  history: { conversations: [] as unknown[], active: null as unknown, notice: null as string | null },
  started: [] as string[],
  release: null as (() => void) | null,
  gate: null as Promise<void> | null,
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
  readChatHistory: async () => {
    state.started.push("history");
    if (state.gate !== null) await state.gate;
    return state.history;
  },
}));
vi.mock("@/platform/chat/expert-picker", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/platform/chat/expert-picker")>()),
  chatPickerCatalog: (accessToken: unknown) => {
    state.catalogBuiltWith.push(accessToken);
    return {
      async grants(context: TenantContext) {
        state.grantsReadFor.push(context);
        state.started.push("experts");
        if (state.gate !== null) await state.gate;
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
  state.history = { conversations: [], active: null, notice: null };
  state.started = [];
  state.release?.();
  state.release = null;
  state.gate = null;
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

  it("reads the experts and the history at the same time (#795 N2)", async () => {
    state.context = contextWith(["uav-compliance"]);
    state.grants = [UAV];
    state.gate = new Promise<void>((resolve) => {
      state.release = resolve;
    });

    const page = ChatPage();
    await vi.waitFor(() => expect([...state.started].sort()).toEqual(["experts", "history"]));
    state.release?.();
    render(await page);

    expect(options()).toEqual([{ value: "uav-expert", text: "UAV compliance and operations" }]);
  });

  it("access revoked after the page state was read offers no expert and no history (#795 N3)", async () => {
    state.context = contextWith(["uav-compliance", "gpr"]);
    // The catalog and the history store both read as this caller, so a revocation between the reads
    // leaves both empty.
    state.grants = [];
    state.history = { conversations: [], active: null, notice: "This conversation is not available." };

    const view = render(await ChatPage());

    expect(options()).toEqual([]);
    expect((screen.getByRole("button", { name: "Ask" }) as HTMLButtonElement).disabled).toBe(true);
    expect(view.container.textContent).not.toMatch(/uav-expert|gpr-expert|UAV compliance/);
  });
});

describe("/chat question limit (#681)", () => {
  it("gives the question box the limit search has: 2,000 characters", async () => {
    state.context = contextWith(["uav-compliance"]);
    state.grants = [UAV];
    render(await ChatPage());
    const box = screen.getByRole("textbox", { name: "Question" });
    const ask = screen.getByRole("button", { name: "Ask" }) as HTMLButtonElement;

    fireEvent.change(box, { target: { value: "x".repeat(2000) } });
    expect(ask.disabled).toBe(false);
    fireEvent.change(box, { target: { value: "x".repeat(2001) } });
    expect(ask.disabled).toBe(true);
    expect(screen.getByText("2,001 of 2,000 characters")).toBeTruthy();
  });
});
