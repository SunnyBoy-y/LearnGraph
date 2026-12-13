#!/usr/bin/env bash
# Build a self-contained LearnGraph.app: Flutter shell, bundled CPython, FastAPI
# host and the React UI, mirroring desktop/package-windows.ps1.
#
# Usage: desktop/package-macos.sh [--reuse-frontend]
#   --reuse-frontend  reuse desktop/build/macos-ui instead of rebuilding React.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DESKTOP="$ROOT/desktop"
FRONTEND="$ROOT/frontend"
BACKEND="$ROOT/backend"
PY_VERSION="3.12.11"
APP="$DESKTOP/build/macos/Build/Products/Release/LearnGraph.app"
UI="$DESKTOP/build/macos-ui"

reuse_frontend=0
if [[ "${1:-}" == "--reuse-frontend" ]]; then
  reuse_frontend=1
fi

if [[ $reuse_frontend -eq 0 ]]; then
  npm --prefix "$FRONTEND" ci --no-audit --no-fund
  (
    cd "$FRONTEND"
    # Keep API calls same-origin, exactly as the Windows package does.
    VITE_API_BASE_URL=/api/v1 npm run build -- --mode desktop --outDir "$UI"
  )
fi
[[ -f "$UI/index.html" ]] || { echo "Frontend build missing at $UI" >&2; exit 1; }

if [[ ! -d "$ROOT/runtime-libs/node_modules" ]]; then
  npm --prefix "$ROOT/runtime-libs" ci --no-audit --no-fund
fi
node "$ROOT/scripts/sync-runtime-libs.mjs"

# Remove payloads left by earlier macOS layouts; Xcode signs the bundle before
# this script adds the current one, and stale nested code breaks that step.
rm -rf "$APP/Contents/MacOS/desktop-host" "$APP/Contents/Resources/desktop-host"

(
  cd "$DESKTOP"
  flutter pub get --enforce-lockfile
  flutter build macos --release --no-pub
)
[[ -d "$APP" ]] || { echo "Flutter macOS build missing at $APP" >&2; exit 1; }

HOST="$APP/Contents/Resources/desktop-host"
rm -rf "$HOST"
mkdir -p "$HOST"

uv python install "$PY_VERSION"
PYTHON="$(uv python find --managed-python "$PY_VERSION" | tail -1)"
[[ -n "$PYTHON" ]] || { echo "Managed CPython not found" >&2; exit 1; }
cp -R "$(dirname "$(dirname "$PYTHON")")" "$HOST/python"
PY="$HOST/python/bin/python3"
SITE="$("$PY" -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])')"

REQ="$DESKTOP/build/requirements-$$.txt"
(
  cd "$BACKEND"
  uv export --frozen --no-dev --no-emit-project --no-editable --output-file "$REQ"
)
uv pip install --python "$PY" --target "$SITE" --require-hashes -r "$REQ"
rm -f "$REQ"

cp -R "$BACKEND/app" "$HOST/app"
find "$HOST/app" -name __pycache__ -type d -prune -exec rm -rf {} +
# Reuse the bounded MCP protocol without copying container scripts or images.
mkdir -p "$HOST/sandbox"
cp "$BACKEND/sandbox/mcp_session.py" "$HOST/sandbox/"
cp "$DESKTOP/host/desktop_host.py" "$ROOT/VERSION" "$HOST/"
cp -R "$UI" "$HOST/ui"
cp -R "$ROOT/runtime-libs" "$HOST/runtime-libs"
rm -rf "$HOST/runtime-libs/node_modules" "$HOST/runtime-libs/.git"
cp "$ROOT/LICENSE" "$ROOT/THIRD_PARTY_NOTICES.md" "$APP/Contents/Resources/"

# The payload was added after Flutter's own signature, so re-seal the main bundle
# and re-apply the sandbox entitlements. Nested CPython stays ad-hoc; developer
# signing and notarization for distribution remain a release task.
codesign --force --sign - \
  --entitlements "$DESKTOP/macos/Runner/Release.entitlements" "$APP"

echo "$APP"
