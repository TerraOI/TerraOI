// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import type { AnchorHTMLAttributes } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

const linkProps: { href: string; prefetch: unknown }[] = [];
vi.mock("next/navigation", () => ({ usePathname: () => "/chat" }));
vi.mock("next/link", () => ({
  default: ({
    href,
    prefetch,
    ...rest
  }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string; prefetch?: boolean | null }) => {
    linkProps.push({ href, prefetch });
    return <a href={href} {...rest} />;
  },
}));

import { WorkspaceLinks } from "./workspace-links";

afterEach(() => {
  cleanup();
  linkProps.length = 0;
});

describe("WorkspaceLinks", () => {
  it("prefetches no area: each page reads the session and the database (#847 N1)", () => {
    render(<WorkspaceLinks />);
    expect(linkProps.map((props) => props.href)).toEqual([
      "/chat",
      "/forms",
      "/knowledge/upload",
      "/knowledge/review",
      "/evals",
      "/admin",
      "/account",
    ]);
    expect(linkProps.map((props) => props.prefetch)).toEqual([false, false, false, false, false, false, false]);
  });
});
