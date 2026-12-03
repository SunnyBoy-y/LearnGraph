"""LearnGraph Local Runtime Library Registry.

Provides a single source of truth for preinstalled offline browser/sandbox
libraries (Three.js, ECharts, D3.js, Matter.js, p5.js):

- Static ES Module asset resolution with strict path traversal checks and
  explicit MIME types (served by main API and preview origin without extra
  resident processes).
- Import Map construction for Magic Card and subapp preview iframes.
- Runtime capability manifest and concise Agent prompt guidance so the model
  uses local ES Module imports instead of external CDNs or network installs.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from app.core.config import Settings

RUNTIME_LIBS_BASE_PATH = "/api/v1/runtime-libs/"

_DEFAULT_LIBRARIES: dict[str, dict[str, Any]] = {
    "three": {
        "name": "three",
        "version": "0.186.1",
        "category": "3d",
        "description": "3D graphics, WebGL/WebGPU rendering, voxel worlds, scientific models and interactive games",
        "import": "three",
        "entry": "three/0.186.1/build/three.module.js",
        "addons": "three/addons/",
        "addons_entry": "three/0.186.1/examples/jsm/Addons.js",
        "addons_prefix": "three/0.186.1/examples/jsm/",
        "license": "three/0.186.1/LICENSE",
        "available": False,
    },
    "echarts": {
        "name": "echarts",
        "version": "5.6.0",
        "category": "charts",
        "description": "Interactive statistical charts, dashboards, and data analysis visualizations",
        "import": "echarts",
        "entry": "echarts/5.6.0/dist/echarts.esm.entry.js",
        "license": "echarts/5.6.0/LICENSE",
        "available": False,
    },
    "d3": {
        "name": "d3",
        "version": "7.9.0",
        "category": "visualization",
        "description": "Data-driven SVG/Canvas visualizations, force graphs, trees, and geographic maps",
        "import": "d3",
        "entry": "d3/7.9.0/dist/d3.esm.js",
        "license": "d3/7.9.0/LICENSE",
        "available": False,
    },
    "matter-js": {
        "name": "matter-js",
        "version": "0.20.0",
        "category": "physics",
        "description": "2D rigid-body physics engine for mechanics experiments and interactive simulations",
        "import": "matter-js",
        "entry": "matter-js/0.20.0/build/matter.esm.js",
        "license": "matter-js/0.20.0/LICENSE",
        "available": False,
    },
    "p5": {
        "name": "p5",
        "version": "1.11.3",
        "category": "creative-coding",
        "description": "Creative coding, procedural drawing, generative art, and interactive sketches",
        "import": "p5",
        "entry": "p5/1.11.3/lib/p5.esm.js",
        "license": "p5/1.11.3/LICENSE",
        "available": False,
    },
}

_MIME_BY_SUFFIX: dict[str, str] = {
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".wasm": "application/wasm",
    ".css": "text/css; charset=utf-8",
    ".glsl": "text/plain; charset=utf-8",
    ".wgsl": "text/plain; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
}


def _load_manifest_from_root(root: Path | None) -> dict[str, Any]:
    if root is not None:
        manifest_path = root / "manifest.json"
        if manifest_path.is_file():
            try:
                raw = json.loads(manifest_path.read_text(encoding="utf-8"))
                if isinstance(raw, dict):
                    return raw
            except (OSError, json.JSONDecodeError):
                pass
    return {
        "schema_version": "1.0",
        "runtime": "magic-card",
        "network_access": False,
        "base_path": RUNTIME_LIBS_BASE_PATH,
        "capabilities": {
            "webgl": True,
            "canvas": True,
            "pointer_lock": True,
            "fullscreen": True,
            "es_modules": True,
        },
        "imports": {},
        "libraries": {k: dict(v) for k, v in _DEFAULT_LIBRARIES.items()},
    }


def runtime_libs_manifest(settings: Settings) -> dict[str, Any]:
    """Return the verified Runtime Library Registry manifest."""
    root = settings.resolved_runtime_libs_root
    manifest = _load_manifest_from_root(root)
    libraries_in = manifest.get("libraries")
    libraries: dict[str, dict[str, Any]] = {}
    verified_imports: dict[str, str] = {}

    if isinstance(libraries_in, dict):
        for key, raw_entry in libraries_in.items():
            if not isinstance(raw_entry, dict):
                continue
            entry = dict(raw_entry)
            rel_entry = str(entry.get("entry") or "").lstrip("/")
            available = bool(root is not None and rel_entry and (root / rel_entry).is_file())
            entry["available"] = available
            libraries[str(key)] = entry
            if available:
                specifier = str(entry.get("import") or key)
                verified_imports[specifier] = rel_entry
                addons_spec = entry.get("addons")
                addons_prefix = str(entry.get("addons_prefix") or "").lstrip("/")
                if isinstance(addons_spec, str) and addons_prefix and root is not None and (root / addons_prefix).is_dir():
                    verified_imports[addons_spec] = addons_prefix
                addons_entry = str(entry.get("addons_entry") or "").lstrip("/")
                if isinstance(addons_spec, str) and addons_entry and root is not None and (root / addons_entry).is_file():
                    verified_imports[addons_spec.rstrip("/")] = addons_entry

    return {
        "schema_version": str(manifest.get("schema_version") or "1.0"),
        "runtime": "magic-card",
        "network_access": False,
        "base_path": RUNTIME_LIBS_BASE_PATH,
        "capabilities": {
            "webgl": True,
            "canvas": True,
            "pointer_lock": True,
            "fullscreen": True,
            "es_modules": True,
        },
        "imports": verified_imports,
        "libraries": libraries,
    }


def runtime_libs_import_map(settings: Settings, *, base_url: str = RUNTIME_LIBS_BASE_PATH) -> dict[str, dict[str, str]]:
    """Build a browser Import Map object for available local runtime libraries."""
    manifest = runtime_libs_manifest(settings)
    prefix = base_url if base_url.endswith("/") else base_url + "/"
    imports = {
        specifier: f"{prefix}{relative.lstrip('/')}"
        for specifier, relative in manifest["imports"].items()
    }
    return {"imports": imports}


def resolve_runtime_lib_asset(settings: Settings, relative_path: str) -> tuple[Path, str] | None:
    """Resolve a static runtime library file safely within the registry root."""
    root = settings.resolved_runtime_libs_root
    if root is None:
        return None
    cleaned = relative_path.strip().lstrip("/")
    if not cleaned or cleaned.endswith("/") or ".." in Path(cleaned).parts:
        return None
    # Never expose internal npm metadata or node_modules through the static route.
    first_part = Path(cleaned).parts[0]
    if first_part in {"node_modules", "package.json", "package-lock.json"} or first_part.startswith("."):
        return None
    candidate = (root / cleaned).resolve()
    try:
        candidate.relative_to(root)
    except ValueError:
        return None
    if not candidate.is_file() or candidate.name.startswith("."):
        return None
    suffix = candidate.suffix.lower()
    if candidate.name.upper() == "LICENSE":
        mime = "text/plain; charset=utf-8"
    else:
        mime = _MIME_BY_SUFFIX.get(suffix)
    if mime is None:
        return None
    return candidate, mime


def magic_card_runtime_capabilities_prompt(settings: Settings) -> str:
    """Concise runtime library capability block for Agent system prompts."""
    manifest = runtime_libs_manifest(settings)
    available = [
        lib for lib in manifest["libraries"].values() if isinstance(lib, dict) and lib.get("available")
    ]
    if not available:
        return ""
    lib_specs = []
    for lib in available:
        spec = f"{lib['import']}@{lib['version']}"
        if lib.get("addons"):
            spec += f" (addons: {lib['addons']}*)"
        lib_specs.append(spec)
    return (
        "Magic Card local runtime libraries (preinstalled offline, auto-injected via host Import Map — "
        "use standard `<script type=\"module\">` ES imports directly; NEVER load from external CDNs or run npm install): "
        + ", ".join(lib_specs)
        + ". Capabilities: webgl=true, canvas=true, pointer_lock=true, fullscreen=true, network_access=false. "
        "For 3D scenes, voxel worlds, or first-person games, prefer `import * as THREE from \"three\"` and "
        "`three/addons/...` (e.g. `PointerLockControls.js`, `OrbitControls.js`) inside `canvas_emit_magic_card` "
        "with `height_mode: \"fixed\"` (e.g. `preferred_height: 520`), procedural `CanvasTexture`, chunked/culled "
        "geometry, capped `devicePixelRatio` on mobile (`window.__lgRuntime?.maxPixelRatio`), and cleanup on "
        "`window.addEventListener(\"learngraph:preview-dispose\", ...)` calling `renderer.dispose()`. "
        "For document/note/dashboard HTML, include `<meta name=\"viewport\" content=\"width=device-width, initial-scale=1\">`, "
        "`* { box-sizing: border-box; }`, `body { margin: 0; overflow-wrap: anywhere; }`, "
        "`img, video, svg { max-width: 100%; height: auto; }`, `pre { overflow-x: auto; }`, "
        "and `repeat(auto-fit, minmax(min(100%, 240px), 1fr))` grids."
    )
