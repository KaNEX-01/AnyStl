"use strict";

const { app, BrowserWindow, nativeTheme, screen, shell } = require("electron");
const { spawn, execFileSync } = require("node:child_process");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { startScraperBridge } = require("./scraperBridge.cjs");

const isWin = process.platform === "win32";
const isLinux = process.platform === "linux";

// Enable automatic Wayland selection on Linux when a Wayland display is active.
if (isLinux && process.env.WAYLAND_DISPLAY) {
  app.commandLine.appendSwitch("ozone-platform-hint", "auto");
}

const DEFAULT_WINDOW = { width: 1380, height: 880, minWidth: 900, minHeight: 620 };

const ALLOWED_EXTERNAL_SCHEMES = new Set([
  "http:",
  "https:",
  "orcaslicer:",
  "bambustudio:",
  "prusaslicer:",
  "elegooslicer:",
]);

let mainWindow = null;
let allowedPort = null;
let nextChild = null;
let scraperBridge = null;
let shuttingDown = false;
let splashLoaded = false;
let pendingStatus = null;
let pendingError = null;

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tailLines(text, count = 10) {
  return String(text || "")
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter(Boolean)
    .slice(-count)
    .join("\n");
}

function openExternal(target) {
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return;
  }
  if (!ALLOWED_EXTERNAL_SCHEMES.has(parsed.protocol)) {
    return;
  }
  shell.openExternal(parsed.href).catch(() => {});
}

function isLocalAnyStlUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (
    parsed.protocol === "file:" ||
    parsed.protocol === "about:" ||
    parsed.protocol === "data:" ||
    parsed.protocol === "blob:"
  ) {
    return true;
  }
  if (parsed.protocol === "http:" && allowedPort !== null) {
    const isLoopback =
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]";
    const urlPort = parsed.port ? Number(parsed.port) : 80;
    if (isLoopback && urlPort === allowedPort) {
      return true;
    }
  }
  return false;
}

function setSplashStatus(msg, detail = "") {
  pendingStatus = { msg, detail };
  if (mainWindow && !mainWindow.isDestroyed() && splashLoaded) {
    mainWindow.webContents.send("anystl:status", pendingStatus);
  }
}

function setSplashError(msg) {
  pendingError = { msg };
  if (mainWindow && !mainWindow.isDestroyed() && splashLoaded) {
    mainWindow.webContents.send("anystl:error", pendingError);
  }
}

function windowStatePath() {
  return path.join(app.getPath("userData"), "window-state.json");
}

function loadWindowState() {
  const fallback = { width: DEFAULT_WINDOW.width, height: DEFAULT_WINDOW.height, maximized: false };
  try {
    const raw = JSON.parse(fs.readFileSync(windowStatePath(), "utf8"));
    const width = Number.isFinite(raw.width)
      ? Math.max(DEFAULT_WINDOW.minWidth, Math.round(raw.width))
      : fallback.width;
    const height = Number.isFinite(raw.height)
      ? Math.max(DEFAULT_WINDOW.minHeight, Math.round(raw.height))
      : fallback.height;
    const maximized = raw.maximized === true;

    if (Number.isFinite(raw.x) && Number.isFinite(raw.y)) {
      const x = Math.round(raw.x);
      const y = Math.round(raw.y);
      const visible = screen.getAllDisplays().some((d) => {
        const b = d.workArea;
        return x + 100 > b.x && x < b.x + b.width - 100 && y + 60 > b.y && y < b.y + b.height - 60;
      });
      if (visible) {
        return { x, y, width, height, maximized };
      }
    }
    return { width, height, maximized };
  } catch {
    return fallback;
  }
}

function saveWindowState(win) {
  if (!win || win.isDestroyed()) return;
  try {
    const maximized = win.isMaximized();
    const bounds = maximized ? win.getNormalBounds() : win.getBounds();
    const payload = {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
      maximized,
    };
    fs.mkdirSync(path.dirname(windowStatePath()), { recursive: true });
    fs.writeFileSync(windowStatePath(), JSON.stringify(payload, null, 2));
  } catch {
    // non-fatal if userData is read-only
  }
}

function probeHttp(port) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/",
        method: "HEAD",
        timeout: 600,
      },
      (res) => {
        res.resume();
        resolve((res.statusCode || 500) < 500);
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
    req.on("error", () => resolve(false));
    req.end();
  });
}

function tryListen(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", () => resolve(null));
    server.listen({ host: "127.0.0.1", port }, () => {
      const addr = server.address();
      const boundPort = typeof addr === "object" && addr ? addr.port : null;
      server.close(() => resolve(boundPort));
    });
  });
}

async function pickFreePort(preferred) {
  const pref = await tryListen(preferred);
  if (pref !== null) return pref;
  const ephemeral = await tryListen(0);
  if (ephemeral !== null) return ephemeral;
  throw new Error("Could not find a free local port.");
}

function isProjectDir(dir) {
  if (!dir || !isFile(path.join(dir, "package.json"))) return false;
  return (
    isFile(path.join(dir, "src", "app", "page.tsx")) ||
    isFile(path.join(dir, ".next", "BUILD_ID")) ||
    isFile(path.join(dir, "next.config.ts"))
  );
}

function findProjectDir() {
  if (process.env.ANYSTL_DIR) {
    const explicit = path.resolve(process.env.ANYSTL_DIR);
    if (isProjectDir(explicit)) return explicit;
  }

  const startDirs = [path.resolve(__dirname, ".."), app.getAppPath(), process.cwd()];
  for (const start of startDirs) {
    let cur = start;
    for (let i = 0; i < 5; i++) {
      if (isProjectDir(cur)) return cur;
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return null;
}

function findBundledAppDir() {
  const candidates = [];
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, "app"));
    candidates.push(path.join(process.resourcesPath, "resources", "app"));
  }
  if (process.env.ANYSTL_USE_BUNDLED === "1") {
    candidates.push(path.join(__dirname, "resources", "app"));
  }
  for (const dir of candidates) {
    if (isFile(path.join(dir, "server.js"))) {
      return dir;
    }
  }
  return null;
}

function envNoBrowser(dir) {
  if (process.env.ANYSTL_NO_BROWSER === "1") return true;
  for (const name of [".env.local", ".env"]) {
    const file = path.join(dir, name);
    try {
      const content = fs.readFileSync(file, "utf8");
      for (const rawLine of content.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        if (line.startsWith("ANYSTL_NO_BROWSER=")) {
          const val = line.slice("ANYSTL_NO_BROWSER=".length).trim().replace(/^["']|["']$/g, "");
          if (val === "1") return true;
        }
      }
    } catch {
      // ignore missing env files
    }
  }
  return false;
}

function nodeEnv(extra = {}) {
  return {
    ...process.env,
    ELECTRON_RUN_AS_NODE: "1",
    NEXT_TELEMETRY_DISABLED: "1",
    ...extra,
  };
}

function runCommand(program, args, cwd, label, env = process.env) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd,
      env,
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    const stderrChunks = [];
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk));
    child.once("error", (err) => reject(new Error(`Failed to start ${label}: ${err.message}`)));
    child.once("exit", (code) => {
      if (code === 0) {
        resolve();
      } else {
        const tail = tailLines(Buffer.concat(stderrChunks).toString("utf8"), 10);
        reject(new Error(`${label} failed (exit ${code}):\n${tail}`));
      }
    });
  });
}

function latestMtimeMs(targetPath) {
  let stat;
  try {
    stat = fs.statSync(targetPath);
  } catch {
    return 0;
  }
  let newest = stat.mtimeMs;
  if (stat.isDirectory()) {
    let entries;
    try {
      entries = fs.readdirSync(targetPath);
    } catch {
      return newest;
    }
    for (const entry of entries) {
      const m = latestMtimeMs(path.join(targetPath, entry));
      if (m > newest) newest = m;
    }
  }
  return newest;
}

function needsBuild(projectDir) {
  if (process.env.ANYSTL_REBUILD === "1") return true;
  const buildId = path.join(projectDir, ".next", "BUILD_ID");
  let buildMtime;
  try {
    buildMtime = fs.statSync(buildId).mtimeMs;
  } catch {
    return true;
  }
  const watchPaths = [
    path.join(projectDir, "package.json"),
    path.join(projectDir, "next.config.ts"),
    path.join(projectDir, "src"),
  ];
  return watchPaths.some((p) => latestMtimeMs(p) > buildMtime);
}

function killProcessTreeSync(child) {
  if (!child || !child.pid) return;
  try {
    if (isWin) {
      execFileSync("taskkill", ["/T", "/F", "/PID", String(child.pid)], {
        stdio: "ignore",
        windowsHide: true,
      });
    } else {
      process.kill(-child.pid, "SIGTERM");
    }
  } catch {
    try {
      child.kill();
    } catch {
      // process may have already exited
    }
  }
}

async function shutdownProcesses() {
  if (shuttingDown) return;
  shuttingDown = true;

  const child = nextChild;
  nextChild = null;
  if (child && child.exitCode === null && child.pid) {
    if (isWin) {
      killProcessTreeSync(child);
    } else {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
      const deadline = Date.now() + 3000;
      while (child.exitCode === null && Date.now() < deadline) {
        await sleep(80);
      }
      if (child.exitCode === null) {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
      }
    }
  }

  if (scraperBridge) {
    try {
      scraperBridge.close();
    } catch {}
    scraperBridge = null;
  }
}

async function ensureScraperBridge(appDir) {
  if (scraperBridge) return scraperBridge;
  if (envNoBrowser(appDir)) return null;
  if (process.env.ANYSTL_SCRAPER_ENGINE?.trim().toLowerCase() === "playwright") {
    return null;
  }
  try {
    scraperBridge = await startScraperBridge();
    return scraperBridge;
  } catch (err) {
    console.warn("Could not start Electron scraper bridge:", err);
    return null;
  }
}

async function spawnAndWaitServer(port, program, args, cwd, extraEnv) {
  allowedPort = port;
  setSplashStatus("Starting AnyStl server…", `http://127.0.0.1:${port}`);

  const env = {
    ...extraEnv,
    ...(scraperBridge
      ? {
          ANYSTL_ELECTRON_BRIDGE_URL: scraperBridge.url,
          ANYSTL_ELECTRON_BRIDGE_TOKEN: scraperBridge.token,
        }
      : {}),
  };

  const recentLogs = [];
  const child = spawn(program, args, {
    cwd,
    env,
    stdio: ["ignore", "ignore", "pipe"],
    detached: !isWin,
    windowsHide: true,
  });

  let spawnError = null;
  child.once("error", (err) => {
    spawnError = err;
  });

  let stderrBuf = "";
  child.stderr?.on("data", (chunk) => {
    stderrBuf += chunk.toString("utf8");
    const lines = stderrBuf.split(/\r?\n/);
    stderrBuf = lines.pop() || "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (recentLogs.length >= 15) recentLogs.shift();
      recentLogs.push(trimmed);
    }
  });

  nextChild = child;

  const formatLogs = () => {
    if (stderrBuf.trim()) recentLogs.push(stderrBuf.trim());
    return recentLogs.length > 0 ? `\n\nServer log:\n${recentLogs.slice(-15).join("\n")}` : "";
  };

  const deadline = Date.now() + 45_000;
  while (Date.now() < deadline) {
    if (shuttingDown) return;
    if (spawnError) {
      setSplashError(`Failed to start AnyStl server: ${spawnError.message}`);
      return;
    }
    if (await probeHttp(port)) {
      if (mainWindow && !mainWindow.isDestroyed()) {
        await mainWindow.loadURL(`http://127.0.0.1:${port}/`);
      }
      return;
    }
    if (child.exitCode !== null) {
      await sleep(80);
      setSplashError(
        `AnyStl server exited unexpectedly (code: ${child.exitCode}).${formatLogs()}`,
      );
      return;
    }
    await sleep(180);
  }

  setSplashError(
    `Timed out waiting for the local AnyStl server to respond.${formatLogs()}`,
  );
}

async function bootstrapServer() {
  const preferredPort = Number.parseInt(process.env.PORT || "3000", 10) || 3000;

  // Connect right away if an AnyStl server is already running on the preferred port.
  if (await probeHttp(preferredPort)) {
    allowedPort = preferredPort;
    const url = `http://127.0.0.1:${preferredPort}/`;
    setSplashStatus("Connected to running AnyStl server", url);
    if (mainWindow && !mainWindow.isDestroyed()) {
      await mainWindow.loadURL(url);
    }
    return;
  }

  // Packaged release fast path: bundled standalone Next.js server run on Electron's built-in Node,
  // with Electron's hidden BrowserWindow scraper bridge (zero external browser or Xvfb needed).
  const bundledAppDir = app.isPackaged || process.env.ANYSTL_USE_BUNDLED === "1"
    ? findBundledAppDir()
    : null;

  if (bundledAppDir) {
    try {
      await ensureScraperBridge(bundledAppDir);
      const port = await pickFreePort(preferredPort);
      await spawnAndWaitServer(
        port,
        process.execPath,
        [path.join(bundledAppDir, "server.js")],
        bundledAppDir,
        nodeEnv({
          HOSTNAME: "127.0.0.1",
          PORT: String(port),
          NODE_ENV: "production",
          ANYSTL_DESKTOP: "1",
        }),
      );
    } catch (err) {
      setSplashError(err instanceof Error ? err.message : String(err));
    }
    return;
  }

  // Source / local launcher mode.
  const projectDir = findProjectDir();
  if (!projectDir) {
    setSplashError(
      "Could not locate the AnyStl project directory.\nRun AnyStl from the repository or set ANYSTL_DIR.",
    );
    return;
  }

  try {
    const nextBin = path.join(projectDir, "node_modules", "next", "dist", "bin", "next");
    const npmBin = isWin ? "npm.cmd" : "npm";

    if (!isFile(nextBin)) {
      setSplashStatus("Installing dependencies (first run)…", projectDir);
      await runCommand(npmBin, ["install"], projectDir, "npm install");
    }

    await ensureScraperBridge(projectDir);

    const devMode = process.env.ANYSTL_DEV === "1";
    if (!devMode && needsBuild(projectDir)) {
      const hadBuild = isFile(path.join(projectDir, ".next", "BUILD_ID"));
      setSplashStatus(
        hadBuild ? "Rebuilding AnyStl after updates…" : "Building AnyStl for production (first run)…",
        hadBuild ? "Source files changed since the last build." : "This only happens once.",
      );
      await runCommand(npmBin, ["run", "build"], projectDir, "npm run build", {
        ...process.env,
        NEXT_TELEMETRY_DISABLED: "1",
      });
    }

    const port = await pickFreePort(preferredPort);
    const nextArgs = devMode
      ? [nextBin, "dev", "--hostname", "127.0.0.1", "--port", String(port)]
      : [nextBin, "start", "--hostname", "127.0.0.1", "--port", String(port)];

    await spawnAndWaitServer(
      port,
      process.execPath,
      nextArgs,
      projectDir,
      nodeEnv({
        ANYSTL_DESKTOP: "1",
      }),
    );
  } catch (err) {
    setSplashError(err instanceof Error ? err.message : String(err));
  }
}

function createMainWindow() {
  const iconPath = path.join(
    __dirname,
    "icons",
    isWin ? "icon.ico" : "128x128@2x.png",
  );
  const state = loadWindowState();

  mainWindow = new BrowserWindow({
    title: "AnyStl",
    x: state.x,
    y: state.y,
    width: state.width,
    height: state.height,
    minWidth: DEFAULT_WINDOW.minWidth,
    minHeight: DEFAULT_WINDOW.minHeight,
    backgroundColor: "#171412",
    icon: isFile(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  if (state.maximized) {
    mainWindow.maximize();
  }

  let saveTimer = null;
  const scheduleSave = () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveWindowState(mainWindow), 300);
  };
  mainWindow.on("resize", scheduleSave);
  mainWindow.on("move", scheduleSave);
  mainWindow.on("maximize", scheduleSave);
  mainWindow.on("unmaximize", scheduleSave);
  mainWindow.on("close", () => {
    if (saveTimer) clearTimeout(saveTimer);
    saveWindowState(mainWindow);
  });

  mainWindow.webContents.on("did-finish-load", () => {
    splashLoaded = true;
    if (pendingStatus) {
      mainWindow?.webContents.send("anystl:status", pendingStatus);
    }
    if (pendingError) {
      mainWindow?.webContents.send("anystl:error", pendingError);
    }
  });

  mainWindow.webContents.on("before-input-event", (_event, input) => {
    if (input.type === "keyDown" && input.key === "F12") {
      mainWindow?.webContents.toggleDevTools();
    }
  });

  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!isLocalAnyStlUrl(url)) {
      event.preventDefault();
      openExternal(url);
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (isLocalAnyStlUrl(url)) {
      return { action: "allow" };
    }
    openExternal(url);
    return { action: "deny" };
  });

  mainWindow.on("closed", () => {
    mainWindow = null;
    // Hidden scraperBridge BrowserWindows keep window-all-closed from firing,
    // so closing the primary window must initiate app shutdown directly.
    if (!shuttingDown) {
      app.quit();
    }
  });

  mainWindow.loadFile(path.join(__dirname, "ui", "index.html"));
}

const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (shuttingDown) return;
    if (!mainWindow || mainWindow.isDestroyed()) {
      createMainWindow();
      if (allowedPort !== null) {
        void mainWindow.loadURL(`http://127.0.0.1:${allowedPort}/`);
      }
      return;
    }
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(() => {
    // Match Windows/Linux native window chrome (titlebar) to AnyStl's dark UI.
    nativeTheme.themeSource = "dark";
    createMainWindow();
    void bootstrapServer();

    app.on("activate", () => {
      if (!shuttingDown && (!mainWindow || mainWindow.isDestroyed())) {
        createMainWindow();
        if (allowedPort !== null) {
          void mainWindow.loadURL(`http://127.0.0.1:${allowedPort}/`);
        }
      }
    });
  });

  app.on("window-all-closed", () => {
    app.quit();
  });

  let quitHandled = false;
  app.on("before-quit", (event) => {
    if (quitHandled) return;
    event.preventDefault();
    quitHandled = true;
    shutdownProcesses().finally(() => {
      app.exit(0);
    });
  });

  for (const sig of ["SIGINT", "SIGTERM"]) {
    process.on(sig, () => {
      shutdownProcesses().finally(() => process.exit(0));
    });
  }

  process.on("exit", () => {
    killProcessTreeSync(nextChild);
    try {
      scraperBridge?.close();
    } catch {}
  });
}
