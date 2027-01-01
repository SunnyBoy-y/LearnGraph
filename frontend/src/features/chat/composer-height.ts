export interface ComposerCollapsedMetrics {
  /** Horizontal space occupied by inline addons/padding outside the textarea while collapsed. */
  chromeWidth: number;
  /** Computed padding shorthand captured while the textarea is in collapsed layout. */
  padding: string;
}

export interface SyncComposerHeightResult {
  nextHeight: number;
  overflowY: "auto" | "hidden";
  expanded: boolean;
  collapsedMetrics: ComposerCollapsedMetrics | null;
}

const COLLAPSE_WIDTH_HYSTERESIS_PX = 24;

export function syncComposerTextareaHeight(
  el: HTMLTextAreaElement,
  currentlyExpanded: boolean,
  previousCollapsedMetrics: ComposerCollapsedMetrics | null,
): SyncComposerHeightResult {
  const styles = window.getComputedStyle(el);
  // The phone cap is a clamp() of the visible viewport. CSS resolves max-height
  // to pixels, while the custom property still contains the unevaluated clamp.
  const maxHeight =
    Number.parseFloat(styles.maxHeight) || Number.parseFloat(styles.getPropertyValue("--composer-textarea-max")) || 210;
  const minHeight =
    Number.parseFloat(styles.getPropertyValue("--composer-textarea-min")) || 52;
  const group = el.closest<HTMLElement>("[data-slot='input-group']");
  const groupWidth = group ? group.getBoundingClientRect().width : 0;

  let collapsedMetrics = previousCollapsedMetrics;
  if (!currentlyExpanded) {
    const textareaWidth = el.getBoundingClientRect().width;
    if (groupWidth > 0 && textareaWidth > 0) {
      const padding = `${styles.paddingTop} ${styles.paddingRight} ${styles.paddingBottom} ${styles.paddingLeft}`.trim();
      collapsedMetrics = {
        chromeWidth: Math.max(0, groupWidth - textareaWidth),
        padding,
      };
    }
  }

  // Collapse first so scrollHeight reflects full content, including soft wraps.
  el.style.height = "0px";
  const contentHeight = el.scrollHeight;
  const nextHeight = Math.min(maxHeight, Math.max(minHeight, contentHeight));
  const overflowY: "auto" | "hidden" =
    contentHeight > maxHeight + 1 ? "auto" : "hidden";

  let expanded: boolean;
  if (!el.value) {
    expanded = false;
  } else if (el.value.includes("\n")) {
    expanded = true;
  } else if (contentHeight > minHeight + 1) {
    expanded = true;
  } else if (!currentlyExpanded) {
    expanded = false;
  } else if (!collapsedMetrics || groupWidth <= 0) {
    // Stay expanded until cleared if we have never measured the collapsed geometry.
    expanded = true;
  } else {
    // Probe whether the text fits on one line at the narrower collapsed width
    // (minus a hysteresis margin) so collapsing cannot immediately re-wrap and
    // oscillate between collapsed and expanded layouts.
    const probeWidth = Math.floor(
      groupWidth - collapsedMetrics.chromeWidth - COLLAPSE_WIDTH_HYSTERESIS_PX,
    );
    if (probeWidth <= 0) {
      expanded = true;
    } else {
      const prevWidth = el.style.width;
      const prevWidthPriority = el.style.getPropertyPriority("width");
      const prevPadding = el.style.padding;
      const prevPaddingPriority = el.style.getPropertyPriority("padding");

      el.style.setProperty("width", `${probeWidth}px`, "important");
      if (collapsedMetrics.padding) {
        el.style.setProperty("padding", collapsedMetrics.padding, "important");
      }
      el.style.height = "0px";
      const collapsedContentHeight = el.scrollHeight;

      if (prevWidth) {
        el.style.setProperty("width", prevWidth, prevWidthPriority);
      } else {
        el.style.removeProperty("width");
      }
      if (prevPadding) {
        el.style.setProperty("padding", prevPadding, prevPaddingPriority);
      } else {
        el.style.removeProperty("padding");
      }

      expanded = collapsedContentHeight > minHeight + 1;
    }
  }

  el.style.height = `${nextHeight}px`;
  el.style.overflowY = overflowY;

  return {
    nextHeight,
    overflowY,
    expanded,
    collapsedMetrics,
  };
}
