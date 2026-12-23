import { describe, expect, it } from "vitest";

import { ServiceKey } from "@/contracts/keys";

import { ORG_COMPANY1, ORG_COMPANY2, USER_ACCESS_TOKEN, USER_B1, catalogWith, contextFor } from "./chat-fixtures";
import type { ExpertCatalog } from "./deps";
import { ExpertCatalogUnavailable } from "./expert-catalog";
import { chatPickerCatalog, expertLabel, readExpertPicker } from "./expert-picker";

/**
 * T-117 PR-8 (#297 D-11(a)): what the `/chat` picker may offer. The catalog reads the grants with the
 * employee's own token; this file pins the second check, against `TenantContext`, and what a failed
 * read looks like from the page. Every value is synthetic.
 */

const UAV = { expertKey: "uav-expert", serviceKey: "uav-compliance" };
const GPR = { expertKey: "gpr-expert", serviceKey: "gpr" };
const PUBLISHABLE_KEY = "synthetic-publishable-key-shape-only";
const PLANTED = { model_chains: { compose: ["planted-provider-chain"] }, collection_bindings: ["planted-collection-binding"] };

type Call = { url: string; authorization: string | null; body: unknown };

function postgrest(rowsFor: (organisationId: string) => unknown, status = 200) {
  const calls: Call[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const body = JSON.parse(String(init?.body)) as { p_organisation_id: string };
    calls.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization"), body });
    return new Response(JSON.stringify(rowsFor(body.p_organisation_id)), { status, headers: { "content-type": "application/json" } });
  };
  return { calls, fetchImpl };
}

const row = (expertKey: string, serviceKey: string, status = "published") => ({
  expert_key: expertKey,
  expert_version: "1.0.0",
  service_key: serviceKey,
  status,
  ...PLANTED,
});

describe("readExpertPicker", () => {
  it("lists a granted expert whose service the context permits, as a key and a label only", async () => {
    const experts = await readExpertPicker(catalogWith(UAV), contextFor({ permittedServiceKeys: [ServiceKey.parse("uav-compliance")] }));
    expect(experts).toEqual([{ key: "uav-expert", label: expertLabel("uav-expert") }]);
    expect(Object.keys(experts[0] ?? {}).sort()).toEqual(["key", "label"]);
  });

  it("drops a granted expert whose service the context does not permit (FAQ-0022)", async () => {
    const context = contextFor({ permittedServiceKeys: [ServiceKey.parse("uav-compliance")] });
    expect(await readExpertPicker(catalogWith(UAV, GPR), context)).toEqual([{ key: "uav-expert", label: expertLabel("uav-expert") }]);
  });

  it("offers nothing when the context permits no service, whatever the catalog grants", async () => {
    expect(await readExpertPicker(catalogWith(UAV, GPR), contextFor({ permittedServiceKeys: [] }))).toEqual([]);
  });

  it("lists each expert once, in label order", async () => {
    const context = contextFor({ permittedServiceKeys: [ServiceKey.parse("uav-compliance"), ServiceKey.parse("gpr")] });
    const experts = await readExpertPicker(catalogWith(UAV, GPR, UAV), context);
    expect(experts.map((expert) => expert.key)).toEqual(["gpr-expert", "uav-expert"]);
  });

  it("is empty when the catalog cannot be read, and carries nothing of the reason", async () => {
    const thrown: unknown[] = [
      new ExpertCatalogUnavailable("backend_failure"),
      new ExpertCatalogUnavailable("not_configured"),
      new Error("PGRST301 synthetic-backend-detail list_authorized_experts_v1"),
    ];
    for (const error of thrown) {
      const failing: ExpertCatalog = {
        async grants() {
          throw error;
        },
      };
      const experts = await readExpertPicker(failing, contextFor());
      expect(experts).toEqual([]);
      expect(JSON.stringify(experts)).not.toMatch(/PGRST|synthetic-backend-detail|could not be read|backend_failure/);
    }
  });
});

describe("expertLabel", () => {
  it("names the two seeded experts, and shows any other key as it is rather than inventing a name", () => {
    expect(expertLabel("uav-expert")).toBe("UAV compliance and operations");
    expect(expertLabel("gpr-expert")).toBe("Ground-penetrating radar (GPR)");
    expect(expertLabel("some-later-expert")).toBe("some-later-expert");
    // A key that is also an `Object.prototype` member is still only a key.
    expect(expertLabel("constructor")).toBe("constructor");
  });
});

describe("chatPickerCatalog — the page-side factory over the registry catalog", () => {
  const env = { SUPABASE_URL: "https://synthetic-ref.supabase.co", SUPABASE_ANON_KEY: PUBLISHABLE_KEY };

  it("reads with the page's token, for the context's organisation only, and lists published grants", async () => {
    const backend = postgrest((org) => (org === ORG_COMPANY1 ? [row("uav-expert", "uav-compliance"), row("gpr-expert", "gpr", "registered")] : []));
    const context = contextFor({ permittedServiceKeys: [ServiceKey.parse("uav-compliance"), ServiceKey.parse("gpr")] });
    const experts = await readExpertPicker(chatPickerCatalog(USER_ACCESS_TOKEN, env, backend.fetchImpl), context);

    expect(experts).toEqual([{ key: "uav-expert", label: "UAV compliance and operations" }]);
    expect(backend.calls).toHaveLength(1);
    expect(backend.calls[0]?.url).toBe("https://synthetic-ref.supabase.co/rest/v1/rpc/list_authorized_experts_v1");
    expect(backend.calls[0]?.authorization).toBe(`Bearer ${USER_ACCESS_TOKEN}`);
    expect(backend.calls[0]?.body).toEqual({ p_organisation_id: ORG_COMPANY1 });
  });

  it("a company2 context lists none of company1's experts, and no bindings or model chains reach the page", async () => {
    const backend = postgrest((org) => (org === ORG_COMPANY1 ? [row("uav-expert", "uav-compliance")] : [row("gpr-expert", "gpr")]));
    const company2 = contextFor({ organisationId: ORG_COMPANY2, host: "company2.terraoi.app", userId: USER_B1, permittedServiceKeys: [ServiceKey.parse("gpr")] });
    const experts = await readExpertPicker(chatPickerCatalog("synthetic-company2-user-token", env, backend.fetchImpl), company2);

    expect(experts).toEqual([{ key: "gpr-expert", label: "Ground-penetrating radar (GPR)" }]);
    expect(backend.calls.map((call) => call.body)).toEqual([{ p_organisation_id: ORG_COMPANY2 }]);
    expect(JSON.stringify(backend.calls)).not.toContain(ORG_COMPANY1);
    expect(JSON.stringify(experts)).not.toMatch(/planted-|model_chains|collection_bindings|uav-expert/);
  });

  it("is empty, with no request, when the page has no token or no backend is bound", async () => {
    const backend = postgrest(() => [row("uav-expert", "uav-compliance")]);
    expect(await readExpertPicker(chatPickerCatalog(null, env, backend.fetchImpl), contextFor())).toEqual([]);
    expect(await readExpertPicker(chatPickerCatalog(USER_ACCESS_TOKEN, {}, backend.fetchImpl), contextFor())).toEqual([]);
    expect(backend.calls).toEqual([]);
  });

  it("is empty when the backend fails or answers with a malformed row", async () => {
    const down = postgrest(() => ({ code: "XX000", message: "synthetic-backend-detail" }), 500);
    expect(await readExpertPicker(chatPickerCatalog(USER_ACCESS_TOKEN, env, down.fetchImpl), contextFor())).toEqual([]);
    const malformed = postgrest(() => [row("uav-expert", "uav-compliance"), row("Not A Key", "uav-compliance")]);
    expect(await readExpertPicker(chatPickerCatalog(USER_ACCESS_TOKEN, env, malformed.fetchImpl), contextFor())).toEqual([]);
  });
});
