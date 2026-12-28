import type { NextConfig } from "next";

// #539 (owner ruling): on every page and API response. Browsers ignore HSTS sent over plain http
// (RFC 6797 §8.1), so local development is not affected.
const SECURITY_HEADERS = [
  { key: "X-Frame-Options", value: "DENY" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "Strict-Transport-Security", value: "max-age=31536000" },
];

// The Content-Security-Policy of every other response is set in src/proxy.ts, because it holds a new
// nonce each time (#900). Never set one address's policy in both places: Next then sends the proxy's,
// and OpenNext on Cloudflare sends the one from here.
//
// A header set here also replaces the same header from a route handler. So these repeat the full policy
// of the handlers that have their own. scripts/security-headers.loopback.test.mjs fails if they differ.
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
