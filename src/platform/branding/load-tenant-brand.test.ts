import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DEFAULT_TTL_MS } from "./brand-cache";
import { loadTenantBrand } from "./load-tenant-brand";
import type { BrandSource } from "./tenant-brand";

// React memoizes `cache` only inside a server-component request, which vitest does not have. This
// stand-in gives the module one request's worth of memoization, reset before each test.
const request = vi.hoisted(() => ({ memo: new Set<string>() }));
vi.mock("react", async (importOriginal) => ({
  ...(await importOriginal<typeof import("react")>()),
  cache: (fn: (...args: string[]) => unknown) => (...args: string[]) => {
    const key = JSON.stringify(args);
    if (request.memo.has(key)) return;
    request.memo.add(key);
    fn(...args);
  },
}));

/**
 * F04 `loadTenantBrand` (plan §11 line 694): "Host-resolved org + config version -> safe product
 * identity". The packet's boxes covered here:
 *
 * - positive: mode `terraoi` for platform hosts, `customer`/`powered` selectable only by tenant
 *   configuration - never by a query parameter or header;
 * - negative: an unknown host, or a tenant with no brand row, falls back to the platform brand and
 *   leaks no other customer's name, logo or colors;
 * - failure: brand row missing/partial -> platform fallback plus an admin-visible note, never a
 *   blank shell or a crash.
 *
 * There is no brand row to read yet - issue #62 says no packet owns `tenant_brands` - so the row
 * arrives through an injected reader and the only honest implementation today answers "no row".
 * The tests drive that reader directly, which is also how T-204's admin write path will drive it
 * once the table exists.
 */

function company1Source(overrides: Partial<BrandSource> = {}): BrandSource {
  return {
    mode: "powered",
    displayName: "Company1 Drilling",
    descriptor: "Operational Intelligence",
    tagline: "Company1 field operations.",
    logo: { path: "assets/company1-logo.svg", bytes: 4096 },
    favicon: { path: "assets/company1-favicon.png", bytes: 1024 },
    primary: "#183B66",
    onPrimary: "#FFFFFF",
    accent: "#637D99",
    showPoweredBy: true,
    supportLabel: "Call the Company1 duty officer",
    reportOwner: "Company1 Drilling",
    emailSenderName: "Company1 Workspace",
    documentPrefix: "C1OPS",
    ...overrides,
  };
}

describe("platform and admin hosts", () => {
  it("renders terraoi mode on terraoi.app, www, staging and admin, and never reads a brand row", async () => {
    const readSource = vi.fn(() => company1Source());
    for (const host of ["terraoi.app", "www.terraoi.app", "staging.terraoi.app", "admin.terraoi.app"]) {
      const resolved = await loadTenantBrand({ host, readSource });
      expect(resolved.brand.mode, host).toBe("terraoi");
      expect(resolved.brand.displayName, host).toBe("TerraOI");
      expect(resolved.origin, host).toBe("platform");
      expect(resolved.fallback, host).toBeNull();
    }
    expect(readSource).not.toHaveBeenCalled();
  });

  it("refuses to treat a preview alias or an IP literal as a tenant with a brand", async () => {
    const readSource = vi.fn(() => company1Source());
    for (const host of ["company1-preview.workers.dev", "10.0.0.7", "Company1.TerraOI.app", "company1.terraoi.app/", ""]) {
      const resolved = await loadTenantBrand({ host, readSource });
      expect(resolved.brand.mode, host).toBe("terraoi");
      expect(resolved.fallback?.reason, host).toBe("unknown_host");
    }
    expect(readSource).not.toHaveBeenCalled();
  });
});

describe("tenant hosts", () => {
  it("applies a tenant's own powered/customer configuration when the row is valid", async () => {
    const resolved = await loadTenantBrand({ host: "company1.terraoi.app", readSource: () => company1Source() });
    expect(resolved.origin).toBe("tenant");
    expect(resolved.brand.mode).toBe("powered");
    expect(resolved.brand.displayName).toBe("Company1 Drilling");
    expect(resolved.brand.showPoweredBy).toBe(true);
    expect(resolved.fallback).toBeNull();
  });

  it("hands the reader only the normalized host - nothing about the visitor", async () => {
    const seen: unknown[] = [];
    await loadTenantBrand({
      host: "company1.terraoi.app",
      readSource: (input) => {
        seen.push(input);
        return company1Source();
      },
    });
    expect(seen).toEqual(["company1.terraoi.app"]);
  });

  it("answers no_brand_row with the platform brand when the reader finds nothing", async () => {
    const resolved = await loadTenantBrand({ host: "company2.terraoi.app", readSource: () => undefined });
    expect(resolved.brand.mode).toBe("terraoi");
    expect(resolved.brand.displayName).toBe("TerraOI");
    expect(resolved.origin).toBe("platform");
    expect(resolved.fallback?.reason).toBe("no_brand_row");
  });

  it("never puts one tenant's identity on another host, because the reader is asked per host", async () => {
    const rows: Record<string, BrandSource> = { "company1.terraoi.app": company1Source() };
    const readSource = (host: string) => rows[host];
    const one = await loadTenantBrand({ host: "company1.terraoi.app", readSource });
    const two = await loadTenantBrand({ host: "company2.terraoi.app", readSource });
    expect(one.brand.displayName).toBe("Company1 Drilling");
    expect(two.brand.displayName).toBe("TerraOI");
    const serialized = JSON.stringify(two);
    expect(serialized).not.toContain("Company1");
    expect(serialized).not.toContain("#183B66");
    expect(serialized).not.toContain("company1-logo");
  });

  it("falls back with a named reason when the row is partial, and never echoes the bad value", async () => {
    const broken = { ...company1Source(), primary: "navy blue" } as unknown;
    const resolved = await loadTenantBrand({ host: "company1.terraoi.app", readSource: () => broken });
    expect(resolved.origin).toBe("platform");
    expect(resolved.brand.mode).toBe("terraoi");
    expect(resolved.fallback?.reason).toBe("invalid_brand");
    // The fallback note is admin-visible, so it names the problem class and not the customer's data.
    expect(JSON.stringify(resolved.fallback)).not.toContain("Company1 Drilling");
    expect(JSON.stringify(resolved)).not.toContain("navy blue");
  });

  it("treats a reader that throws as a fallback, and does not leak the error text", async () => {
    const resolved = await loadTenantBrand({
      host: "company1.terraoi.app",
      readSource: () => {
        // A host and port only. A connection string with a password inside it would be a committed
        // credential-shaped string, and the secret scan is not something a test works around.
        throw new Error("connect ECONNREFUSED db.internal:5432");
      },
    });
    expect(resolved.fallback?.reason).toBe("source_error");
    expect(resolved.brand.displayName).toBe("TerraOI");
    expect(JSON.stringify(resolved)).not.toContain("ECONNREFUSED");
    expect(JSON.stringify(resolved)).not.toContain("db.internal");
  });

  it("refuses a tenant row that asks for terraoi mode instead of serving TerraOI branding to that customer", async () => {
    const resolved = await loadTenantBrand({
      host: "company1.terraoi.app",
      readSource: () => company1Source({ mode: "terraoi" }),
    });
    expect(resolved.origin).toBe("platform");
    expect(resolved.fallback?.reason).toBe("invalid_brand");
    expect(resolved.brand.displayName).toBe("TerraOI");
  });

  it("always returns a shell the page can render: no nulls in the fields a layout reads", async () => {
    for (const readSource of [
      () => company1Source(),
      () => undefined,
      () => ({ mode: "powered" }),
      () => {
        throw new Error("boom");
      },
    ]) {
      const resolved = await loadTenantBrand({ host: "company1.terraoi.app", readSource });
      for (const field of ["displayName", "descriptor", "tagline", "supportLabel", "reportOwner", "documentPrefix", "primary", "onPrimary", "accent"]) {
        expect(typeof resolved.brand[field as keyof typeof resolved.brand], `${field} via ${String(readSource)}`).toBe("string");
      }
      expect(["terraoi", "powered", "customer"]).toContain(resolved.brand.mode);
      if (resolved.fallback) expect(resolved.brand.mode).toBe("terraoi");
    }
  });
});

describe("caching is opt-in and host-keyed", () => {
  it("serves a second request for the same host from the cache without reading again", async () => {
    const readSource = vi.fn(() => company1Source());
    const first = await loadTenantBrand({ host: "company1.terraoi.app", readSource, cache: true });
    const second = await loadTenantBrand({ host: "company1.terraoi.app", readSource, cache: true });
    expect(readSource).toHaveBeenCalledTimes(1);
    expect(second.brand).toEqual(first.brand);
  });

  it("does not serve company1's brand to company2 out of a cache keyed on something looser than the host", async () => {
    const rows: Record<string, BrandSource> = {
      "company1.terraoi.app": company1Source(),
      "company2.terraoi.app": company1Source({ displayName: "Company2 Mining", documentPrefix: "C2OPS" }),
    };
    const readSource = (host: string) => rows[host];
    const one = await loadTenantBrand({ host: "company1.terraoi.app", readSource, cache: true });
    const two = await loadTenantBrand({ host: "company2.terraoi.app", readSource, cache: true });
    expect(one.brand.displayName).toBe("Company1 Drilling");
    expect(two.brand.displayName).toBe("Company2 Mining");
  });
});

describe("a configuration change reaches a cached host within the TTL", () => {
  afterEach(() => vi.useRealTimers());

  it("serves v1 inside the TTL, v2 once it passes, and leaves another host's entry alone", async () => {
    // The shared per-isolate cache reads Date.now(), so a fake clock drives expiry. Hosts here are
    // unique to this test because that cache outlives a single test.
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const rows: Record<string, BrandSource> = {
      "ttl-a.terraoi.app": company1Source({ displayName: "Company A v1" }),
      "ttl-b.terraoi.app": company1Source({ displayName: "Company B v1" }),
    };
    const readSource = vi.fn((host: string) => rows[host]);
    const load = (host: string) => loadTenantBrand({ host, readSource, cache: true });

    expect((await load("ttl-a.terraoi.app")).brand.displayName).toBe("Company A v1");
    vi.advanceTimersByTime(DEFAULT_TTL_MS / 2);
    // B is loaded half a TTL later, so its entry expires half a TTL after A's.
    expect((await load("ttl-b.terraoi.app")).brand.displayName).toBe("Company B v1");

    // The backing rows move to v2 (the configuration version bump).
    rows["ttl-a.terraoi.app"] = company1Source({ displayName: "Company A v2" });
    rows["ttl-b.terraoi.app"] = company1Source({ displayName: "Company B v2" });
    const readsBefore = readSource.mock.calls.length;

    // Just inside A's TTL: still v1, and the store is not read.
    vi.advanceTimersByTime(DEFAULT_TTL_MS / 2 - 1);
    expect((await load("ttl-a.terraoi.app")).brand.displayName).toBe("Company A v1");
    expect(readSource.mock.calls.length).toBe(readsBefore);

    // A's TTL has now passed: v2. B (loaded later) has not expired and is unaffected.
    vi.advanceTimersByTime(1);
    expect((await load("ttl-a.terraoi.app")).brand.displayName).toBe("Company A v2");
    expect((await load("ttl-b.terraoi.app")).brand.displayName).toBe("Company B v1");
    expect(readSource.mock.calls.length).toBe(readsBefore + 1);

    // Once B's own TTL passes it picks up v2 as well.
    vi.advanceTimersByTime(DEFAULT_TTL_MS / 2);
    expect((await load("ttl-b.terraoi.app")).brand.displayName).toBe("Company B v2");
  });
});

/**
 * The `brand.fallback` server event (ADR-0004 §7 "Not violations", #62): a degraded tenant brand
 * logs one line carrying event, host and reason, and nothing else.
 */
describe("brand.fallback", () => {
  const HOST = "company1.terraoi.app";

  // Both levels go to one list, in order, with the level first.
  const written: unknown[][] = [];
  let sink: (level: string, args: unknown[]) => void;
  beforeEach(() => {
    request.memo.clear();
    written.length = 0;
    sink = (level, args) => void written.push([level, ...args]);
    for (const level of ["error", "warn"] as const) {
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => sink(level, args));
    }
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const lines = () => written;
  const line = (level: string, reason: string) => [level, "brand.fallback", { event: "brand.fallback", host: HOST, reason }];

  it.each([
    ["no_brand_row", "warn", () => undefined],
    ["invalid_brand", "error", () => ({ displayName: "Secret Row Contents" })],
    [
      "source_error",
      "error",
      () => {
        throw new Error("connect ECONNREFUSED postgres://inner:5432/brand");
      },
    ],
  ])("logs exactly event, host and reason for %s, as %s", async (reason, level, readSource) => {
    await loadTenantBrand({ host: HOST, readSource });
    // toEqual on every argument: no row contents, error text or extra field can ride along.
    expect(lines()).toEqual([line(level, reason)]);
  });

  it("is silent for platform and admin hosts and for a host parseHost refuses", async () => {
    for (const host of ["terraoi.app", "admin.terraoi.app", "10.0.0.7", "Company1.TerraOI.app", "evil\nhost", ""]) {
      await loadTenantBrand({ host, readSource: () => undefined });
    }
    expect(lines()).toEqual([]);
  });

  it("writes one line when the same request loads the brand several times", async () => {
    for (let i = 0; i < 3; i += 1) await loadTenantBrand({ host: HOST, readSource: () => undefined });
    expect(lines()).toEqual([line("warn", "no_brand_row")]);
  });

  it("never throws into rendering when the log sink throws", async () => {
    let attempts = 0;
    sink = () => {
      attempts += 1;
      throw new Error("sink down");
    };
    const resolved = await loadTenantBrand({ host: HOST, readSource: () => undefined });
    expect(resolved.fallback?.reason).toBe("no_brand_row");
    expect(attempts).toBe(1);
  });
});
