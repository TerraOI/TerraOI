import {
  lookupObjectRefByTokenHash,
  type JobDbBinding,
  type JobDbDeps,
} from "./job-db";
import {
  SIGNED_URL_TTL_SECONDS,
  createStorageUrlSigner,
  type ObjectUrlSigner,
  type StorageSignFailure,
  type StorageSignEnv,
} from "./object-signing";
import type { ObjectRefOutcome } from "./ocr-pull";

/**
 * Bound-call mint for `/api/jobs/object-url` (#170 / ADR-0011).
 *
 * The app Worker authenticates the box, hashes the credential, and sends only
 * `{ tokenHash, jobId, leaseToken, fence }` over the service binding. This module
 * (and the WorkerEntrypoint that wraps it) runs on the `workers/` deployment: it
 * re-checks the lease over its own `JOB_DB`, signs through `object-signing`, and
 * returns `{ url, contentHash }` or one generic refusal. The app Worker never sees `object_ref`.
 *
 * A refusal that may pass carries `temporary: true`, which the route answers with its generic 503, so
 * the box leaves the lease to expire instead of cancelling the job (#550). The cause stays here, in a
 * log line. The two Workers deploy separately: an older app Worker ignores the field, and an older
 * version of this one never sends it. Both then give today's `{ found: false }`.
 */

export type MintObjectUrlArgs = {
  tokenHash: string;
  jobId: string;
  leaseToken: string;
  fence: number;
};

export type MintObjectUrlResult =
  /** `contentHash`: the SHA-256 recorded at capture, which the box checks the bytes against (#613). */
  | { ok: true; url: string; contentHash: string | null }
  | { ok: false; temporary?: true };

/** Every signing failure, and whether it may pass. A new one does not compile until it is placed. */
const SIGN_FAILURE_MAY_PASS: Record<StorageSignFailure, boolean> = {
  not_configured: true,
  denied: true,
  server_error: true,
  network: true,
  bad_response: true,
  not_found: false,
  key_not_allowed: false,
};

/** Closed vocabulary only: never the object key, the URL or anything Storage or the database said. */
export type MintObjectUrlEvent = {
  kind: "object_url_unavailable";
  reason: "job_db_unbound" | "job_db_lookup_failed" | StorageSignFailure;
};

export type MintObjectUrlEnv = StorageSignEnv & {
  JOB_DB?: JobDbBinding;
};

export type MintObjectUrlDeps = {
  lookup?: (deps: JobDbDeps, args: MintObjectUrlArgs) => Promise<ObjectRefOutcome>;
  signer?: ObjectUrlSigner;
  fetchImpl?: typeof fetch;
  log?: (event: MintObjectUrlEvent) => void;
};

const TOKEN_HASH_SHAPE = /^[0-9a-f]{64}$/i;
const UUID_SHAPE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function argsAreWellFormed(args: MintObjectUrlArgs): boolean {
  return (
    TOKEN_HASH_SHAPE.test(args.tokenHash) &&
    UUID_SHAPE.test(args.jobId) &&
    typeof args.leaseToken === "string" &&
    args.leaseToken.length > 0 &&
    // Postgres throws on a NUL and on a fence past bigint, and the log would blame the database.
    !args.leaseToken.includes("\u0000") &&
    Number.isSafeInteger(args.fence)
  );
}

export async function mintObjectUrl(
  args: MintObjectUrlArgs,
  env: MintObjectUrlEnv,
  deps: MintObjectUrlDeps = {},
): Promise<MintObjectUrlResult> {
  const mayPass = (reason: MintObjectUrlEvent["reason"]): MintObjectUrlResult => {
    deps.log?.({ kind: "object_url_unavailable", reason });
    return { ok: false, temporary: true };
  };

  if (!argsAreWellFormed(args)) return { ok: false };
  if (env.JOB_DB === undefined && deps.lookup === undefined) return mayPass("job_db_unbound");

  const lookup = deps.lookup ?? lookupObjectRefByTokenHash;
  let ref: ObjectRefOutcome;
  try {
    ref = await lookup({ binding: env.JOB_DB ?? null }, args);
  } catch {
    // The error is dropped on purpose: its text can carry connection detail or the lease token.
    return mayPass("job_db_lookup_failed");
  }
  if (!ref.found) return { ok: false };

  const signer = deps.signer ?? createStorageUrlSigner(env, deps.fetchImpl);
  const signed = await signer(ref.objectRef);
  if (signed.status !== "ok") {
    // `=== true`: a reason this table does not hold is treated as permanent.
    return SIGN_FAILURE_MAY_PASS[signed.reason] === true ? mayPass(signed.reason) : { ok: false };
  }
  return { ok: true, url: signed.url, contentHash: ref.contentHash };
}

export { SIGNED_URL_TTL_SECONDS };
