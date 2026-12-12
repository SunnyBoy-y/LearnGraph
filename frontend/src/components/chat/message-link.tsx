import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import {
  Children, isValidElement, useEffect, useRef, useState,
  type ComponentProps, type ReactNode,
} from "react";
import { ArrowUpRight, Check, Copy, Eye, Globe, MessageCircle } from "lucide-react";
import { Link, useInRouterContext } from "react-router-dom";
import { toast } from '@/lib/notifications';
import {
  Popover, PopoverAnchor, PopoverContent, PopoverTrigger,
} from "@/components/ui/popover";
import { citationHttpUrl } from "@/lib/citation-url";
import { fileStreamUrl } from "@/api/files";
import { decodeUrlForDisplay } from "@/lib/url-display";
import { cn } from "@/lib/utils";
import "./message-link.css";

function linkText(children: ReactNode): string {
  return Children.toArray(children).map((child) => {
    if (typeof child === "string" || typeof child === "number") return String(child);
    return isValidElement<{ children?: ReactNode }>(child) ? linkText(child.props.children) : "";
  }).join("");
}

export function LinkSiteIcon({ href, faviconUrl }: { href: string; faviconUrl?: string }) {
  const url = citationHttpUrl(href);
  const icon = citationHttpUrl(faviconUrl) ?? (url ? new URL("/favicon.ico", url).href : undefined);
  const [failedIcon, setFailedIcon] = useState<string>();
  return (
    <span aria-hidden="true" className="message-link-site-icon">
      {icon && failedIcon !== icon ? (
        <img alt="" src={icon} loading="lazy" referrerPolicy="no-referrer"
          onError={() => setFailedIcon(icon)} />
      ) : <Globe />}
    </span>
  );
}

type MessageLinkProps = ComponentProps<"a"> & {
  node?: unknown;
  faviconUrl?: string;
  variant?: "inline" | "result";
};

/** Normal Markdown links keep native navigation and gain an accessible URL preview. */
export function MessageLink({
  href, children, className, node: _node, faviconUrl, variant = "inline", ...props
}: MessageLinkProps) {
  useUiLocale();
  const inRouter = useInRouterContext();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const contentRef = useRef<HTMLDivElement>(null);
  const anchorRef = useRef<HTMLAnchorElement>(null);
  useEffect(() => () => {
    clearTimeout(timer.current);
    clearTimeout(copyTimer.current);
  }, []);

  const external = citationHttpUrl(href);
  const internal = typeof href === "string" && /^\/(?!\/)/.test(href) ? href : undefined;
  const text = linkText(children);
  const label = text && /%[0-9a-f]{2}/i.test(text) ? decodeUrlForDisplay(text) : children;
  if (!external) {
    if (!internal) return <span>{label}</span>;
    const fileMatch = /^\/__sandbox_file__\/([^/]+)\/([^/]+)$/.exec(internal);
    if (fileMatch) {
      return <a href={internal} className={cn("message-file-link", className)} onClick={(event) => {
        event.preventDefault();
        void fileStreamUrl(decodeURIComponent(fileMatch[1]!)).then((url) => {
          const anchor = document.createElement("a");
          anchor.href = url;
          anchor.download = decodeURIComponent(fileMatch[2]!);
          document.body.appendChild(anchor);
          anchor.click();
          anchor.remove();
        }).catch(() => toast.error(translateUi("文件下载失败", "File download failed")));
      }}>{label}</a>;
    }
    const isConversationLink = /^\/w\/[^/]+\/chat\/[^/?#]+(?:[?#]|$)/.test(internal);
    if (isConversationLink) {
      const conversationClassName = cn("message-link message-conversation-link", className);
      const content = (
        <>
          <MessageCircle aria-hidden="true" className="message-conversation-link-icon" />
          <span className="message-conversation-link-label">{label}</span>
          <ArrowUpRight aria-hidden="true" className="message-conversation-link-arrow" />
        </>
      );
      if (inRouter) {
        // Streamdown's external-link handler must not intercept local navigation.
        return (
          <Link {...props} to={internal} onClick={undefined} target={undefined} className={conversationClassName}>
            {content}
          </Link>
        );
      }
      return (
        <a {...props} href={internal} className={conversationClassName}>
          {content}
        </a>
      );
    }
    return <a {...props} href={internal} className={className}>{label}</a>;
  }

  const changeOpen = (value: boolean) => {
    clearTimeout(timer.current);
    setOpen(value);
    if (!value) setCopied(false);
  };
  const scheduleClose = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      if (!contentRef.current?.contains(document.activeElement) && document.activeElement !== anchorRef.current) {
        setOpen(false);
      }
    }, 200);
  };
  const name = text || new URL(external).hostname;
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(external);
      setCopied(true);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      toast.error(translateUi("复制失败，请选择链接后手动复制", "Copy failed. Select the link and copy it manually"));
    }
  };

  return (
    <Popover open={open} onOpenChange={changeOpen}>
      <PopoverAnchor asChild>
        <span className={cn("message-link-group", variant === "result" && "message-link-group--result")}
          onPointerEnter={(event) => {
            if (event.pointerType === "touch") return;
            clearTimeout(timer.current);
            timer.current = setTimeout(() => setOpen(true), 140);
          }}
          onPointerLeave={(event) => { if (event.pointerType !== "touch") scheduleClose(); }}
          onBlurCapture={(event) => {
            if (!event.currentTarget.contains(event.relatedTarget as Node | null)) scheduleClose();
          }}>
          <a {...props} ref={anchorRef} href={external} target="_blank" rel="noopener noreferrer"
            className={cn("message-link", className)} data-streamdown="link"
            onFocus={(event) => { changeOpen(true); props.onFocus?.(event); }}>
            <span className="message-link-label">{label}</span>
            <ArrowUpRight aria-hidden="true" className="message-link-arrow" />
          </a>
          <PopoverTrigger asChild>
            <button type="button" className="message-link-preview-button"
              aria-label={`预览链接：${name}`} title={translateUi("预览链接", "Preview link")}
              onPointerDown={() => clearTimeout(timer.current)}
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                changeOpen(true);
              }}>
              <Eye aria-hidden="true" />
            </button>
          </PopoverTrigger>
        </span>
      </PopoverAnchor>
      <PopoverContent ref={contentRef} className="message-link-preview" aria-label={translateUi("链接预览", "Link preview")}
        side="top" align="start" sideOffset={8} collisionPadding={16}
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onPointerEnter={() => clearTimeout(timer.current)}
        onPointerLeave={(event) => { if (event.pointerType !== "touch") scheduleClose(); }}
        onFocusCapture={() => clearTimeout(timer.current)}
        onBlurCapture={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null)) scheduleClose();
        }}>
        <LinkSiteIcon href={external} faviconUrl={faviconUrl} />
        <a href={external} target="_blank" rel="noopener noreferrer" className="message-link-preview-url"
          title={decodeUrlForDisplay(external)}>
          <span>{decodeUrlForDisplay(external)}</span>
          <ArrowUpRight aria-hidden="true" />
        </a>
        <button type="button" className="message-link-copy" onClick={() => void copy()}
          aria-label={copied ? translateUi("已复制链接", "Link copied") : translateUi("复制链接", "Copy link")} title={copied ? translateUi("已复制", "Copied") : translateUi("复制链接", "Copy link")}>
          {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        </button>
        <span className="sr-only" role="status">{copied ? translateUi("链接已复制", "Link copied") : ""}</span>
      </PopoverContent>
    </Popover>
  );
}
