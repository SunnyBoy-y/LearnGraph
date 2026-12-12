import { useLayoutEffect, useRef, useState } from "react";
import { affectsReplyHeadings, jumpToReplyHeading, readReplyOutline, ReplyOutline, sameHeadings } from "./message-reading";

type Headings = ReturnType<typeof readReplyOutline>["headings"];
const switchMargin = 12;
const minReadingOffset = 108;

/** One outline per main chat, anchored to the canvas rather than the message log. */
export function ConversationReplyOutline({ sessionId }: { sessionId: string }) {
  const layer = useRef<HTMLDivElement>(null);
  const outline = useRef<HTMLElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const scroller = useRef<HTMLElement | null>(null);
  const jumpOffset = useRef(minReadingOffset);
  const [headings, setHeadings] = useState<Headings>([]);
  const [active, setActive] = useState<HTMLElement>();
  const [expanded, setExpanded] = useState(false);

  useLayoutEffect(() => {
    const host = layer.current;
    const canvas = host?.parentElement;
    const scroll = canvas?.querySelector<HTMLElement>("[data-conversation-scroll]");
    const content = scroll?.querySelector<HTMLElement>(".chat-messages-content");
    if (!host || !canvas || !scroll || !content) return;
    scroller.current = scroll;
    const toolbar = canvas.closest(".workspace-main")?.querySelector<HTMLElement>(":scope > .workspace-topbar");
    const dock = canvas.querySelector<HTMLElement>(".chat-composer-dock");
    let frame = 0;
    let currentRow: HTMLElement | undefined;
    let nearEnd = false;
    let found: Headings = [];
    let dirty = true;
    let headingCount = 0;
    let rows: HTMLElement[] | undefined;
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure(); });
    };
    const updateHeadings = () => { dirty = true; schedule(); };
    const replyChanges = new MutationObserver(records => {
      if (headingCount === 2 || affectsReplyHeadings(records)) dirty = true;
      schedule(); // Even prose can move an existing heading vertically.
    });
    const rowChanges = new MutationObserver(() => { rows = undefined; schedule(); });
    rowChanges.observe(content, { childList: true });

    const measure = () => {
      const canvasBox = canvas.getBoundingClientRect();
      const scrollBox = scroll.getBoundingClientRect();
      const top = scrollBox.top + scroll.clientTop;
      const dockTop = dock?.getBoundingClientRect().top;
      const bottom = Math.min(top + scroll.clientHeight, dockTop !== undefined && dockTop > top ? dockTop : Infinity);
      const toolbarBottom = toolbar ? Math.max(0, toolbar.getBoundingClientRect().bottom - canvasBox.top) : 44;
      // 10px between the global controls and the 32px outline trigger.
      const triggerBottom = canvasBox.top + toolbarBottom + 42;
      host!.style.setProperty("--outline-toolbar-bottom", `${toolbarBottom}px`);
      host!.style.setProperty("--outline-panel-room", `${Math.max(0, bottom - triggerBottom - 12)}px`);
      const readingLine = Math.min(bottom, Math.max(top + minReadingOffset, triggerBottom + 16));
      // Keep the clicked heading just above the chapter detection line.
      jumpOffset.current = Math.max(0, readingLine - scrollBox.top - 4);

      let nextRow: HTMLElement | undefined;
      let nearest = Infinity;
      const maxScroll = scroll.scrollHeight - scroll.clientHeight;
      // The last short reply may not reach the reading line before the scroll limit.
      nearEnd = maxScroll > 2 && maxScroll - scroll.scrollTop <= (nearEnd ? 18 : 6);
      // Message mounts are direct children in normal, top-to-bottom column
      // flow. Find the viewport's first possible row without measuring old
      // off-screen messages every time a token arrives or the user scrolls.
      rows ??= Array.from(content.children).filter((child): child is HTMLElement =>
        child instanceof HTMLElement && child.hasAttribute("data-message-mount-id"));
      let start = 0;
      let end = rows.length;
      while (start < end) {
        const mid = (start + end) >>> 1;
        if (rows[mid].getBoundingClientRect().bottom <= top) start = mid + 1;
        else end = mid;
      }
      for (let i = start; i < rows.length; i++) {
        const child = rows[i];
        const box = child.getBoundingClientRect();
        if (box.top >= bottom) break;
        if (box.height <= 0) continue;
        if (nearEnd) {
          nextRow = child;
          continue;
        }
        // Give the current row a small advantage around gaps and boundaries.
        const distance = Math.max(box.top - readingLine, readingLine - box.bottom, 0)
          - (child === currentRow ? switchMargin : 0);
        if (distance < nearest) {
          nearest = distance;
          nextRow = child;
        }
      }
      if (nextRow !== currentRow) {
        replyChanges.disconnect();
        currentRow = nextRow;
        if (nextRow) replyChanges.observe(nextRow, {
          childList: true, subtree: true, characterData: true, attributes: true,
          attributeFilter: ["hidden", "aria-hidden", "open", "data-outline-heading", "class"],
        });
        dirty = true;
      }
      if (dirty) {
        dirty = false;
        const body = currentRow?.querySelector<HTMLElement>(".message-reading__body");
        const result = body ? readReplyOutline(body) : undefined;
        headingCount = result?.count ?? 0;
        const next = result?.headings ?? [];
        found = next;
        setHeadings(previous => sameHeadings(previous, next) ? previous : next);
        if (next.length === 0) setExpanded(false);
      }
      let chapter = found[0]?.target;
      for (const { target } of found) {
        if (target.getBoundingClientRect().top <= readingLine) chapter = target;
      }
      setActive(chapter);
    };

    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
      if (headingCount === 2) dirty = true;
      schedule();
    });
    for (const node of [canvas, scroll, content, toolbar, dock]) if (node) resize?.observe(node);
    scroll.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", updateHeadings);
    setExpanded(false);
    measure();
    return () => {
      rowChanges.disconnect();
      replyChanges.disconnect();
      resize?.disconnect();
      scroll.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", updateHeadings);
      cancelAnimationFrame(frame);
      scroller.current = null;
    };
  }, [sessionId]);

  return <div className="conversation-reply-outline" ref={layer}>
    <ReplyOutline headings={headings} active={active} expanded={expanded} onExpandedChange={setExpanded}
      onJump={target => jumpToReplyHeading(target, scroller.current, jumpOffset.current)} outline={outline} button={button} />
  </div>;
}
