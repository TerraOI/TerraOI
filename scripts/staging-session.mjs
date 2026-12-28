// T-315: what the two staging loaders share. A person runs them and signs in as themselves with their own password,
// so the database decides what they may do. No privileged key is used, and nothing is sent before the staging
// project is the pinned one.
import { requireAppModule } from "./app-modules.mjs";
import { checkStagingRef } from "./publish-staging-trial.mjs";

const { isPrivilegedKey } = requireAppModule("platform/tenancy/publishable-key.ts");

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TIMEOUT_MS = 10_000;

export const SESSION_USAGE = [
  "reads, and never prints:",
  "  SUPABASE_STAGING_PROJECT_REF   the staging project's ref",
  "  SUPABASE_ANON_KEY              its publishable key",
  "  EVAL_LOADER_EMAIL              your sign-in address on staging",
  "  EVAL_LOADER_PASSWORD           your password there",
];

/** A reason to stop that is safe to print. */
export class Refusal extends Error {}

/** The checked request, or `{ error }`. Nothing is sent here. */
export function readRequest({ argv, env, pinnedRefHash }) {
  if (env.CI) return { error: "a person runs this, never CI" };
  const rest = argv.filter((arg) => arg !== "--apply");
  if (argv.length - rest.length > 1 || rest.length !== 2 || rest[0] !== "--organisation" || !UUID.test(rest[1])) {
    return { error: "give --organisation with one workspace id, and optionally --apply" };
  }
  const staging = checkStagingRef(env, pinnedRefHash);
  if (!staging.ok) return { error: staging.error };
  const key = (env.SUPABASE_ANON_KEY ?? "").trim();
  if (key === "" || isPrivilegedKey(key)) return { error: "SUPABASE_ANON_KEY must hold the publishable key, and no other" };
  const email = (env.EVAL_LOADER_EMAIL ?? "").trim();
  const password = env.EVAL_LOADER_PASSWORD ?? "";
  if (email === "" || password === "") return { error: "EVAL_LOADER_EMAIL and EVAL_LOADER_PASSWORD must be set" };
  return { organisationId: rest[1], apply: rest.length !== argv.length, root: `https://${staging.ref}.supabase.co`, key, email, password };
}

async function signIn({ root, key, email, password }, fetchImpl) {
  let response;
  let body;
  try {
    response = await fetchImpl(`${root}/auth/v1/token?grant_type=password`, {
      method: "POST",
      headers: { "content-type": "application/json", apikey: key },
      body: JSON.stringify({ email, password }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    body = await response.json();
  } catch {
    throw new Refusal("the sign-in service could not be reached");
  }
  // Its own message can repeat the address, so only the status is shown.
  if (!response.ok || typeof body?.access_token !== "string") throw new Refusal(`the sign-in was refused (${response.status})`);
  return { token: body.access_token, userId: body.user?.id };
}

/** Ends this one session. A failure changes nothing that was done, and the token expires by itself. */
async function signOut({ root, key }, token, { fetchImpl, log }) {
  try {
    const response = await fetchImpl(`${root}/auth/v1/logout?scope=local`, {
      method: "POST",
      headers: { apikey: key, authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (response.ok) return;
  } catch {
    // Reported below.
  }
  log("warning: the sign-out was not confirmed. The session ends when its token expires.");
}

/** Signs in, runs `work(session)`, and always signs out. Returns the exit code. */
export async function withSession(request, { fetchImpl, log }, work) {
  const { root, key, organisationId } = request;
  let token;
  try {
    const signedIn = await signIn(request, fetchImpl);
    token = signedIn.token;
    await work({
      ...signedIn,
      root,
      fetchImpl,
      // The argument only selects a workspace; the database checks the membership (#163).
      context: { organisationId, userId: signedIn.userId },
      rpc: { postgrestBaseUrl: `${root}/rest/v1`, publishableKey: key, fetchImpl },
    });
    return 0;
  } catch (error) {
    // Anything else could carry a request, and with it the token.
    log(`error: ${error instanceof Refusal ? error.message : "it failed unexpectedly. It is safe to run this again"}.`);
    return 1;
  } finally {
    if (token) await signOut(request, token, { fetchImpl, log });
  }
}
