// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

vi.mock("next/font/google", () => ({
  Inter: () => ({ className: "inter-cls", variable: "inter-var" }),
}));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NEXT_NOT_FOUND");
  },
  usePathname: () => "/dev/chat",
  useRouter: () => ({ refresh: () => undefined }),
}));
vi.mock("next/link", () => ({
  default: ({ href, children, ...rest }: { href: string; children: React.ReactNode }) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

import DevChatPage from "./page";

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

const open = async (mode?: string | string[]) =>
  render(await DevChatPage({ searchParams: Promise.resolve(mode === undefined ? {} : { mode }) }));

// #454: the chat page in each brand mode, for a capture at phone width. The real `/chat` needs a
// signed-in tenant and a database; this preview renders the same shell and workspace from fixtures.
describe("/dev/chat", () => {
  it("calls notFound outside development", async () => {
    vi.stubEnv("NODE_ENV", "production");
    await expect(DevChatPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("NEXT_NOT_FOUND");
    vi.stubEnv("NODE_ENV", "test");
    await expect(DevChatPage({ searchParams: Promise.resolve({}) })).rejects.toThrow("NEXT_NOT_FOUND");
  });

  it("renders the shell, history and a resumed transcript in development", async () => {
    vi.stubEnv("NODE_ENV", "development");
    await open("terraoi");
    expect(screen.getByRole("heading", { level: 1, name: "Assistant" })).toBeTruthy();
    expect(screen.getAllByText("Was grid four surveyed twice?").length).toBeGreaterThan(0);
    expect(screen.getByRole("link", { name: "New conversation" })).toBeTruthy();
    expect(document.querySelector("main")).not.toBeNull();
  });

  it.each([
    ["terraoi", "TerraOI", false],
    ["powered", "Company1", true],
    ["customer", "Company1", false],
  ])("in %s mode names %s and shows the powered-by line: %s", async (mode, product, powered) => {
    vi.stubEnv("NODE_ENV", "development");
    const view = await open(mode);
    expect(view.container.textContent).toContain(product);
    expect(screen.queryAllByText("Powered by TerraOI")).toHaveLength(powered ? 1 : 0);
    if (mode === "customer") expect(view.container.textContent).not.toContain("TerraOI");
  });

  it("falls back to terraoi for a missing, unknown or repeated mode", async () => {
    vi.stubEnv("NODE_ENV", "development");
    for (const mode of [undefined, "bogus", "constructor", ["customer", "powered"]]) {
      const view = await open(mode);
      expect(view.container.textContent).toContain("TerraOI");
      expect(screen.queryAllByText("Powered by TerraOI")).toHaveLength(0);
      cleanup();
    }
  });
});
