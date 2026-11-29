/**
 * LearnGraph Local Runtime Library Import Map & detection helpers.
 *
 * Opaque-origin srcDoc iframes have origin "null", so ES Module Import Maps
 * must resolve to absolute URLs pointing at LearnGraph's local
 * `/api/v1/runtime-libs/` static endpoint (served with CORS + immutable cache).
 */

export const RUNTIME_LIBS_BASE_PATH = "/api/v1/runtime-libs/";

/** Pinned Phase-1 library specifiers matching `runtime-libs/manifest.json`. */
export const DEFAULT_RUNTIME_LIBRARY_IMPORTS: Record<string, string> = {
  three: "three/0.186.1/build/three.module.js",
  "three/addons/": "three/0.186.1/examples/jsm/",
  "three/addons": "three/0.186.1/examples/jsm/Addons.js",
  echarts: "echarts/5.6.0/dist/echarts.esm.entry.js",
  d3: "d3/7.9.0/dist/d3.esm.js",
  "matter-js": "matter-js/0.20.0/build/matter.esm.js",
  p5: "p5/1.11.3/lib/p5.esm.js",
};

let dynamicRuntimeImports: Record<string, string> | null = null;

/** Allow tests or runtime manifest fetches to override the active import paths. */
export function setRuntimeLibraryImports(imports: Record<string, string> | null): void {
  dynamicRuntimeImports = imports && Object.keys(imports).length > 0 ? { ...imports } : null;
}

/** Resolve the HTTP(S) origin that serves `/api/v1/runtime-libs/`. */
export function resolveRuntimeLibsOrigin(explicitOrigin?: string): string {
  const candidate = (explicitOrigin ?? "").trim().replace(/\/+$/, "");
  if (/^https?:\/\//i.test(candidate)) return candidate;
  if (typeof window !== "undefined" && window.location && /^https?:$/i.test(window.location.protocol)) {
    return window.location.origin.replace(/\/+$/, "");
  }
  return "";
}

/** Build a browser Import Map object for local offline runtime libraries. */
export function buildRuntimeImportMap(explicitOrigin?: string): { imports: Record<string, string> } {
  const origin = resolveRuntimeLibsOrigin(explicitOrigin);
  const prefix = origin ? `${origin}${RUNTIME_LIBS_BASE_PATH}` : RUNTIME_LIBS_BASE_PATH;
  const source = dynamicRuntimeImports ?? DEFAULT_RUNTIME_LIBRARY_IMPORTS;
  const imports: Record<string, string> = {};
  for (const [specifier, relativePath] of Object.entries(source)) {
    imports[specifier] = `${prefix}${relativePath.replace(/^\/+/, "")}`;
  }
  return { imports };
}

/** Serialize the host-owned `<script type="importmap">` tag for iframe heads. */
export function runtimeImportMapInlineTag(explicitOrigin?: string): string {
  const payload = JSON.stringify(buildRuntimeImportMap(explicitOrigin)).replace(/<\//g, "<\\/");
  return `<script type="importmap">${payload}</script>`;
}

const HEAVY_3D_PATTERN =
  /(?:\bfrom\s+['"]three(?:\/addons\/[^'"]*)?['"]|\bTHREE\.(?:WebGLRenderer|Scene|PerspectiveCamera)\b|\bgetContext\(\s*['"]webgl2?['"]|\b(?:PointerLockControls|requestPointerLock)\b)/i;

const ANIMATED_CANVAS_PATTERN =
  /(?:\brequestAnimationFrame\b|\bgetContext\(\s*['"](?:2d|webgl2?)['"]|\bfrom\s+['"](?:three|matter-js|p5)['"])/i;

/** True when preview HTML uses WebGL / Three.js / pointer-lock 3D rendering. */
export function isHeavy3DPreviewHtml(html: string): boolean {
  return Boolean(html) && HEAVY_3D_PATTERN.test(html);
}

/** True when preview HTML runs a continuous canvas/WebGL/physics animation loop. */
export function isAnimatedPreviewHtml(html: string): boolean {
  return Boolean(html) && (HEAVY_3D_PATTERN.test(html) || ANIMATED_CANVAS_PATTERN.test(html));
}
