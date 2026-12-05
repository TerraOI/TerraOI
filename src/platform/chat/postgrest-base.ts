/**
 * The PostgREST base for a Supabase project: `SUPABASE_URL` is the project root, and PostgREST is
 * at `/rest/v1` (R-5; #325). Kept in a module with no imports so that surfaces that must not reach
 * identity or session code (the brand reader, plan §4.4) can share it without pulling in the chat
 * wiring graph.
 */
export function chatPostgrestBase(env: { readonly SUPABASE_URL?: string | undefined }): string | undefined {
  const root = typeof env.SUPABASE_URL === "string" ? env.SUPABASE_URL.trim().replace(/\/+$/, "") : "";
  if (root.length === 0) return undefined;
  return root.endsWith("/rest/v1") ? root : `${root}/rest/v1`;
}
