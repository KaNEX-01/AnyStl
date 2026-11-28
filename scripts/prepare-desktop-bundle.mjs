// Prepares desktop/resources/app for a zero-build, self-contained Electron
// desktop release (Windows installer/portable & Linux AppImage/deb/tar.gz).
// Electron ships its own Node.js runtime, so no separate Node binary is bundled.
import { chmodSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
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

// Include full Playwright + playwright-core packages and browser installer
// scripts so first launch can download Chromium automatically on machines
// without Chrome/Edge/Chromium.
for (const pkg of ["playwright", "playwright-core"]) {
  const src = path.join(root, "node_modules", pkg);
  if (existsSync(src)) {
    const dest = path.join(appDest, "node_modules", pkg);
    rmSync(dest, { recursive: true, force: true });
    cpSync(src, dest, { recursive: true });
  }
}

const scriptsDest = path.join(appDest, "scripts");
mkdirSync(scriptsDest, { recursive: true });
for (const scriptName of ["install-browsers.sh", "install-browsers.ps1"]) {
  const src = path.join(root, "scripts", scriptName);
  if (existsSync(src)) {
    const dest = path.join(scriptsDest, scriptName);
    cpSync(src, dest);
    if (process.platform !== "win32" && scriptName.endsWith(".sh")) {
      chmodSync(dest, 0o755);
    }
  }
}

// Never duplicate Electron binaries or build tools inside the bundled server.
for (const excluded of ["electron", "electron-builder"]) {
  rmSync(path.join(appDest, "node_modules", excluded), { recursive: true, force: true });
}

console.log("Desktop bundle ready in desktop/resources/app (uses Electron's built-in Node runtime).");
