// Loads one TypeScript module of the app under plain Node, for a script that must use the app's own rules
// instead of a copy. Node strips the types itself. The hook adds only what the bundlers resolve and Node does
// not: the `@/` alias, and relative imports without an extension inside `src/`.
import { createRequire, registerHooks } from "node:module";

const SRC_URL = new URL("../src/", import.meta.url).href;

/** `file` is a path under `src/`, such as "platform/branding/tenant-brand.ts". */
export function requireAppModule(file) {
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("@/")) return nextResolve(`${SRC_URL}${specifier.slice(2)}.ts`, context);
      if (/^\.\.?\//.test(specifier) && context.parentURL?.startsWith(SRC_URL) && !specifier.endsWith(".ts")) {
        return nextResolve(`${specifier}.ts`, context);
      }
      return nextResolve(specifier, context);
    },
  });
  try {
    return createRequire(import.meta.url)(`../src/${file}`);
  } finally {
    hooks.deregister();
  }
}
