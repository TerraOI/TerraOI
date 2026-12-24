import { createHash } from "node:crypto";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TenantContext } from "@/contracts/tenant-context";

import { buildAdminPorts, type AdminEnv } from "./admin-adapters";
import type { FetchImpl } from "./tenant-rpc";

// #558: the invitation email through its real wiring: brand row, reply-to row, template, email port and
// Postmark adapter, with only `fetch` replaced. Synthetic keys and addresses.

const HOST = "company1.terraoi.app";
const ORG = "11111111-1111-4111-8111-111111111111";
const TOKEN = "invitation-token-0123456789-abcdefghijklmno";
const ACCESS_TOKEN = "synthetic-user-access-token";
const SERVER_TOKEN = "synthetic-postmark-token";
const TO = "new.person@company1.test";

const CTX: TenantContext = {
  organisationId: ORG,
  host: HOST,
  userId: "00000000-0000-4000-8000-0000000000a1",
  membershipId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
  membershipStatus: "active",
  roles: ["admin"],
  permittedServiceKeys: [],
  permittedProjectIds: [],
  policyRevision: 1,
  resolvedAt: "2026-12-24T09:00:00.000Z",
};

const ENV: AdminEnv = {
  SUPABASE_URL: "https://ref.supabase.co",
  SUPABASE_ANON_KEY: "synthetic-publishable-key-not-a-real-key",
  POSTMARK_SERVER_TOKEN: SERVER_TOKEN,
  EMAIL_FROM_ADDRESS: "no-reply@mail.terraoi.app",
  EMAIL_SENDING_DOMAIN: "mail.terraoi.app",
};

const BRAND_ROW = {
  mode: "customer",
  display_name: "Company1",
  descriptor: "Operational Intelligence",
  tagline: "Company1 operations.",
  primary_color: "#183B66",
  on_primary_color: "#FFFFFF",
  accent_color: "#637D99",
  logo_path: null,
  logo_bytes: null,
  favicon_path: null,
  favicon_bytes: null,
  support_label: "Contact your workspace administrator",
  support_url: null,
  report_owner: "Company1",
  email_sender_name: "Company1 Workspace",
  document_prefix: "C1OPS",
  show_powered_by: false,
};

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

interface Answers {
  brand?: () => Response;
  replyTo?: () => Response;
  postmark?: () => Response;
}

async function send(answers: Answers = {}, env: AdminEnv = ENV, to = TO) {
  const mails: Array<Record<string, string>> = [];
  const fetchImpl: FetchImpl = async (url, init) => {
    if (url.endsWith("/rpc/load_public_brand")) return answers.brand?.() ?? json([BRAND_ROW]);
    if (url.endsWith("/rpc/get_tenant_brand_v1")) {
      return answers.replyTo?.() ?? json([{ organisation_id: ORG, email_reply_to: "help@company1.test" }]);
    }
    if (url === "https://api.postmarkapp.com/email") {
      mails.push(JSON.parse(String(init?.body)) as Record<string, string>);
      return answers.postmark?.() ?? json({ ErrorCode: 0, MessageID: "synthetic-message-id" });
    }
    throw new Error(`unexpected request to ${url}`);
  };
  const sent = await buildAdminPorts(env, { fetchImpl }).sendInvitationEmail({
    context: CTX,
    accessToken: ACCESS_TOKEN,
    to,
    token: TOKEN,
  });
  return { sent, mails };
}

let logs: Array<ReturnType<typeof vi.spyOn>>;
beforeEach(() => {
  logs = (["error", "warn", "info", "log"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
});
afterEach(() => {
  // Whatever happened, no log line may hold the token, its hash, the address or a credential.
  const written = JSON.stringify(logs.map((spy) => spy.mock.calls));
  const hash = createHash("sha256").update(TOKEN).digest("hex");
  for (const secret of [TOKEN, hash, TO, SERVER_TOKEN, ACCESS_TOKEN]) expect(written).not.toContain(secret);
  for (const spy of logs) spy.mockRestore();
});

describe("the invitation email (#558)", () => {
  it("carries a working link on the tenant's own host, in the tenant's name", async () => {
    const { sent, mails } = await send();
    expect(sent).toBe(true);
    expect(mails).toHaveLength(1);
    const mail = mails[0] as Record<string, string>;
    const link = `https://${HOST}/invitation#${TOKEN}`;
    expect(mail.To).toBe(TO);
    expect(mail.From).toBe('"Company1 Workspace" <no-reply@mail.terraoi.app>');
    expect(mail.ReplyTo).toBe("help@company1.test");
    expect(mail.TextBody).toContain(link);
    expect(mail.HtmlBody).toContain(`href="${link}"`);
    // Click tracking would send the person, and the link, through the provider's host.
    expect(mail.TrackLinks).toBe("None");
    for (const url of `${mail.TextBody}\n${mail.HtmlBody}`.match(/https?:\/\/[^\s"<]+/g) ?? []) {
      expect(new URL(url).host).toBe(HOST);
      // The part a server, proxy or request log sees never holds the token.
      expect(url.split("#")[0]).not.toContain(TOKEN);
    }
  });

  it("is not reported as sent when the provider refuses, fails or does not confirm", async () => {
    const answers = [
      json({ ErrorCode: 406, Message: "inactive recipient" }, 422),
      json({ ErrorCode: 10 }, 401),
      json({}, 503),
      json({ ErrorCode: 0 }),
      new Response("<html>", { status: 200 }),
    ];
    for (const answer of answers) expect((await send({ postmark: () => answer })).sent).toBe(false);
    const down = await send({
      postmark: () => {
        throw new Error(`socket closed ${TOKEN}`);
      },
    });
    expect(down.sent).toBe(false);
  });

  it("is not sent, and no provider is contacted, without the sender configuration", async () => {
    for (const name of ["POSTMARK_SERVER_TOKEN", "EMAIL_FROM_ADDRESS", "EMAIL_SENDING_DOMAIN"] as const) {
      const { sent, mails } = await send({}, { ...ENV, [name]: undefined });
      expect(sent, name).toBe(false);
      expect(mails, name).toEqual([]);
    }
  });

  it("is not sent from an address outside the sending domain", async () => {
    const { sent, mails } = await send({}, { ...ENV, EMAIL_FROM_ADDRESS: "no-reply@other.example" });
    expect(sent).toBe(false);
    expect(mails).toEqual([]);
  });

  it("is not sent when the tenant's brand or reply-to cannot be read, rather than under another name", async () => {
    for (const answers of [{ brand: () => json({}, 500) }, { replyTo: () => json({}, 500) }]) {
      const { sent, mails } = await send(answers);
      expect(sent).toBe(false);
      expect(mails).toEqual([]);
    }
  });

  it("is sent under the platform name for a tenant that has set no brand", async () => {
    const { sent, mails } = await send({ brand: () => json([]), replyTo: () => json([]) });
    expect(sent).toBe(true);
    expect(mails[0]?.TextBody).toContain(`https://${HOST}/invitation#${TOKEN}`);
    expect(mails[0]).not.toHaveProperty("ReplyTo");
  });
});
