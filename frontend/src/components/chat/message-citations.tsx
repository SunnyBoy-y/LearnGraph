import { getLocale as uiLocale } from '@/lib/i18n';
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { createContext, useContext, useMemo, useRef, useState, type ComponentProps } from "react";
import { useNavigate, useParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { ExternalLink, FileText } from "lucide-react";
import { Citation, type CitationSource } from "@/components/chat/citation";
import { MessageLink } from "@/components/chat/message-link";
import { MarkdownOrderedList, MarkdownUnorderedList } from "@/components/chat/markdown-search-results";
import { MarkdownTaskCheckbox, MarkdownTaskListItem } from "@/components/chat/interactive-control-list";
import { citationHttpUrl } from "@/lib/citation-url";
import { MessageResponse } from "@/components/ai-elements/message";
import type { CodeHighlightMode } from "@/components/ai-elements/lazy-streamdown";
import { IncrementalMarkdown } from "@/components/ai-elements/incremental-markdown";
import { Source, Sources, SourcesContent, SourcesTrigger } from "@/components/ai-elements/sources";
import { PreviewableMarkdownPre, type MarkdownPreProps } from "@/components/chat/html-code-preview";
import { listSessionFiles } from "@/api/files";
import { useAuth } from "@/features/auth/auth-context-value";
import {
  documentHref,
  isDocumentCitationHref,
  isWebCitationHref,
  parseDocumentCitationHref,
  parseWebCitationHref,
  rewriteAllCitations,
} from "@/lib/document-citations";
import { decodeUrlForDisplay } from "@/lib/url-display";
import { cn } from "@/lib/utils";
import type { MessagePart } from "@/types/sessions";
import { type PartData, safeHref } from "./message-part-data";
import { EmptyPart } from "./message-part-fields";

type SourceItem = {
  title: string;
  href: string;
  fileId: string;
  filename: string;
  locator: string;
  chunkId: string;
  quote: string;
  isDocument: boolean;
  index?: number;
  /** Optional provider thumbnail (http(s) only). Display reference, not proxied. */
  imageUrl?: string;
  siteName?: string;
  faviconUrl?: string;
  publishedAt?: string;
};

function collectSourceItems(data: PartData, workspaceId: string): SourceItem[] {
  const rawItems = Array.isArray(data?.results)
    ? data.results
    : Array.isArray(data?.sources)
      ? data.sources
      : [];
  return rawItems.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const record = item as Record<string, unknown>;
    const fileId = typeof record.file_id === "string" ? record.file_id : "";
    const filename =
      typeof record.filename === "string"
        ? record.filename
        : typeof record.title === "string"
          ? record.title.split(" · ")[0] || record.title
          : "";
    const locator = typeof record.locator === "string" ? record.locator : "";
    const chunkId = typeof record.chunk_id === "string" ? record.chunk_id : "";
    const quote = typeof record.quote === "string" ? record.quote : "";
    const title =
      typeof record.title === "string" && record.title.trim()
        ? record.title
        : filename
          ? `${filename}${locator ? ` · ${locator}` : ""}`
          : fileId
            ? `文档 ${fileId.slice(0, 8)}`
            : "";
    const documentPath = fileId
      ? documentHref(workspaceId, fileId, {
          chunkId: chunkId || undefined,
          locator: locator || undefined,
        })
      : "";
    const href = documentPath || citationHttpUrl(
      typeof (record.url ?? record.href) === "string" ? String(record.url ?? record.href) : undefined,
    );
    if (!title || !href) return [];
    const index =
      typeof record.index === "number" && Number.isFinite(record.index)
        ? record.index
        : undefined;
    const imageUrl =
      typeof record.image_url === "string" && record.image_url.trim()
        ? safeHref(record.image_url)
        : "";
    return [
      {
        title,
        href,
        fileId,
        filename: filename || title,
        locator,
        chunkId,
        quote,
        isDocument: Boolean(fileId),
        index,
        ...(imageUrl ? { imageUrl } : {}),
        siteName: [record.site_name, record.siteName, record.source_name, record.publisher]
          .find((value): value is string => typeof value === "string" && Boolean(value.trim())),
        faviconUrl: [record.favicon_url, record.favicon, record.icon]
          .map((value) => typeof value === "string" ? citationHttpUrl(value) : undefined)
          .find(Boolean),
        publishedAt: [record.published_at, record.published_date, record.publishedDate, record.date]
          .find((value): value is string => typeof value === "string" && Boolean(value.trim())),
      },
    ];
  });
}

/** Display-only deduplication for the source list.

Keeps the first occurrence of each (title, href) pair so the rendered list
cannot carry duplicate children with identical React keys. This is display
scoped on purpose: the citation lookup (``buildCitationLookup``) must keep the
full original list so in-text citation numbers keep pointing at the right
sources even when the backend returned the same page twice.
 */
function dedupeSourceItemsForDisplay(items: SourceItem[]): SourceItem[] {
  const seen = new Set<string>();
  const deduped: SourceItem[] = [];
  for (const item of items) {
    const key = `${item.title}\u0000${item.href}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  return deduped;
}

export function SourceListPart({ data }: { data: PartData }) {
  useUiLocale();
  const { workspaceId } = useAuth();
  const navigate = useNavigate();
  const items = useMemo(
    () => dedupeSourceItemsForDisplay(collectSourceItems(data, workspaceId)),
    [data, workspaceId],
  );

  if (!items.length) return <EmptyPart>{translateUi("服务端没有返回可访问的来源。", "The server did not return an accessible source.")}</EmptyPart>;
  return (
    <Sources className="message-sources" defaultOpen={false}>
      <SourcesTrigger count={items.length}>
        <span>{translateUi("参考了", "Referenced ")} {items.length} {translateUi("个来源", " sources")}</span>
      </SourcesTrigger>
      <SourcesContent>
        {items.map((item) =>
          item.isDocument ? (
            <button
              className="message-source-item"
              key={`${item.href}-${item.locator}`}
              onClick={() => navigate(item.href)}
              type="button"
            >
              <FileText className="size-3.5 flex-none" />
              <span className="min-w-0">
                <strong className="block truncate font-medium">{item.filename}</strong>
                {item.locator ? (
                  <small className="block truncate text-[10px] text-muted-foreground">
                    {item.locator}
                  </small>
                ) : null}
                {item.quote ? (
                  <small className="mt-0.5 line-clamp-2 block text-[11px] leading-4 text-muted-foreground">
                    {item.quote}
                  </small>
                ) : null}
              </span>
              <ExternalLink className="ml-auto size-3.5 flex-none opacity-60" />
            </button>
          ) : item.imageUrl ? (
            <a
              className="message-source-item"
              href={item.href}
              key={`${item.title}-${item.href}`}
              rel="noreferrer"
              target="_blank"
            >
              <img
                alt=""
                className="size-8 flex-none rounded object-cover"
                loading="lazy"
                referrerPolicy="no-referrer"
                src={item.imageUrl}
              />
              <span className="min-w-0">
                <strong className="block truncate font-medium">{item.title}</strong>
                <small className="block truncate font-mono text-[10px] text-muted-foreground">
                  {decodeUrlForDisplay(item.href)}
                </small>
              </span>
              <ExternalLink className="ml-auto size-3.5 flex-none opacity-60" />
            </a>
          ) : (
            <Source
              href={item.href}
              key={`${item.title}-${item.href}`}
              title={item.title}
            />
          ),
        )}
      </SourcesContent>
    </Sources>
  );
}

type CitationLookup = {
  byFileId: Map<string, SourceItem[]>;
  byWebIndex: Map<number, SourceItem>;
  webIndexes: Set<number>;
};

// Streamdown memoizes unchanged Markdown blocks. Context lets late source
// metadata reach their citations without remounting text or an open card.
const CitationLookupContext = createContext<CitationLookup | null>(null);

function buildCitationLookup(
  parts: MessagePart[] | undefined,
  workspaceId: string,
): CitationLookup {
  const byFileId = new Map<string, SourceItem[]>();
  const byWebIndex = new Map<number, SourceItem>();
  const webIndexes = new Set<number>();
  if (!parts) return { byFileId, byWebIndex, webIndexes };
  let webOrdinal = 0;
  for (const part of parts) {
    if (part.type !== "source_list") continue;
    const items = collectSourceItems(part.data, workspaceId);
    for (const item of items) {
      if (item.fileId) {
        const list = byFileId.get(item.fileId) ?? [];
        list.push(item);
        byFileId.set(item.fileId, list);
        continue;
      }
      if (!item.href) continue;
      webOrdinal += 1;
      const index =
        typeof item.index === "number" && item.index >= 1 ? item.index : webOrdinal;
      if (!byWebIndex.has(index)) {
        byWebIndex.set(index, { ...item, index });
        webIndexes.add(index);
      }
    }
  }
  return { byFileId, byWebIndex, webIndexes };
}

/** Source-list parts retain object identity while text deltas arrive. Reusing
 * this lookup keeps the streaming markdown renderer and its link components
 * stable instead of rebuilding its parser on every text update. */
function useCitationLookup(
  parts: MessagePart[] | undefined,
  workspaceId: string,
): CitationLookup {
  const cache = useRef<{
    workspaceId: string;
    sourceParts: MessagePart[];
    lookup: CitationLookup;
  } | null>(null);
  const sourceParts = (parts ?? []).filter((part) => part.type === "source_list");
  const current = cache.current;
  const unchanged =
    current?.workspaceId === workspaceId &&
    current.sourceParts.length === sourceParts.length &&
    current.sourceParts.every((part, index) => part === sourceParts[index]);
  if (!unchanged) {
    cache.current = {
      workspaceId,
      sourceParts,
      lookup: buildCitationLookup(sourceParts, workspaceId),
    };
  }
  return cache.current!.lookup;
}

function DocumentCitation({
  fileId,
  locators,
}: {
  fileId: string;
  locators: string;
}) {
  useUiLocale();
  const lookup = useContext(CitationLookupContext)!;
  const { workspaceId } = useAuth();
  const sources = lookup.byFileId.get(fileId) ?? [];
  const preferred = sources.find((item) =>
    item.locator && locators &&
    (locators.includes(item.locator) || item.locator.includes(locators.split(/[、,，]/)[0] ?? "")),
  ) ?? sources[0];
  const filename = preferred?.filename || preferred?.title || translateUi("引用文档", "Referenced document");
  const href = documentHref(workspaceId, fileId, {
    chunkId: preferred?.chunkId || undefined,
    locator: preferred?.locator || locators || undefined,
  });
  return (
    <Citation sources={[{
      id: fileId, url: href, title: filename, siteName: filename,
      kind: "document", locator: locators || preferred?.locator,
    }]} />
  );
}

function WebCitation({ indexes }: { indexes: number[] }) {
  const lookup = useContext(CitationLookupContext)!;
  const sources: CitationSource[] = indexes.map((index) => {
    const item = lookup.byWebIndex.get(index);
    return {
      id: String(index),
      url: item?.href ?? "",
      title: item?.title || `来源 ${index} 不可用`,
      siteName: item?.siteName,
      faviconUrl: item?.faviconUrl,
      publishedAt: item?.publishedAt,
    };
  });
  return <Citation sources={sources} />;
}

export function TextWithCitations({
  content,
  siblingParts,
  className,
  codeHighlight = "shiki",
  streaming = false,
  streamEpoch,
  safeDocument = false,
}: {
  content: string;
  siblingParts?: MessagePart[];
  className?: string;
  codeHighlight?: CodeHighlightMode;
  streaming?: boolean;
  streamEpoch?: object;
  safeDocument?: boolean;
}) {
  useUiLocale();
  const { workspaceId } = useAuth();
  const { sessionId } = useParams();
  const sessionFiles = useQuery({
    queryKey: ["workspaces", workspaceId, "sessions", sessionId, "files"],
    queryFn: () => listSessionFiles(sessionId!),
    enabled: Boolean(sessionId && sessionId !== "new" && /(?<!!)\[[^\]\n]+\]\(\s*sandbox:/i.test(content)),
    staleTime: 10_000,
  });
  const lookup = useCitationLookup(siblingParts, workspaceId);
  const { markdown } = useMemo(() => {
    const resolved = content.replace(/(?<!!)\[([^\]\n]+)\]\(\s*sandbox:([^)\s]+)\s*\)/gi, (match, label: string, rawPath: string) => {
      const path = rawPath.replace(/^\.?\//, "");
      const artifact = [...(siblingParts ?? [])].reverse().find((part) =>
        part.type === "sandbox_artifact" &&
        part.data?.path === path &&
        typeof part.data.file_id === "string" &&
        part.data.size_bytes !== 0
      );
      const sessionFile = sessionFiles.data?.find((file) => file.path === path && file.file_id && file.size_bytes !== 0);
      const fileId = artifact?.data?.file_id ?? sessionFile?.file_id;
      return fileId ? `[${label}](/__sandbox_file__/${encodeURIComponent(String(fileId))}/${encodeURIComponent(path.split("/").pop() || "download")})` : match;
    });
    return rewriteAllCitations(resolved, lookup.webIndexes, streaming);
  }, [content, lookup.webIndexes, sessionFiles.data, siblingParts, streaming]);

  const components = useMemo<ComponentProps<typeof MessageResponse>["components"]>(
    () => ({
      a: ({ href, children, ...props }) => {
        if (isDocumentCitationHref(href)) {
          const parsed = parseDocumentCitationHref(href ?? "");
          if (parsed) {
            return (
              <DocumentCitation
                fileId={parsed.fileId}
                locators={parsed.locators}
              />
            );
          }
        }
        if (isWebCitationHref(href)) {
          const parsed = parseWebCitationHref(href ?? "");
          if (parsed) {
            return <WebCitation indexes={parsed.indexes} />;
          }
        }
        return <MessageLink {...props} href={href}>{children}</MessageLink>;
      },
      ol: MarkdownOrderedList,
      ul: MarkdownUnorderedList,
      li: MarkdownTaskListItem,
      input: MarkdownTaskCheckbox,
      img: ({ src, alt, ...props }) => {
        if (safeDocument) return <span>{alt}</span>;
        if (
          typeof src === "string" &&
          src.toLowerCase().startsWith("sandbox:")
        ) {
          // Inline-downloaded image markers are replaced by real image parts
          // once the turn finalizes; render a subtle placeholder meanwhile so
          // the stream never shows a broken-image icon.
          return (
            <span
              aria-label={alt ?? translateUi("图片加载中", "Loading image")}
              className="inline-flex h-24 w-44 items-center justify-center rounded-lg border border-dashed border-muted bg-muted/30 px-3 text-xs text-muted-foreground"
            >
              {translateUi("正在嵌入图片…", "Embedding image…")}
            </span>
          );
        }
        const imgClassName = typeof props.className === "string" ? props.className : undefined;
        return <img alt={alt} src={src} {...props} className={cn("max-w-full h-auto", imgClassName)} />;
      },
      pre: (props: MarkdownPreProps) => safeDocument ? <pre className={props.className}>{props.children}</pre> : <PreviewableMarkdownPre {...props} />,
    }),
    [safeDocument, uiLocale()],
  );

  // A replay can mark already-rendered text as streaming before its first
  // text delta. Keep the settled tree (and its open citations) during that
  // metadata-only update. Activate incremental rendering on the first text
  // change and retain it through completion.
  const [settledText, setSettledText] = useState<string | null>(
    () => streaming && !safeDocument ? null : content,
  );
  const useIncremental = !safeDocument && (
    settledText === null || (streaming && content !== settledText)
  );
  if (!safeDocument && settledText !== null) {
    if (useIncremental) setSettledText(null);
    else if (!streaming && content !== settledText) setSettledText(content);
  }

  return (
    <CitationLookupContext.Provider value={lookup}>
      <div className={cn("message-text-block", className)}>
        <div data-message-selectable-text>
          {useIncremental ? (
            <IncrementalMarkdown
              codeHighlight="plain"
              components={components}
              epoch={streamEpoch}
              text={markdown}
            />
          ) : (
            <MessageResponse
              className={cn("min-w-0", className)}
              skipHtml={safeDocument || undefined}
              codeHighlight={codeHighlight}
              components={components}
            >
              {markdown}
            </MessageResponse>
          )}
        </div>
      </div>
    </CitationLookupContext.Provider>
  );
}
