#!/usr/bin/env bash
# Build, Developer ID sign, notarize and package the macOS desktop app.
#
# Public release (requires an Apple Developer Program account):
#   MACOS_SIGN_IDENTITY="Developer ID Application: Name (TEAMID)" \
#   NOTARY_KEY_PATH=/path/AuthKey_ABC123.p8 \
#   NOTARY_KEY_ID=ABC123 NOTARY_ISSUER_ID=00000000-0000-0000-0000-000000000000 \
#   desktop/release-macos.sh
#
# Or with an Apple ID and an app-specific password:
#   NOTARY_APPLE_ID=you@example.com NOTARY_PASSWORD=xxxx-xxxx-xxxx-xxxx \
#   NOTARY_TEAM_ID=TEAMID desktop/release-macos.sh
#
# Without an Apple Developer account, build a test DMG that users must open
# through System Settings > Privacy & Security:
#   desktop/release-macos.sh --ad-hoc
#
# Usage:
#   desktop/release-macos.sh [--reuse-frontend] [--app PATH] [--output DIR]
#                            [--ad-hoc] [--skip-notarize]
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DESKTOP="$ROOT/desktop"
DEFAULT_APP="$DESKTOP/build/macos/Build/Products/Release/LearnGraph.app"
OUTPUT="$DESKTOP/build/release"
ENTITLEMENTS="$DESKTOP/macos/Runner/Release.entitlements"

reuse_frontend=0
app_path=""
ad_hoc=0
skip_notarize=0

usage() {
  sed -n '2,20p' "$0" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --reuse-frontend) reuse_frontend=1 ;;
    --app) app_path="${2:-}"; shift ;;
    --output) OUTPUT="${2:-}"; shift ;;
    --ad-hoc) ad_hoc=1 ;;
    --skip-notarize) skip_notarize=1 ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "This script builds and signs the macOS app and only runs on macOS." >&2
  exit 1
fi

APP="$DEFAULT_APP"
if [[ -n "$app_path" ]]; then
  [[ -d "$app_path" ]] || { echo "App not found: $app_path" >&2; exit 1; }
  APP="$(cd "$(dirname "$app_path")" && pwd)/$(basename "$app_path")"
fi
[[ "$APP" == *.app ]] || { echo "Not an .app bundle: $APP" >&2; exit 1; }

VERSION="$(tr -d '[:space:]' < "$ROOT/VERSION")"
VERSION="${VERSION#v}"
[[ -n "$VERSION" ]] || { echo "VERSION is empty" >&2; exit 1; }
ARCH="$(uname -m)"
NAME="LearnGraph-${VERSION}-macos-${ARCH}"
DMG="$OUTPUT/$NAME.dmg"
ZIP="$OUTPUT/$NAME.zip"

mkdir -p "$OUTPUT"
STAGE="$(mktemp -d "$OUTPUT/dmg.XXXXXX")"
cleanup() {
  rm -rf "$STAGE"
  [[ -n "${ZIP:-}" ]] && rm -f "$ZIP"
}
trap cleanup EXIT

if [[ -z "$app_path" ]]; then
  set --
  if [[ "$reuse_frontend" -eq 1 ]]; then set -- --reuse-frontend; fi
  "$DESKTOP/package-macos.sh" "$@"
fi
[[ -d "$APP" ]] || { echo "App not found after build: $APP" >&2; exit 1; }

if [[ "$ad_hoc" -eq 1 ]]; then
  IDENTITY="-"
else
  IDENTITY="${MACOS_SIGN_IDENTITY:-}"
  [[ -n "$IDENTITY" ]] || {
    echo "MACOS_SIGN_IDENTITY is required; use --ad-hoc for an unsigned test build." >&2
    exit 1
  }
  if ! security find-identity -v -p codesigning | grep -Fq "$IDENTITY"; then
    echo "Developer ID identity not found in the keychain:" >&2
    echo "  $IDENTITY" >&2
    security find-identity -v -p codesigning >&2
    exit 1
  fi
fi

sign() {
  local path="$1" entitlements="${2:-}"
  local args=(--force --sign "$IDENTITY")
  if [[ "$ad_hoc" -eq 0 ]]; then
    args+=(--options runtime --timestamp)
  fi
  if [[ -n "$entitlements" ]]; then
    args+=(--entitlements "$entitlements")
  fi
  codesign "${args[@]}" "$path"
}

SETUP="$STAGE/LearnGraph 安装与卸载.app"
mkdir -p "$SETUP/Contents/MacOS"
if [[ -x "$APP/Contents/Helpers/LearnGraphSetup" ]]; then
  cp "$APP/Contents/Helpers/LearnGraphSetup" "$SETUP/Contents/MacOS/LearnGraphSetup"
else
  # --app may reference an earlier bundle built without the menu helper.
  MACOSX_DEPLOYMENT_TARGET=12.0 xcrun swiftc -O "$DESKTOP/macos/Setup.swift" -o "$SETUP/Contents/MacOS/LearnGraphSetup"
fi
cat > "$SETUP/Contents/Info.plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>CFBundleIdentifier</key><string>com.learngraph.desktop.setup</string>
  <key>CFBundleExecutable</key><string>LearnGraphSetup</string>
  <key>CFBundleName</key><string>LearnGraph 安装与卸载</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleVersion</key><string>$VERSION</string>
  <key>CFBundleShortVersionString</key><string>$VERSION</string>
</dict></plist>
EOF
# Flutter can produce a universal shell even when the bundled host is native only.
for binary in "$APP/Contents/MacOS/LearnGraph" \
              "$APP/Contents/Resources/desktop-host/python/bin/python3" \
              "$SETUP/Contents/MacOS/LearnGraphSetup"; do
  if ! xcrun lipo "$binary" -verify_arch "$ARCH"; then
    echo "Missing $ARCH in $binary" >&2
    exit 1
  fi
done
plutil -lint "$SETUP/Contents/Info.plist"
sign "$SETUP"
codesign --verify --strict --verbose=2 "$SETUP"

echo "Signing nested Mach-O code..."
while IFS= read -r -d '' file; do
  case "$file" in
    *.py|*.pyc|*.js|*.map|*.json|*.css|*.html|*.svg|*.png|*.jpg|*.jpeg|*.gif|*.txt|*.md|*.pyi|*.h|*.ts|*.xml|*.csv|*.woff|*.woff2) continue ;;
  esac
  if file -b "$file" | grep -q 'Mach-O'; then
    sign "$file"
  fi
done < <(find "$APP/Contents" -type f -print0)

echo "Sealing frameworks..."
while IFS= read -r -d '' framework; do
  sign "$framework"
done < <(find "$APP/Contents/Frameworks" -depth -type d -name '*.framework' -print0 2>/dev/null)

echo "Signing the app bundle..."
sign "$APP" "$ENTITLEMENTS"
codesign --verify --deep --strict --verbose=2 "$APP"
"$APP/Contents/Resources/desktop-host/python/bin/python3" -I -B "$ROOT/docker/sqlite/runtime.py" verify

if [[ "$ad_hoc" -eq 0 && "$skip_notarize" -eq 0 ]]; then
  [[ "$(xcrun --find notarytool 2>/dev/null || true)" != "" ]] || {
    echo "notarytool is unavailable; install Xcode or use --skip-notarize." >&2
    exit 1
  }
  notary_args=()
  if [[ -n "${NOTARY_KEY_PATH:-}" ]]; then
    : "${NOTARY_KEY_ID:?NOTARY_KEY_ID is required with NOTARY_KEY_PATH}"
    : "${NOTARY_ISSUER_ID:?NOTARY_ISSUER_ID is required with NOTARY_KEY_PATH}"
    notary_args=(--key "$NOTARY_KEY_PATH" --key-id "$NOTARY_KEY_ID" --issuer "$NOTARY_ISSUER_ID")
  elif [[ -n "${NOTARY_APPLE_ID:-}" ]]; then
    : "${NOTARY_PASSWORD:?NOTARY_PASSWORD is required with NOTARY_APPLE_ID}"
    : "${NOTARY_TEAM_ID:?NOTARY_TEAM_ID is required with NOTARY_APPLE_ID}"
    notary_args=(--apple-id "$NOTARY_APPLE_ID" --password "$NOTARY_PASSWORD" --team-id "$NOTARY_TEAM_ID")
  else
    echo "Notarization credentials are required; use --ad-hoc or --skip-notarize." >&2
    exit 1
  fi

  notarize() {
    local artifact="$1" result status id
    echo "Submitting $(basename "$artifact") for notarization..."
    result="$(xcrun notarytool submit "$artifact" "${notary_args[@]}" --wait --output-format json)"
    status="$(printf '%s' "$result" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("status", ""))')"
    id="$(printf '%s' "$result" | python3 -c 'import json,sys; print(json.load(sys.stdin).get("id", ""))')"
    if [[ "$status" != "Accepted" ]]; then
      echo "Notarization failed: ${status:-unknown}" >&2
      if [[ -n "$id" ]]; then
        xcrun notarytool log "$id" "${notary_args[@]}" >&2 || true
      fi
      exit 1
    fi
  }

  for bundle in "$APP" "$SETUP"; do
    ditto -c -k --keepParent "$bundle" "$ZIP"
    notarize "$ZIP"
    rm -f "$ZIP"
    xcrun stapler staple "$bundle"
    xcrun stapler validate "$bundle"
    spctl --assess --type execute --verbose=4 "$bundle"
  done
fi

echo "Creating DMG..."
ditto "$APP" "$STAGE/$(basename "$APP")"
ln -s /Applications "$STAGE/Applications"
hdiutil create -volname "LearnGraph $VERSION" -srcfolder "$STAGE" -ov -format UDZO "$DMG" >/dev/null

if [[ "$ad_hoc" -eq 1 ]]; then
  codesign --force --sign - "$DMG"
else
  codesign --force --sign "$IDENTITY" --timestamp "$DMG"
fi
codesign --verify --strict --verbose=2 "$DMG"
hdiutil verify "$DMG" >/dev/null

if [[ "$ad_hoc" -eq 0 && "$skip_notarize" -eq 0 ]]; then
  notarize "$DMG"
  xcrun stapler staple "$DMG"
  xcrun stapler validate "$DMG"
  spctl --assess --type open --context context:primary-signature --verbose=4 "$DMG"
elif [[ "$ad_hoc" -eq 0 ]]; then
  echo "Signed but not notarized (--skip-notarize); Gatekeeper will reject this DMG." >&2
fi

( cd "$OUTPUT" && shasum -a 256 "$(basename "$DMG")" | tee "$(basename "$DMG").sha256" )
echo "Release artifact: $DMG"
