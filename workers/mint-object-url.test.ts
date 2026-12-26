import { describe, expect, it, vi } from "vitest";

import { mintObjectUrl, SIGNED_URL_TTL_SECONDS, type MintObjectUrlEvent } from "./mint-object-url";
import type { StorageSignFailure } from "./object-signing";

const JOB = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const CONTENT_HASH = "c".repeat(64);
const HASH = "a".repeat(64);
const OBJECT_REF = "knowledge/11111111-1111-4111-8111-111111111111/src/v1.pdf";
const SIGNED = "https://proj.supabase.co/storage/v1/object/sign/knowledge/x?token=t";

describe("mintObjectUrl (#170)", () => {
  it("refuses malformed args without looking up or signing", async () => {
    const lookup = vi.fn();
    const signer = vi.fn();
    const result = await mintObjectUrl(
      { tokenHash: "short", jobId: JOB, leaseToken: "t", fence: 1 },
      {},
      { lookup, signer },
    );
    expect(result).toEqual({ ok: false });
    expect(lookup).not.toHaveBeenCalled();
    expect(signer).not.toHaveBeenCalled();
  });

  // Postgres throws on these, which would read as a database fault that may pass.
  it.each([
    ["a NUL in the lease token", { leaseToken: "le\u0000ase" }],
    ["a fence of 1e300", { fence: 1e300 }],
    ["a fence of 2^63", { fence: 2 ** 63 }],
  ])("refuses %s for good: no lookup, and nothing logged", async (_what, bad) => {
    const lookup = vi.fn();
    const log = vi.fn();
    const result = await mintObjectUrl(
      { tokenHash: HASH, jobId: JOB, leaseToken: "lease", fence: 2, ...bad },
      { JOB_DB: { connectionString: "postgres://unused" } },
      { lookup, log },
    );
    expect(result).toEqual({ ok: false });
    expect(lookup).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("signs when the lease compare returns an object_ref", async () => {
    const result = await mintObjectUrl(
      { tokenHash: HASH, jobId: JOB, leaseToken: "lease", fence: 2 },
      { JOB_DB: { connectionString: "postgres://unused" } },
      {
        lookup: async () => ({
          found: true,
          objectRef: OBJECT_REF,
          contentHash: CONTENT_HASH,
          dataClass: "internal",
          executor: "local_box",
        }),
        signer: async (objectRef) => {
          expect(objectRef).toBe(OBJECT_REF);
          return { status: "ok", url: SIGNED };
        },
      },
    );
    expect(result).toEqual({ ok: true, url: SIGNED, contentHash: CONTENT_HASH });
    expect(SIGNED_URL_TTL_SECONDS).toBe(60);
  });

  it("returns ok:false when the lease compare finds nothing", async () => {
    const signer = vi.fn();
    const result = await mintObjectUrl(
      { tokenHash: HASH, jobId: JOB, leaseToken: "lease", fence: 2 },
      { JOB_DB: { connectionString: "postgres://unused" } },
      { lookup: async () => ({ found: false }), signer },
    );
    expect(result).toEqual({ ok: false });
    expect(signer).not.toHaveBeenCalled();
  });

  // #550: a fault that may pass is marked, so the box keeps the job. The result never says which fault.
  async function mintWithSigner(reason: string) {
    const log = vi.fn<(event: MintObjectUrlEvent) => void>();
    const result = await mintObjectUrl(
      { tokenHash: HASH, jobId: JOB, leaseToken: "lease", fence: 2 },
      { JOB_DB: { connectionString: "postgres://unused" } },
      {
        lookup: async () => ({
          found: true,
          objectRef: OBJECT_REF,
          contentHash: CONTENT_HASH,
          dataClass: "internal",
          executor: "local_box",
        }),
        signer: async () => ({ status: "unavailable", reason: reason as StorageSignFailure }),
        log,
      },
    );
    return { result, log };
  }

  it.each(["not_configured", "denied", "server_error", "network", "bad_response"])(
    "signing fails with %s: a temporary refusal, and the log line carries only the reason",
    async (reason) => {
      const { result, log } = await mintWithSigner(reason);
      expect(result).toEqual({ ok: false, temporary: true });
      expect(log.mock.calls).toEqual([[{ kind: "object_url_unavailable", reason }]]);
    },
  );

  it.each(["not_found", "key_not_allowed", "a_reason_this_version_does_not_know", "toString"])(
    "signing fails with %s: the plain refusal, and nothing is logged",
    async (reason) => {
      const { result, log } = await mintWithSigner(reason);
      expect(result).toEqual({ ok: false });
      expect(log).not.toHaveBeenCalled();
    },
  );

  it("an unbound database is a temporary refusal", async () => {
    const log = vi.fn<(event: MintObjectUrlEvent) => void>();
    const signer = vi.fn();
    const result = await mintObjectUrl(
      { tokenHash: HASH, jobId: JOB, leaseToken: "lease", fence: 2 },
      {},
      { signer, log },
    );
    expect(result).toEqual({ ok: false, temporary: true });
    expect(log.mock.calls).toEqual([[{ kind: "object_url_unavailable", reason: "job_db_unbound" }]]);
    expect(signer).not.toHaveBeenCalled();
  });

  it("a lookup that throws is a temporary refusal, and no database message leaves or is logged", async () => {
    const log = vi.fn<(event: MintObjectUrlEvent) => void>();
    const signer = vi.fn();
    const result = await mintObjectUrl(
      { tokenHash: HASH, jobId: JOB, leaseToken: "lease", fence: 2 },
      { JOB_DB: { connectionString: "postgres://unused" } },
      {
        lookup: async () => {
          throw new Error("connect ECONNREFUSED synthetic-host:5432");
        },
        signer,
        log,
      },
    );
    expect(result).toEqual({ ok: false, temporary: true });
    expect(log.mock.calls).toEqual([[{ kind: "object_url_unavailable", reason: "job_db_lookup_failed" }]]);
    expect(signer).not.toHaveBeenCalled();
  });

  it("malformed arguments are the plain refusal even with no database bound", async () => {
    const result = await mintObjectUrl({ tokenHash: "short", jobId: JOB, leaseToken: "t", fence: 1 }, {});
    expect(result).toEqual({ ok: false });
  });
});
