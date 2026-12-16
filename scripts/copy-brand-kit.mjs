#!/usr/bin/env node
// T-103 / #118 / FAQ-0008: the platform half of brand asset delivery. Runs as `prebuild` and
// `predev`: copies the kit's platform artwork (`01-identity/{svg,png,favicon}/`) into
// `public/brand/v<kit version>/`, taking the version from `02-system/brand-config.json`.
//
// The copy is generated and git-ignored (`.gitignore`, and `check:structure` refuses a committed
// one), so the kit stays the single source and nothing under `src/` reads `brand/` at runtime
// (brand/README.md rule 1, FAQ-0001). `public/_headers` serves it with
// `Cache-Control: public, max-age=31536000, immutable`, which is honest only because the version
// is in the path: a new kit version is a new URL.
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

/** The only kit folders that are served. Templates, documents, guides and examples never are. */
export const BRAND_KIT_SUBDIRS = Object.freeze(["svg", "png", "favicon"]);

/** The version becomes a path segment, so only plain semver is accepted. */
const KIT_VERSION = /^\d+\.\d+\.\d+$/;

function readKitVersion(kitRoot) {
  const file = path.join(kitRoot, "02-system", "brand-config.json");
  let config;
  try {
    config = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    throw new Error(`copy-brand-kit: cannot read ${file} (brand-config.json): ${error.message}`);
  }
  const version = config?.version;
  if (typeof version !== "string" || !KIT_VERSION.test(version)) {
    throw new Error(`copy-brand-kit: brand-config.json version must be plain semver (x.y.z), got ${JSON.stringify(version)}`);
  }
  return version;
}

/**
 * Deletes and recreates `<publicRoot>/brand/`, then copies each regular file directly inside
 * `<kitRoot>/01-identity/<subdir>/` to `<publicRoot>/brand/v<version>/<subdir>/`, same names.
 * Everything is validated before anything is deleted, so a refused kit leaves the old copy alone.
 */
export function copyBrandKit({ kitRoot, publicRoot }) {
  const version = readKitVersion(kitRoot);
  const plan = BRAND_KIT_SUBDIRS.map((subdir) => {
    const from = path.join(kitRoot, "01-identity", subdir);
    if (!existsSync(from)) throw new Error(`copy-brand-kit: kit folder 01-identity/${subdir} is missing`);
    const files = readdirSync(from, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name).sort();
    return { subdir, from, files };
  });

  const brandRoot = path.join(publicRoot, "brand");
  const target = path.join(brandRoot, `v${version}`);
  rmSync(brandRoot, { recursive: true, force: true });
  const copied = [];
  for (const { subdir, from, files } of plan) {
    mkdirSync(path.join(target, subdir), { recursive: true });
    for (const name of files) {
      copyFileSync(path.join(from, name), path.join(target, subdir, name));
      copied.push(`${subdir}/${name}`);
    }
  }
  return { version, target, files: copied };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { version, files } = copyBrandKit({
    kitRoot: path.join(repo, "brand", "terraoi-brand-kit"),
    publicRoot: path.join(repo, "public"),
  });
  console.log(`copy-brand-kit: ${files.length} files -> public/brand/v${version}/`);
}
