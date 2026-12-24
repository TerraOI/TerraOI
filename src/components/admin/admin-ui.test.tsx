// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));
const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => refresh() }) }));

import { CreateCollectionForm } from "./create-collection-form";
import { CreateProjectForm } from "./create-project-form";
import { InviteMemberForm } from "./invite-member-form";
import { MembershipRoleForm } from "./membership-role-form";
import { RenameCollectionForm } from "./rename-collection-form";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  refresh.mockClear();
});

describe("CreateProjectForm (T-202 PR-2b)", () => {
  it("posts key, name, visibility and csrf without an organisation id", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Response.json(
        { ok: true, projectId: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" },
        { status: 201 },
      );
    });

    render(<CreateProjectForm csrfToken="csrf-token-1" />);
    fireEvent.change(screen.getByLabelText("Key"), { target: { value: "site-alpha" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Site Alpha" } });
    fireEvent.change(screen.getByLabelText("Visibility"), { target: { value: "project" } });
    expect(screen.getByRole("status").textContent).toBe(""); // #659: mounted before its text
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.url).toBe("/admin/projects/create");
    expect(calls[0]?.init?.method).toBe("POST");
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      csrfToken: "csrf-token-1",
      key: "site-alpha",
      name: "Site Alpha",
      visibility: "project",
    });
    expect(JSON.stringify(body)).not.toMatch(/organisation|organization/i);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Project created."));
  });

  it("keeps what was typed when the page's token is refused (#551)", async () => {
    vi.stubGlobal("fetch", async () => Response.json({ ok: false, code: "csrf_invalid", message: "Reload." }, { status: 403 }));
    render(<CreateProjectForm csrfToken="csrf-token-1" />);
    fireEvent.change(screen.getByLabelText("Key"), { target: { value: "site-beta" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Site Beta" } });
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));

    expect((await screen.findByRole("alert")).textContent).toContain("Reload.");
    expect((screen.getByLabelText("Key") as HTMLInputElement).value).toBe("site-beta");
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Site Beta");
  });

  it("surfaces the server message on refusal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { ok: false, code: "tenancy", message: "You do not have permission to perform this action in this workspace." },
          { status: 403 },
        ),
      ),
    );

    render(<CreateProjectForm csrfToken="csrf-token-1" />);
    fireEvent.change(screen.getByLabelText("Key"), { target: { value: "site-beta" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Site Beta" } });
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));

    expect((await screen.findByRole("alert")).textContent).toContain(
      "You do not have permission to perform this action in this workspace.",
    );
  });
});

describe("CreateCollectionForm (T-202 PR-2c)", () => {
  it("posts collection fields and null projectId without an organisation id", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Response.json(
        { ok: true, collectionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
        { status: 201 },
      );
    });

    render(<CreateCollectionForm csrfToken="csrf-token-2" />);
    fireEvent.change(screen.getByLabelText("Key"), { target: { value: "uav-ops" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "UAV ops" } });
    fireEvent.change(screen.getByLabelText("Service"), { target: { value: "gpr" } });
    fireEvent.change(screen.getByLabelText("Data class"), { target: { value: "public" } });
    expect(screen.getByRole("status").textContent).toBe(""); // #659: mounted before its text
    fireEvent.click(screen.getByRole("button", { name: "Create collection" }));

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.url).toBe("/admin/collections/create");
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      csrfToken: "csrf-token-2",
      key: "uav-ops",
      name: "UAV ops",
      service: "gpr",
      dataClass: "public",
      projectId: null,
    });
    expect(JSON.stringify(body)).not.toMatch(/organisation|organization/i);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Collection created."));
  });
});

describe("RenameCollectionForm (T-202, #41)", () => {
  it("posts collection id and name only, with no class, project or organisation", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Response.json({ ok: true }, { status: 200 });
    });

    render(<RenameCollectionForm csrfToken="csrf-token-5" />);
    fireEvent.change(screen.getByLabelText("Collection id"), {
      target: { value: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" },
    });
    fireEvent.change(screen.getByLabelText("New name"), { target: { value: "UAV field ops" } });
    expect(screen.getByRole("status").textContent).toBe(""); // #659: mounted before its text
    fireEvent.click(screen.getByRole("button", { name: "Rename collection" }));

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.url).toBe("/admin/collections/rename");
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      csrfToken: "csrf-token-5",
      collectionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      name: "UAV field ops",
    });
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Collection renamed."));
  });
});

describe("InviteMemberForm (T-202 PR-2f)", () => {
  it("posts email and role id without an organisation id", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Response.json({ ok: true, emailSent: true }, { status: 200 });
    });

    render(<InviteMemberForm csrfToken="csrf-token-4" />);
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "field.tech@company1.test" },
    });
    fireEvent.change(screen.getByLabelText("Role id"), {
      target: { value: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    });
    expect(screen.getByRole("status").textContent).toBe(""); // #659: mounted before its text
    fireEvent.click(screen.getByRole("button", { name: "Send invitation" }));

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.url).toBe("/admin/members/invite");
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      csrfToken: "csrf-token-4",
      email: "field.tech@company1.test",
      roleId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    expect(JSON.stringify(body)).not.toMatch(/organisation|organization/i);
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Invitation sent."));
  });

  // #558: the page says "sent" only when the provider accepted the email.
  it("says the email was not sent, gives no reason, and keeps the address for another try", async () => {
    for (const body of [{ ok: true, emailSent: false }, { ok: true }]) {
      vi.stubGlobal("fetch", async () => Response.json(body, { status: 200 }));
      render(<InviteMemberForm csrfToken="csrf-token-4" />);
      fireEvent.change(screen.getByLabelText("Email"), { target: { value: "field.tech@company1.test" } });
      fireEvent.change(screen.getByLabelText("Role id"), { target: { value: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" } });
      fireEvent.click(screen.getByRole("button", { name: "Send invitation" }));
      expect((await screen.findByRole("alert")).textContent).toBe(
        "Invitation recorded, but the email was not sent. Check the address and try again.",
      );
      expect(screen.getByRole("status").textContent).toBe("");
      expect((screen.getByLabelText("Email") as HTMLInputElement).value).toBe("field.tech@company1.test");
      expect(refresh).toHaveBeenCalled();
      cleanup();
    }
  });

  it("surfaces the server message on refusal", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          {
            ok: false,
            code: "tenancy",
            message: "You do not have permission to perform this action in this workspace.",
          },
          { status: 403 },
        ),
      ),
    );

    render(<InviteMemberForm csrfToken="csrf-token-4" />);
    fireEvent.change(screen.getByLabelText("Email"), {
      target: { value: "field.tech@company1.test" },
    });
    fireEvent.change(screen.getByLabelText("Role id"), {
      target: { value: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Send invitation" }));

    expect((await screen.findByRole("alert")).textContent).toContain(
      "You do not have permission to perform this action in this workspace.",
    );
  });

  // The invitation list under this form is server-rendered: only a re-read of the page shows the new row.
  describe("re-reading the page for the invitation list", () => {
    function invite() {
      render(<InviteMemberForm csrfToken="csrf-token-4" />);
      fireEvent.change(screen.getByLabelText("Email"), { target: { value: "field.tech@company1.test" } });
      fireEvent.change(screen.getByLabelText("Role id"), {
        target: { value: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Send invitation" }));
    }

    it("refreshes once after a successful invite", async () => {
      vi.stubGlobal("fetch", async () => Response.json({ ok: true, emailSent: true }, { status: 200 }));
      invite();
      await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Invitation sent."));
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it("does not refresh after a refusal", async () => {
      vi.stubGlobal("fetch", async () =>
        Response.json({ ok: false, code: "tenancy", message: "Not permitted here." }, { status: 403 }),
      );
      invite();
      expect((await screen.findByRole("alert")).textContent).toContain("Not permitted here.");
      expect(refresh).not.toHaveBeenCalled();
    });

    it("does not refresh after a success status whose body does not confirm it", async () => {
      vi.stubGlobal("fetch", async () => new Response("<html>", { status: 200 }));
      invite();
      expect((await screen.findByRole("alert")).textContent).toContain("The invitation could not be sent.");
      expect(refresh).not.toHaveBeenCalled();
    });

    it("does not refresh after a network error", async () => {
      vi.stubGlobal("fetch", async () => {
        throw new TypeError("network down");
      });
      invite();
      expect((await screen.findByRole("alert")).textContent).toContain("temporarily unavailable");
      expect(refresh).not.toHaveBeenCalled();
    });
  });
});

describe("MembershipRoleForm (T-202 PR-2e)", () => {
  it("posts grant action with user and role ids and no organisation id", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      return Response.json({ ok: true, action: "grant" }, { status: 200 });
    });

    render(<MembershipRoleForm csrfToken="csrf-token-3" />);
    fireEvent.change(screen.getByLabelText("User id"), {
      target: { value: "00000000-0000-4000-8000-0000000000a1" },
    });
    fireEvent.change(screen.getByLabelText("Role id"), {
      target: { value: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    });
    expect(screen.getByRole("status").textContent).toBe(""); // #659: mounted before its text
    fireEvent.click(screen.getByRole("button", { name: "Grant role" }));

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.url).toBe("/admin/members/role");
    const body = JSON.parse(String(calls[0]?.init?.body)) as Record<string, unknown>;
    expect(body).toEqual({
      csrfToken: "csrf-token-3",
      action: "grant",
      userId: "00000000-0000-4000-8000-0000000000a1",
      roleId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    });
    expect(JSON.stringify(body)).not.toMatch(/organisation|organization/i);
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("Role granted."));
  });

  it("surfaces last-admin refusal copy from the server", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json(
          { ok: false, code: "last_admin", message: "This workspace must keep at least one active admin." },
          { status: 409 },
        ),
      ),
    );

    render(<MembershipRoleForm csrfToken="csrf-token-3" />);
    fireEvent.change(screen.getByLabelText("Action"), { target: { value: "revoke" } });
    fireEvent.change(screen.getByLabelText("User id"), {
      target: { value: "00000000-0000-4000-8000-0000000000a1" },
    });
    fireEvent.change(screen.getByLabelText("Role id"), {
      target: { value: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Revoke role" }));

    expect((await screen.findByRole("alert")).textContent).toContain(
      "This workspace must keep at least one active admin.",
    );
  });
});

// Audit 2026-12-11: the Service select offered `uav`, which is not a service key in the catalog
// (`uav-compliance`, `gpr`), so a collection created with the default was never retrieved.
describe("CreateCollectionForm service keys (audit 2026-12-11)", () => {
  function stubCreate() {
    const bodies: Array<Record<string, unknown>> = [];
    vi.stubGlobal("fetch", async (_url: string, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return Response.json({ ok: true, collectionId: "cccccccc-cccc-4ccc-8ccc-cccccccccccc" }, { status: 201 });
    });
    return bodies;
  }

  function optionValues() {
    return [...(screen.getByLabelText("Service") as HTMLSelectElement).options].map((option) => option.value);
  }

  it("offers only the supplied service keys and posts the first one by default", async () => {
    const bodies = stubCreate();
    const services = ["uav-compliance", "gpr"];
    render(<CreateCollectionForm csrfToken="csrf-token-2" services={services} />);
    expect(optionValues()).toEqual(services);

    fireEvent.change(screen.getByLabelText("Key"), { target: { value: "uav-ops" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "UAV ops" } });
    fireEvent.click(screen.getByRole("button", { name: "Create collection" }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]?.service).toBe("uav-compliance");
    expect(services).toContain(bodies[0]?.service);
  });

  it("without a supplied list, offers the catalog's service keys, never the bare `uav`", async () => {
    const bodies = stubCreate();
    render(<CreateCollectionForm csrfToken="csrf-token-2" />);
    expect(optionValues()).toEqual(["uav-compliance", "gpr"]);

    fireEvent.change(screen.getByLabelText("Key"), { target: { value: "uav-ops" } });
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "UAV ops" } });
    fireEvent.click(screen.getByRole("button", { name: "Create collection" }));

    await waitFor(() => expect(bodies).toHaveLength(1));
    expect(bodies[0]?.service).toBe("uav-compliance");
  });

  it("with an empty list, says so and cannot be submitted", () => {
    const bodies = stubCreate();
    render(<CreateCollectionForm csrfToken="csrf-token-2" services={[]} />);
    expect((screen.getByLabelText("Service") as HTMLSelectElement).disabled).toBe(true);
    expect(screen.getByText("No services are available to this workspace.")).toBeTruthy();
    const submit = screen.getByRole("button", { name: "Create collection" }) as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    fireEvent.submit(submit.closest("form") as HTMLFormElement);
    expect(bodies).toHaveLength(0);
  });
});
