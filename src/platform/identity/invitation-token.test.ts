import { createHash } from "node:crypto";

import { describe, expect, it } from "vitest";

import { serializeSetCookie } from "./cookie";
import {
  clearInvitationCookie,
  INVITATION_COOKIE_BASE,
  invitationCookie,
  isInvitationToken,
  newInvitationToken,
  readInvitationToken,
} from "./invitation-token";

const TOKEN = "A".repeat(42) + "b";

describe("the invitation token (#558, ADR-0003 §3d)", () => {
  it("is 32 random bytes, and the hash is the one redeem_invitation_v1 computes", async () => {
    const first = await newInvitationToken();
    const second = await newInvitationToken();
    expect(first.token).not.toBe(second.token);
    expect(isInvitationToken(first.token)).toBe(true);
    // encode(sha256(convert_to(p_token, 'UTF8')), 'hex') in 20261224060000_invitation_token.sql.
    expect(first.hash).toBe(createHash("sha256").update(first.token, "utf8").digest("hex"));
  });

  it("refuses anything that is not a whole token", () => {
    for (const bad of ["", "short", `${TOKEN}x`, `${TOKEN.slice(1)} `, `${TOKEN.slice(1)}.`, null, undefined, 42]) {
      expect(isInvitationToken(bad), String(bad)).toBe(false);
    }
  });

  it("waits for sign-in in a host-only cookie that scripts cannot read, for one day", () => {
    expect(serializeSetCookie(invitationCookie(TOKEN, true))).toBe(
      `__Host-toi_invitation=${TOKEN}; Path=/; Max-Age=86400; HttpOnly; Secure; SameSite=Lax`,
    );
    expect(serializeSetCookie(clearInvitationCookie(true))).toBe(
      "__Host-toi_invitation=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
    );
  });

  it("is read back only from the __Host- cookie and only in its own shape", () => {
    expect(readInvitationToken(`other=1; __Host-${INVITATION_COOKIE_BASE}=${TOKEN}`)).toBe(TOKEN);
    // A sibling subdomain can plant a cookie without the prefix; outside `next dev` it is ignored.
    expect(readInvitationToken(`${INVITATION_COOKIE_BASE}=${TOKEN}`)).toBeNull();
    expect(readInvitationToken(`__Host-${INVITATION_COOKIE_BASE}=garbage`)).toBeNull();
    expect(readInvitationToken(null)).toBeNull();
  });
});
