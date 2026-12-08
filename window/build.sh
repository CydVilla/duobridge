#!/bin/sh
# Builds the request window (docs/request-window.md) into window/build/DuoBridge Requests.app, the
# place DuoBridge looks for it. Only this package is built; nothing is installed anywhere else.
# Usage: npm run window:build   (or window/build.sh)
set -eu
here=$(cd "$(dirname "$0")" && pwd)
swift build -c release --package-path "$here" --product DuoBridgeRequests
bin=$(swift build -c release --package-path "$here" --show-bin-path)
app="$here/build/DuoBridge Requests.app"
rm -rf "$app"
mkdir -p "$app/Contents/MacOS"
cp "$bin/DuoBridgeRequests" "$app/Contents/MacOS/DuoBridgeRequests"
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key><string>DuoBridgeRequests</string>
  <key>CFBundleIdentifier</key><string>dev.duobridge.requests</string>
  <key>CFBundleName</key><string>DuoBridge Requests</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>CFBundleVersion</key><string>1</string>
  <key>LSMinimumSystemVersion</key><string>14.0</string>
  <key>LSUIElement</key><true/>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST
# Signed for this Mac only (ad hoc), as a local build is.
codesign --force --sign - "$app" >/dev/null 2>&1 || true
echo "built: $app"
