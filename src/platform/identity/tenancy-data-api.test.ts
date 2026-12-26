import { describe, expect, it } from "vitest";

import {
  createTenancyDataApi,
  isTenancyReadError,
  type TenancyFetch,
} from "./tenancy-data-api";

const BASE = "https://staging-projects.supabase.co";
const ANON = "anon-key-not-a-secret";
const ORG = "11111111-1111-4111-8111-111111111111";
const ORG2 = "22222222-2222-4222-8222-222222222222";
const TOKEN = "eyJhbGciOi.user-access-token";
const INVITATION = "synthetic-invitation-token";

type Call = { url: string; method: string; headers: Record<string, string>; body?: string };

/** Records every request the module dials, and answers with a scripted response. */
function harness(responder: (call: Call) => { ok: boolean; status: number; body: string }) {
  const calls: Call[] = [];
  const fetchImpl: TenancyFetch = async (url, init) => {
    const call: Call = {
      url,
      method: init.method,
      headers: init.headers,
      ...(init.body === undefined ? {} : { body: init.body }),
    };
    calls.push(call);
    const answered = responder(call);
    return {
      ok: answered.ok,
      status: answered.status,
      text: async () => answered.body,
    };
  };
  const api = createTenancyDataApi({ supabaseUrl: BASE, anonKey: ANON, fetchImpl });
  return { api, calls };
}

function json(ok: boolean, status: number, body: string) {
  return () => ({ ok, status, body });
}

describe("the membership read is an RPC, not a table select", () => {
  it("dials current_membership_v1 with only the tenant argument", async () => {
    const { api, calls } = harness(json(true, 200, JSON.stringify([
      { membership_id: "9c0f6b1e-6d0a-4d59-9c1a-2f1a0b6e0a11", organisation_id: ORG, status: "active" },
    ])));

    const found = await api.findMembership(ORG, TOKEN);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE}/rest/v1/rpc/current_membership_v1`);
    expect(calls[0]?.method).toBe("POST");
    // The body names the tenant and nothing else: there is no key that could ask for another user's
    // membership, which is what the direct table read made possible.
    expect(JSON.parse(String(calls[0]?.body))).toEqual({ p_organisation_id: ORG });
    expect(found?.membershipId).toBe("9c0f6b1e-6d0a-4d59-9c1a-2f1a0b6e0a11");
    expect(found?.status).toBe("active");
  });

  it("never dials a direct table endpoint", async () => {
    const { api, calls } = harness(json(true, 200, "[]"));
    await api.findMembership(ORG, TOKEN);
    await expect(api.policyRevision(ORG, TOKEN)).rejects.toSatisfy(isTenancyReadError);

    for (const call of calls) {
      expect(call.url).not.toContain("/organisation_memberships");
      expect(call.url).not.toContain("/organisations?");
    }
  });

  it("carries the user's own token as the bearer, never the anon key", async () => {
    const { api, calls } = harness(json(true, 200, "[]"));
    await api.findMembership(ORG, TOKEN);

    expect(calls[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.headers.authorization).not.toContain(ANON);
  });

  it("refuses before dialling when there is no user token to act as", async () => {
    const { api, calls } = harness(json(true, 200, "[]"));
    await expect(api.findMembership(ORG, "")).rejects.toSatisfy(isTenancyReadError);
    expect(calls).toHaveLength(0);
  });

  it("answers null when the caller simply holds no membership there", async () => {
    const { api } = harness(json(true, 200, "[]"));
    await expect(api.findMembership(ORG2, TOKEN)).resolves.toBeNull();
  });

  it("refuses rather than answering null when the database refused the caller", async () => {
    // "no rows" and "not allowed" are different answers (tenancy-rpc.ts:40-41). Collapsing them is how
    // a tenancy bug reads as a quiet sign-in prompt.
    const { api } = harness(json(false, 403, JSON.stringify({ code: "28000", message: "not an active member" })));
    await expect(api.findMembership(ORG, TOKEN)).rejects.toMatchObject({ kind: "tenancy" });
  });

  it("refuses an unreadable row shape instead of guessing a status", async () => {
    const { api } = harness(json(true, 200, JSON.stringify([{ membership_id: ORG, organisation_id: ORG, status: "superuser" }])));
    await expect(api.findMembership(ORG, TOKEN)).rejects.toMatchObject({ kind: "backend_failure" });
  });
});

describe("the policy revision read is scoped RPC per FAQ-0011", () => {
  it("dials current_policy_revision_v1 with only the tenant argument and returns the value", async () => {
    const { api, calls } = harness(json(true, 200, "3"));
    const revision = await api.policyRevision(ORG, TOKEN);

    expect(calls[0]?.url).toBe(`${BASE}/rest/v1/rpc/current_policy_revision_v1`);
    expect(JSON.parse(String(calls[0]?.body))).toEqual({ p_organisation_id: ORG });
    expect(revision).toBe(3);
  });

  it("never answers 0 for a missing value", async () => {
    const { api } = harness(json(true, 200, ""));
    await expect(api.policyRevision(ORG, TOKEN)).rejects.toMatchObject({ kind: "backend_failure" });
  });

  it("classifies a scope refusal as tenancy, and an outage as backend failure", async () => {
    const refused = harness(json(false, 401, JSON.stringify({ code: "PGRST301" })));
    await expect(refused.api.policyRevision(ORG, TOKEN)).rejects.toMatchObject({ kind: "backend_failure" });

    const denied = harness(json(false, 500, JSON.stringify({ code: "42501" })));
    await expect(denied.api.policyRevision(ORG, TOKEN)).rejects.toMatchObject({ kind: "tenancy" });
  });
});

describe("D-4: the access read is one scoped RPC (FAQ-0022)", () => {
  const SITE_A = "41000000-0000-4000-8000-000000000001";
  const row = { service_keys: ["uav-compliance"], project_ids: [SITE_A], policy_revision: 7 };

  it("dials current_access_v1 with only the tenant argument, as the user, and maps the one row", async () => {
    const { api, calls } = harness(json(true, 200, JSON.stringify([row])));
    const access = await api.currentAccess(ORG, TOKEN);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE}/rest/v1/rpc/current_access_v1`);
    expect(calls[0]?.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.body))).toEqual({ p_organisation_id: ORG });
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(access).toEqual({ permittedServiceKeys: ["uav-compliance"], permittedProjectIds: [SITE_A], policyRevision: 7 });
  });

  it("maps genuinely empty lists to empty lists", async () => {
    const { api } = harness(json(true, 200, JSON.stringify([{ service_keys: [], project_ids: [], policy_revision: 2 }])));
    await expect(api.currentAccess(ORG, TOKEN)).resolves.toEqual({ permittedServiceKeys: [], permittedProjectIds: [], policyRevision: 2 });
  });

  it("refuses before dialling when there is no user token to act as", async () => {
    const { api, calls } = harness(json(true, 200, JSON.stringify([row])));
    await expect(api.currentAccess(ORG, "")).rejects.toMatchObject({ kind: "not_configured" });
    expect(calls).toHaveLength(0);
  });

  it("a missing or malformed answer is backend_failure, never empty lists", async () => {
    const bodies = [
      "",
      "[]",
      "<html>gateway</html>",
      JSON.stringify([{ ...row, service_keys: null }]),
      JSON.stringify([{ ...row, project_ids: null }]),
      JSON.stringify([{ ...row, service_keys: ["Not A Key"] }]),
      JSON.stringify([{ ...row, project_ids: ["not-a-uuid"] }]),
      JSON.stringify([{ ...row, policy_revision: 0 }]),
      JSON.stringify([{ ...row, policy_revision: "7" }]),
      JSON.stringify([{ service_keys: ["uav-compliance"], project_ids: [SITE_A] }]),
      JSON.stringify(row),
    ];
    for (const body of bodies) {
      const { api } = harness(json(true, 200, body));
      await expect(api.currentAccess(ORG, TOKEN)).rejects.toMatchObject({ kind: "backend_failure" });
    }
  });

  it("a scope refusal is tenancy and an outage is backend_failure", async () => {
    const denied = harness(json(false, 403, JSON.stringify({ code: "28000", message: "not an active member" })));
    await expect(denied.api.currentAccess(ORG, TOKEN)).rejects.toMatchObject({ kind: "tenancy" });

    const down = harness(json(false, 503, "upstream"));
    await expect(down.api.currentAccess(ORG, TOKEN)).rejects.toMatchObject({ kind: "backend_failure" });
  });
});

// T-201 (#179 B5, #186 note): the invite claim keys on `auth.uid()` and the provider-verified address
// in `auth.users`, so the call carries the user's token, the tenant and the invitation's one-time token (#558), and
// nothing else.
describe("the invite claim is redeem_invitation_v1 as the signed-in user", () => {
  it("dials redeem_invitation_v1 with the user's bearer and a body of exactly the tenant and the token", async () => {
    const { api, calls } = harness(json(true, 200, JSON.stringify("redeemed")));

    await expect(api.redeemInvitation(ORG, TOKEN, INVITATION)).resolves.toBe("redeemed");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE}/rest/v1/rpc/redeem_invitation_v1`);
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.headers.apikey).toBe(ANON);
    // No address and no user id: there is nothing in the body a caller could point at someone else.
    expect(JSON.parse(String(calls[0]?.body))).toEqual({ p_organisation_id: ORG, p_token: INVITATION });
  });

  it("passes each answer in the closed set through unchanged", async () => {
    for (const answer of ["redeemed", "not_found", "email_mismatch"] as const) {
      const { api } = harness(json(true, 200, JSON.stringify(answer)));
      await expect(api.redeemInvitation(ORG2, TOKEN, null)).resolves.toBe(answer);
    }
  });

  it("an answer outside the closed set is backend_failure, never a guess", async () => {
    const bodies = ["", "[]", "null", "redeemed", JSON.stringify("accepted"), JSON.stringify("REDEEMED"), JSON.stringify(["redeemed"]), "<html>gateway</html>"];
    for (const body of bodies) {
      const { api } = harness(json(true, 200, body));
      await expect(api.redeemInvitation(ORG, TOKEN, INVITATION)).rejects.toMatchObject({ kind: "backend_failure" });
    }
  });

  it("refuses before dialling when there is no user token, and keeps refusals and outages apart", async () => {
    const empty = harness(json(true, 200, JSON.stringify("redeemed")));
    await expect(empty.api.redeemInvitation(ORG, " ", INVITATION)).rejects.toMatchObject({ kind: "not_configured" });
    expect(empty.calls).toHaveLength(0);

    const denied = harness(json(false, 401, JSON.stringify({ code: "28000", message: "no authenticated user" })));
    await expect(denied.api.redeemInvitation(ORG, TOKEN, INVITATION)).rejects.toMatchObject({ kind: "tenancy" });

    const down = harness(json(false, 503, "upstream"));
    await expect(down.api.redeemInvitation(ORG, TOKEN, INVITATION)).rejects.toMatchObject({ kind: "backend_failure" });
  });
});

describe("a member's own display name (#878)", () => {
  it("reads and saves as the signed-in user, and names nobody", async () => {
    const read = harness(json(true, 200, "null"));
    await expect(read.api.ownDisplayName(ORG, TOKEN)).resolves.toBeNull();
    const save = harness(json(true, 200, JSON.stringify("saved")));
    await expect(save.api.saveOwnDisplayName(ORG, TOKEN, "Ana Synthetic")).resolves.toBe("saved");
    const [readCall, saveCall] = [read.calls[0], save.calls[0]];
    expect(readCall?.url).toBe(`${BASE}/rest/v1/rpc/own_display_name_v1`);
    expect(saveCall?.url).toBe(`${BASE}/rest/v1/rpc/set_own_display_name_v1`);
    expect([readCall?.headers.authorization, saveCall?.headers.authorization]).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    expect(JSON.parse(String(readCall?.body))).toEqual({ p_organisation_id: ORG });
    expect(JSON.parse(String(saveCall?.body))).toEqual({ p_organisation_id: ORG, p_display_name: "Ana Synthetic" });
  });

  it("an answer it cannot read is backend_failure, never \"no name\" or \"saved\"", async () => {
    for (const body of ["", "[]", '""', "{}", "<html>gateway</html>"]) {
      const { api } = harness(json(true, 200, body));
      await expect(api.ownDisplayName(ORG, TOKEN)).rejects.toMatchObject({ kind: "backend_failure" });
      await expect(api.saveOwnDisplayName(ORG, TOKEN, "Ana")).rejects.toMatchObject({ kind: "backend_failure" });
    }
    const denied = harness(json(false, 403, JSON.stringify({ code: "28000" })));
    await expect(denied.api.saveOwnDisplayName(ORG, TOKEN, "Ana")).rejects.toMatchObject({ kind: "tenancy" });
  });
});

describe("the Entra issuer read is keyed on the routed host (#185, ADR-0003 §3b)", () => {
  const HOST = "company1.terraoi.app";
  const ISSUER = "6f1e0000-0000-4000-8000-0000000000aa";

  it("dials entra_allowed_issuers_v1 as the user, with a body of exactly the host", async () => {
    const { api, calls } = harness(json(true, 200, JSON.stringify([ISSUER])));

    await expect(api.allowedEntraIssuers(HOST, TOKEN)).resolves.toEqual([ISSUER]);

    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(`${BASE}/rest/v1/rpc/entra_allowed_issuers_v1`);
    expect(calls[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(calls[0]?.headers.apikey).toBe(ANON);
    // No organisation id: the database resolves the tenant from the host.
    expect(JSON.parse(String(calls[0]?.body))).toEqual({ p_host: HOST });
  });

  it("an empty list is an answer: no issuer is permitted", async () => {
    const { api } = harness(json(true, 200, "[]"));
    await expect(api.allowedEntraIssuers(HOST, TOKEN)).resolves.toEqual([]);
  });

  it("a list it cannot read is backend_failure, never an empty list", async () => {
    for (const body of ["", "null", JSON.stringify(ISSUER), JSON.stringify([null]), JSON.stringify([ISSUER, 7]), JSON.stringify({ issuers: [ISSUER] }), "<html>gateway</html>"]) {
      const { api } = harness(json(true, 200, body));
      await expect(api.allowedEntraIssuers(HOST, TOKEN), body).rejects.toMatchObject({ kind: "backend_failure" });
    }
  });

  it("refuses before dialling when there is no user token, and keeps refusals and outages apart", async () => {
    const empty = harness(json(true, 200, "[]"));
    await expect(empty.api.allowedEntraIssuers(HOST, " ")).rejects.toMatchObject({ kind: "not_configured" });
    expect(empty.calls).toHaveLength(0);

    const denied = harness(json(false, 403, JSON.stringify({ code: "42501" })));
    await expect(denied.api.allowedEntraIssuers(HOST, TOKEN)).rejects.toMatchObject({ kind: "tenancy" });

    const down = harness(json(false, 503, "upstream"));
    await expect(down.api.allowedEntraIssuers(HOST, TOKEN)).rejects.toMatchObject({ kind: "backend_failure" });
  });
});

describe("the yes/no read behind the Microsoft button (#557, ADR-0003 §3b)", () => {
  const HOST = "company1.terraoi.app";

  it("dials entra_sign_in_available_v1 with the publishable key, and a body of exactly the host", async () => {
    for (const answer of [true, false]) {
      const { api, calls } = harness(json(true, 200, JSON.stringify(answer)));
      await expect(api.entraSignInAvailable(HOST)).resolves.toBe(answer);
      expect(calls).toHaveLength(1);
      expect(calls[0]?.url).toBe(`${BASE}/rest/v1/rpc/entra_sign_in_available_v1`);
      expect(calls[0]?.headers.authorization).toBe(`Bearer ${ANON}`);
      expect(calls[0]?.headers.apikey).toBe(ANON);
      expect(JSON.parse(String(calls[0]?.body))).toEqual({ p_host: HOST });
    }
  });

  it("anything but a bare boolean is backend_failure, never a yes", async () => {
    for (const body of ["", "null", "1", JSON.stringify("true"), "[true]", JSON.stringify({ available: true }), "<html>gateway</html>"]) {
      const { api } = harness(json(true, 200, body));
      await expect(api.entraSignInAvailable(HOST), body).rejects.toMatchObject({ kind: "backend_failure" });
    }
  });

  it("a refusal and an outage both reject", async () => {
    const denied = harness(json(false, 401, JSON.stringify({ code: "42501" })));
    await expect(denied.api.entraSignInAvailable(HOST)).rejects.toMatchObject({ kind: "tenancy" });
    const down = harness(json(false, 503, "upstream"));
    await expect(down.api.entraSignInAvailable(HOST)).rejects.toMatchObject({ kind: "backend_failure" });
  });
});

describe("the host read stays on its anon RPC", () => {
  it("resolves through resolve_tenant_host and validates the row", async () => {
    const { api, calls } = harness(json(true, 200, JSON.stringify([
      { organisation_id: ORG, organisation_status: "active" },
    ])));

    const host = await api.findHost("company1.terraoi.app");

    expect(calls[0]?.url).toBe(`${BASE}/rest/v1/rpc/resolve_tenant_host`);
    expect(JSON.parse(String(calls[0]?.body))).toEqual({ p_host: "company1.terraoi.app" });
    expect(host?.organisationId).toBe(ORG);
  });

  it("answers null for a host the registry does not know", async () => {
    const { api } = harness(json(true, 200, "[]"));
    await expect(api.findHost("evil.terraoi.app")).resolves.toBeNull();
  });
});

describe("the failure vocabulary is closed and safe", () => {
  it("names no table, no SQLSTATE and no provider in the thrown message", async () => {
    const { api } = harness(json(false, 500, JSON.stringify({
      code: "42501",
      message: `permission denied for table organisation_memberships in schema public on pooler.internal:6543`,
    })));

    const error = await api.policyRevision(ORG, TOKEN).catch((e: unknown) => e);
    expect(isTenancyReadError(error)).toBe(true);
    const message = String((error as Error).message);
    for (const leak of ["organisation_memberships", "pooler.internal", "42501", "public"]) {
      expect(message).not.toContain(leak);
    }
    expect(error).toMatchObject({ kind: "tenancy" });
  });

  it("treats a non-JSON success as a backend failure, not as empty data", async () => {
    const { api } = harness(json(true, 200, "<html>gateway</html>"));
    await expect(api.findMembership(ORG, TOKEN)).rejects.toMatchObject({ kind: "backend_failure" });
  });
});

describe("the RPC base is PostgREST under the project URL (R-5)", () => {
  it("does not append /rest/v1 twice when the configured URL already ends with it", async () => {
    const calls: string[] = [];
    const api = createTenancyDataApi({
      supabaseUrl: `${BASE}/rest/v1/`,
      anonKey: ANON,
      fetchImpl: async (url) => {
        calls.push(url);
        return { ok: true, status: 200, text: async () => "[]" } as Awaited<
          ReturnType<TenancyFetch>
        >;
      },
    });
    await api.findHost("company1.terraoi.app");
    expect(calls).toEqual([`${BASE}/rest/v1/rpc/resolve_tenant_host`]);
  });
});

describe("a privileged key in the binding is refused before any request (#385 ruling, FAQ-0027)", () => {
  // Synthetic values only, built here; neither is a real key.
  const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
  const privileged = [
    { what: "secret-prefixed key", key: `${["sb", "secret", ""].join("_")}synthetic` },
    {
      what: "service_role JWT (role in the payload)",
      key: `${b64('{"alg":"HS256","typ":"JWT"}')}.${b64('{"role":"service_role","iss":"synthetic"}')}.${b64("synthetic-signature-not-a-real-key")}`,
    },
  ];

  function withKey(anonKey: string) {
    const calls: string[] = [];
    const api = createTenancyDataApi({
      supabaseUrl: BASE,
      anonKey,
      fetchImpl: async (url) => {
        calls.push(url);
        return { ok: true, status: 200, text: async () => "[]" };
      },
    });
    return { api, calls };
  }

  it("every read throws not_configured with zero fetches, as for an unbound base", async () => {
    for (const { what, key } of privileged) {
      for (const anonKey of [key, `  ${key}\n`]) {
        const { api, calls } = withKey(anonKey);
        const reads: Array<Promise<unknown>> = [
          api.findHost("company1.terraoi.app"),
          api.findMembership(ORG, TOKEN),
          api.policyRevision(ORG, TOKEN),
          api.currentAccess(ORG, TOKEN),
          api.redeemInvitation(ORG, TOKEN, INVITATION),
          api.allowedEntraIssuers("company1.terraoi.app", TOKEN),
          api.entraSignInAvailable("company1.terraoi.app"),
        ];
        for (const read of reads) {
          const error = await read.then(
            () => undefined,
            (e: unknown) => e,
          );
          expect(isTenancyReadError(error), what).toBe(true);
          expect(error, what).toMatchObject({ kind: "not_configured" });
          expect(String((error as Error).message), what).not.toContain(key);
        }
        expect(calls, what).toHaveLength(0);
      }
    }
  });

  it("matches the unbound-base refusal exactly", async () => {
    const unbound = createTenancyDataApi({ supabaseUrl: "", anonKey: ANON, fetchImpl: async () => {
      throw new Error("must not dial");
    } });
    const expected = await unbound.findHost("company1.terraoi.app").catch((e: unknown) => e);
    for (const { what, key } of privileged) {
      const { api } = withKey(key);
      const actual = await api.findHost("company1.terraoi.app").catch((e: unknown) => e);
      expect(actual, what).toEqual(expected);
      expect((actual as Error).message, what).toBe((expected as Error).message);
    }
  });

  it("the existing synthetic publishable key still goes out as the apikey", async () => {
    const { api, calls } = harness(json(true, 200, "[]"));
    await expect(api.findHost("company1.terraoi.app")).resolves.toBeNull();
    await expect(api.findMembership(ORG, TOKEN)).resolves.toBeNull();
    expect(calls).toHaveLength(2);
    expect(calls[0]?.headers.apikey).toBe(ANON);
    expect(calls[1]?.headers.apikey).toBe(ANON);
  });
});
