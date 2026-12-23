import { describe, expect, it } from "vitest";

import { hasRepeatedKey } from "./json-keys";

describe("hasRepeatedKey (issue #634)", () => {
  it.each([
    ["at the top level", '{"a":1,"a":2}'],
    ["in an array element", '[{"a":1},{"b":1,"b":2}]'],
    ["written with an escape", '{"a":1,"\\u0061":2}'],
    ["written with two different escapes", '{"\\/":1,"\\u002f":2}'],
    ["after a nested object has closed", '{"a":1,"b":{"c":1},"a":2}'],
    ["with whitespace before the colon", '{"a" : 1,\n\t"a"\r\n: 2}'],
    ["after a string ending in a backslash", '{"x":"\\\\","a":1,"a":2}'],
    ["named __proto__", '{"__proto__":1,"__proto__":2}'],
    ["empty", '{"":1,"":2}'],
  ])("finds a key repeated %s", (_where, text) => {
    expect(() => JSON.parse(text)).not.toThrow();
    expect(hasRepeatedKey(text)).toBe(true);
  });

  it.each([
    ["sibling objects", '{"x":{"a":1},"y":{"a":1},"z":[{"a":1},{"a":2}]}'],
    ["a parent and its child", '{"a":{"a":{"a":1}}}'],
    ["a key that is also a value", '{"a":"a","b":["a","a"]}'],
    ["object text inside a string", '{"a":"{\\"b\\":1,\\"b\\":2}","c":"\\":","d":"}"}'],
    ["keys differing only by case or escape text", '{"a":1,"A":2,"\\\\u0061":3}'],
    ["no object at all", '"a"'],
  ])("accepts %s", (_what, text) => {
    expect(() => JSON.parse(text)).not.toThrow();
    expect(hasRepeatedKey(text)).toBe(false);
  });

  it("handles deeply nested text without recursing", () => {
    const depth = 200_000;
    const nest = (leaf: string) =>
      `${'{"a":['.repeat(depth)}${leaf}${"]}".repeat(depth)}`;
    expect(hasRepeatedKey(nest('{"b":1}'))).toBe(false);
    expect(hasRepeatedKey(nest('{"b":1,"b":2}'))).toBe(true);
  });
});
