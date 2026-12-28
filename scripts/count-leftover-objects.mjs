#!/usr/bin/env node
// T-112 (#643): counts the files in Storage that a second upload of the same document left behind.
//
// Since 20261225140000_dead_copy_upload.sql the app deletes such a file right after the upload. This counts
// the ones from before that, and any whose deletion failed. It only reads: one SELECT, and it prints numbers,
// never a file name or key. Deleting them needs a separate approval.
import { pathToFileURL } from "node:url";

import { DatabaseCaError } from "./owner-db.mjs";
import { closeQuietly, connectWithPostgres } from "./provision-tenant.mjs";

const USAGE = [
  "usage: node scripts/count-leftover-objects.mjs --count",
  "",
  "reads OWNER_DB_URL (the database owner's connection string); never prints it.",
  "reads SUPABASE_DB_CA_FILE, the CA certificate file from the Supabase dashboard (#873).",
].join("\n");

/**
 * A leftover is a file whose upload completed and that no document version names, the same rule as
 * `user_may_delete_duplicate_object`. `sees_all` is false for a login that Storage's row rules apply to:
 * it would see no files, and the count would be a false 0.
 */
export const COUNT_SQL = `
select (select r.rolsuper or r.rolbypassrls from pg_catalog.pg_roles r where r.rolname = current_user) as sees_all,
       count(*) as files,
       count(*) filter (where f.named) as named,
       count(*) filter (where not f.named and f.completed) as leftover,
       coalesce(sum(f.bytes) filter (where not f.named and f.completed), 0) as leftover_bytes,
       count(*) filter (where not f.named and not f.completed) as other
  from (select (o.metadata ->> 'size')::bigint as bytes,
               exists (select 1 from public.source_versions v where v.object_ref = o.name) as named,
               exists (select 1 from public.knowledge_upload_sessions s
                        where s.object_ref = o.name and s.state = 'completed') as completed
          from storage.objects o
         where o.bucket_id = 'knowledge') f`;

const COUNTS = ["files", "named", "leftover", "leftover_bytes", "other"];

export async function run({ argv, env, connect = connectWithPostgres, log = console.log }) {
  if (argv.length !== 1 || argv[0] !== "--count") {
    log(USAGE);
    return argv.length === 0 || argv.includes("--help") ? 0 : 2;
  }
  const dsn = (env.OWNER_DB_URL ?? "").trim();
  if (dsn === "") {
    log("error: OWNER_DB_URL is not set. Nothing was read.");
    return 2;
  }
  let client;
  try {
    client = connect(dsn, env);
  } catch (error) {
    // The driver's own message can repeat the connection string.
    log(`error: ${error instanceof DatabaseCaError ? error.message : "OWNER_DB_URL is not a usable connection string"}.`);
    return 2;
  }
  try {
    const [row] = await client.query(COUNT_SQL);
    if (row?.sees_all !== true) {
      log("error: this login cannot see every file in Storage, so its count would be wrong. Use the database owner's login.");
      return 1;
    }
    // The driver returns a bigint as text.
    const n = Object.fromEntries(COUNTS.map((name) => [name, Number(row[name] ?? NaN)]));
    if (!Object.values(n).every(Number.isSafeInteger)) {
      log("error: the database did not answer with the expected counts.");
      return 1;
    }
    log(`leftover second copies: ${n.leftover} (${(n.leftover_bytes / 1e6).toFixed(1)} MB)`);
    log(`files that a document uses: ${n.named}`);
    log(`other files that no document uses (upload unfinished, refused or expired): ${n.other}`);
    log(`all files: ${n.files}`);
    log("Nothing was changed.");
    return 0;
  } catch {
    log("error: the count failed, and nothing was changed. The database's own message is not shown, because it can hold connection details.");
    return 1;
  } finally {
    await closeQuietly(client, log);
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.exitCode = await run({ argv: process.argv.slice(2), env: process.env });
}
