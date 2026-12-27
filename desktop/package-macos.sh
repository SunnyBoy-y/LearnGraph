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
PY_VERSION="3.12.15"
APP="$DESKTOP/build/macos/Build/Products/Release/LearnGraph.app"
UI="$DESKTOP/build/macos-ui"

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "desktop/package-macos.sh builds the macOS app and only runs on macOS." >&2
  exit 1
fi
case "$(uname -m)" in
  arm64) PY_ARCH=aarch64 ;;
  x86_64) PY_ARCH=x86_64 ;;
  *) echo "Unsupported macOS architecture" >&2; exit 1 ;;
esac
PY_REQUEST="cpython-$PY_VERSION-macos-$PY_ARCH-none"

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
rm -f "$APP/Contents/Helpers/LearnGraphSetup"

(
  cd "$DESKTOP"
  flutter pub get --enforce-lockfile
  flutter build macos --release --no-pub
)
[[ -d "$APP" ]] || { echo "Flutter macOS build missing at $APP" >&2; exit 1; }
# Keep the Intel renderer used by the verified v0.8.5 release. The WebKit
# workspace is unchanged. Modify the built bundle before release-macos signs it.
if [[ "$(uname -m)" == "x86_64" ]]; then
  /usr/bin/plutil -replace FLTEnableImpeller -bool NO "$APP/Contents/Info.plist"
fi

HOST="$APP/Contents/Resources/desktop-host"
rm -rf "$HOST"
mkdir -p "$HOST"

uv python install "$PY_REQUEST"
PYTHON="$(uv python find --managed-python "$PY_REQUEST" | tail -1)"
[[ -n "$PYTHON" ]] || { echo "Managed CPython not found" >&2; exit 1; }
cp -R "$(dirname "$(dirname "$PYTHON")")" "$HOST/python"
PY="$HOST/python/bin/python3"
"$PY" -I -B "$ROOT/docker/sqlite/runtime.py" build
SITE="$("$PY" -c 'import sysconfig; print(sysconfig.get_paths()["purelib"])')"

REQ="$DESKTOP/build/requirements-$$.txt"
trap 'rm -f "$REQ"' EXIT
(
  cd "$BACKEND"
  uv export --frozen --no-dev --extra feishu --extra desktop-skills --no-emit-project --no-editable --output-file "$REQ"
)
uv pip install --python "$PY" --target "$SITE" --require-hashes -r "$REQ"
cp -R "$BACKEND/sandbox/tasks/learngraph_tasks" "$SITE/learngraph_tasks"
find "$SITE/learngraph_tasks" -name __pycache__ -type d -prune -exec rm -rf {} +

cp -R "$BACKEND/app" "$HOST/app"
find "$HOST/app" -name __pycache__ -type d -prune -exec rm -rf {} +
# Precompile the imports the workspace needs on first launch; the signed app
# bundle and its resources are read-only, so runtime bytecode writes cannot
# land there.
HOT=("$HOST/app")
for module in sqlalchemy fastapi uvicorn starlette pydantic anyio alembic httpx httpcore; do
  [[ -d "$SITE/$module" ]] && HOT+=("$SITE/$module")
done
"$PY" -I -m compileall -q -j 4 --invalidation-mode unchecked-hash -s "$HOST" "${HOT[@]}"
# Reuse the bounded MCP protocol without copying container scripts or images.
mkdir -p "$HOST/sandbox"
cp "$BACKEND/sandbox/mcp_session.py" "$HOST/sandbox/"
cp "$DESKTOP/host/desktop_host.py" "$ROOT/VERSION" "$HOST/"
cp -R "$UI" "$HOST/ui"
"$PY" -I -B "$DESKTOP/compact_payload.py" "$HOST"
"$PY" -I -B "$ROOT/docker/sqlite/runtime.py" verify
"$PY" -I -B -c 'from lark_oapi.ws import Client'
cp -R "$ROOT/runtime-libs" "$HOST/runtime-libs"
rm -rf "$HOST/runtime-libs/node_modules" "$HOST/runtime-libs/.git"
node "$DESKTOP/compact_runtime.mjs" "$HOST"
"$PY" -I -B "$DESKTOP/host/smoke_payload.py" 64
"$PY" -I -B "$DESKTOP/host/smoke_skills.py" "$HOST"
"$PY" -I -B "$DESKTOP/host/smoke_mcp.py" "$HOST"
cp "$ROOT/LICENSE" "$ROOT/THIRD_PARTY_NOTICES.md" "$APP/Contents/Resources/"
mkdir -p "$APP/Contents/Helpers"
MACOSX_DEPLOYMENT_TARGET=12.0 xcrun swiftc -O "$DESKTOP/macos/Setup.swift" -o "$APP/Contents/Helpers/LearnGraphSetup"
codesign --force --sign - "$APP/Contents/Helpers/LearnGraphSetup"

# The payload was added after Flutter's own signature, so re-seal the main bundle
# with the app's entitlements (currently none: the app is not sandboxed). Nested
# CPython stays ad-hoc; developer signing and notarization remain a release task.
codesign --force --sign - \
  --entitlements "$DESKTOP/macos/Runner/Release.entitlements" "$APP"

echo "$APP"
