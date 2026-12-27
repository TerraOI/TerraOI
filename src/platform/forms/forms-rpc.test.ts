import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { createTenantContext } from "@/contracts/tenant-context";

import { buildFormsPorts } from "./adapters";
import { createFormsRpcClient } from "./forms-rpc";
import { SEEDED_FORM_TEMPLATE_ROWS } from "./seeded-template-fixtures";
import { mapFormTemplateRow } from "./template-schema";

const COMPANY1_ORG = "11111111-1111-4111-8111-111111111111";
const COMPANY2_ORG = "22222222-2222-4222-8222-222222222222";
const SUBMISSION_ID = "aa000000-0000-4000-8000-000000000001";
const SUPERSEDED_ID = "aa000000-0000-4000-8000-000000000000";
// Synthetic publishable key for tests only (#366 ruling, FAQ-0027); not a real key.
const PUBLISHABLE_KEY = "synthetic-publishable-key-not-a-real-key";

const uavRow = SEEDED_FORM_TEMPLATE_ROWS[0]!;
const siteARow = SEEDED_FORM_TEMPLATE_ROWS[1]!;
const gprRow = SEEDED_FORM_TEMPLATE_ROWS[2]!;
const uavTemplate = mapFormTemplateRow(uavRow);
const gprTemplate = mapFormTemplateRow(gprRow);

const CTX_1 = createTenantContext({
  organisationId: COMPANY1_ORG,
  host: "company1.terraoi.app",
  userId: "00000000-0000-4000-8000-0000000000a1",
  membershipId: "99000000-0000-4000-8000-000000000001",
  membershipStatus: "active",
  roles: ["admin"],
  permittedServiceKeys: [],
  permittedProjectIds: [],
  policyRevision: 1,
  resolvedAt: "2026-11-20T00:00:00Z",
});

const CTX_2 = createTenantContext({
  organisationId: COMPANY2_ORG,
  host: "company2.terraoi.app",
  userId: "00000000-0000-4000-8000-0000000000b1",
  membershipId: "99000000-0000-4000-8000-000000000002",
  membershipStatus: "active",
  roles: ["admin"],
  permittedServiceKeys: [],
  permittedProjectIds: [],
  policyRevision: 1,
  resolvedAt: "2026-11-20T00:00:00Z",
});

const VALID_UAV_VALUES = {
  airframe_check: "Tether and props checked",
  battery_pct: 92,
  weather_notes: "Wind 4 m/s, synthetic",
};

describe("forms RPC client (unit)", () => {
  it("refuses invalid inputs or closed template version locally without calling the socket", async () => {
    const fetchImpl = vi.fn();
    const client = createFormsRpcClient({
      postgrestBaseUrl: "https://example.supabase.co/rest/v1",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl,
    });

    const closed = await client.saveDraft({
      context: CTX_1,
      accessToken: "user-token-1",
      template: uavTemplate,
      templateVersion: "v0",
      values: VALID_UAV_VALUES,
    });
    expect(closed.ok).toBe(false);
    if (!closed.ok) expect(closed.kind).toBe("version_closed");

    const invalid = await client.saveDraft({
      context: CTX_1,
      accessToken: "user-token-1",
      template: uavTemplate,
      templateVersion: "v1",
      values: { airframe_check: "only one field" },
    });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) expect(invalid.kind).toBe("validation");

    const badSub = await client.submitDraft({
      context: CTX_1,
      accessToken: "user-token-1",
      draft: { submissionId: "not-a-uuid", revision: 1 },
    });
    expect(badSub.ok).toBe(false);
    if (!badSub.ok) expect(badSub.kind).toBe("validation");

    const badTemplateId = await client.getTemplate({
      context: CTX_1,
      accessToken: "user-token-1",
      templateId: "not-a-uuid",
    });
    expect(badTemplateId.ok).toBe(false);
    if (!badTemplateId.ok) expect(badTemplateId.kind).toBe("validation");

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses a value containing U+0000 as a field error without calling the socket", async () => {
    const fetchImpl = vi.fn();
    const client = createFormsRpcClient({
      postgrestBaseUrl: "https://example.supabase.co/rest/v1",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl,
    });
    const outcome = await client.saveDraft({
      context: CTX_1,
      accessToken: "user-token-1",
      template: uavTemplate,
      templateVersion: "v1",
      values: { ...VALID_UAV_VALUES, weather_notes: "Wind 4 m/s\u0000, synthetic" },
    });
    expect(outcome.ok).toBe(false);
    if (outcome.ok || outcome.kind !== "validation") throw new Error("expected a validation refusal");
    expect(Object.keys(outcome.fieldErrors ?? {})).toEqual(["weather_notes"]);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("maps tenancy SQLSTATEs and backend refusals to safe copy without leaking PostgREST detail", async () => {
    const secretDbMsg = "relation public.form_submissions policy denied org=11111111";
    const client42501 = createFormsRpcClient({
      postgrestBaseUrl: "https://example.supabase.co/rest/v1",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: async () =>
        new Response(JSON.stringify({ code: "42501", message: secretDbMsg }), { status: 403 }),
    });

    const denied = await client42501.submitDraft({
      context: CTX_1,
      accessToken: "user-token-1",
      draft: { submissionId: SUBMISSION_ID, revision: 1 },
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) {
      expect(denied.kind).toBe("tenancy");
      expect(denied.message).not.toContain(secretDbMsg);
      expect(denied.message).not.toContain("42501");
    }

    const deniedList = await client42501.listTemplates({
      context: CTX_1,
      accessToken: "user-token-1",
    });
    expect(deniedList.ok).toBe(false);
    if (!deniedList.ok) {
      expect(deniedList.kind).toBe("tenancy");
      expect(deniedList.message).not.toContain(secretDbMsg);
    }

    const client22023 = createFormsRpcClient({
      postgrestBaseUrl: "https://example.supabase.co/rest/v1",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: async () =>
        new Response(JSON.stringify({ code: "22023", message: "this submission was already captured" }), { status: 400 }),
    });
    const replayed = await client22023.submitDraft({
      context: CTX_1,
      accessToken: "user-token-1",
      draft: { submissionId: SUBMISSION_ID, revision: 1 },
    });
    expect(replayed.ok).toBe(false);
    if (!replayed.ok) {
      expect(replayed.kind).toBe("rejected");
    }
  });

  it("rejects malformed or unsafe template payloads from list_form_templates_v1 and get_form_template_v1", async () => {
    const badListClient = createFormsRpcClient({
      postgrestBaseUrl: "https://example.supabase.co/rest/v1",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: async () => new Response(JSON.stringify({ not: "an array" }), { status: 200 }),
    });
    const badList = await badListClient.listTemplates({ context: CTX_1, accessToken: "user-token-1" });
    expect(badList.ok).toBe(false);
    if (!badList.ok) expect(badList.kind).toBe("backend_failure");

    const unsafeRowClient = createFormsRpcClient({
      postgrestBaseUrl: "https://example.supabase.co/rest/v1",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: async () =>
        new Response(
          JSON.stringify([{ ...uavRow, data_class: "restricted" }]),
          { status: 200 },
        ),
    });
    const unsafeGet = await unsafeRowClient.getTemplate({
      context: CTX_1,
      accessToken: "user-token-1",
      templateId: uavRow.id,
    });
    expect(unsafeGet.ok).toBe(false);
    if (!unsafeGet.ok) expect(unsafeGet.kind).toBe("backend_failure");
  });

  describe("listTemplates with a row the contract refuses", () => {
    const REFUSED_NAME = "Refused synthetic template";

    async function listRows(rows: unknown) {
      const errors = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const client = createFormsRpcClient({
          postgrestBaseUrl: "https://example.supabase.co/rest/v1",
          publishableKey: PUBLISHABLE_KEY,
          fetchImpl: async () => new Response(JSON.stringify(rows), { status: 200 }),
        });
        const outcome = await client.listTemplates({ context: CTX_1, accessToken: "user-token-1" });
        return { outcome, logged: errors.mock.calls.map((call) => [...call]) };
      } finally {
        errors.mockRestore();
      }
    }

    it("leaves that row out, keeps the others and logs only its template id", async () => {
      const { outcome, logged } = await listRows([
        uavRow,
        { ...siteARow, name: REFUSED_NAME, data_class: "restricted" },
        gprRow,
      ]);
      expect(outcome).toEqual({ ok: true, templates: [uavTemplate, gprTemplate] });
      expect(logged).toEqual([
        ["form template refused", { host: CTX_1.host, step: "list_form_templates", templateId: siteARow.id }],
      ]);
    });

    it("never logs an id that is not a UUID, or a row that is not an object", async () => {
      const { outcome, logged } = await listRows([{ ...siteARow, id: REFUSED_NAME }, null, uavRow]);
      expect(outcome).toEqual({ ok: true, templates: [uavTemplate] });
      const line = ["form template refused", { host: CTX_1.host, step: "list_form_templates" }];
      expect(logged).toEqual([line, line]);
    });

    it("stays backend_failure when every row is refused, so a shape drift is not shown as no forms", async () => {
      const { outcome } = await listRows([
        { ...uavRow, unexpected_column: 1 },
        { ...gprRow, unexpected_column: 1 },
      ]);
      expect(outcome).toMatchObject({ ok: false, kind: "backend_failure" });
    });

    it("answers an empty list as no templates", async () => {
      const { outcome, logged } = await listRows([]);
      expect(outcome).toEqual({ ok: true, templates: [] });
      expect(logged).toEqual([]);
    });
  });

  it("preserves draftSubmissionId when saveAndSubmit saves the draft but submit_form_v2 refuses permission", async () => {
    let calls = 0;
    const client = createFormsRpcClient({
      postgrestBaseUrl: "https://example.supabase.co/rest/v1",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: async (url) => {
        calls += 1;
        if (url.endsWith("/rpc/save_form_draft_v1")) {
          return new Response(JSON.stringify(SUBMISSION_ID), { status: 200 });
        }
        return new Response(JSON.stringify({ code: "42501", message: "not permitted to publish" }), { status: 403 });
      },
    });

    const outcome = await client.saveAndSubmit({
      context: CTX_1,
      accessToken: "user-token-1",
      template: uavTemplate,
      templateVersion: "v1",
      values: VALID_UAV_VALUES,
    });
    expect(calls).toBe(2);
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.kind).toBe("tenancy");
      expect(outcome.draft).toEqual({ submissionId: SUBMISSION_ID, revision: 1 });
    }
  });

  describe("saving over a draft (#677)", () => {
    const SAVE = { context: CTX_1, accessToken: "user-token-1", template: uavTemplate, templateVersion: "v1", values: VALID_UAV_VALUES };
    const DRAFT = { submissionId: SUBMISSION_ID, revision: 4 };

    function clientAnswering(answers: Record<string, () => Response>) {
      const calls: Array<[string, unknown]> = [];
      const client = createFormsRpcClient({
        postgrestBaseUrl: "https://example.supabase.co/rest/v1",
        publishableKey: PUBLISHABLE_KEY,
        fetchImpl: async (url, init) => {
          const rpc = url.slice(url.lastIndexOf("/") + 1);
          calls.push([rpc, JSON.parse(String(init?.body))]);
          return answers[rpc]?.() ?? new Response("{}", { status: 500 });
        },
      });
      return { client, calls };
    }
    const stale = () =>
      new Response(JSON.stringify({ code: "22023", details: "stale_draft", message: "this draft was changed somewhere else" }), { status: 400 });
    const UPDATE_BODY = { p_organisation_id: COMPANY1_ORG, p_submission_id: SUBMISSION_ID, p_revision: 4, p_values: VALID_UAV_VALUES };

    it("updates the named row at its revision, and submits the revision that the save returned", async () => {
      const { client, calls } = clientAnswering({
        update_form_draft_v1: () => new Response("5"),
        submit_form_v2: () => new Response(JSON.stringify(SUBMISSION_ID)),
      });
      expect(await client.saveDraft({ ...SAVE, draft: DRAFT })).toEqual({ ok: true, submissionId: SUBMISSION_ID, revision: 5 });
      expect(await client.saveAndSubmit({ ...SAVE, draft: DRAFT })).toEqual({ ok: true, submissionId: SUBMISSION_ID });
      expect(calls).toEqual([
        ["update_form_draft_v1", UPDATE_BODY],
        ["update_form_draft_v1", UPDATE_BODY],
        ["submit_form_v2", { p_organisation_id: COMPANY1_ORG, p_submission_id: SUBMISSION_ID, p_revision: 5 }],
      ]);
    });

    it("says that the draft changed somewhere else, on save and on submit, and submits nothing after a refused save", async () => {
      const refusal = {
        ok: false,
        kind: "draft_changed",
        message: "This draft was changed somewhere else. Open it again to see the latest version.",
      };
      const { client, calls } = clientAnswering({ update_form_draft_v1: stale, submit_form_v2: stale });
      expect(await client.saveDraft({ ...SAVE, draft: DRAFT })).toEqual(refusal);
      expect(await client.submitDraft({ context: CTX_1, accessToken: "user-token-1", draft: DRAFT })).toEqual(refusal);
      calls.length = 0;
      expect(await client.saveAndSubmit({ ...SAVE, draft: DRAFT })).toEqual(refusal);
      expect(calls.map(([rpc]) => rpc)).toEqual(["update_form_draft_v1"]);
    });

    it("returns the saved draft's new revision when only the submit fails", async () => {
      const { client } = clientAnswering({
        update_form_draft_v1: () => new Response("5"),
        submit_form_v2: () => new Response(JSON.stringify({ code: "42501", message: "not permitted" }), { status: 403 }),
      });
      expect(await client.saveAndSubmit({ ...SAVE, draft: DRAFT })).toMatchObject({
        ok: false,
        kind: "tenancy",
        draft: { submissionId: SUBMISSION_ID, revision: 5 },
      });
    });

    it("refuses a malformed draft id locally and an unreadable revision as backend_failure", async () => {
      const { client, calls } = clientAnswering({ update_form_draft_v1: () => new Response("null") });
      const malformed = await client.saveDraft({ ...SAVE, draft: { submissionId: "nope", revision: 1 } });
      expect(malformed.ok === false && malformed.kind).toBe("validation");
      expect(calls).toEqual([]);
      const unreadable = await client.saveDraft({ ...SAVE, draft: DRAFT });
      expect(unreadable.ok === false && unreadable.kind).toBe("backend_failure");
    });
  });
});

describe("forms RPC client: draft and submitted-value reads (#220 N1, N2)", () => {
  const DRAFT_ROW = {
    id: SUBMISSION_ID,
    template_id: uavRow.id,
    template_version: "v1",
    revision: 3,
    values_json: VALID_UAV_VALUES,
    supersedes_submission_id: null,
    created_at: "2026-12-04T09:00:00+00:00",
    updated_at: "2026-12-04T09:30:00+00:00",
  };

  function recordingFetch(respond: (path: string) => Response) {
    const calls: Array<{ path: string; auth: string | null; body: Record<string, unknown> }> = [];
    const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname.replace("/rest/v1", "");
      calls.push({
        path,
        auth: new Headers(init?.headers).get("authorization"),
        body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      });
      return respond(path);
    });
    return { calls, fetchImpl };
  }

  it("lists the caller's drafts through list_form_drafts_v2 with the tenant from TenantContext", async () => {
    const { calls, fetchImpl } = recordingFetch(() => new Response(JSON.stringify([DRAFT_ROW]), { status: 200 }));
    const client = createFormsRpcClient({
      postgrestBaseUrl: "https://example.supabase.co/rest/v1",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl,
    });

    const all = await client.listDrafts({ context: CTX_1, accessToken: "token-company1" });
    const one = await client.listDrafts({ context: CTX_1, accessToken: "token-company1", templateId: uavRow.id });

    expect(all).toEqual({
      ok: true,
      drafts: [
        {
          id: SUBMISSION_ID,
          templateId: uavRow.id,
          templateVersion: "v1",
          revision: 3,
          values: VALID_UAV_VALUES,
          supersedesSubmissionId: null,
          updatedAt: "2026-12-04T09:30:00.000Z",
        },
      ],
    });
    expect(one.ok).toBe(true);
    expect(calls.map((c) => c.path)).toEqual(["/rpc/list_form_drafts_v2", "/rpc/list_form_drafts_v2"]);
    expect(calls[0]?.auth).toBe("Bearer token-company1");
    expect(calls[0]?.body).toEqual({ p_organisation_id: COMPANY1_ORG, p_template_id: null });
    expect(calls[1]?.body).toEqual({ p_organisation_id: COMPANY1_ORG, p_template_id: uavRow.id });
  });

  it("reads one submitted row through get_form_submission_values_v1 and maps no row to null", async () => {
    const { calls, fetchImpl } = recordingFetch(() =>
      new Response(
        JSON.stringify([
          { id: SUPERSEDED_ID, template_id: uavRow.id, template_version: "v1", values_json: VALID_UAV_VALUES },
        ]),
        { status: 200 },
      ),
    );
    const client = createFormsRpcClient({
      postgrestBaseUrl: "https://example.supabase.co/rest/v1",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl,
    });
    const found = await client.getSubmittedValues({
      context: CTX_1,
      accessToken: "token-company1",
      submissionId: SUPERSEDED_ID,
    });
    expect(found).toEqual({
      ok: true,
      submission: { id: SUPERSEDED_ID, templateId: uavRow.id, templateVersion: "v1", values: VALID_UAV_VALUES },
    });
    expect(calls[0]?.path).toBe("/rpc/get_form_submission_values_v1");
    expect(calls[0]?.body).toEqual({ p_organisation_id: COMPANY1_ORG, p_submission_id: SUPERSEDED_ID });

    const emptyClient = createFormsRpcClient({
      postgrestBaseUrl: "https://example.supabase.co/rest/v1",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: async () => new Response("[]", { status: 200 }),
    });
    expect(
      await emptyClient.getSubmittedValues({ context: CTX_2, accessToken: "token-company2", submissionId: SUPERSEDED_ID }),
    ).toEqual({ ok: true, submission: null });
  });

  it("refuses malformed ids locally and malformed rows as backend_failure", async () => {
    const fetchImpl = vi.fn();
    const client = createFormsRpcClient({
      postgrestBaseUrl: "https://example.supabase.co/rest/v1",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl,
    });
    const badTemplate = await client.listDrafts({ context: CTX_1, accessToken: "t", templateId: "nope" });
    const badSubmission = await client.getSubmittedValues({ context: CTX_1, accessToken: "t", submissionId: "nope" });
    expect(badTemplate.ok === false && badTemplate.kind).toBe("validation");
    expect(badSubmission.ok === false && badSubmission.kind).toBe("validation");
    expect(fetchImpl).not.toHaveBeenCalled();

    const malformed = createFormsRpcClient({
      postgrestBaseUrl: "https://example.supabase.co/rest/v1",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: async () => new Response(JSON.stringify([{ ...DRAFT_ROW, values_json: "not an object" }]), { status: 200 }),
    });
    const drafts = await malformed.listDrafts({ context: CTX_1, accessToken: "t" });
    expect(drafts.ok === false && drafts.kind).toBe("backend_failure");

    const twoRows = createFormsRpcClient({
      postgrestBaseUrl: "https://example.supabase.co/rest/v1",
      publishableKey: PUBLISHABLE_KEY,
      fetchImpl: async () =>
        new Response(
          JSON.stringify([
            { id: SUPERSEDED_ID, template_id: uavRow.id, template_version: "v1", values_json: {} },
            { id: SUBMISSION_ID, template_id: uavRow.id, template_version: "v1", values_json: {} },
          ]),
          { status: 200 },
        ),
    });
    const values = await twoRows.getSubmittedValues({ context: CTX_1, accessToken: "t", submissionId: SUPERSEDED_ID });
    expect(values.ok === false && values.kind).toBe("backend_failure");
  });
});

describe("forms RPC client (loopback HTTP harness, COORDINATION §6a)", () => {
  let baseUrl = "";
  const seen: Array<{
    path: string;
    auth: string | undefined;
    apikey: string | string[] | undefined;
    headers: string;
    raw: string;
    body: Record<string, unknown>;
  }> = [];

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += String(chunk);
    });
    req.on("end", () => {
      const body = JSON.parse(raw) as Record<string, unknown>;
      seen.push({
        path: req.url ?? "",
        auth: req.headers.authorization,
        apikey: req.headers.apikey,
        headers: JSON.stringify(req.headers),
        raw,
        body,
      });
      res.setHeader("content-type", "application/json");
      if (req.url === "/rpc/list_form_templates_v1") {
        res.statusCode = 200;
        if (body.p_organisation_id === COMPANY1_ORG) {
          res.end(
            JSON.stringify([
              { ...uavRow, published_at: "2026-11-01T00:00:00+00:00" },
              { ...siteARow, published_at: "2026-11-01T00:00:00+00:00" },
            ]),
          );
          return;
        }
        if (body.p_organisation_id === COMPANY2_ORG) {
          res.end(JSON.stringify([{ ...gprRow, published_at: "2026-11-01T00:00:00+00:00" }]));
          return;
        }
        res.end("[]");
        return;
      }
      if (req.url === "/rpc/get_form_template_v1") {
        res.statusCode = 200;
        if (body.p_organisation_id === COMPANY1_ORG && body.p_template_id === siteARow.id) {
          res.end(JSON.stringify([{ ...siteARow, published_at: "2026-11-01T00:00:00+00:00" }]));
          return;
        }
        res.end("[]");
        return;
      }
      if (req.url === "/rpc/save_form_draft_v1") {
        res.statusCode = 200;
        res.end(JSON.stringify(SUBMISSION_ID));
        return;
      }
      if (req.url === "/rpc/submit_form_v2") {
        res.statusCode = 200;
        res.end(JSON.stringify(body.p_submission_id));
        return;
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });

  beforeAll(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address() as AddressInfo;
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  it("reads templates through list_form_templates_v1 and get_form_template_v1 via buildFormsPorts and withTenantRpc", async () => {
    const ports = buildFormsPorts({ POSTGREST_BASE_URL: baseUrl, SUPABASE_ANON_KEY: PUBLISHABLE_KEY });

    const [c1List, c2List, siteAGet, foreignGet] = await Promise.all([
      ports.formsRpc.listTemplates({ context: CTX_1, accessToken: "token-company1" }),
      ports.formsRpc.listTemplates({ context: CTX_2, accessToken: "token-company2" }),
      ports.formsRpc.getTemplate({ context: CTX_1, accessToken: "token-company1", templateId: siteARow.id }),
      ports.formsRpc.getTemplate({ context: CTX_1, accessToken: "token-company1", templateId: gprRow.id }),
    ]);

    expect(c1List.ok).toBe(true);
    if (c1List.ok) {
      expect(c1List.templates.map((t) => t.id)).toEqual([uavRow.id, siteARow.id]);
      expect(c1List.templates[0]?.publishedAt).toBe("2026-11-01T00:00:00.000Z");
    }

    expect(c2List.ok).toBe(true);
    if (c2List.ok) {
      expect(c2List.templates.map((t) => t.id)).toEqual([gprRow.id]);
    }

    expect(siteAGet.ok).toBe(true);
    if (siteAGet.ok) {
      expect(siteAGet.template?.id).toBe(siteARow.id);
      expect(siteAGet.template?.projectId).toBe(siteARow.project_id);
    }

    expect(foreignGet).toEqual({ ok: true, template: null });

    const c1ListReq = seen.find(
      (r) => r.path === "/rpc/list_form_templates_v1" && r.auth === "Bearer token-company1",
    );
    expect(c1ListReq?.body).toEqual({ p_organisation_id: COMPANY1_ORG });
    // The builder forwards the env's SUPABASE_ANON_KEY as the apikey (#366 ruling, FAQ-0027).
    expect(c1ListReq?.apikey).toBe(PUBLISHABLE_KEY);

    const siteAGetReq = seen.find(
      (r) => r.path === "/rpc/get_form_template_v1" && r.body.p_template_id === siteARow.id,
    );
    expect(siteAGetReq?.auth).toBe("Bearer token-company1");
    expect(siteAGetReq?.body).toEqual({
      p_organisation_id: COMPANY1_ORG,
      p_template_id: siteARow.id,
    });
  });

  it("sends p_organisation_id from TenantContext and bearer token over real HTTP with no cross-tenant bleed", async () => {
    const client = createFormsRpcClient({ postgrestBaseUrl: baseUrl, publishableKey: PUBLISHABLE_KEY });

    const [first, second] = await Promise.all([
      client.saveDraft({
        context: CTX_1,
        accessToken: "token-company1",
        template: uavTemplate,
        templateVersion: "v1",
        values: VALID_UAV_VALUES,
        supersedesSubmissionId: SUPERSEDED_ID,
      }),
      client.saveDraft({
        context: CTX_2,
        accessToken: "token-company2",
        template: gprTemplate,
        templateVersion: "v1",
        values: { line_id: "L-01", passes: 2 },
      }),
    ]);

    expect(first).toEqual({ ok: true, submissionId: SUBMISSION_ID, revision: 1 });
    expect(second).toEqual({ ok: true, submissionId: SUBMISSION_ID, revision: 1 });

    const submitted = await client.submitDraft({
      context: CTX_1,
      accessToken: "token-company1",
      draft: { submissionId: SUBMISSION_ID, revision: 1 },
    });
    expect(submitted).toEqual({ ok: true, submissionId: SUBMISSION_ID });

    const c1Draft = seen.find((r) => r.path === "/rpc/save_form_draft_v1" && r.auth === "Bearer token-company1");
    expect(c1Draft?.body).toEqual({
      p_organisation_id: COMPANY1_ORG,
      p_template_id: uavTemplate.id,
      p_template_version: "v1",
      p_values: VALID_UAV_VALUES,
      p_supersedes_submission_id: SUPERSEDED_ID,
    });

    const c2Draft = seen.find((r) => r.path === "/rpc/save_form_draft_v1" && r.auth === "Bearer token-company2");
    expect(c2Draft?.body).toEqual({
      p_organisation_id: COMPANY2_ORG,
      p_template_id: gprTemplate.id,
      p_template_version: "v1",
      p_values: { line_id: "L-01", passes: 2 },
      p_supersedes_submission_id: null,
    });

    const c1Submit = seen.find((r) => r.path === "/rpc/submit_form_v2");
    expect(c1Submit?.auth).toBe("Bearer token-company1");
    expect(c1Submit?.body).toEqual({
      p_organisation_id: COMPANY1_ORG,
      p_submission_id: SUBMISSION_ID,
      p_revision: 1,
    });

    // apikey equals the configured publishable key, and no header or body carries a
    // service-role-shaped or sb_secret_ value (#366 ruling, FAQ-0027).
    expect(seen.length).toBeGreaterThan(0);
    for (const request of seen) {
      expect(request.apikey).toBe(PUBLISHABLE_KEY);
      expect(request.headers).not.toMatch(/service[_-]?role|sb_secret_/i);
      expect(request.raw).not.toMatch(/service[_-]?role|sb_secret_/i);
    }
  });
});
