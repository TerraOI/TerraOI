// #643: the count only reads, says so when it cannot see everything, and prints no connection detail.
import { describe, expect, it, vi } from "vitest";

import { COUNT_SQL, run } from "./count-leftover-objects.mjs";

const DSN = ["postgresql", "//synthetic_owner:synthetic@db.invalid:5432/postgres"].join(":");
const ROW = { sees_all: true, files: "10", named: "6", leftover: "3", leftover_bytes: "4500000", other: "1" };

async function attempt({ argv = ["--count"], env = { OWNER_DB_URL: DSN }, query = async () => [ROW], connect } = {}) {
  const lines = [];
  const client = { query: vi.fn(query), end: vi.fn(async () => {}) };
  const dial = vi.fn(connect ?? (() => client));
  const code = await run({ argv, env, connect: dial, log: (line) => lines.push(line) });
  return { code, text: lines.join("\n"), client, dial };
}

describe("count-leftover-objects (#643)", () => {
  it("prints the counts after one query, which only selects", async () => {
    const { code, text, client } = await attempt();
    expect(code).toBe(0);
    expect(text).toContain("leftover second copies: 3 (4.5 MB)");
    expect(text).toContain("files that a document uses: 6");
    expect(text).toContain("expired): 1");
    expect(text).toContain("all files: 10");
    expect(client.query).toHaveBeenCalledTimes(1);
    expect(COUNT_SQL.trim()).toMatch(/^select /);
    expect(COUNT_SQL).not.toMatch(/\b(insert|update|delete|truncate|alter|drop|create|grant)\b|;/i);
    expect(client.end).toHaveBeenCalledTimes(1);
  });

  it("prints zero when there is none", async () => {
    const { code, text } = await attempt({ query: async () => [{ ...ROW, leftover: "0", leftover_bytes: "0" }] });
    expect(code).toBe(0);
    expect(text).toContain("leftover second copies: 0 (0.0 MB)");
  });

  it.each([[false], [null]])("gives no count for a login that row rules apply to (%s)", async (seesAll) => {
    const { code, text } = await attempt({ query: async () => [{ ...ROW, sees_all: seesAll, leftover: "0" }] });
    expect(code).toBe(1);
    expect(text).toContain("cannot see every file");
    expect(text).not.toContain("leftover second copies");
  });

  it("refuses an answer that is not a set of counts", async () => {
    const { code, text } = await attempt({ query: async () => [{ sees_all: true }] });
    expect(code).toBe(1);
    expect(text).not.toContain("NaN");
  });

  it("dials nothing without a connection string, a known argument or the CA file", async () => {
    const noDsn = await attempt({ env: {} });
    expect([noDsn.code, noDsn.dial.mock.calls.length]).toEqual([2, 0]);
    const typo = await attempt({ argv: ["--delete"] });
    expect([typo.code, typo.dial.mock.calls.length]).toEqual([2, 0]);
    const lines = [];
    expect(await run({ argv: ["--count"], env: { OWNER_DB_URL: DSN }, log: (line) => lines.push(line) })).toBe(2);
    expect(lines.join("\n")).toContain("SUPABASE_DB_CA_FILE is not set");
  });

  it("never repeats what the driver says", async () => {
    const leak = () => { throw new Error(`cannot use ${DSN}`); };
    for (const failure of [{ query: async () => leak() }, { connect: leak }]) {
      const { code, text } = await attempt(failure);
      expect(code).toBeGreaterThan(0);
      expect(text).not.toContain("synthetic");
    }
  });
});
