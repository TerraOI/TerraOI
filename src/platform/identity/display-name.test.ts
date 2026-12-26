import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { issueCsrfToken, issueSessionCsrfToken } from "./csrf";
import { buildDisplayNameView, handleSaveDisplayName, type DisplayNamePorts } from "./display-name";
import { brokenOff } from "./request-fixtures";
import { issueSession } from "./session";
import { createTokenCipher, type SessionStore, type StoredSession } from "./session-store";
import { TenancyReadError } from "./tenancy-data-api";

/** #878: a member reads and saves their own display name. The SQL half is pgTAP slot 172. */

const SECRET = "synthetic-test-secret-not-a-real-key-0000000000";
const NOW = 1_800_000_000;
const HOST = "company1.terraoi.app";
const C1 = "11111111-1111-4111-8111-111111111111";
const USER = "00000000-0000-4000-8000-0000000000a2";
const NAME = "Ana Synthetic";
const CIPHER = createTokenCipher({ currentVersion: "v1", keys: { v1: "synthetic-keyring-v1-not-a-real-key-000000000" } });
const b64 = (value: string) => Buffer.from(value, "utf8").toString("base64url");
const ACCESS = `${b64('{"alg":"none"}')}.${b64(`{"sub":"${USER}"}`)}.${b64("access")}`;

interface Harness {
  ports: DisplayNamePorts;
  cookie: string;
  reads: unknown[];
  saves: unknown[];
  name: string | null;
  answer: "saved" | "invalid";
  fault: Error | null;
}

async function harness(overrides: Partial<Pick<Harness, "name" | "answer" | "fault">> = {}): Promise<Harness> {
  const rows = new Map<string, StoredSession>();
  const store: SessionStore = {
    insert: async ({ sessionKey, session }) => void rows.set(sessionKey, session),
    find: async ({ sessionKey }) => rows.get(sessionKey) ?? null,
    revoke: async () => {},
    replaceTokens: async () => false,
  };
  const session = await issueSession({
    userId: USER,
    host: HOST,
    now: NOW,
    secureTransport: true,
    store,
    cipher: CIPHER,
    tokens: { accessToken: ACCESS, refreshToken: ACCESS, expiresAt: NOW + 3600 },
  });
  const state: Harness = {
    ports: {} as DisplayNamePorts,
    cookie: `${session.cookie.name}=${session.cookie.value}`,
    reads: [],
    saves: [],
    name: null,
    answer: "saved",
    fault: null,
    ...overrides,
  };
  state.ports = {
    now: () => NOW,
    signingSecret: () => SECRET,
    sessionStore: () => store,
    tokenCipher: () => CIPHER,
    tokenRefresher: () => ({ refresh: async () => null }),
    findHost: async (host) => (host === HOST ? { organisationId: C1, organisationStatus: "active" } : null),
    ownDisplayName: async (input) => {
      state.reads.push(input);
      if (state.fault !== null) throw state.fault;
      return state.name;
    },
    saveOwnDisplayName: async (input) => {
      state.saves.push(input);
      if (state.fault !== null) throw state.fault;
      return state.answer;
    },
  };
  return state;
}

async function view(h: Harness, options: { cookie?: string | null; joined?: unknown; outcome?: unknown; host?: string } = {}) {
  const cookie = options.cookie === undefined ? h.cookie : options.cookie;
  return buildDisplayNameView({
    request: new Request(`https://${options.host ?? HOST}/account`, cookie === null ? undefined : { headers: { cookie } }),
    ports: h.ports,
    joined: options.joined,
    outcome: options.outcome,
  });
}

async function csrfFor(h: Harness) {
  return (await issueSessionCsrfToken({ host: HOST, secret: SECRET, now: NOW, cookieHeader: h.cookie })) as string;
}

async function saveRequest(
  h: Harness,
  fields: Record<string, string>,
  options: { origin?: string | null; cookie?: string | null; contentType?: string; method?: string; csrf?: string } = {},
) {
  const headers = new Headers({ "content-type": options.contentType ?? "application/x-www-form-urlencoded" });
  if (options.origin !== null) headers.set("origin", options.origin ?? `https://${HOST}`);
  if (options.cookie !== null) headers.set("cookie", options.cookie ?? h.cookie);
  const method = options.method ?? "POST";
  const body = new URLSearchParams({ csrf_token: options.csrf ?? (await csrfFor(h)), ...fields }).toString();
  return new Request(`https://${HOST}/auth/display-name`, { method, headers, ...(method === "GET" ? {} : { body }) });
}

const save = async (...input: Parameters<typeof saveRequest>) =>
  handleSaveDisplayName({ request: await saveRequest(...input), ports: input[0].ports });

const to = (path: string) => `https://${HOST}${path}`;
const locationOf = (result: Awaited<ReturnType<typeof view>>) =>
  result.kind === "redirect" ? result.response.headers.get("location") : null;

let errors: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  errors.mockRestore();
});

describe("buildDisplayNameView (GET /account)", () => {
  it("shows the member's own name, read as them on the routed tenant", async () => {
    const h = await harness({ name: NAME });
    expect(await view(h, { outcome: "saved" })).toEqual({
      kind: "form",
      name: NAME,
      csrfToken: expect.any(String),
      joined: false,
      outcome: "saved",
    });
    expect(h.reads).toEqual([{ organisationId: C1, accessToken: ACCESS }]);
  });

  it("asks someone who just joined and has no name yet", async () => {
    expect(await view(await harness(), { joined: "1" })).toMatchObject({ kind: "form", name: null, joined: true, outcome: null });
  });

  it("sends someone who joined and already has a name on to the workspace", async () => {
    expect(locationOf(await view(await harness({ name: NAME }), { joined: "1" }))).toBe(to("/"));
  });

  it("does not stop someone from joining when the name cannot be read", async () => {
    const h = await harness({ fault: new TenancyReadError("backend_failure") });
    expect(locationOf(await view(h, { joined: "1" }))).toBe(to("/"));
    expect(await view(h)).toEqual({ kind: "unavailable" });
  });

  it("sends a signed-out visitor to sign-in with no error, joined or not, and reads nothing", async () => {
    const h = await harness();
    for (const joined of [undefined, "1"]) {
      expect(locationOf(await view(h, { cookie: null, joined }))).toBe(to("/login"));
    }
    expect(h.reads).toEqual([]);
  });

  it("sends someone without an active membership to sign-in, where the no-access page is", async () => {
    const h = await harness({ fault: new TenancyReadError("tenancy") });
    for (const joined of [undefined, "1"]) expect(locationOf(await view(h, { joined }))).toBe(to("/login"));
  });

  it("ignores query values it does not know", async () => {
    expect(await view(await harness({ name: NAME }), { joined: "yes", outcome: "<b>x</b>" })).toMatchObject({
      kind: "form",
      joined: false,
      outcome: null,
    });
  });
});

describe("handleSaveDisplayName (POST /auth/display-name)", () => {
  it("saves the name as the signed-in person, on the routed tenant only", async () => {
    const h = await harness();
    const response = await save(h, { display_name: NAME, organisation_id: "22222222-2222-4222-8222-222222222222", user_id: "someone" });
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(to("/account?outcome=saved"));
    expect(h.saves).toEqual([{ organisationId: C1, accessToken: ACCESS, displayName: NAME }]);
  });

  it("goes on to the workspace after joining", async () => {
    expect((await save(await harness(), { display_name: NAME, joined: "1" })).headers.get("location")).toBe(to("/"));
  });

  it("returns to the form when the database refuses the name, and keeps the joining step", async () => {
    const h = await harness({ answer: "invalid" });
    expect((await save(h, { display_name: "" })).headers.get("location")).toBe(to("/account?outcome=invalid"));
    expect((await save(h, { display_name: "", joined: "1" })).headers.get("location")).toBe(to("/account?joined=1&outcome=invalid"));
  });

  it("a fault is unavailable, a lost membership is sign-in, and neither the name nor the error is logged", async () => {
    const down = await harness({ fault: new Error(`boom ${NAME}`) });
    const response = await save(down, { display_name: NAME });
    expect(response.headers.get("location")).toBe(to("/account?outcome=unavailable"));
    expect(errors.mock.calls).toEqual([["display name save failed", { host: HOST, step: "saveOwnDisplayName" }]]);
    const removed = await harness({ fault: new TenancyReadError("tenancy") });
    expect((await save(removed, { display_name: NAME })).headers.get("location")).toBe(to("/login"));
  });

  it("refuses another site, a missing Origin, a wrong token, the wrong method and type, and an oversized body", async () => {
    const h = await harness();
    const fields = { display_name: NAME };
    expect((await save(h, fields, { origin: "https://company2.terraoi.app" })).status).toBe(403);
    expect((await save(h, fields, { origin: null })).status).toBe(403);
    expect((await save(h, fields, { csrf: "forged" })).status).toBe(403);
    // A token from the login page belongs to no session.
    expect((await save(h, fields, { csrf: await issueCsrfToken({ host: HOST, secret: SECRET, now: NOW }) })).status).toBe(403);
    expect((await save(h, fields, { method: "GET" })).status).toBe(405);
    expect((await save(h, fields, { contentType: "application/json" })).status).toBe(415);
    expect((await save(h, { display_name: "n".repeat(20_000) })).status).toBe(413);
    expect(h.saves).toEqual([]);
  });

  it("a body that breaks off is a bare 400 that saves nothing (#470)", async () => {
    const h = await harness();
    const response = await handleSaveDisplayName({ request: await brokenOff(await saveRequest(h, { display_name: NAME })), ports: h.ports });
    expect(response.status).toBe(400);
    expect(await response.text()).toBe("");
    expect(h.saves).toEqual([]);
  });

  // #632: the browser is on https, so only the proxy setting is wrong.
  it("over http outside development it still saves, and logs the wrong setting", async () => {
    const h = await harness();
    const request = await saveRequest(h, { display_name: NAME });
    const response = await handleSaveDisplayName({ request: new Request(request.url.replace("https:", "http:"), request), ports: h.ports });
    expect(response.headers.get("location")).toBe(to("/account?outcome=saved"));
    expect(h.saves).toHaveLength(1);
    expect(errors.mock.calls).toEqual([["request URL is not https", { host: HOST, step: "display-name" }]]);
  });

  it("a signed-out post goes to sign-in and saves nothing", async () => {
    const h = await harness();
    expect((await save(h, { display_name: NAME }, { cookie: null })).headers.get("location")).toBe(to("/login"));
    expect(h.saves).toEqual([]);
  });
});
