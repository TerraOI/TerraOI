/**
 * `JSON.parse` keeps the last value of a repeated key, so a reply can contradict itself and still
 * satisfy a schema (issue #634). A reviver cannot see the duplicate, so the text is scanned.
 */

const JSON_WHITESPACE = new Set([" ", "\t", "\n", "\r"]);

/**
 * True when any object in `json` names a key twice, compared after unescaping. `json` must already
 * have passed `JSON.parse`: in valid JSON a string is a key exactly when a colon follows it. One
 * pass with an explicit stack, so nesting depth costs no call stack.
 */
export function hasRepeatedKey(json: string): boolean {
  const open: Set<string>[] = [];
  for (let i = 0; i < json.length; i += 1) {
    const char = json[i];
    if (char === "{") open.push(new Set());
    else if (char === "}") open.pop();
    else if (char === '"') {
      const start = i;
      for (i += 1; json[i] !== '"'; i += 1) if (json[i] === "\\") i += 1;
      let next = i + 1;
      while (JSON_WHITESPACE.has(json[next] ?? "")) next += 1;
      if (json[next] !== ":") continue;
      const key = JSON.parse(json.slice(start, i + 1)) as string;
      const keys = open[open.length - 1]!;
      if (keys.has(key)) return true;
      keys.add(key);
    }
  }
  return false;
}
