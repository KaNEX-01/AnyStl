# Installs AnyStl dependencies on Windows (Node.js LTS, npm packages including
# Electron, Playwright Chromium, production build) and creates a Start Menu
# shortcut (plus an optional Desktop shortcut with -DesktopShortcut).

param(
    [switch]$SkipBrowser,
    [switch]$SkipBuild,
    [switch]$DesktopShortcut
)

$ErrorActionPreference = "Stop"

$Root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
Set-Location $Root

Write-Host "=== AnyStl Windows Setup ===" -ForegroundColor Cyan
Write-Host "Project folder: $Root"

# 1. Ensure Node.js 20+ (downloads portable LTS into %LOCALAPPDATA%\AnyStl\node if missing).
$ensureNode = Join-Path $Root "scripts\ensure-node.ps1"
$nodeBin = (& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $ensureNode | Select-Object -Last 1).Trim()
if (-not $nodeBin -or -not (Test-Path -LiteralPath (Join-Path $nodeBin "node.exe"))) {
    throw "Failed to locate or install Node.js 20+."
}
$env:Path = "$nodeBin;$env:Path"
$nodeVer = & node -v
Write-Host "Using Node.js $nodeVer ($nodeBin)" -ForegroundColor Green

# 2. Install npm dependencies (includes Electron).
Write-Host "`n-> Installing npm dependencies..."
& npm install
if ($LASTEXITCODE -ne 0) { throw "npm install failed." }

# Ensure Electron runtime binary is downloaded (Electron 45+ downloads on demand).
$electronPathTxt = Join-Path $Root "node_modules\electron\path.txt"
if (-not (Test-Path -LiteralPath $electronPathTxt)) {
    Write-Host "`n-> Downloading Electron runtime..."
    & node (Join-Path $Root "node_modules\electron\install.js")
    if ($LASTEXITCODE -ne 0) { throw "Electron runtime download failed." }
}

# 3. Install Playwright Chromium (unless skipped or API-only mode is set).
if (-not $SkipBrowser -and $env:ANYSTL_NO_BROWSER -ne "1") {
    Write-Host "`n-> Ensuring Playwright Chromium is installed..."
    & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $Root "scripts\install-browsers.ps1")
    if ($LASTEXITCODE -ne 0) { throw "Playwright Chromium install failed." }
}

# 4. Build Next.js production bundle.
if (-not $SkipBuild) {
    Write-Host "`n-> Building AnyStl for production..."
    $env:NEXT_TELEMETRY_DISABLED = "1"
    & npm run build
    if ($LASTEXITCODE -ne 0) { throw "npm run build failed." }
}

# 5. Locate Electron executable (falls back to start.cmd if missing).
$electronExe = Join-Path $Root "node_modules\electron\dist\electron.exe"
$useElectron = Test-Path -LiteralPath $electronExe
$target = if ($useElectron) { $electronExe } else { Join-Path $Root "start.cmd" }
$arguments = if ($useElectron) { "`"$Root`"" } else { "" }

# 6. Create Start Menu shortcut (and optional Desktop shortcut).
$icon = Join-Path $Root "desktop\icons\icon.ico"
$startMenuDir = Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs"
$shell = New-Object -ComObject WScript.Shell

function New-AnyStlShortcut {
    param([string]$ShortcutPath)
    $sc = $shell.CreateShortcut($ShortcutPath)
    $sc.TargetPath = $target
    if ($arguments) {
        $sc.Arguments = $arguments
    }
    $sc.WorkingDirectory = $Root
    $sc.Description = "AnyStl - 3D model meta-search across 22+ libraries"
    if (Test-Path -LiteralPath $icon) {
        $sc.IconLocation = "$icon,0"
    }
    $sc.Save()
}

New-Item -ItemType Directory -Path $startMenuDir -Force | Out-Null
$startMenuShortcut = Join-Path $startMenuDir "AnyStl.lnk"
New-AnyStlShortcut $startMenuShortcut

if ($DesktopShortcut) {
    $desktopDir = [Environment]::GetFolderPath("Desktop")
    $desktopLink = Join-Path $desktopDir "AnyStl.lnk"
    New-AnyStlShortcut $desktopLink
    Write-Host "Desktop shortcut:    $desktopLink"
}

Write-Host "`nSetup complete!" -ForegroundColor Green
Write-Host "  Target:              $target"
Write-Host "  Start Menu shortcut: $startMenuShortcut"
