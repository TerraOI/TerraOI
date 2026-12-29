import { describe, expect, it, vi } from "vitest";

import { issueCsrfToken, issueSessionCsrfToken } from "@/platform/identity/csrf";
import { brokenOff } from "@/platform/identity/request-fixtures";
import { issueSession } from "@/platform/identity/session";
import { createTokenCipher, type SessionStore, type StoredSession } from "@/platform/identity/session-store";

import { createFormsRpcClient } from "./forms-rpc";
import {
  buildFormDetailView,
  buildFormsListView,
  handleFormAction,
  MAX_FORM_BODY_BYTES,
  type FormsPorts,
} from "./forms-service";
import { SEEDED_FORM_TEMPLATE_ROWS } from "./seeded-template-fixtures";
import { mapFormTemplateRow, MAX_SUBMISSION_JSON_CHARS } from "./template-schema";

const COMPANY1_ORG = "11111111-1111-4111-8111-111111111111";
const USER_ID = "00000000-0000-4000-8000-0000000000a1";
const MEMBERSHIP_ID = "99000000-0000-4000-8000-000000000001";
const UAV_TEMPLATE_ID = "80000000-0000-4000-8000-000000000001";
const GPR_TEMPLATE_ID = "80000000-0000-4000-8000-000000000003";
const SUBMISSION_ID = "aa000000-0000-4000-8000-000000000001";
const NOW = 1_763_600_000;
const SIGNING_SECRET = "0123456789abcdef0123456789abcdef";
const TOKEN_KEY = "fedcba9876543210fedcba9876543210";

const UAV_TEMPLATE = mapFormTemplateRow(SEEDED_FORM_TEMPLATE_ROWS[0]!);

function memorySessionStore(): SessionStore {
  const rows = new Map<string, StoredSession>();
  return {
    insert: async ({ sessionKey, session }) => {
      rows.set(sessionKey, session);
    },
    find: async ({ sessionKey }) => rows.get(sessionKey) ?? null,
    revoke: async (sessionKey, now) => {
      const existing = rows.get(sessionKey);
      if (existing) rows.set(sessionKey, { ...existing, revokedAt: now });
    },
    replaceTokens: async () => true,
  };
}

async function setupFixture(overrides: Partial<FormsPorts> = {}) {
  const store = memorySessionStore();
  const cipher = createTokenCipher({ currentVersion: "v1", keys: { v1: TOKEN_KEY } });
  const issued = await issueSession({
    userId: USER_ID,
    host: "company1.terraoi.app",
    tokens: { accessToken: "supa-access-1", refreshToken: "supa-refresh-1", expiresAt: NOW + 3600 },
    store,
    cipher,
    now: NOW,
    secureTransport: true,
  });
  const cookieHeader = `${issued.cookie.name}=${issued.cookie.value}`;
  const csrfToken = (await issueSessionCsrfToken({
    host: "company1.terraoi.app",
    secret: SIGNING_SECRET,
    now: NOW,
    cookieHeader,
  })) as string;

  const listTemplates = vi.fn().mockResolvedValue({ ok: true, templates: [UAV_TEMPLATE] });
  const getTemplate = vi.fn().mockImplementation(async ({ templateId }: { templateId: string }) => ({
    ok: true,
    template: templateId === UAV_TEMPLATE_ID ? UAV_TEMPLATE : null,
  }));
  const saveDraft = vi.fn().mockResolvedValue({ ok: true, submissionId: SUBMISSION_ID, revision: 1 });
  const submitDraft = vi.fn().mockResolvedValue({ ok: true, submissionId: SUBMISSION_ID });
  const saveAndSubmit = vi.fn().mockResolvedValue({ ok: true, submissionId: SUBMISSION_ID });
  const listDrafts = vi.fn().mockResolvedValue({ ok: true, drafts: [] });
  const getSubmittedValues = vi.fn().mockResolvedValue({ ok: true, submission: null });

  const ports: FormsPorts = {
    now: () => NOW,
    signingSecret: () => SIGNING_SECRET,
    sessionStore: () => store,
    tokenCipher: () => cipher,
    tokenRefresher: () => ({ refresh: async () => null }),
    findHost: async (host) =>
      host === "company1.terraoi.app"
        ? { organisationId: COMPANY1_ORG, organisationStatus: "active" }
        : null,
    findMembership: async () => ({
      membershipId: MEMBERSHIP_ID,
      status: "active",
      roles: ["admin"],
      permittedServiceKeys: [],
      permittedProjectIds: [],
    }),
    policyRevision: async () => 1,
    formsRpc: { listTemplates, getTemplate, saveDraft, submitDraft, saveAndSubmit, listDrafts, getSubmittedValues },
    ...overrides,
  };

  return {
    ports,
    cookieHeader,
    csrfToken,
    listTemplates,
    getTemplate,
    saveDraft,
    submitDraft,
    saveAndSubmit,
    listDrafts,
    getSubmittedValues,
  };
}

/** One of the caller's drafts as `list_form_drafts_v2` returns it, id SUBMISSION_ID on UAV v1. */
function storedDraft(
  values: Record<string, unknown>,
  overrides: Partial<{ templateVersion: string; supersedesSubmissionId: string | null }> = {},
) {
  return {
    id: SUBMISSION_ID,
    templateId: UAV_TEMPLATE_ID,
    templateVersion: overrides.templateVersion ?? "v1",
    revision: 1,
    values,
    supersedesSubmissionId: overrides.supersedesSubmissionId ?? null,
    updatedAt: "2026-12-22T00:00:00.000Z",
  };
}

// #641 rule 5: the access token expired a second ago and the refresh did not produce a new one.
describe("forms with an expired access token (#641)", () => {
  const expired = { now: () => NOW + 3601 };
  const formsRequest = (cookieHeader: string) => new Request("https://company1.terraoi.app/forms", { headers: { cookie: cookieHeader } });

  it("a refused refresh sends the visitor to sign in, and reads nothing", async () => {
    const { ports, cookieHeader, listTemplates } = await setupFixture({ ...expired, tokenRefresher: () => ({ refresh: async () => "refused" }) });
    expect(await buildFormsListView({ request: formsRequest(cookieHeader), ports })).toEqual({ kind: "redirect", location: "/login" });
    expect(listTemplates).not.toHaveBeenCalled();
  });

  it("a failed refresh is unavailable, not a redirect to sign in", async () => {
    const { ports, cookieHeader, listTemplates } = await setupFixture({ ...expired, tokenRefresher: () => ({ refresh: async () => null }) });
    const view = await buildFormsListView({ request: formsRequest(cookieHeader), ports });
    expect(view.kind).toBe("unavailable");
    expect(listTemplates).not.toHaveBeenCalled();
  });
});

describe("forms views (GET /forms, GET /forms/:id)", () => {
  it("lists authorized tenant templates via scoped read RPC and hides foreign templates", async () => {
    const { ports, cookieHeader, listTemplates, getTemplate } = await setupFixture();
    const listView = await buildFormsListView({
      request: new Request("https://company1.terraoi.app/forms", { headers: { cookie: cookieHeader } }),
      ports,
    });
    expect(listView.kind).toBe("ready");
    if (listView.kind === "ready") {
      expect(listView.templates.map((t) => t.id)).toEqual([UAV_TEMPLATE_ID]);
    }
    expect(listTemplates).toHaveBeenCalledWith(
      expect.objectContaining({
        accessToken: "supa-access-1",
        context: expect.objectContaining({ organisationId: COMPANY1_ORG }),
      }),
    );

    const foreignDetail = await buildFormDetailView({
      request: new Request(`https://company1.terraoi.app/forms/${GPR_TEMPLATE_ID}`, {
        headers: { cookie: cookieHeader },
      }),
      templateId: GPR_TEMPLATE_ID,
      ports,
    });
    expect(foreignDetail.kind).toBe("not_found");
    expect(getTemplate).toHaveBeenCalledWith(
      expect.objectContaining({
        accessToken: "supa-access-1",
        templateId: GPR_TEMPLATE_ID,
        context: expect.objectContaining({ organisationId: COMPANY1_ORG }),
      }),
    );
  });

  it("refuses retired templates on detail view and surfaces tenancy refusals as no_access", async () => {
    const { ports, cookieHeader } = await setupFixture();
    const retiredTemplate = { ...UAV_TEMPLATE, status: "retired" as const };
    const retiredDetail = await buildFormDetailView({
      request: new Request(`https://company1.terraoi.app/forms/${UAV_TEMPLATE_ID}`, {
        headers: { cookie: cookieHeader },
      }),
      templateId: UAV_TEMPLATE_ID,
      ports: {
        ...ports,
        formsRpc: {
          ...ports.formsRpc,
          getTemplate: vi.fn().mockResolvedValue({ ok: true, template: retiredTemplate }),
        },
      },
    });
    expect(retiredDetail.kind).toBe("not_found");
    if (retiredDetail.kind === "not_found") {
      expect(retiredDetail.message).toContain("v1");
    }

    const deniedList = await buildFormsListView({
      request: new Request("https://company1.terraoi.app/forms", { headers: { cookie: cookieHeader } }),
      ports: {
        ...ports,
        formsRpc: {
          ...ports.formsRpc,
          listTemplates: vi.fn().mockResolvedValue({
            ok: false,
            kind: "tenancy",
            message: "You do not have permission to perform this action in this workspace.",
          }),
        },
      },
    });
    expect(deniedList.kind).toBe("no_access");
  });

  it("redirects signed-out visitors to /login and refuses suspended members with no_access", async () => {
    const { ports, cookieHeader } = await setupFixture();

    const anon = await buildFormsListView({
      request: new Request("https://company1.terraoi.app/forms"),
      ports,
    });
    expect(anon.kind).toBe("redirect");

    const suspended = await buildFormsListView({
      request: new Request("https://company1.terraoi.app/forms", { headers: { cookie: cookieHeader } }),
      ports: {
        ...ports,
        findMembership: async () => ({
          membershipId: MEMBERSHIP_ID,
          status: "suspended",
          roles: [],
          permittedServiceKeys: [],
          permittedProjectIds: [],
        }),
      },
    });
    expect(suspended.kind).toBe("no_access");
  });
});

describe("draft reopen and correction prefill (#220 N1, N2)", () => {
  const DRAFT_ID = "aa000000-0000-4000-8000-0000000000d1";
  const PRIOR_ID = "aa000000-0000-4000-8000-0000000000c1";
  const STORED = { airframe_check: "Tether checked", battery_pct: 91, weather_notes: "Calm" };
  const uavDraft = {
    id: DRAFT_ID,
    templateId: UAV_TEMPLATE_ID,
    templateVersion: "v1",
    revision: 2,
    values: { ...STORED, retired_field: "dropped" },
    supersedesSubmissionId: PRIOR_ID,
    updatedAt: "2026-12-04T09:30:00.000Z",
  };

  function detailRequest(cookieHeader: string, query: string): Request {
    return new Request(`https://company1.terraoi.app/forms/${UAV_TEMPLATE_ID}${query}`, {
      headers: { cookie: cookieHeader },
    });
  }

  it("lists the caller's drafts for the listed templates only", async () => {
    const { ports, cookieHeader, listDrafts } = await setupFixture();
    const gprDraft = { ...uavDraft, id: SUBMISSION_ID, templateId: GPR_TEMPLATE_ID };
    listDrafts.mockResolvedValue({ ok: true, drafts: [uavDraft, gprDraft] });

    const view = await buildFormsListView({
      request: new Request("https://company1.terraoi.app/forms", { headers: { cookie: cookieHeader } }),
      ports,
    });

    expect(view.kind === "ready" && view.drafts.map((d) => d.id)).toEqual([DRAFT_ID]);
    expect(listDrafts).toHaveBeenCalledWith({
      accessToken: "supa-access-1",
      context: expect.objectContaining({ organisationId: COMPANY1_ORG }),
    });

    listDrafts.mockResolvedValue({ ok: false, kind: "backend_failure", message: "The service is temporarily unavailable." });
    const failed = await buildFormsListView({
      request: new Request("https://company1.terraoi.app/forms", { headers: { cookie: cookieHeader } }),
      ports,
    });
    expect(failed.kind).toBe("unavailable");
  });

  it("reopens the caller's own draft with its declared values, id and correction link", async () => {
    const { ports, cookieHeader, listDrafts, getSubmittedValues } = await setupFixture();
    listDrafts.mockResolvedValue({ ok: true, drafts: [uavDraft] });

    const view = await buildFormDetailView({
      request: detailRequest(cookieHeader, `?draft=${DRAFT_ID}`),
      templateId: UAV_TEMPLATE_ID,
      draftSubmissionId: DRAFT_ID,
      supersedesSubmissionId: SUBMISSION_ID,
      ports,
    });

    expect(view.kind).toBe("ready");
    if (view.kind === "ready") {
      expect(view.initialValues).toEqual(STORED);
      expect(view.draft).toEqual({ submissionId: DRAFT_ID, revision: 2 });
      // The draft's own link wins over a ?supersedes= in the URL.
      expect(view.supersedesSubmissionId).toBe(PRIOR_ID);
    }
    expect(listDrafts).toHaveBeenCalledWith(
      expect.objectContaining({ accessToken: "supa-access-1", templateId: UAV_TEMPLATE_ID }),
    );
    expect(getSubmittedValues).not.toHaveBeenCalled();
  });

  it("reopens the draft asked for, not the caller's newest draft on that version (#471)", async () => {
    const { ports, cookieHeader, listDrafts } = await setupFixture();
    const OLDER_ID = "aa000000-0000-4000-8000-0000000000d2";
    const OLDER_VALUES = { airframe_check: "Props swapped", battery_pct: 64, weather_notes: "Gusty" };
    const olderDraft = {
      ...uavDraft,
      id: OLDER_ID,
      values: OLDER_VALUES,
      supersedesSubmissionId: null,
      updatedAt: "2026-12-03T08:00:00.000Z",
    };
    // Newest first, as list_form_drafts_v2 orders them: the newest draft must not win.
    listDrafts.mockResolvedValue({ ok: true, drafts: [uavDraft, olderDraft] });

    const view = await buildFormDetailView({
      request: detailRequest(cookieHeader, `?draft=${OLDER_ID}`),
      templateId: UAV_TEMPLATE_ID,
      draftSubmissionId: OLDER_ID,
      ports,
    });

    expect(view.kind).toBe("ready");
    if (view.kind === "ready") {
      expect(view.draft).toEqual({ submissionId: OLDER_ID, revision: 2 });
      expect(view.initialValues).toEqual(OLDER_VALUES);
      expect(view.supersedesSubmissionId).toBeUndefined();
    }
  });

  it("refuses an unlisted draft id while the caller has other drafts on that version (#471)", async () => {
    const { ports, cookieHeader, listDrafts } = await setupFixture();
    const UNLISTED_ID = "aa000000-0000-4000-8000-0000000000e9";
    listDrafts.mockResolvedValue({
      ok: true,
      drafts: [uavDraft, { ...uavDraft, id: "aa000000-0000-4000-8000-0000000000d2", supersedesSubmissionId: null }],
    });

    const view = await buildFormDetailView({
      request: detailRequest(cookieHeader, `?draft=${UNLISTED_ID}`),
      templateId: UAV_TEMPLATE_ID,
      draftSubmissionId: UNLISTED_ID,
      ports,
    });

    expect(view).toEqual({ kind: "not_found", message: "That draft is not available." });
  });

  it("refuses a draft id the caller cannot list, or one pinned to another version, with one answer", async () => {
    const { ports, cookieHeader, listDrafts } = await setupFixture();
    listDrafts.mockResolvedValue({ ok: true, drafts: [{ ...uavDraft, templateVersion: "v0" }] });

    const otherVersion = await buildFormDetailView({
      request: detailRequest(cookieHeader, `?draft=${DRAFT_ID}`),
      templateId: UAV_TEMPLATE_ID,
      draftSubmissionId: DRAFT_ID,
      ports,
    });
    const unknown = await buildFormDetailView({
      request: detailRequest(cookieHeader, `?draft=${SUBMISSION_ID}`),
      templateId: UAV_TEMPLATE_ID,
      draftSubmissionId: SUBMISSION_ID,
      ports,
    });

    expect(otherVersion).toEqual({ kind: "not_found", message: "That draft is not available." });
    expect(unknown).toEqual(otherVersion);

    listDrafts.mockResolvedValue({ ok: false, kind: "backend_failure", message: "The service is temporarily unavailable." });
    const failed = await buildFormDetailView({
      request: detailRequest(cookieHeader, `?draft=${DRAFT_ID}`),
      templateId: UAV_TEMPLATE_ID,
      draftSubmissionId: DRAFT_ID,
      ports,
    });
    expect(failed).toEqual({ kind: "unavailable", message: "The service is temporarily unavailable." });
  });

  it("ignores a malformed draft id without reading drafts", async () => {
    const { ports, cookieHeader, listDrafts } = await setupFixture();
    const view = await buildFormDetailView({
      request: detailRequest(cookieHeader, "?draft=not-a-uuid"),
      templateId: UAV_TEMPLATE_ID,
      draftSubmissionId: "not-a-uuid",
      ports,
    });
    expect(view.kind === "ready" && view.initialValues).toBeUndefined();
    expect(listDrafts).not.toHaveBeenCalled();
  });

  it("prefills a linked correction from a readable submission of the same template", async () => {
    const { ports, cookieHeader, getSubmittedValues } = await setupFixture();
    getSubmittedValues.mockResolvedValue({
      ok: true,
      submission: { id: PRIOR_ID, templateId: UAV_TEMPLATE_ID, templateVersion: "v1", values: { ...STORED, gone: 1 } },
    });

    const view = await buildFormDetailView({
      request: detailRequest(cookieHeader, `?supersedes=${PRIOR_ID}`),
      templateId: UAV_TEMPLATE_ID,
      supersedesSubmissionId: PRIOR_ID,
      ports,
    });

    expect(view.kind).toBe("ready");
    if (view.kind === "ready") {
      expect(view.supersedesSubmissionId).toBe(PRIOR_ID);
      expect(view.initialValues).toEqual(STORED);
      expect(view.draft).toBeUndefined();
    }
    expect(getSubmittedValues).toHaveBeenCalledWith(
      expect.objectContaining({
        accessToken: "supa-access-1",
        submissionId: PRIOR_ID,
        context: expect.objectContaining({ organisationId: COMPANY1_ORG }),
      }),
    );
  });

  it("refuses a cross-tenant, unknown or other-template supersedes id without prefilling", async () => {
    const { ports, cookieHeader, getSubmittedValues } = await setupFixture();
    const crossTenant = await buildFormDetailView({
      request: detailRequest(cookieHeader, `?supersedes=${PRIOR_ID}`),
      templateId: UAV_TEMPLATE_ID,
      supersedesSubmissionId: PRIOR_ID,
      ports,
    });
    getSubmittedValues.mockResolvedValue({
      ok: true,
      submission: { id: PRIOR_ID, templateId: GPR_TEMPLATE_ID, templateVersion: "v1", values: STORED },
    });
    const otherTemplate = await buildFormDetailView({
      request: detailRequest(cookieHeader, `?supersedes=${PRIOR_ID}`),
      templateId: UAV_TEMPLATE_ID,
      supersedesSubmissionId: PRIOR_ID,
      ports,
    });

    expect(crossTenant).toEqual({ kind: "not_found", message: "That submission cannot be corrected here." });
    expect(otherTemplate).toEqual(crossTenant);
  });
});

describe("handleFormAction (POST /forms/submit)", () => {
  it("rejects cross-origin posts, missing CSRF, and client-supplied organisationId", async () => {
    const { ports, cookieHeader, csrfToken, saveDraft } = await setupFixture();

    const badOrigin = await handleFormAction({
      request: new Request("https://company1.terraoi.app/forms/submit", {
        method: "POST",
        headers: {
          origin: "https://company2.terraoi.app",
          "content-type": "application/json",
          cookie: cookieHeader,
        },
        body: JSON.stringify({
          action: "draft",
          csrfToken,
          templateId: UAV_TEMPLATE_ID,
          templateVersion: "v1",
          values: { airframe_check: "ok", battery_pct: 90, weather_notes: "clear" },
        }),
      }),
      ports,
    });
    expect(badOrigin.status).toBe(403);
    expect(badOrigin.headers.get("cache-control")).toBe("no-store");

    const forgedOrg = await handleFormAction({
      request: new Request("https://company1.terraoi.app/forms/submit", {
        method: "POST",
        headers: {
          origin: "https://company1.terraoi.app",
          "content-type": "application/json",
          cookie: cookieHeader,
        },
        body: JSON.stringify({
          action: "draft",
          csrfToken,
          organisationId: "22222222-2222-4222-8222-222222222222",
          templateId: UAV_TEMPLATE_ID,
          templateVersion: "v1",
          values: { airframe_check: "ok", battery_pct: 90, weather_notes: "clear" },
        }),
      }),
      ports,
    });
    expect(forgedOrg.status).toBe(400);
    expect(saveDraft).not.toHaveBeenCalled();
  });

  describe("the request size limit", () => {
    const LONG_TEMPLATE = {
      ...UAV_TEMPLATE,
      jsonSchema: {
        type: "object",
        additionalProperties: false,
        required: ["notes"],
        properties: { notes: { type: "string", maxLength: 100_000 } },
      },
      uiHints: {},
    };
    const post = async (action: "draft" | "submit", notes: string, saveDraft?: FormsPorts["formsRpc"]["saveDraft"]) => {
      const fixture = await setupFixture();
      if (saveDraft !== undefined) fixture.saveDraft.mockImplementation(saveDraft);
      fixture.getTemplate.mockResolvedValue({ ok: true, template: LONG_TEMPLATE });
      const response = await handleFormAction({
        request: new Request("https://company1.terraoi.app/forms/submit", {
          method: "POST",
          headers: {
            origin: "https://company1.terraoi.app",
            "content-type": "application/json",
            cookie: fixture.cookieHeader,
          },
          body: JSON.stringify({
            action,
            csrfToken: fixture.csrfToken,
            templateId: UAV_TEMPLATE_ID,
            templateVersion: "v1",
            values: { notes },
          }),
        }),
        ports: fixture.ports,
      });
      return { response, ...fixture };
    };
    /** The longest text whose values still fit: `{"notes":""}` takes the other characters. */
    const LONGEST = MAX_SUBMISSION_JSON_CHARS - JSON.stringify({ notes: "" }).length;

    it.each([
      ["Chinese", "风".repeat(LONGEST)],
      ["emoji", "🚁".repeat(LONGEST / 2)],
      ["Latin", "a".repeat(LONGEST)],
      ["line breaks", "\n".repeat(LONGEST / 2 - 1) + "a"],
    ])("takes the longest form the platform accepts, in %s", async (_name, notes) => {
      const draft = await post("draft", notes);
      expect(draft.response.status).toBe(201);
      expect(draft.saveDraft).toHaveBeenCalledWith(expect.objectContaining({ values: { notes } }));
      const submit = await post("submit", notes);
      expect(submit.response.status).toBe(200);
      expect(submit.saveAndSubmit).toHaveBeenCalledTimes(1);
    });

    it("tells a form that is one character too long what is wrong, and stores nothing", async () => {
      const fetchImpl = vi.fn();
      const client = createFormsRpcClient({
        postgrestBaseUrl: "https://db.example/rest/v1",
        publishableKey: "sb_publishable_test",
        fetchImpl,
      });
      const { response } = await post("draft", "风".repeat(LONGEST + 1), client.saveDraft);
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({ message: "The submission is larger than the platform accepts." });
      expect(fetchImpl).not.toHaveBeenCalled();
    });

    it("still refuses a body no form can need, before it is parsed", async () => {
      const { response, getTemplate } = await post("draft", "a".repeat(MAX_FORM_BODY_BYTES));
      expect(response.status).toBe(413);
      expect(getTemplate).not.toHaveBeenCalled();
    });
  });

  it("answers 400 invalid_request to a body that breaks off, and calls no form RPC (#470)", async () => {
    const { ports, cookieHeader, csrfToken } = await setupFixture();
    const request = new Request("https://company1.terraoi.app/forms/submit", {
      method: "POST",
      headers: { origin: "https://company1.terraoi.app", "content-type": "application/json", cookie: cookieHeader },
      body: JSON.stringify({
        action: "draft",
        csrfToken,
        templateId: UAV_TEMPLATE_ID,
        templateVersion: "v1",
        values: { airframe_check: "ok", battery_pct: 90, weather_notes: "clear" },
      }),
    });
    const response = await handleFormAction({ request: await brokenOff(request), ports });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ ok: false, code: "invalid_request", message: "The request body did not arrive in full." });
    for (const rpc of Object.values(ports.formsRpc)) expect(rpc).not.toHaveBeenCalled();
  });

  describe("the page's token (#551)", () => {
    const save = (ports: FormsPorts, cookieHeader: string, csrfToken: string) =>
      handleFormAction({
        request: new Request("https://company1.terraoi.app/forms/submit", {
          method: "POST",
          headers: { origin: "https://company1.terraoi.app", "content-type": "application/json", cookie: cookieHeader },
          body: JSON.stringify({
            action: "draft",
            csrfToken,
            templateId: UAV_TEMPLATE_ID,
            templateVersion: "v1",
            values: { airframe_check: "ok", battery_pct: 90, weather_notes: "clear" },
          }),
        }),
        ports,
      });

    it("a form opened 31 minutes ago can still be saved", async () => {
      const { ports, cookieHeader, saveDraft } = await setupFixture();
      const view = await buildFormDetailView({
        request: new Request(`https://company1.terraoi.app/forms/${UAV_TEMPLATE_ID}`, { headers: { cookie: cookieHeader } }),
        templateId: UAV_TEMPLATE_ID,
        ports,
      });
      if (view.kind !== "ready") throw new Error(`expected a form, got ${view.kind}`);
      const later = await save({ ...ports, now: () => NOW + 31 * 60 }, cookieHeader, view.csrfToken);
      expect(later.status).toBe(201);
      expect(saveDraft).toHaveBeenCalledTimes(1);
    });

    it("refuses an expired token, another session's and a sign-in page's, saves nothing and says what to do", async () => {
      const { ports, cookieHeader, saveDraft } = await setupFixture();
      const base = { host: "company1.terraoi.app", secret: SIGNING_SECRET, now: NOW };
      const tokens = [
        await issueSessionCsrfToken({ ...base, now: NOW - 9 * 3600, cookieHeader }),
        await issueSessionCsrfToken({ ...base, cookieHeader: `__Host-toi_session=${"e".repeat(43)}` }),
        await issueCsrfToken(base),
      ];
      for (const token of tokens) {
        const refused = await save(ports, cookieHeader, token as string);
        expect(refused.status).toBe(403);
        const body = (await refused.json()) as { code: string; message: string };
        expect(body.code).toBe("csrf_invalid");
        expect(body.message).toMatch(/nothing was saved.*copy.*reload.*sign in/i);
      }
      expect(saveDraft).not.toHaveBeenCalled();
    });
  });

  it("saves a draft and submits a form using TenantContext and the user's access token", async () => {
    const { ports, cookieHeader, csrfToken, saveDraft, submitDraft, listDrafts } = await setupFixture();
    // #640: the stored draft the second request names, with the values that request posts.
    listDrafts.mockResolvedValue({
      ok: true,
      drafts: [storedDraft({ airframe_check: "Tether checked", battery_pct: 91, weather_notes: "Calm" })],
    });

    const draftRes = await handleFormAction({
      request: new Request("https://company1.terraoi.app/forms/submit", {
        method: "POST",
        headers: {
          origin: "https://company1.terraoi.app",
          "content-type": "application/json",
          cookie: cookieHeader,
        },
        body: JSON.stringify({
          action: "draft",
          csrfToken,
          templateId: UAV_TEMPLATE_ID,
          templateVersion: "v1",
          values: { airframe_check: "Tether checked", battery_pct: 91, weather_notes: "Calm" },
        }),
      }),
      ports,
    });
    expect(draftRes.status).toBe(201);
    expect(draftRes.headers.get("cache-control")).toBe("no-store");
    const draftJson = (await draftRes.json()) as { ok: boolean; state: string; submissionId: string };
    expect(draftJson).toMatchObject({ ok: true, state: "draft", submissionId: SUBMISSION_ID, revision: 1 });
    expect(saveDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        accessToken: "supa-access-1",
        templateVersion: "v1",
        context: expect.objectContaining({ organisationId: COMPANY1_ORG }),
      }),
    );

    // Submitting an existing draft calls submitDraft directly (no duplicate draft).
    const submitExistingRes = await handleFormAction({
      request: new Request("https://company1.terraoi.app/forms/submit", {
        method: "POST",
        headers: {
          origin: "https://company1.terraoi.app",
          "content-type": "application/json",
          cookie: cookieHeader,
        },
        body: JSON.stringify({
          action: "submit",
          csrfToken,
          templateId: UAV_TEMPLATE_ID,
          templateVersion: "v1",
          draft: { submissionId: SUBMISSION_ID, revision: 1 },
          values: { airframe_check: "Tether checked", battery_pct: 91, weather_notes: "Calm" },
        }),
      }),
      ports,
    });
    expect(submitExistingRes.status).toBe(200);
    const submitJson = (await submitExistingRes.json()) as { ok: boolean; state: string; submissionId: string };
    expect(submitJson).toMatchObject({ ok: true, state: "submitted", submissionId: SUBMISSION_ID });
    expect(submitDraft).toHaveBeenCalledWith(
      expect.objectContaining({
        accessToken: "supa-access-1",
        draft: { submissionId: SUBMISSION_ID, revision: 1 },
        context: expect.objectContaining({ organisationId: COMPANY1_ORG }),
      }),
    );
  });

  describe("a named draft: saved in place (#677), and submitted as posted (#640)", () => {
    const POSTED = { airframe_check: "Tether checked", battery_pct: 91, weather_notes: "Calm" };
    const CORRECTED_ID = "aa000000-0000-4000-8000-0000000000c1";

    const NAMED = { submissionId: SUBMISSION_ID, revision: 1 };

    async function submitNamed(
      fixture: Awaited<ReturnType<typeof setupFixture>>,
      extra: Record<string, unknown> = {},
    ): Promise<Response> {
      return handleFormAction({
        request: new Request("https://company1.terraoi.app/forms/submit", {
          method: "POST",
          headers: { origin: "https://company1.terraoi.app", "content-type": "application/json", cookie: fixture.cookieHeader },
          body: JSON.stringify({
            action: "submit",
            csrfToken: fixture.csrfToken,
            templateId: UAV_TEMPLATE_ID,
            templateVersion: "v1",
            draft: NAMED,
            values: POSTED,
            ...extra,
          }),
        }),
        ports: fixture.ports,
      });
    }

    it("posted values equal to the stored draft submit that draft and nothing else", async () => {
      const fixture = await setupFixture();
      fixture.listDrafts.mockResolvedValue({ ok: true, drafts: [storedDraft({ ...POSTED })] });
      const res = await submitNamed(fixture);
      expect(res.status).toBe(200);
      expect(fixture.listDrafts).toHaveBeenCalledWith(expect.objectContaining({ templateId: UAV_TEMPLATE_ID }));
      expect(fixture.submitDraft).toHaveBeenCalledTimes(1);
      expect(fixture.submitDraft).toHaveBeenCalledWith(expect.objectContaining({ draft: NAMED }));
      expect(fixture.saveAndSubmit).not.toHaveBeenCalled();
    });

    it("posted values that differ from the stored draft are saved over it and submitted", async () => {
      const fixture = await setupFixture();
      fixture.listDrafts.mockResolvedValue({ ok: true, drafts: [storedDraft({ ...POSTED, battery_pct: 40 })] });
      const res = await submitNamed(fixture);
      expect(res.status).toBe(200);
      expect(fixture.submitDraft).not.toHaveBeenCalled();
      expect(fixture.saveAndSubmit).toHaveBeenCalledTimes(1);
      expect(fixture.saveAndSubmit).toHaveBeenCalledWith(
        expect.objectContaining({ draft: NAMED, templateVersion: "v1", values: POSTED, template: expect.objectContaining({ id: UAV_TEMPLATE_ID }) }),
      );
    });

    it("a field the draft lacks counts as a difference, not as equal", async () => {
      const fixture = await setupFixture();
      const partial: Record<string, unknown> = { ...POSTED };
      delete partial["weather_notes"];
      fixture.listDrafts.mockResolvedValue({ ok: true, drafts: [storedDraft(partial)] });
      await submitNamed(fixture);
      expect(fixture.submitDraft).not.toHaveBeenCalled();
      expect(fixture.saveAndSubmit).toHaveBeenCalledWith(expect.objectContaining({ draft: NAMED, values: POSTED }));
    });

    it("saving a named draft writes over that draft, and answers its new revision", async () => {
      const fixture = await setupFixture();
      fixture.listDrafts.mockResolvedValue({ ok: true, drafts: [storedDraft({ ...POSTED, battery_pct: 40 })] });
      fixture.saveDraft.mockResolvedValue({ ok: true, submissionId: SUBMISSION_ID, revision: 2 });
      const res = await submitNamed(fixture, { action: "draft" });
      expect(res.status).toBe(201);
      expect(await res.json()).toMatchObject({ state: "draft", submissionId: SUBMISSION_ID, revision: 2 });
      expect(fixture.saveDraft).toHaveBeenCalledWith(expect.objectContaining({ draft: NAMED, values: POSTED }));
    });

    it("a draft that changed somewhere else is a 409 with its own sentence, on save and on submit", async () => {
      const message = "This draft was changed somewhere else. Open it again to see the latest version.";
      const changed = { ok: false, kind: "draft_changed", message };
      for (const [action, stored] of [["draft", 40], ["submit", 40], ["submit", 91]] as const) {
        const fixture = await setupFixture();
        fixture.listDrafts.mockResolvedValue({ ok: true, drafts: [storedDraft({ ...POSTED, battery_pct: stored })] });
        for (const rpc of [fixture.saveDraft, fixture.submitDraft, fixture.saveAndSubmit]) rpc.mockResolvedValue(changed);
        const res = await submitNamed(fixture, { action });
        expect(res.status).toBe(409);
        expect(await res.json()).toEqual({ ok: false, code: "draft_changed", message });
      }
    });

    it("a submit that fails after the save answers the draft to retry with", async () => {
      const fixture = await setupFixture();
      fixture.listDrafts.mockResolvedValue({ ok: true, drafts: [storedDraft({ ...POSTED, battery_pct: 40 })] });
      const draft = { submissionId: SUBMISSION_ID, revision: 2 };
      fixture.saveAndSubmit.mockResolvedValue({ ok: false, kind: "tenancy", message: "No permission.", draft });
      expect(await (await submitNamed(fixture)).json()).toEqual({ ok: false, code: "tenancy", message: "No permission.", draft });
    });

    it("a draft id without a revision is refused before any form RPC", async () => {
      const fixture = await setupFixture();
      expect((await submitNamed(fixture, { draft: { submissionId: SUBMISSION_ID } })).status).toBe(400);
      expect(fixture.listDrafts).not.toHaveBeenCalled();
    });

    it("a draft on another version is refused, and nothing is saved or submitted", async () => {
      for (const action of ["draft", "submit"]) {
        const fixture = await setupFixture();
        fixture.listDrafts.mockResolvedValue({ ok: true, drafts: [storedDraft({ ...POSTED }, { templateVersion: "v0" })] });
        const res = await submitNamed(fixture, { action });
        expect(res.status).toBe(409);
        expect(await res.json()).toMatchObject({ code: "draft_unavailable" });
        for (const rpc of [fixture.saveDraft, fixture.submitDraft, fixture.saveAndSubmit]) expect(rpc).not.toHaveBeenCalled();
      }
    });

    it("an id that is not one of the caller's drafts of this template is refused, and nothing is captured", async () => {
      // listDrafts is asked for this template only, so a draft of another template is not in the answer.
      const fixture = await setupFixture();
      fixture.listDrafts.mockResolvedValue({ ok: true, drafts: [] });
      const res = await submitNamed(fixture);
      expect(res.status).toBe(409);
      expect(await res.json()).toEqual({
        ok: false,
        code: "draft_unavailable",
        message: "This draft was already submitted or is no longer available. Open the form again to start a new one.",
      });
      expect(fixture.submitDraft).not.toHaveBeenCalled();
      expect(fixture.saveAndSubmit).not.toHaveBeenCalled();
    });

    it("a retry after a submit whose response was lost captures the form once", async () => {
      const fixture = await setupFixture();
      // As `list_form_drafts_v2` does: a submission stops being a draft once it is captured.
      let captured = false;
      fixture.listDrafts.mockImplementation(async () => ({ ok: true, drafts: captured ? [] : [storedDraft({ ...POSTED })] }));
      fixture.submitDraft.mockImplementation(async () => {
        captured = true;
        return { ok: true, submissionId: SUBMISSION_ID };
      });
      expect((await submitNamed(fixture)).status).toBe(200);
      expect((await submitNamed(fixture)).status).toBe(409);
      expect(fixture.submitDraft).toHaveBeenCalledTimes(1);
      expect(fixture.saveAndSubmit).not.toHaveBeenCalled();
    });

    it("a correction draft is used only with its own correction link, which stays fixed", async () => {
      const same = await setupFixture();
      same.listDrafts.mockResolvedValue({ ok: true, drafts: [storedDraft({ ...POSTED }, { supersedesSubmissionId: CORRECTED_ID })] });
      await submitNamed(same, { supersedesSubmissionId: CORRECTED_ID });
      expect(same.submitDraft).toHaveBeenCalledTimes(1);
      expect(same.saveAndSubmit).not.toHaveBeenCalled();

      const dropped = await setupFixture();
      dropped.listDrafts.mockResolvedValue({ ok: true, drafts: [storedDraft({ ...POSTED }, { supersedesSubmissionId: CORRECTED_ID })] });
      expect((await submitNamed(dropped)).status).toBe(409);
      expect(dropped.submitDraft).not.toHaveBeenCalled();
      expect(dropped.saveAndSubmit).not.toHaveBeenCalled();
    });

    it("a draft list that cannot be read refuses rather than guessing", async () => {
      const fixture = await setupFixture();
      fixture.listDrafts.mockResolvedValue({ ok: false, kind: "backend_failure", message: "The service is temporarily unavailable. Please try again." });
      const res = await submitNamed(fixture);
      expect(res.status).toBe(503);
      expect(fixture.submitDraft).not.toHaveBeenCalled();
      expect(fixture.saveAndSubmit).not.toHaveBeenCalled();
    });
  });

  it("refuses a retired or mismatched template version with 409 naming the version validated", async () => {
    const { ports, cookieHeader, csrfToken, saveDraft } = await setupFixture();
    const res = await handleFormAction({
      request: new Request("https://company1.terraoi.app/forms/submit", {
        method: "POST",
        headers: {
          origin: "https://company1.terraoi.app",
          "content-type": "application/json",
          cookie: cookieHeader,
        },
        body: JSON.stringify({
          action: "draft",
          csrfToken,
          templateId: UAV_TEMPLATE_ID,
          templateVersion: "v0",
          values: { airframe_check: "Tether checked", battery_pct: 91, weather_notes: "Calm" },
        }),
      }),
      ports,
    });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { ok: boolean; code: string; message: string };
    expect(body.ok).toBe(false);
    expect(body.code).toBe("version_closed");
    expect(body.message).toContain("v0");
    expect(saveDraft).not.toHaveBeenCalled();

    const retiredRes = await handleFormAction({
      request: new Request("https://company1.terraoi.app/forms/submit", {
        method: "POST",
        headers: {
          origin: "https://company1.terraoi.app",
          "content-type": "application/json",
          cookie: cookieHeader,
        },
        body: JSON.stringify({
          action: "submit",
          csrfToken,
          templateId: UAV_TEMPLATE_ID,
          templateVersion: "v1",
          values: { airframe_check: "Tether checked", battery_pct: 91, weather_notes: "Calm" },
        }),
      }),
      ports: {
        ...ports,
        formsRpc: {
          ...ports.formsRpc,
          getTemplate: vi.fn().mockResolvedValue({
            ok: true,
            template: { ...UAV_TEMPLATE, status: "retired" },
          }),
        },
      },
    });
    expect(retiredRes.status).toBe(409);
    const retiredBody = (await retiredRes.json()) as { ok: boolean; code: string; message: string };
    expect(retiredBody.code).toBe("version_closed");
    expect(retiredBody.message).toContain("v1");
  });
});
