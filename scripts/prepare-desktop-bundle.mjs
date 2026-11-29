// Prepares desktop/resources/app for a zero-build, self-contained Electron
// desktop release (Windows installer/portable & Linux AppImage/deb/tar.gz).
// Electron ships both Node.js and Chromium (via the hidden BrowserWindow
// scraper bridge), so neither a Node binary nor Playwright is bundled.
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const standaloneDir = path.join(root, ".next", "standalone");
const staticDir = path.join(root, ".next", "static");
const publicDir = path.join(root, "public");

if (!existsSync(path.join(standaloneDir, "server.js"))) {
  console.error("Missing .next/standalone/server.js. Run `npm run build` first.");
  process.exit(1);
}

const resourcesRoot = path.join(root, "desktop", "resources");
const appDest = path.join(resourcesRoot, "app");

rmSync(appDest, { recursive: true, force: true });
mkdirSync(appDest, { recursive: true });

console.log("-> Copying Next.js standalone server into desktop/resources/app...");
cpSync(standaloneDir, appDest, { recursive: true });

if (existsSync(staticDir)) {
  const targetStatic = path.join(appDest, ".next", "static");
  mkdirSync(path.dirname(targetStatic), { recursive: true });
  cpSync(staticDir, targetStatic, { recursive: true });
}

if (existsSync(publicDir)) {
  cpSync(publicDir, path.join(appDest, "public"), { recursive: true });
}

// Packaged Electron releases run scraping through Electron's built-in hidden
// BrowserWindow bridge, so never bundle Electron, electron-builder, or
// Playwright inside resources/app/node_modules (nor Turbopack's hashed
// symlinks under .next/node_modules, which would break 7-Zip on Windows).
for (const excluded of ["electron", "electron-builder", "playwright", "playwright-core"]) {
  rmSync(path.join(appDest, "node_modules", excluded), { recursive: true, force: true });
}

const nextNodeModules = path.join(appDest, ".next", "node_modules");
if (existsSync(nextNodeModules)) {
  for (const entry of readdirSync(nextNodeModules)) {
    if (/^(?:electron|playwright)(?:[-@].*)?$/i.test(entry)) {
      rmSync(path.join(nextNodeModules, entry), { recursive: true, force: true });
    }
  }
}

// Prune any dangling symlinks so archive tools (7za on Windows) never fail.
function pruneBrokenSymlinks(dir) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    let lst;
    try {
      lst = lstatSync(full);
    } catch {
      continue;
    }
    if (lst.isSymbolicLink()) {
      if (!existsSync(full)) {
        rmSync(full, { force: true });
      }
    } else if (lst.isDirectory()) {
      pruneBrokenSymlinks(full);
    }
  }
}
pruneBrokenSymlinks(appDest);

console.log("Desktop bundle ready in desktop/resources/app (pure Electron runtime + scraper bridge).");
