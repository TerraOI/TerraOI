// #873: the one place the owner-run scripts get their TLS options, so they cannot drift.
//
// Supabase signs its database certificates with its own CA ("Supabase Root 2021 CA"), which no operating
// system trusts, so checking the server needs that CA. The owner downloads it from the project's
// dashboard (Database Settings, SSL Configuration) and names the file in SUPABASE_DB_CA_FILE. It is
// not a secret. Without it a script refuses to connect; there is no unverified fallback.
//
// The driver uses an explicit `ssl` option ahead of the connection string and the environment, and an
// explicit `rejectUnauthorized` wins over NODE_TLS_REJECT_UNAUTHORIZED. The driver passes the host it
// dials, so Node also checks that the certificate is for that host. Both checks finish before the
// startup message, which is the first thing that names the login. owner-db.test.mjs proves each of these.
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";

export const CA_FILE_VAR = "SUPABASE_DB_CA_FILE";

/** Its message is safe to print: it names the variable, never the path or the file's content. */
export class DatabaseCaError extends Error {}

/** The `ssl` option for the `postgres` driver. Throws DatabaseCaError before anything is dialled. */
export function verifiedTls(env) {
  const file = (env?.[CA_FILE_VAR] ?? "").trim();
  if (file === "") {
    throw new DatabaseCaError(
      `${CA_FILE_VAR} is not set. It must name the CA certificate file downloaded from the Supabase dashboard ` +
        "(Database Settings, SSL Configuration). Nothing was sent",
    );
  }
  let ca;
  try {
    ca = readFileSync(file, "utf8");
  } catch {
    throw new DatabaseCaError(`the file ${CA_FILE_VAR} names could not be read. Nothing was sent`);
  }
  const blocks = ca.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  let allAuthorities = false;
  try {
    allAuthorities = blocks.length > 0 && blocks.every((pem) => new X509Certificate(pem).ca);
  } catch {
    // Not a certificate: refused below.
  }
  if (!allAuthorities) {
    throw new DatabaseCaError(`the file ${CA_FILE_VAR} names is not a PEM file of CA certificates. Nothing was sent`);
  }
  return { ca, rejectUnauthorized: true };
}
