#!/usr/bin/env node
/**
 * Zero-dependency supply-chain guard for AnyStl.
 *
 * Verifies:
 *  1. .npmrc enables ignore-scripts=true and save-exact=true
 *  2. package.json uses exact pinned versions and only allowlisted direct packages
 *  3. package-lock.json matches package.json, uses official registry.npmjs.org URLs
 *     with sha512 integrity hashes, and introduces no unexpected install scripts
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ALLOWED_PROD_DEPS = new Set([
  "next",
  "playwright",
  "react",
  "react-dom",
]);

const ALLOWED_DEV_DEPS = new Set([
  "@tailwindcss/postcss",
  "@types/node",
  "@types/react",
  "@types/react-dom",
  "electron",
  "electron-builder",
  "tailwindcss",
  "typescript",
]);

// Known transitive packages that declare install scripts (blocked by .npmrc ignore-scripts=true).
// If any new package with an install script appears in the lockfile, fail loudly for review.
const ALLOWED_INSTALL_SCRIPTS = new Set([
  "electron-winstaller",
  "fsevents",
]);

const EXACT_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const ALLOWED_REGISTRY_PREFIX = "https://registry.npmjs.org/";

const errors = [];

function readText(relPath) {
  const fullPath = path.join(ROOT, relPath);
  if (!fs.existsSync(fullPath)) {
    errors.push(`Missing required file: ${relPath}`);
    return null;
  }
  return fs.readFileSync(fullPath, "utf8");
}

function readJson(relPath) {
  const raw = readText(relPath);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch (err) {
    errors.push(`Invalid JSON in ${relPath}: ${err.message}`);
    return null;
  }
}

// 1. Check .npmrc
const npmrc = readText(".npmrc");
if (npmrc !== null) {
  const lines = npmrc
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#") && !line.startsWith(";"));
  if (!lines.includes("ignore-scripts=true")) {
    errors.push(".npmrc must set ignore-scripts=true");
  }
  if (!lines.includes("save-exact=true")) {
    errors.push(".npmrc must set save-exact=true");
  }
}

// 2. Check package.json
const pkg = readJson("package.json");
if (pkg) {
  const checkSection = (sectionName, allowlist) => {
    const entries = Object.entries(pkg[sectionName] || {});
    for (const [name, version] of entries) {
      if (!EXACT_SEMVER_RE.test(version)) {
        errors.push(
          `package.json ${sectionName}.${name} must be an exact pinned version (got "${version}")`,
        );
      }
      if (!allowlist.has(name)) {
        errors.push(
          `Unexpected direct dependency in ${sectionName}: "${name}". ` +
            `AnyStl avoids small third-party utility packages; implement locally or explicitly review and update scripts/check-deps.mjs.`,
        );
      }
    }
  };

  checkSection("dependencies", ALLOWED_PROD_DEPS);
  checkSection("devDependencies", ALLOWED_DEV_DEPS);

  if (pkg.optionalDependencies && Object.keys(pkg.optionalDependencies).length > 0) {
    errors.push("package.json should not declare optionalDependencies without review");
  }
}

// 3. Check package-lock.json
const lock = readJson("package-lock.json");
let prodTotal = 0;
let devTotal = 0;
const foundInstallScripts = [];

if (lock && pkg) {
  if ((lock.lockfileVersion || 0) < 3) {
    errors.push(`package-lock.json lockfileVersion must be >= 3 (got ${lock.lockfileVersion})`);
  }

  const packages = lock.packages || {};
  const rootEntry = packages[""];
  if (!rootEntry) {
    errors.push('package-lock.json is missing root packages[""] entry');
  } else {
    for (const section of ["dependencies", "devDependencies"]) {
      const pkgMap = pkg[section] || {};
      const lockMap = rootEntry[section] || {};
      const allKeys = new Set([...Object.keys(pkgMap), ...Object.keys(lockMap)]);
      for (const name of allKeys) {
        if (pkgMap[name] !== lockMap[name]) {
          errors.push(
            `Lockfile root mismatch for ${section}.${name}: package.json="${pkgMap[name]}" vs package-lock.json="${lockMap[name]}"`,
          );
        }
      }
    }
  }

  for (const [pkgPath, meta] of Object.entries(packages)) {
    if (!pkgPath) continue;
    if (meta.link) {
      errors.push(`Unexpected linked package in lockfile: ${pkgPath}`);
      continue;
    }

    if (meta.dev) devTotal++;
    else prodTotal++;

    if (typeof meta.resolved !== "string" || !meta.resolved.startsWith(ALLOWED_REGISTRY_PREFIX)) {
      errors.push(
        `Package ${pkgPath} must resolve from ${ALLOWED_REGISTRY_PREFIX} (got "${meta.resolved}")`,
      );
    }

    if (typeof meta.integrity !== "string" || !meta.integrity.startsWith("sha512-")) {
      errors.push(`Package ${pkgPath} is missing a sha512 integrity hash`);
    }

    if (meta.hasInstallScript) {
      const baseName = pkgPath.split("node_modules/").pop();
      foundInstallScripts.push(baseName);
      if (!ALLOWED_INSTALL_SCRIPTS.has(baseName)) {
        errors.push(
          `Unexpected package with install script in lockfile: ${pkgPath} (${meta.version})`,
        );
      }
    }
  }
}

if (errors.length > 0) {
  console.error("Dependency security check FAILED:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

const directProd = Object.keys(pkg.dependencies || {}).length;
const directDev = Object.keys(pkg.devDependencies || {}).length;
console.log(
  `Dependency security check PASSED: ` +
    `${directProd} direct prod (${prodTotal} locked), ` +
    `${directDev} direct dev (${devTotal} locked), ` +
    `${foundInstallScripts.length} install-script pkg(s) [${foundInstallScripts.join(", ") || "none"}].`,
);
