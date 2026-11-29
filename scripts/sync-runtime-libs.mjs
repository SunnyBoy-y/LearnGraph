#!/usr/bin/env node
/**
 * Build the static LearnGraph Runtime Library directory from runtime-libs/node_modules.
 *
 * Keeps pinned versions, full browser ES Module trees, and upstream LICENSE files
 * in a compact static layout served at /api/v1/runtime-libs/ without running any
 * extra background process.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const RUNTIME_ROOT = path.resolve(process.env.LEARNGRAPH_RUNTIME_LIBS_OUT || path.join(REPO_ROOT, "runtime-libs"));
const NODE_MODULES = path.resolve(process.env.LEARNGRAPH_RUNTIME_LIBS_NODE_MODULES || path.join(RUNTIME_ROOT, "node_modules"));

function ensureDir(dirPath) {
  fs.mkdirSync(dirPath, { recursive: true });
}

function copyFile(src, dest) {
  ensureDir(path.dirname(dest));
  fs.copyFileSync(src, dest);
}

function copyDirFiltered(srcDir, destDir, filterFn = () => true) {
  ensureDir(destDir);
  for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (!filterFn(srcPath, entry)) continue;
    if (entry.isDirectory()) {
      copyDirFiltered(srcPath, destPath, filterFn);
    } else if (entry.isFile()) {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

function dirSizeBytes(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  const stat = fs.statSync(targetPath);
  if (stat.isFile()) return stat.size;
  let total = 0;
  for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
    total += dirSizeBytes(path.join(targetPath, entry.name));
  }
  return total;
}

function readPkgJson(pkgName) {
  const pkgPath = path.join(NODE_MODULES, pkgName, "package.json");
  if (!fs.existsSync(pkgPath)) {
    throw new Error(`Missing installed package ${pkgName} at ${pkgPath}. Run 'npm ci' inside runtime-libs/ first.`);
  }
  return JSON.parse(fs.readFileSync(pkgPath, "utf8"));
}

function resetLibraryVersionDir(libKey, version) {
  const libRoot = path.join(RUNTIME_ROOT, libKey);
  if (fs.existsSync(libRoot)) {
    fs.rmSync(libRoot, { recursive: true, force: true });
  }
  const versionDir = path.join(libRoot, version);
  ensureDir(versionDir);
  return versionDir;
}

function extractSafeExportKeys(umdCode) {
  const mod = { exports: {} };
  // Evaluate UMD in CommonJS mode only to discover top-level export identifiers.
  new Function("module", "exports", umdCode)(mod, mod.exports);
  const target = mod.exports && typeof mod.exports === "object" ? mod.exports : {};
  return Object.keys(target).filter(
    (key) => /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) && key !== "default" && key !== "__esModule",
  );
}

function buildUmdEsmWrapper(umdCode, { namedKeys = [], defaultName = "lib" } = {}) {
  const exportLines = [`export default ${defaultName};`];
  if (namedKeys.length > 0) {
    exportLines.push(`export const { ${namedKeys.join(", ")} } = ${defaultName};`);
  }
  return [
    "// Auto-generated ESM wrapper for LearnGraph offline Runtime Library Registry.",
    "const __lgModule = { exports: {} };",
    "const __lgExports = __lgModule.exports;",
    "(function (module, exports, define) {",
    umdCode,
    "})(__lgModule, __lgExports, undefined);",
    `const ${defaultName} = (__lgModule.exports && __lgModule.exports.__esModule && __lgModule.exports.default) ? __lgModule.exports.default : __lgModule.exports;`,
    ...exportLines,
    "",
  ].join("\n");
}

function syncThree() {
  const pkg = readPkgJson("three");
  const srcRoot = path.join(NODE_MODULES, "three");
  const outDir = resetLibraryVersionDir("three", pkg.version);

  // Copy ESM build files (three.module.js imports ./three.core.js).
  copyDirFiltered(path.join(srcRoot, "build"), path.join(outDir, "build"), (_p, entry) => {
    if (entry.isDirectory()) return false;
    return entry.name.endsWith(".js") && entry.name !== "three.cjs";
  });
  // Copy official JSM addons (controls, loaders, postprocessing, geometries, etc.).
  copyDirFiltered(path.join(srcRoot, "examples", "jsm"), path.join(outDir, "examples", "jsm"), (_p, entry) => {
    if (entry.isDirectory()) return true;
    return /\.(?:m?js|json|wasm|glsl|wgsl)$/i.test(entry.name);
  });
  copyFile(path.join(srcRoot, "LICENSE"), path.join(outDir, "LICENSE"));

  return {
    name: "three",
    version: pkg.version,
    category: "3d",
    description: "3D graphics, WebGL/WebGPU rendering, voxel worlds, scientific models and interactive games",
    import: "three",
    entry: `three/${pkg.version}/build/three.module.js`,
    addons: "three/addons/",
    addons_entry: `three/${pkg.version}/examples/jsm/Addons.js`,
    addons_prefix: `three/${pkg.version}/examples/jsm/`,
    license: `three/${pkg.version}/LICENSE`,
    available: true,
    size_bytes: dirSizeBytes(outDir),
  };
}

function syncEcharts() {
  const pkg = readPkgJson("echarts");
  const srcRoot = path.join(NODE_MODULES, "echarts");
  const outDir = resetLibraryVersionDir("echarts", pkg.version);

  copyFile(path.join(srcRoot, "dist", "echarts.esm.min.mjs"), path.join(outDir, "dist", "echarts.esm.min.mjs"));
  fs.writeFileSync(
    path.join(outDir, "dist", "echarts.esm.entry.js"),
    [
      'export * from "./echarts.esm.min.mjs";',
      'import * as echarts from "./echarts.esm.min.mjs";',
      "export default echarts;",
      "",
    ].join("\n"),
    "utf8",
  );
  copyFile(path.join(srcRoot, "LICENSE"), path.join(outDir, "LICENSE"));

  return {
    name: "echarts",
    version: pkg.version,
    category: "charts",
    description: "Interactive statistical charts, dashboards, and data analysis visualizations",
    import: "echarts",
    entry: `echarts/${pkg.version}/dist/echarts.esm.entry.js`,
    license: `echarts/${pkg.version}/LICENSE`,
    available: true,
    size_bytes: dirSizeBytes(outDir),
  };
}

function syncD3() {
  const pkg = readPkgJson("d3");
  const srcRoot = path.join(NODE_MODULES, "d3");
  const outDir = resetLibraryVersionDir("d3", pkg.version);

  const umdCode = fs.readFileSync(path.join(srcRoot, "dist", "d3.min.js"), "utf8");
  const namedKeys = extractSafeExportKeys(umdCode);
  copyFile(path.join(srcRoot, "dist", "d3.min.js"), path.join(outDir, "dist", "d3.min.js"));
  fs.writeFileSync(
    path.join(outDir, "dist", "d3.esm.js"),
    buildUmdEsmWrapper(umdCode, { namedKeys, defaultName: "d3" }),
    "utf8",
  );
  copyFile(path.join(srcRoot, "LICENSE"), path.join(outDir, "LICENSE"));

  return {
    name: "d3",
    version: pkg.version,
    category: "visualization",
    description: "Data-driven SVG/Canvas visualizations, force graphs, trees, and geographic maps",
    import: "d3",
    entry: `d3/${pkg.version}/dist/d3.esm.js`,
    license: `d3/${pkg.version}/LICENSE`,
    available: true,
    size_bytes: dirSizeBytes(outDir),
  };
}

function syncMatter() {
  const pkg = readPkgJson("matter-js");
  const srcRoot = path.join(NODE_MODULES, "matter-js");
  const outDir = resetLibraryVersionDir("matter-js", pkg.version);

  const umdCode = fs.readFileSync(path.join(srcRoot, "build", "matter.min.js"), "utf8");
  const namedKeys = extractSafeExportKeys(umdCode);
  copyFile(path.join(srcRoot, "build", "matter.min.js"), path.join(outDir, "build", "matter.min.js"));
  fs.writeFileSync(
    path.join(outDir, "build", "matter.esm.js"),
    buildUmdEsmWrapper(umdCode, { namedKeys, defaultName: "Matter" }),
    "utf8",
  );
  copyFile(path.join(srcRoot, "LICENSE"), path.join(outDir, "LICENSE"));

  return {
    name: "matter-js",
    version: pkg.version,
    category: "physics",
    description: "2D rigid-body physics engine for mechanics experiments and interactive simulations",
    import: "matter-js",
    entry: `matter-js/${pkg.version}/build/matter.esm.js`,
    license: `matter-js/${pkg.version}/LICENSE`,
    available: true,
    size_bytes: dirSizeBytes(outDir),
  };
}

function syncP5() {
  const pkg = readPkgJson("p5");
  const srcRoot = path.join(NODE_MODULES, "p5");
  const outDir = resetLibraryVersionDir("p5", pkg.version);

  const umdCode = fs.readFileSync(path.join(srcRoot, "lib", "p5.min.js"), "utf8");
  copyFile(path.join(srcRoot, "lib", "p5.min.js"), path.join(outDir, "lib", "p5.min.js"));
  fs.writeFileSync(
    path.join(outDir, "lib", "p5.esm.js"),
    buildUmdEsmWrapper(umdCode, { namedKeys: [], defaultName: "p5" }),
    "utf8",
  );
  copyFile(path.join(srcRoot, "license.txt"), path.join(outDir, "LICENSE"));

  return {
    name: "p5",
    version: pkg.version,
    category: "creative-coding",
    description: "Creative coding, procedural drawing, generative art, and interactive sketches",
    import: "p5",
    entry: `p5/${pkg.version}/lib/p5.esm.js`,
    license: `p5/${pkg.version}/LICENSE`,
    available: true,
    size_bytes: dirSizeBytes(outDir),
  };
}

function main() {
  ensureDir(RUNTIME_ROOT);
  const entries = [syncThree(), syncEcharts(), syncD3(), syncMatter(), syncP5()];
  const libraries = {};
  const imports = {};
  let totalBytes = 0;
  for (const item of entries) {
    libraries[item.name] = item;
    imports[item.import] = item.entry;
    if (item.addons && item.addons_prefix) {
      imports[item.addons] = item.addons_prefix;
    }
    if (item.addons_entry) {
      imports[item.addons.replace(/\/$/, "")] = item.addons_entry;
    }
    totalBytes += item.size_bytes;
  }

  const manifest = {
    schema_version: "1.0",
    runtime: "magic-card",
    network_access: false,
    base_path: "/api/v1/runtime-libs/",
    capabilities: {
      webgl: true,
      canvas: true,
      pointer_lock: true,
      fullscreen: true,
      es_modules: true,
    },
    total_size_bytes: totalBytes,
    imports,
    libraries,
  };

  const manifestPath = path.join(RUNTIME_ROOT, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  const mb = (totalBytes / (1024 * 1024)).toFixed(2);
  console.log(`Synced ${entries.length} runtime libraries (${mb} MB) -> ${manifestPath}`);
}

main();
