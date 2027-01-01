import { afterEach, describe, expect, it, vi } from "vitest";
import {
  syncComposerTextareaHeight,
  type ComposerCollapsedMetrics,
} from "./composer-height";

const TRIGGER_TEXT =
  "我们现在需要修改 DataGraph这个项目 datagraph的底层harness来自learngraph";

/**
 * Simulates the real desktop composer geometry where collapsed mode shares a
 * row with inline addons (narrower textarea + larger vertical padding) and
 * expanded mode spans the full grid row (wider textarea + smaller vertical padding).
 */
function createComposerFixture(options: {
  groupWidth?: number;
  collapsedTextareaWidth?: number;
  expandedTextareaWidth?: number;
  textWidthPx: (text: string) => number;
}) {
  const groupWidth = options.groupWidth ?? 700;
  const collapsedWidth = options.collapsedTextareaWidth ?? 460;
  const expandedWidth = options.expandedTextareaWidth ?? 680;

  const root = document.createElement("div");
  root.className = "chat-composer";
  const group = document.createElement("div");
  group.setAttribute("data-slot", "input-group");
  const textarea = document.createElement("textarea");
  textarea.className = "chat-composer__textarea";
  textarea.style.width = "100%";
  group.appendChild(textarea);
  root.appendChild(group);
  document.body.appendChild(root);

  const isExpanded = () => root.classList.contains("is-expanded");

  vi.spyOn(group, "getBoundingClientRect").mockImplementation(
    () => ({ width: groupWidth, height: 56 } as DOMRect),
  );
  vi.spyOn(textarea, "getBoundingClientRect").mockImplementation(() => {
    const inlineW = Number.parseFloat(textarea.style.width);
    const width =
      textarea.style.width.endsWith("px") && Number.isFinite(inlineW)
        ? inlineW
        : isExpanded()
          ? expandedWidth
          : collapsedWidth;
    return { width, height: 52 } as DOMRect;
  });

  const originalGetComputedStyle = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((el) => {
    if (el !== textarea) return originalGetComputedStyle(el);
    const expanded = isExpanded();
    const padTop = expanded ? "8px" : "14px";
    const padRight = expanded ? "44px" : "7px";
    const padBottom = expanded ? "4px" : "14px";
    const padLeft = expanded ? "10px" : "7px";
    return {
      paddingTop: padTop,
      paddingRight: padRight,
      paddingBottom: padBottom,
      paddingLeft: padLeft,
      getPropertyValue(prop: string) {
        if (prop === "--composer-textarea-min") return "52px";
        if (prop === "--composer-textarea-max") return "210px";
        return "";
      },
    } as CSSStyleDeclaration;
  });

  Object.defineProperty(textarea, "scrollHeight", {
    configurable: true,
    get() {
      const inlineW = Number.parseFloat(textarea.style.width);
      const boxWidth =
        textarea.style.width.endsWith("px") && Number.isFinite(inlineW)
          ? inlineW
          : isExpanded()
            ? expandedWidth
            : collapsedWidth;

      // Parse effective padding (inline override during probe vs mode default).
      let padTop = isExpanded() ? 8 : 14;
      let padRight = isExpanded() ? 44 : 7;
      let padBottom = isExpanded() ? 4 : 14;
      let padLeft = isExpanded() ? 10 : 7;
      if (textarea.style.padding) {
        const parts = textarea.style.padding
          .split(/\s+/)
          .map((token) => Number.parseFloat(token));
        if (parts.length === 4 && parts.every(Number.isFinite)) {
          [padTop, padRight, padBottom, padLeft] = parts;
        }
      }

      const contentWidth = Math.max(40, boxWidth - padLeft - padRight);
      const lines = textarea.value.split("\n").reduce((total, segment) => {
        const w = options.textWidthPx(segment);
        return total + Math.max(1, Math.ceil(w / contentWidth));
      }, 0);
      const naturalHeight = padTop + padBottom + lines * 23;
      return Math.max(52, naturalHeight);
    },
  });

  return { root, group, textarea };
}

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = "";
});

describe("syncComposerTextareaHeight", () => {
  it("scrolls a phone draft at its computed viewport cap", () => {
    const { textarea } = createComposerFixture({ textWidthPx: text => text.length * 10 });
    const styles = window.getComputedStyle(textarea);
    styles.maxHeight = '110px';
    vi.mocked(window.getComputedStyle).mockReturnValueOnce(styles);
    textarea.value = '一\n二\n三\n四\n五';
    expect(syncComposerTextareaHeight(textarea, true, null)).toMatchObject({
      expanded: true, nextHeight: 110, overflowY: 'auto',
    });
  });

  it("does not oscillate when boundary text wraps in collapsed mode but fits on one line in expanded mode", () => {
    // Trigger text is 490px wide: wraps at collapsed content width (~446px),
    // fits on 1 line at expanded content width (~626px).
    const { root, textarea } = createComposerFixture({
      textWidthPx: (text) => (text === TRIGGER_TEXT ? 490 : text.length * 10),
    });

    let metrics: ComposerCollapsedMetrics | null = null;

    // 1. Collapsed layout receives trigger text -> expands once.
    textarea.value = TRIGGER_TEXT;
    const first = syncComposerTextareaHeight(textarea, false, metrics);
    metrics = first.collapsedMetrics;
    expect(first.expanded).toBe(true);
    expect(metrics).not.toBeNull();

    // 2. React applies .is-expanded -> layout re-syncs and ResizeObserver fires.
    root.classList.add("is-expanded");
    for (let i = 0; i < 10; i += 1) {
      const next = syncComposerTextareaHeight(textarea, true, metrics);
      metrics = next.collapsedMetrics;
      expect(next.expanded).toBe(true);
      expect(next.nextHeight).toBe(52);
      expect(textarea.style.width).toBe("100%");
      expect(textarea.style.padding).toBe("");
    }
  });

  it("collapses cleanly once text is shortened comfortably below collapsed width", () => {
    const { root, textarea } = createComposerFixture({
      textWidthPx: (text) => (text === TRIGGER_TEXT ? 490 : text.length * 10),
    });

    let metrics: ComposerCollapsedMetrics | null = null;
    textarea.value = TRIGGER_TEXT;
    const expandedResult = syncComposerTextareaHeight(textarea, false, metrics);
    metrics = expandedResult.collapsedMetrics;
    expect(expandedResult.expanded).toBe(true);
    root.classList.add("is-expanded");

    // Still near the boundary (440px > 460 - 24 - 14 = 422px) -> stays expanded (hysteresis).
    textarea.value = "a".repeat(44);
    const nearBoundary = syncComposerTextareaHeight(textarea, true, metrics);
    expect(nearBoundary.expanded).toBe(true);

    // Comfortably short (200px) -> collapses cleanly and stays collapsed.
    textarea.value = "a".repeat(20);
    const collapsed = syncComposerTextareaHeight(textarea, true, metrics);
    expect(collapsed.expanded).toBe(false);

    root.classList.remove("is-expanded");
    const settled = syncComposerTextareaHeight(
      textarea,
      false,
      collapsed.collapsedMetrics,
    );
    expect(settled.expanded).toBe(false);
    expect(settled.nextHeight).toBe(52);
  });

  it("collapses immediately when cleared and stays expanded for hard newlines", () => {
    const { root, textarea } = createComposerFixture({
      textWidthPx: (text) => text.length * 10,
    });

    textarea.value = "第一行\n第二行";
    const withNewline = syncComposerTextareaHeight(textarea, false, null);
    expect(withNewline.expanded).toBe(true);

    root.classList.add("is-expanded");
    const stillNewline = syncComposerTextareaHeight(
      textarea,
      true,
      withNewline.collapsedMetrics,
    );
    expect(stillNewline.expanded).toBe(true);

    textarea.value = "";
    const cleared = syncComposerTextareaHeight(
      textarea,
      true,
      stillNewline.collapsedMetrics,
    );
    expect(cleared.expanded).toBe(false);
  });
});
