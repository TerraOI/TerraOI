"use client";

/**
 * T-204 "error boundaries": the last-resort boundary. It replaces the root layout and also catches a
 * throw from the (tenant) layout, which `(tenant)/error.tsx` cannot. Here no brand can be read - the
 * layout that resolves it is what failed - so the page names **no product at all**: not the provider
 * (customer mode forbids it, #65 category 1) and not a tenant (that would be a guess). Inline styles
 * only, because global styles and CSS modules are not guaranteed to load in this document.
 *
 * `error` is never read: its message, digest and stack are for server logs, not for this page.
 */
export default function GlobalError({ retry }: { error: unknown; reset: () => void; retry: () => void }) {
  return (
    <html lang="en">
      <body style={{ margin: 0, fontFamily: "system-ui, sans-serif", color: "#17252B", background: "#F4F6F7" }}>
        <title>Something went wrong</title>
        <main style={{ maxWidth: "32rem", margin: "15vh auto 0", padding: "0 20px" }}>
          <h1 style={{ margin: "0 0 0.75rem", fontSize: "1.5rem", fontWeight: 600 }}>Something went wrong</h1>
          <p style={{ margin: "0 0 1rem" }}>This page could not be loaded. Try again in a moment.</p>
          <button
            type="button"
            onClick={() => retry()}
            style={{ padding: "0.5rem 1rem", border: 0, borderRadius: 6, font: "inherit", color: "#FFFFFF", background: "#17252B", cursor: "pointer" }}
          >
            Try again
          </button>
        </main>
      </body>
    </html>
  );
}
