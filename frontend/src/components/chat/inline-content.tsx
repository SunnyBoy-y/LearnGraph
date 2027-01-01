import { Fragment, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Ellipsis } from "lucide-react";

import { useContextMenu } from "@/components/shared/context-menu";
import type { ContextTarget, MenuAction } from "@/components/shared/context-actions";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuPortal, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { cn } from "@/lib/utils";
import "./inline-content.css";
import "./unified-artifact-card.css";

type ContentActionBase = {
  id: string;
  label: string;
  ariaLabel?: string;
  icon?: ReactNode;
  disabled?: boolean;
};

type ContentCommand = ContentActionBase & { onSelect: () => void; children?: never };
export type ContentAction = ContentCommand | (ContentActionBase & { children: ContentCommand[]; onSelect?: never });

export function toMenuAction({ onSelect, children, ...action }: ContentAction): MenuAction {
  return children ? { ...action, children: children.map(toMenuAction) } : { ...action, run: onSelect };
}

function menuItems(items: ContentAction[], className?: string) {
  return items.map((action) => action.children ? (
    <DropdownMenuSub key={action.id}>
      <DropdownMenuSubTrigger className={className} disabled={action.disabled}>{action.icon}{action.label}</DropdownMenuSubTrigger>
      <DropdownMenuPortal><DropdownMenuSubContent>{menuItems(action.children)}</DropdownMenuSubContent></DropdownMenuPortal>
    </DropdownMenuSub>
  ) : (
    <DropdownMenuItem key={action.id} className={className} disabled={action.disabled} onSelect={action.onSelect}>
      {action.icon}{action.label}
    </DropdownMenuItem>
  ));
}

function ContentActionDropdown({ action, children }: {
  action: Extract<ContentAction, { children: ContentCommand[] }>;
  children: ReactNode;
}) {
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>{children}</DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-auto" aria-label={action.ariaLabel ?? action.label}>
        {menuItems(action.children)}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function ContentActions({ title, actions = [], more = [], inline = false, keepVisible = false, target }: {
  title: string;
  target?: ContextTarget;
  actions?: ContentAction[];
  more?: ContentAction[];
  inline?: boolean;
  keepVisible?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const contextMenu = useContextMenu();
  const unified = target && contextMenu.open;
  if (!actions.length && !more.length) return null;
  return (
    <div className={cn("inline-content__actions", inline && "inline-content__actions--floating")} role="group" aria-label={`${title} 操作`} data-visible={keepVisible || open ? "true" : undefined}>
      {actions.map((action) => {
        const button = (
          <Button className="inline-content__primary" data-expand-trigger={action.id === "fullscreen" ? "" : undefined} aria-label={action.ariaLabel ?? action.label} title={action.label} disabled={action.disabled} onClick={action.onSelect} size="xs" type="button" variant="ghost">
            {action.icon}<span>{action.label}</span>{action.children && <ChevronDown className="size-3" aria-hidden="true" />}
          </Button>
        );
        return action.children ? <ContentActionDropdown key={action.id} action={action}>{button}</ContentActionDropdown> : <Fragment key={action.id}>{button}</Fragment>;
      })}
      {(inline || more.length > 0) && (unified ? (
        <Button {...contextMenu.trigger(target)} className={cn("inline-content__more", !more.length && "inline-content__more--touch")} aria-label={`更多操作：${title}`} size="icon-xs" type="button" variant="ghost"><Ellipsis className="size-4" /></Button>
      ) : (
        <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
          <DropdownMenuTrigger asChild>
            <Button className={cn("inline-content__more", !more.length && "inline-content__more--touch")} aria-label={`更多操作：${title}`} size="icon-xs" type="button" variant="ghost">
              <Ellipsis className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" side={inline ? "top" : "bottom"} className="w-auto">
            {inline && menuItems(actions, "inline-content__touch-item")}
            {menuItems(more)}
          </DropdownMenuContent>
        </DropdownMenu>
      ))}
    </div>
  );
}

export function InlineContent({ title, label, mode = "inline", as: Root = "section", className, stageClassName, observeSize = true, caption, icon, metadata, actions, more, sourceOpen, children, overlay, ...attributes }: {
  title: string;
  label?: string;
  mode?: "inline" | "artifact";
  as?: "section" | "figure" | "div";
  className?: string;
  stageClassName?: string;
  observeSize?: boolean;
  caption?: ReactNode;
  icon?: ReactNode;
  metadata?: string;
  actions?: ContentAction[];
  more?: ContentAction[];
  sourceOpen?: boolean;
  children: ReactNode;
  overlay?: ReactNode;
} & Partial<Record<`data-${string}`, string>>) {
  const stageRef = useRef<HTMLDivElement>(null);
  const inline = mode === "inline";
  const contextMenu = useContextMenu();
  const menuActions = [...(actions ?? []), ...(more ?? [])];
  const target: ContextTarget | undefined = menuActions.length ? {
    kind: attributes["data-artifact-type"] === "magic-card" ? "magic-card" : "artifact",
    id: attributes["data-artifact-canonical-id"] ?? title, title, description: metadata,
    actions: () => menuActions.map(toMenuAction),
  } : undefined;
  useLayoutEffect(() => {
    const stage = stageRef.current;
    const scroll = stage?.closest<HTMLElement>("[data-conversation-scroll]");
    const canvas = scroll?.closest<HTMLElement>(".chat-canvas-page");
    if (!observeSize || !inline || !stage || !scroll || !canvas || typeof ResizeObserver === "undefined") return;
    // Only compensate for changes already above the reading position; the
    // conversation's own follow-to-bottom policy governs everything below it.
    let height = stage.offsetHeight;
    const observer = new ResizeObserver(() => {
      const next = stage.offsetHeight;
      const delta = next - height;
      height = next;
      if (!delta) return;
      const pageScroll = getComputedStyle(scroll).overflowY === "visible";
      const scroller = pageScroll ? document.scrollingElement : scroll;
      const edge = pageScroll ? 0 : scroll.getBoundingClientRect().top + scroll.clientTop;
      const { bottom } = stage.getBoundingClientRect();
      if (scroller && scroller.scrollTop > 0 && Math.min(bottom, bottom - delta) <= edge) {
        scroller.scrollTop += delta;
      }
    });
    observer.observe(stage);
    return () => observer.disconnect();
  }, [inline, observeSize]);
  return (
    <Root {...attributes} {...contextMenu.bind(target)} aria-label={label ?? title} className={cn("inline-content", inline ? "inline-content--inline" : "unified-artifact-card unified-artifact-card--artifact", className)} data-display-mode={mode} data-source-open={sourceOpen ? "true" : undefined}>
      {!inline && (
        <header className="unified-artifact-card__header">
          <div className="unified-artifact-card__identity">
            {icon && <span aria-hidden="true">{icon}</span>}
            <div className="unified-artifact-card__titles">
              <strong className="unified-artifact-card__title">{title}</strong>
              {metadata && <span className="unified-artifact-card__meta">{metadata}</span>}
            </div>
          </div>
          <ContentActions title={title} actions={actions} more={more} target={target} />
        </header>
      )}
      <div className={cn("inline-content__stage", stageClassName)} ref={stageRef}>
        {inline && <ContentActions title={title} actions={actions} more={more} target={target} inline keepVisible={sourceOpen} />}
        {children}
      </div>
      {caption && (Root === "figure" ? <figcaption>{caption}</figcaption> : <div className="inline-content__caption">{caption}</div>)}
      {overlay}
    </Root>
  );
}
