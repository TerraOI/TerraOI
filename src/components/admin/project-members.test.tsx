// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children: React.ReactNode }) => <a href={href}>{children}</a>,
}));
const refresh = vi.fn();
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => refresh() }) }));

import { CreateProjectForm } from "./create-project-form";
import { ProjectList } from "./project-list";
import { ProjectMembers } from "./project-members";

// T-202, #559. Synthetic people only.
const PROJECT = { id: "41860000-0000-4000-8000-000000000002", key: "site-d", name: "Site D new", visibility: "project" as const };
const ME = { userId: "00000000-0000-4000-8000-0000000000a1", displayName: "Company1 Owner", email: "owner1@company1.test" };
const FIELD = { userId: "00000000-0000-4000-8000-0000000000a2", displayName: "Company1 Field", email: "field2@company1.test" };
const LEFT = { userId: "00000000-0000-4000-8000-0000000000a3", displayName: null, email: "left@company1.test", status: "suspended" as const };

function show(props: Partial<Parameters<typeof ProjectMembers>[0]> = {}) {
  return render(
    <ProjectMembers csrfToken="csrf-1" project={PROJECT} members={[LEFT]} candidates={[FIELD, ME]} userId={ME.userId} {...props} />,
  );
}
function answer(status: number, body: unknown) {
  const calls: Array<{ url: string; body: unknown }> = [];
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init?.body)) });
    return Response.json(body, { status });
  });
  return calls;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  refresh.mockClear();
});

describe("ProjectMembers (#559)", () => {
  it("lists members by name and email, and marks someone who is no longer active", () => {
    show({ members: [LEFT, { ...FIELD, status: "active" }] });
    const [left, field] = within(screen.getByRole("list")).getAllByRole("listitem");
    expect(left?.textContent).toContain("left@company1.test");
    expect(left?.textContent).toContain("No longer active in this workspace");
    expect(field?.textContent).toContain("Company1 Field");
    expect(field?.textContent).toContain("field2@company1.test");
    expect(field?.textContent).not.toContain("No longer active");
  });

  it("adds the chosen person, says so and reads the page again", async () => {
    const calls = answer(200, { ok: true, action: "add" });
    show();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Add member" }).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Person"), { target: { value: FIELD.userId } });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("Company1 Field was added."));
    expect(calls).toEqual([
      { url: "/admin/projects/members", body: { csrfToken: "csrf-1", action: "add", projectId: PROJECT.id, userId: FIELD.userId } },
    ]);
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("removes a member, and moves the focus from the button that goes away to the heading", async () => {
    const calls = answer(200, { ok: true, action: "remove" });
    show();
    fireEvent.click(screen.getByRole("button", { name: "Remove left@company1.test" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toBe("left@company1.test was removed."));
    expect(calls[0]?.body).toEqual({ csrfToken: "csrf-1", action: "remove", projectId: PROJECT.id, userId: LEFT.userId });
    expect(document.activeElement).toBe(screen.getByRole("heading", { name: "Members" }));
    expect(refresh).toHaveBeenCalledTimes(1);
  });

  it("says that the admin is not in the project, and offers to add them", async () => {
    const calls = answer(200, { ok: true, action: "add" });
    show();
    fireEvent.click(screen.getByRole("button", { name: "Add me" }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.body).toMatchObject({ action: "add", userId: ME.userId });
    cleanup();
    show({ candidates: [FIELD] });
    expect(screen.queryByRole("button", { name: "Add me" })).toBeNull();
  });

  it("shows a refusal, keeps the choice and does not read the page again", async () => {
    answer(403, { ok: false, code: "tenancy", message: "The change was not made." });
    show();
    fireEvent.change(screen.getByLabelText("Person"), { target: { value: FIELD.userId } });
    fireEvent.click(screen.getByRole("button", { name: "Add member" }));
    expect((await screen.findByRole("alert")).textContent).toBe("The change was not made.");
    expect(screen.getByLabelText<HTMLSelectElement>("Person").value).toBe(FIELD.userId);
    expect(refresh).not.toHaveBeenCalled();
  });

  it("does not call a success status a success when the body does not say so", async () => {
    vi.stubGlobal("fetch", async () => new Response("<html>", { status: 200 }));
    show();
    fireEvent.click(screen.getByRole("button", { name: "Remove left@company1.test" }));
    expect((await screen.findByRole("alert")).textContent).toContain("could not be confirmed");
    expect(refresh).not.toHaveBeenCalled();
  });

  it("says when there is nobody in the project and nobody left to add", () => {
    show({ members: [], candidates: [] });
    expect(screen.getByText("Nobody is in this project yet.")).toBeTruthy();
    expect(screen.getByText("Every active member of this workspace is already in this project.")).toBeTruthy();
    expect(screen.queryByLabelText("Person")).toBeNull();
  });

  it("says that a project open to the workspace is visible to people who are not listed", () => {
    show({ project: { ...PROJECT, visibility: "organisation" } });
    expect(screen.getByText(/Everyone in this workspace can see this project/)).toBeTruthy();
    cleanup();
    show();
    expect(screen.queryByText(/Everyone in this workspace can see/)).toBeNull();
  });
});

describe("ProjectList and the create form (#559)", () => {
  it("links each project to its members page", () => {
    render(<ProjectList projects={{ kind: "listed", items: [PROJECT] }} />);
    expect(screen.getByRole("link", { name: "Site D new" }).getAttribute("href")).toBe(`/admin/projects/${PROJECT.id}`);
  });

  it("tells an empty list from one that could not be read", () => {
    render(<ProjectList projects={{ kind: "listed", items: [] }} />);
    expect(screen.getByText("No active projects.")).toBeTruthy();
    cleanup();
    render(<ProjectList projects={{ kind: "unavailable", message: "Projects could not be loaded." }} />);
    expect(screen.queryByText("No active projects.")).toBeNull();
    expect(screen.getByRole("status").textContent).toBe("Projects could not be loaded.");
  });

  it("after creating a project, says that the creator is not in it and links to its members", async () => {
    answer(201, { ok: true, projectId: PROJECT.id });
    render(<CreateProjectForm csrfToken="csrf-1" />);
    fireEvent.click(screen.getByRole("button", { name: "Create project" }));
    await waitFor(() => expect(screen.getByRole("status").textContent).toContain("You are not a member of it yet."));
    expect(screen.getByRole("link", { name: "Add members" }).getAttribute("href")).toBe(`/admin/projects/${PROJECT.id}`);
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
