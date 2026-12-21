#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIST_DIR="$ROOT_DIR/dist"
STAGE_DIR="$DIST_DIR/dmg_stage"
APP_BUNDLE="$STAGE_DIR/Lawn Dart OS.app"
DMG_PATH="$DIST_DIR/Lawn-Dart-OS.dmg"
ICON_SRC="$ROOT_DIR/images/AppIcon.icns"
BACKEND_DIR="$ROOT_DIR/ground_station/backend"
FRONTEND_DIR="$ROOT_DIR/ground_station/frontend"

echo "==> Building production frontend..."
cd "$FRONTEND_DIR"
npm run build

echo "==> Preparing clean DMG staging directory..."
rm -rf "$STAGE_DIR" "$DMG_PATH"
mkdir -p "$APP_BUNDLE/Contents/MacOS"
mkdir -p "$APP_BUNDLE/Contents/Resources/backend"
mkdir -p "$APP_BUNDLE/Contents/Resources/frontend"
mkdir -p "$APP_BUNDLE/Contents/Resources/site-packages"

echo "==> Copying app icon, backend, frontend, and Python packages..."
if [[ -f "$ICON_SRC" ]]; then
  cp "$ICON_SRC" "$APP_BUNDLE/Contents/Resources/AppIcon.icns"
fi

rsync -a --exclude='__pycache__' --exclude='*.pyc' \
  "$BACKEND_DIR/app" "$APP_BUNDLE/Contents/Resources/backend/"

rsync -a "$FRONTEND_DIR/dist/" "$APP_BUNDLE/Contents/Resources/frontend/"

VENV_SITE="$(find "$BACKEND_DIR/.venv/lib" -maxdepth 2 -type d -name 'site-packages' | head -n 1)"
if [[ -z "$VENV_SITE" || ! -d "$VENV_SITE" ]]; then
  echo "Error: Python site-packages not found in $BACKEND_DIR/.venv"
  exit 1
fi
rsync -a --exclude='__pycache__' --exclude='*.pyc' \
  "$VENV_SITE/" "$APP_BUNDLE/Contents/Resources/site-packages/"

echo "==> Writing Info.plist..."
cat > "$APP_BUNDLE/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>Lawn Dart OS</string>
  <key>CFBundleDisplayName</key>
  <string>Lawn Dart OS</string>
  <key>CFBundleIdentifier</key>
  <string>com.lawndart.os</string>
  <key>CFBundleVersion</key>
  <string>1.0.0</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleExecutable</key>
  <string>LawnDartOS</string>
  <key>CFBundleIconFile</key>
  <string>AppIcon</string>
  <key>LSUIElement</key>
  <true/>
</dict>
</plist>
PLIST

echo "==> Writing LaunchAgent-backed LawnDartOS launcher..."
cat > "$APP_BUNDLE/Contents/MacOS/LawnDartOS" <<'LAUNCHER'
#!/bin/zsh
set -u
export PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_RESOURCES="$(cd "$SCRIPT_DIR/../Resources" && pwd)"
BACKEND_DIR="$APP_RESOURCES/backend"
FRONTEND_DIR="$APP_RESOURCES/frontend"
SITE_PACKAGES="$APP_RESOURCES/site-packages"

if [[ -d "$HOME/Desktop/Lawn Dart OS/ground_station/backend/logs" ]]; then
  LOGS_DIR="$HOME/Desktop/Lawn Dart OS/ground_station/backend/logs"
else
  LOGS_DIR="$HOME/Documents/Lawn Dart OS Logs"
  mkdir -p "$LOGS_DIR"
fi

PYTHON_BIN="/opt/homebrew/bin/python3.14"
if [[ ! -x "$PYTHON_BIN" ]]; then
  PYTHON_BIN="$(command -v python3 || true)"
fi
if [[ -z "$PYTHON_BIN" || ! -x "$PYTHON_BIN" ]]; then
  osascript -e 'display alert "Lawn Dart OS" message "Python 3 was not found. Install Python via Homebrew (brew install python@3.14) and try again." as critical' >/dev/null 2>&1 || true
  exit 1
fi

AGENT_LABEL="com.lawndart.os.server"
AGENT_PLIST="$HOME/Library/LaunchAgents/$AGENT_LABEL.plist"
mkdir -p "$HOME/Library/LaunchAgents"

cat > "$AGENT_PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${AGENT_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${PYTHON_BIN}</string>
    <string>-m</string>
    <string>uvicorn</string>
    <string>app.main:app</string>
    <string>--host</string>
    <string>127.0.0.1</string>
    <string>--port</string>
    <string>8000</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${BACKEND_DIR}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
    <key>PYTHONPATH</key>
    <string>${SITE_PACKAGES}:${BACKEND_DIR}</string>
    <key>LAWNDART_FRONTEND_DIR</key>
    <string>${FRONTEND_DIR}</string>
    <key>LAWNDART_LOGS_DIR</key>
    <string>${LOGS_DIR}</string>
  </dict>
  <key>StandardOutPath</key>
  <string>/tmp/lawndart-backend.log</string>
  <key>StandardErrorPath</key>
  <string>/tmp/lawndart-backend.log</string>
  <key>RunAtLoad</key>
  <false/>
  <key>KeepAlive</key>
  <false/>
</dict>
</plist>
PLIST

if ! lsof -iTCP:8000 -sTCP:LISTEN -t >/dev/null 2>&1; then
  USER_UID="$(id -u)"
  launchctl bootout "gui/${USER_UID}/${AGENT_LABEL}" >/dev/null 2>&1 || true
  launchctl bootstrap "gui/${USER_UID}" "$AGENT_PLIST" >/dev/null 2>&1 || true
  launchctl kickstart -k "gui/${USER_UID}/${AGENT_LABEL}" >/dev/null 2>&1 || true
fi

for i in {1..27}; do
  if curl -sf "http://127.0.0.1:8000/api/status" >/dev/null 2>&1; then
    break
  fi
  sleep 0.3
done

if ! curl -sf "http://127.0.0.1:8000/api/status" >/dev/null 2>&1; then
  osascript -e 'display alert "Lawn Dart OS" message "Server failed to start on port 8000. Check /tmp/lawndart-backend.log for details." as critical' >/dev/null 2>&1 || true
  exit 1
fi

open "http://127.0.0.1:8000"
LAUNCHER

chmod +x "$APP_BUNDLE/Contents/MacOS/LawnDartOS"

# Ad-hoc sign so macOS LaunchServices stays happy after moving/mounting
if command -v codesign >/dev/null 2>&1; then
  codesign --force --deep --sign - "$APP_BUNDLE" >/dev/null 2>&1 || true
fi

echo "==> Adding Applications drag-and-drop shortcut..."
ln -s /Applications "$STAGE_DIR/Applications"

echo "==> Creating compressed DMG at $DMG_PATH..."
hdiutil create -volname "Lawn Dart OS" -srcfolder "$STAGE_DIR" -ov -format UDZO "$DMG_PATH"

echo "==> Done! Built $DMG_PATH"
ls -lh "$DMG_PATH"
