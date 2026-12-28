import type { NextConfig } from "next";

// #539 (owner ruling): on every page and API response. Browsers ignore HSTS sent over plain http
// (RFC 6797 §8.1), so local development is not affected.
const SECURITY_HEADERS = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Strict-Transport-Security", value: "max-age=31536000" },
];

// A header set here REPLACES the same header from a route handler, in Next and in OpenNext. So a
// route with its own Content-Security-Policy must have its full policy repeated here, or the general
// rule above removes it. The last matching rule wins. scripts/security-headers.loopback.test.mjs
// fails if these differ from the handlers' own values.
const ROUTE_POLICIES = [
  // src/platform/branding/serve-brand-asset.ts
  { source: "/brand-assets/:path*", policy: "default-src 'none'; style-src 'unsafe-inline'; sandbox" },
  // src/platform/knowledge/stored-file.ts, for T-203's citation route (FAQ-0031) and the review file (#848)
  { source: "/api/evidence/:path*", policy: "sandbox" },
  { source: "/api/knowledge/review/file/:path*", policy: "sandbox" },
];

const nextConfig: NextConfig = {
  // Authenticated tenant pages are private/no-store by default (plan §4.4).
  poweredByHeader: false,
  reactStrictMode: true,
  async headers() {
    return [
      { source: "/:path*", headers: SECURITY_HEADERS },
      ...ROUTE_POLICIES.map(({ source, policy }) => ({
        source,
        headers: [{ key: "Content-Security-Policy", value: `${policy}; frame-ancestors 'none'` }],
      })),
    ];
  },
};

export default nextConfig;
