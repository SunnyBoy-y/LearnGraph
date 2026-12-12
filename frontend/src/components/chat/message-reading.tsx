import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { ChevronDown } from "lucide-react";
import { Children, createContext, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode, type Ref } from "react";
import "./message-reading.css";

/** Rich documents rendered here contribute to the reply instead of rendering their own TOC. */
export const MessageReadingContext = createContext(false);

const headingSelector = ".message-text-block :is(h1,h2,h3,h4,h5,h6), [data-outline-heading]";
const longReplyLength = 450;
type Heading = { target: HTMLElement; title: string; level: number };

// A text token streamed into a paragraph cannot change heading labels. Track
// replacements, text inside headings and visibility changes separately.
export function affectsReplyHeadings(records: MutationRecord[]) {
  const hasHeading = (node: Node) => node instanceof Element
    && (node.matches("h1,h2,h3,h4,h5,h6,[data-outline-heading]") || node.querySelector("h1,h2,h3,h4,h5,h6,[data-outline-heading]") !== null);
  return records.some(record => {
    const target = record.target instanceof Element ? record.target : record.target.parentElement;
    if (target?.closest(headingSelector)) return true;
    if (record.type === "attributes") {
      // Adding/removing the marker can turn even a non-heading tag into a
      // chapter. Class changes matter only near a potential heading.
      return record.attributeName === "data-outline-heading" || (!!target && hasHeading(target));
    }
    return record.type === "childList"
      && [...record.addedNodes, ...record.removedNodes].some(hasHeading);
  });
}

export function readReplyOutline(body: HTMLElement) {
  const found = readHeadings(body);
  const headings = found.length >= 3 || (found.length === 2 && (
    (body.textContent ?? "").trim().length >= longReplyLength || body.offsetHeight >= 380
  )) ? found : [];
  return { headings, count: found.length };
}

export function sameHeadings(previous: Heading[], next: Heading[]) {
  return previous.length === next.length && previous.every((item, i) =>
    item.target === next[i].target && item.title === next[i].title && item.level === next[i].level);
}

export function jumpToReplyHeading(target: HTMLElement, scroll: HTMLElement | null, offset: number) {
  if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
  const behavior = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
  if (scroll) {
    scroll.scrollTo?.({ top: scroll.scrollTop + target.getBoundingClientRect().top - scroll.getBoundingClientRect().top - offset, behavior });
  } else {
    target.scrollIntoView?.({ block: "start", behavior });
  }
}

function readHeadings(body: HTMLElement): Heading[] {
  return Array.from(body.querySelectorAll<HTMLElement>(headingSelector)).flatMap(target => {
    if (target.closest('[hidden], [aria-hidden="true"], details:not([open]), .katex, .rich-doc__toc')) return [];
    // Ignore decorative text, icons and copies of formula markup used for accessibility.
    const label = target.cloneNode(true) as HTMLElement;
    label.querySelectorAll('[aria-hidden="true"], svg, .katex-html').forEach(node => node.remove());
    const title = (label.textContent ?? "").replace(/\s+/g, " ").trim();
    return title ? [{ target, title, level: Number(target.tagName.slice(1)) }] : [];
  });
}

export function MessageReading({ process, children, answerRef, managedOutline = false }: {
  process?: ReactNode;
  children: ReactNode;
  answerRef?: Ref<HTMLDivElement>;
  managedOutline?: boolean;
}) {
  const root = useRef<HTMLDivElement>(null);
  const body = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const outline = useRef<HTMLElement>(null);
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [expanded, setExpanded] = useState(false);
  const [active, setActive] = useState<HTMLElement>();

  useLayoutEffect(() => {
    const node = body.current;
    if (!node || managedOutline) return;
    let lastHeadingCount = 0;
    const collect = () => {
      const { headings: next, count } = readReplyOutline(node);
      lastHeadingCount = count;
      setHeadings(previous => sameHeadings(previous, next) ? previous : next);
      if (!next.length) setExpanded(false);
    };
    collect();
    // One update per frame across streamed patches and lazy/hydrated renderers.
    let frame = 0;
    const schedule = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; collect(); }); };
    const observer = new MutationObserver(records => {
      if (lastHeadingCount === 2 || affectsReplyHeadings(records)) schedule();
    });
    observer.observe(node, { childList: true, characterData: true, subtree: true, attributes: true, attributeFilter: ["hidden", "aria-hidden", "open", "data-outline-heading", "class"] });
    // Resize only affects the 2-heading height-threshold fallback; skip DOM
    // scans on resize for all other replies.
    const resize = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
      if (lastHeadingCount === 2) schedule();
    });
    resize?.observe(node);
    return () => { observer.disconnect(); resize?.disconnect(); cancelAnimationFrame(frame); };
  }, [managedOutline]);

  useEffect(() => {
    if (!expanded || !root.current) return;
    const row = root.current;
    const scroll = row.closest<HTMLElement>("[data-conversation-scroll]");
    const measure = () => {
      const top = scroll ? scroll.getBoundingClientRect().top + scroll.clientTop : 0;
      const bottom = scroll ? top + scroll.clientHeight : window.innerHeight;
      const bounds = row.getBoundingClientRect();
      const trigger = button.current?.getBoundingClientRect();
      // Keep the panel inside the scroller even when opened near its bottom.
      if (bounds.height > 0 && bottom > top && (bounds.bottom < top + 44 || bounds.top >= bottom)) {
        setExpanded(false);
        return;
      }
      if (trigger && outline.current && bottom > top) {
        const below = bottom - trigger.bottom - 8;
        const above = trigger.top - top - 8;
        const opensUp = below < 160 && above > below;
        outline.current.dataset.side = opensUp ? "top" : "bottom";
        outline.current.style.setProperty("--outline-panel-room", `${Math.max(0, opensUp ? above : below)}px`);
      }
      const readingLine = top + 62;
      let current = headings[0]?.target;
      for (const { target } of headings) {
        if (target.getBoundingClientRect().top <= readingLine) current = target;
      }
      setActive(current);
    };
    measure();
    let frame = 0;
    const schedule = () => { if (!frame) frame = requestAnimationFrame(() => { frame = 0; measure(); }); };
    const scrollTarget = scroll ?? window;
    scrollTarget.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      scrollTarget.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      cancelAnimationFrame(frame);
    };
  }, [expanded, headings]);

  return <MessageReadingContext.Provider value={true}>
    <div className="message-reading" ref={root}>
      {!managedOutline && headings.length > 0 && <div className="message-outline-track">
        <ReplyOutline headings={headings} active={active} expanded={expanded} onExpandedChange={setExpanded}
          onJump={target => jumpToReplyHeading(target, root.current?.closest<HTMLElement>("[data-conversation-scroll]") ?? null, 54)}
          outline={outline} button={button} />
      </div>}
      {Children.count(process) > 0 && <div className="message-reading__process">{process}</div>}
      <div className="message-reading__body" ref={node => {
        body.current = node;
        if (typeof answerRef === "function") answerRef(node);
        else if (answerRef) answerRef.current = node;
      }}>{children}</div>
    </div>
  </MessageReadingContext.Provider>;
}

export function ReplyOutline({ headings, active, expanded, onExpandedChange, onJump, outline, button }: {
  headings: Heading[];
  active?: HTMLElement;
  expanded: boolean;
  onExpandedChange: (value: boolean) => void;
  onJump: (target: HTMLElement) => void;
  outline: { current: HTMLElement | null };
  button: { current: HTMLButtonElement | null };
}) {
  useUiLocale();
  const panelId = useId();
  useEffect(() => {
    if (!expanded) return;
    const outside = (event: PointerEvent) => {
      if (event.target instanceof Node && !outline.current?.contains(event.target)) onExpandedChange(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape" && event.target instanceof Node && outline.current?.contains(event.target)) {
        event.preventDefault();
        onExpandedChange(false);
        button.current?.focus({ preventScroll: true });
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [expanded, onExpandedChange, outline, button]);

  const baseLevel = Math.min(...headings.map(item => item.level));
  return <nav className="rich-doc__toc message-outline" aria-label={translateUi("回复目录", "Response contents")} ref={outline} hidden={headings.length === 0}>
    <button className="message-outline__trigger" type="button" aria-expanded={expanded} aria-controls={panelId}
      ref={button} onClick={() => onExpandedChange(!expanded)}>
      {translateUi("目录", "Contents")} <ChevronDown size={13} aria-hidden="true" />
    </button>
    <ol id={panelId} className="message-outline__panel" hidden={!expanded}>
      {headings.map(({ target, title, level }, index) => <li key={index} style={{ "--outline-depth": Math.min(level - baseLevel, 3) } as CSSProperties}>
        <button type="button" aria-current={target === (active ?? headings[0]?.target) ? "location" : undefined}
          onClick={() => { onJump(target); onExpandedChange(false); }}>{title}</button>
      </li>)}
    </ol>
  </nav>;
}
