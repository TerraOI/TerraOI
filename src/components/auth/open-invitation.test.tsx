// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { OpenInvitation } from "./open-invitation";

const TOKEN = "invitation-token-0123456789-abcdefghijklmno";

let calls: Array<{ url: string; init?: RequestInit; addressAtCall: string }>;
let status: number;
let body: string | null;

beforeEach(() => {
  calls = [];
  status = 204;
  body = null;
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, init, addressAtCall: window.location.href });
    if (status === 0) throw new Error("offline");
    // `Response` refuses to build a redirect the browser hides, so only the fields the page reads are given.
    return { status, json: async () => JSON.parse(body ?? "") as unknown } as Response;
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, "", "/");
});

function openLink(hash: string) {
  window.history.replaceState(null, "", `/invitation${hash}`);
  const go = vi.fn();
  render(<OpenInvitation go={go} />);
  return go;
}

describe("OpenInvitation (#558)", () => {
  it("takes the token out of the address bar before it does anything else, then goes to the name step", async () => {
    const go = openLink(`#${TOKEN}`);
    await waitFor(() => expect(go).toHaveBeenCalledWith("/account?joined=1"));
    expect(calls).toHaveLength(1);
    expect(calls[0]?.addressAtCall).not.toContain(TOKEN);
    expect(window.location.pathname + window.location.hash).toBe("/invitation");
    // The token travels in the body, never in the request address.
    expect(calls[0]?.url).toBe("/auth/invitation");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(String(calls[0]?.init?.body)).toBe(`token=${TOKEN}`);
    // A redirect means the service was unavailable; following it would look like success.
    expect(calls[0]?.init?.redirect).toBe("manual");
    expect(document.body.textContent).not.toContain(TOKEN);
  });

  it("says a link without a whole token is incomplete, and sends nothing", async () => {
    for (const hash of ["", "#", "#short", `#${TOKEN}x`]) {
      const go = openLink(hash);
      expect((await screen.findByRole("alert")).textContent).toContain("This invitation link is not complete.");
      expect(calls).toEqual([]);
      expect(go).not.toHaveBeenCalled();
      expect(window.location.hash).toBe("");
      cleanup();
    }
  });

  it("shows a dropped connection as one, and keeps an incomplete link's own sentence (#996)", async () => {
    status = 400;
    body = JSON.stringify({ error: "body_incomplete" });
    const go = openLink(`#${TOKEN}`);
    expect((await screen.findByRole("alert")).textContent).toBe("Your invitation could not be opened. Check your connection and try again.");
    status = 204;
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(go).toHaveBeenCalledWith("/account?joined=1"));
    cleanup();

    for (const other of [null, "null", "<p>Bad request</p>", JSON.stringify({ error: "other" })]) {
      status = 400;
      body = other;
      openLink(`#${TOKEN}`);
      expect((await screen.findByRole("alert")).textContent).toContain("This invitation link is not complete.");
      expect(screen.queryByRole("button")).toBeNull();
      cleanup();
    }
  });

  it("keeps the token for another try when the service does not answer", async () => {
    for (const failure of [0, 503, 302]) {
      status = failure;
      calls.length = 0;
      const go = openLink(`#${TOKEN}`);
      expect((await screen.findByRole("alert")).textContent).toContain("could not be opened");
      expect(go).not.toHaveBeenCalled();
      status = 204;
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(go).toHaveBeenCalledWith("/account?joined=1"));
      expect(String(calls[1]?.init?.body)).toBe(`token=${TOKEN}`);
      cleanup();
    }
  });
});
