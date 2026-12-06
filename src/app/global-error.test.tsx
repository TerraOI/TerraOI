// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";

import GlobalError from "./global-error";

/**
 * T-204 "error boundaries": global-error replaces the root layout (it also catches a throw from the
 * (tenant) layout), so it cannot read a brand. It must therefore name no product at all - neither
 * the provider nor any tenant - and must not show what was thrown.
 */

function leakyError(): Error {
  const error = new Error("relation tenant_brands: password=hunter2 at db.internal");
  error.stack = "Error: relation tenant_brands\n    at TenantLayout (src/app/(tenant)/layout.tsx:91:3)";
  return Object.assign(error, { digest: "digest-4815162342" });
}

afterEach(cleanup);

describe("global-error", () => {
  it("renders its own document with one neutral sentence and no product name", () => {
    const html = renderToStaticMarkup(<GlobalError error={leakyError()} reset={() => {}} retry={() => {}} />);
    expect(html).toMatch(/^<html lang="en">/);
    expect(html).toContain("<body");
    expect(html).toContain("Something went wrong");
    expect(html).not.toMatch(/terraoi/i);
    expect(html).not.toMatch(/company\d/i);
  });

  it.each([
    ["an Error with a digest and stack", leakyError()],
    ["a thrown string", "token=abc123 leaked"],
  ])("never puts the thrown value's text, digest or stack in the document (%s)", (_label, thrown) => {
    const html = renderToStaticMarkup(<GlobalError error={thrown} reset={() => {}} retry={() => {}} />);
    for (const leak of ["hunter2", "tenant_brands", "db.internal", "digest-4815162342", "layout.tsx", "abc123"]) {
      expect(html).not.toContain(leak);
    }
  });

  it("retries through Next's retry when the button is pressed", () => {
    const retry = vi.fn();
    // React 19 renders <html>/<body> as document singletons when the container is the document.
    render(<GlobalError error={leakyError()} reset={() => {}} retry={retry} />, { container: document });
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
