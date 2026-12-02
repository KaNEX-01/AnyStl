# Dependency & Supply-Chain Policy

AnyStl minimizes its npm supply-chain attack surface by avoiding small and medium third-party utility packages and enforcing strict lockfile controls.

## Core Principles

1. **Write small utilities locally instead of installing npm packages.**
   - Do not add helper packages for HTTP requests, HTML/XML parsing, icons, state management, schema validation, class merging, linting plugins, or date/string formatting.
   - Implement focused helpers directly under `src/lib/`, `src/components/`, or `scripts/`.
2. **Keep direct dependencies limited to essential engines.**
   - **Production (`dependencies`):** `next`, `react`, `react-dom`, `playwright` (4 packages).
   - **Development (`devDependencies`):** `typescript`, `@types/*`, `tailwindcss`, `@tailwindcss/postcss`, `electron`, `electron-builder` (8 packages).
3. **Exact version pinning only.**
   - Every direct dependency in `package.json` must use an exact SemVer version (no `^`, `~`, `*`, git URLs, or `latest`).
   - All launchers, installers, and CI workflows use `npm ci` against the committed `package-lock.json`.
4. **Block install scripts and fresh-release installs by default.**
   - `.npmrc` sets `ignore-scripts=true`, `save-exact=true`, `min-release-age=7`, and `audit=true`.
   - Electron's binary is downloaded explicitly via `node node_modules/electron/install.js` in the desktop installers rather than via an automatic npm `postinstall` hook.

## Automated Enforcement

Run `npm run check:deps` (also executed in CI before `npm ci`) to verify:

- `.npmrc` enforces `ignore-scripts=true` and `save-exact=true`
- `package.json` contains only allowlisted direct dependencies with exact pinned versions
- `package-lock.json` matches `package.json`, resolves exclusively from `https://registry.npmjs.org/` with `sha512-` integrity hashes, and introduces no unapproved `hasInstallScript` packages

## Updating or Adding Dependencies

When updating an existing core package or proposing a new one:

1. Wait at least 7 days after release (enforced by `min-release-age=7`) unless patching an active security vulnerability.
2. Review the changelog and diff of `package-lock.json` for unexpected new transitive dependencies or `hasInstallScript` entries.
3. Update the allowlists in `scripts/check-deps.mjs` only after explicit review.
4. Run the full verification suite:
   ```bash
   npm run check:deps
   npx tsc --noEmit
   npm run lint
   bash scripts/test-apis.sh
   npm run build
   ```
