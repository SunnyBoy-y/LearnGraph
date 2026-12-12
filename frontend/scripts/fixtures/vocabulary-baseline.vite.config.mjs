import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import base from "./source-practice.vite.config.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const captured = JSON.parse(readFileSync(resolve(root, "../artifacts/english-vocabulary-capacity/baseline-sources.json"), "utf8"));
const paths = ["src/features/resources/local-vocabulary.ts", "src/features/resources/reader-marks.ts", "src/features/resources/local-vocabulary-dialog.tsx"];
const normalize = path => path.split("?")[0].replaceAll("\\", "/").toLowerCase();
const modules = new Map(paths.map(path => {
  const source = captured[path];
  assert.equal(createHash("sha256").update(source.content).digest("hex"), source.sha256);
  return [normalize(resolve(root, path)), { path, ...source }];
}));
const fixture = "scripts/fixtures/english-reading.html";
assert.equal(createHash("sha256").update(readFileSync(resolve(root, fixture))).digest("hex"), captured[fixture].sha256);
const loaded = new Set();

export default {
  ...base,
  cacheDir: "node_modules/.vite-vocabulary-baseline",
  plugins: [{
    name: "captured-vocabulary-baseline",
    enforce: "pre",
    load(id) {
      const source = modules.get(normalize(id));
      if (!source) return;
      loaded.add(source.path);
      return source.content;
    },
    configureServer(server) {
      server.middlewares.use("/__vocabulary_baseline", (_request, response) => {
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ hashes: Object.fromEntries(paths.map(path => [path, captured[path].sha256])), loaded: [...loaded], fixtureHash: captured[fixture].sha256 }));
      });
    },
  }, ...base.plugins],
  server: { ...base.server, port: 5342 },
};
