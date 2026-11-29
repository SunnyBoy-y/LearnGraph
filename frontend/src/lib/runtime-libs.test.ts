import { describe, expect, it } from "vitest";

import {
  buildRuntimeImportMap,
  isAnimatedPreviewHtml,
  isHeavy3DPreviewHtml,
} from "./runtime-libs";
import {
  PREVIEW_CONTROL_SHIM,
  sandboxedHtmlPreviewDocument,
} from "./sandboxed-html-preview";
import {
  extractCommitPayloadFromHtml,
  streamingHtmlShellDocument,
} from "./streaming-html-runtime";

describe("offline runtime library import map & Magic Card lifecycle", () => {
  it("injects host-owned Import Map with absolute local URLs before other scripts", () => {
    const html = `<!doctype html><html><head>
      <script type="importmap">{"imports":{"three":"https://evil.cdn/three.js"}}</script>
    </head><body>
      <script type="module">import * as THREE from "three"; console.log(THREE);</script>
    </body></html>`;
    const output = sandboxedHtmlPreviewDocument(html, {
      runtimeLibsOrigin: "http://127.0.0.1:5173",
    });
    const doc = new DOMParser().parseFromString(output, "text/html");
    const importMaps = doc.querySelectorAll('script[type="importmap"]');
    expect(importMaps).toHaveLength(1);

    const parsed = JSON.parse(importMaps[0].textContent || "{}");
    expect(parsed.imports.three).toBe(
      "http://127.0.0.1:5173/api/v1/runtime-libs/three/0.186.1/build/three.module.js",
    );
    expect(parsed.imports["three/addons/"]).toBe(
      "http://127.0.0.1:5173/api/v1/runtime-libs/three/0.186.1/examples/jsm/",
    );
    expect(parsed.imports.echarts).toContain("/api/v1/runtime-libs/echarts/");
    expect(parsed.imports.d3).toContain("/api/v1/runtime-libs/d3/");
    expect(parsed.imports["matter-js"]).toContain("/api/v1/runtime-libs/matter-js/");
    expect(parsed.imports.p5).toContain("/api/v1/runtime-libs/p5/");

    // Import Map must precede every other script in <head>.
    const firstScript = doc.head.querySelector("script");
    expect(firstScript?.getAttribute("type")).toBe("importmap");
  });

  it("keeps offline CSP scoped only to local runtime origin while blocking connect-src", () => {
    const output = sandboxedHtmlPreviewDocument("<div>offline 3d</div>", {
      offline: true,
      runtimeLibs: true,
      runtimeLibsOrigin: "http://127.0.0.1:5173",
    });
    const doc = new DOMParser().parseFromString(output, "text/html");
    const csp = doc.querySelector('meta[http-equiv="Content-Security-Policy"]')?.getAttribute("content") || "";
    expect(csp).toContain("script-src 'unsafe-inline' http://127.0.0.1:5173");
    expect(csp).toContain("connect-src 'none'");
    expect(csp).toContain("frame-src 'none'");
  });

  it("injects Import Map into streaming HTML shell and strips author importmaps on commit", () => {
    const shell = streamingHtmlShellDocument({
      runtimeLibsOrigin: "http://127.0.0.1:5173",
    });
    const doc = new DOMParser().parseFromString(shell, "text/html");
    const importMap = doc.head.querySelector('script[type="importmap"]');
    expect(importMap).not.toBeNull();
    expect(importMap?.textContent).toContain("/api/v1/runtime-libs/three/");

    const commit = extractCommitPayloadFromHtml(
      `<script type="importmap">{"imports":{"three":"https://cdn.example/three.js"}}</script>` +
      `<script type="module">import * as THREE from "three";</script>`,
    );
    expect(commit.scripts).toHaveLength(1);
    expect(commit.scripts[0].type).toBe("module");
  });

  it("includes WebGL dispose and mobile runtime hints in PREVIEW_CONTROL_SHIM", () => {
    expect(PREVIEW_CONTROL_SHIM).toContain("preview.dispose");
    expect(PREVIEW_CONTROL_SHIM).toContain("learngraph:preview-dispose");
    expect(PREVIEW_CONTROL_SHIM).toContain("WEBGL_lose_context");
    expect(PREVIEW_CONTROL_SHIM).toContain("window.__lgRuntime");
  });

  it("detects heavy 3D / animated preview HTML without flagging static cards", () => {
    expect(isHeavy3DPreviewHtml('<script type="module">import * as THREE from "three";</script>')).toBe(true);
    expect(isHeavy3DPreviewHtml("<p>普通静态卡片</p>")).toBe(false);
    expect(isAnimatedPreviewHtml("<script>requestAnimationFrame(loop)</script>")).toBe(true);
    expect(isAnimatedPreviewHtml("<svg><circle r='10'/></svg>")).toBe(false);
    expect(Object.keys(buildRuntimeImportMap("http://127.0.0.1:5173").imports)).toContain("three");
  });
});
