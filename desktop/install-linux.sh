#!/usr/bin/env bash
# Installs the Electron-based Linux AnyStl desktop launcher and .desktop entry.
set -euo pipefail

cd "$(dirname "$0")/.."
ROOT="$PWD"

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "Node.js 20+ and npm are required. Install from https://nodejs.org" >&2
  exit 1
fi

if [ ! -x "$ROOT/node_modules/.bin/electron" ]; then
  echo "→ Installing npm dependencies (including Electron)..."
  npm install
fi

if [ ! -f "$ROOT/node_modules/electron/path.txt" ]; then
  echo "→ Downloading Electron binary..."
  node "$ROOT/node_modules/electron/install.js"
fi

if [ ! -f "$ROOT/.next/BUILD_ID" ]; then
  echo "→ Building AnyStl production bundle..."
  NEXT_TELEMETRY_DISABLED=1 npm run build
fi

BIN_DIR="${XDG_BIN_HOME:-$HOME/.local/bin}"
APP_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
ICON_DIR="${XDG_DATA_HOME:-$HOME/.local/share}/icons/hicolor/256x256/apps"

mkdir -p "$BIN_DIR" "$APP_DIR" "$ICON_DIR"

cat > "$BIN_DIR/anystl" << EOF
#!/usr/bin/env bash
set -euo pipefail
ROOT="\${ANYSTL_DIR:-$ROOT}"
exec "\$ROOT/node_modules/.bin/electron" "\$ROOT" "\$@"
EOF
chmod +x "$BIN_DIR/anystl"

cp "$ROOT/desktop/icons/128x128@2x.png" "$ICON_DIR/anystl.png"

cat > "$APP_DIR/anystl.desktop" << EOF
[Desktop Entry]
Type=Application
Name=AnyStl
Comment=3D model meta-search across 22+ libraries
Exec=env ANYSTL_DIR=$ROOT $BIN_DIR/anystl
Icon=anystl
Terminal=false
Categories=Graphics;3DGraphics;Utility;
StartupWMClass=anystl
EOF

echo "Installed:"
echo "  Launcher: $BIN_DIR/anystl"
echo "  Desktop:  $APP_DIR/anystl.desktop"
echo "You can now launch AnyStl from your app menu or run: $BIN_DIR/anystl"
