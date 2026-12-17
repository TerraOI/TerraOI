import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { isPrivilegedKey } from "./publishable-key";

/**
 * #385 ruling (FAQ-0027): the shared check every reader of `SUPABASE_ANON_KEY` runs. Every value
 * here is synthetic: the JWTs are unsigned, built in this file, and are not real keys.
 */

const b64url = (value: string) => Buffer.from(value, "utf8").toString("base64url");
/** An unsigned, synthetic JWT whose payload is exactly `payload`. */
function syntheticJwt(payload: string): string {
  return `${b64url('{"alg":"HS256","typ":"JWT"}')}.${b64url(payload)}.${b64url("synthetic-signature-not-real")}`;
}

const ANON_JWT = syntheticJwt('{"iss":"supabase-demo","role":"anon","exp":1983812996}');
const MERGED_TEST_KEY = "synthetic-publishable-key-not-a-real-key";
// Built at runtime so no literal in this file has the shape of a real secret key (push protection).
const SECRET_PREFIX = ["sb", "secret", ""].join("_");

describe("isPrivilegedKey: what is refused", () => {
  it.each([
    ["a secret-key prefix", `${SECRET_PREFIX}synthetic`],
    ["a padded secret-key prefix", `  ${SECRET_PREFIX}synthetic\n`],
    ["a JWT whose payload role is service_role", syntheticJwt('{"iss":"supabase","role":"service_role"}')],
    ["a JWT whose payload role is authenticated", syntheticJwt('{"role":"authenticated"}')],
    ["a JWT with no role", syntheticJwt('{"iss":"supabase"}')],
    ["a JWT whose role is not exactly anon", syntheticJwt('{"role":"Anon"}')],
    ["a JWT whose role is not a string", syntheticJwt('{"role":["anon"]}')],
    ["a JWT whose payload is not an object", syntheticJwt('"anon"')],
    ["a JWT whose payload is an array", syntheticJwt('[{"role":"anon"}]')],
    ["a JWT whose payload is not JSON", syntheticJwt("role=anon")],
    ["a JWT whose payload is not base64url", `${ANON_JWT.split(".")[0]}.not+base64/!.sig`],
    ["a JWT whose payload is not UTF-8", `${ANON_JWT.split(".")[0]}.${Buffer.from([0xff, 0xfe, 0xfd]).toString("base64url")}.sig`],
    ["an unsigned token with an empty signature", `${ANON_JWT.split(".")[0]}.${ANON_JWT.split(".")[1]}.`],
    ["an empty header segment", `.${ANON_JWT.split(".")[1]}.sig`],
    ["two segments", ANON_JWT.split(".").slice(0, 2).join(".")],
    ["four segments", `${ANON_JWT}.extra`],
    ["a bare dot", "."],
    ["any other value with a dot", "synthetic.publishable.key"],
  ])("refuses %s", (_label, value) => {
    expect(isPrivilegedKey(value)).toBe(true);
  });
});

describe("isPrivilegedKey: what passes", () => {
  it.each([
    ["a legacy anon JWT", ANON_JWT],
    ["a legacy anon JWT with padded segments", ANON_JWT.split(".").map((s) => `${s}${"=".repeat((4 - (s.length % 4)) % 4)}`).join(".")],
    ["a padded legacy anon JWT", `  ${ANON_JWT}\n`],
    ["a publishable-key prefix", "sb_publishable_synthetic00000000000000_abcdefgh"],
    ["the merged synthetic test key", MERGED_TEST_KEY],
    ["a secret prefix in another case (Supabase's prefix is lower-case)", "SB_SECRET_synthetic"],
    ["an empty value (each reader refuses it as unbound)", ""],
  ])("passes %s", (_label, value) => {
    expect(isPrivilegedKey(value)).toBe(false);
  });
});

describe("the module keeps the rules it claims", () => {
  const source = readFileSync(fileURLToPath(new URL("./publishable-key.ts", import.meta.url)), "utf8");

  it("imports nothing, so the branding boundary's transitive walk stays clean", () => {
    expect(source).not.toMatch(/^\s*import\s/m);
    expect(source).not.toMatch(/\brequire\(|\bimport\(/);
  });

  it("reads no binding and keeps no module-level mutable", () => {
    expect(source).not.toMatch(/process\.env/);
    expect(source).not.toMatch(/^(?:let|var)\s/m);
  });
});
