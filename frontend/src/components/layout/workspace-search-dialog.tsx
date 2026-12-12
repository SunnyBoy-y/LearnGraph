import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useRef, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { ArrowUpRight, FileText, LoaderCircle, MessageCircle, Search, X } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { searchWorkspace, type WorkspaceSearchHit, type WorkspaceSearchKind } from "@/api/workspace-search";
import { workspaceQueryKey } from "@/lib/query-keys";
import "./workspace-search-dialog.css";

const filters: [WorkspaceSearchKind, string][] = [["all", "全部"], ["session", "会话"], ["message", "消息"], ["file", "文件"]];
const labels = { get session() { return translateUi("会话", "Conversation") }, message: "消息", get file() { return translateUi("文件", "File") } };

function Highlight({ text, query }: { text: string; query: string }) {
  if (!query) return text;
  const result = [];
  let start = 0;
  let index = text.toLowerCase().indexOf(query.toLowerCase());
  while (index !== -1) {
    result.push(text.slice(start, index), <mark key={index}>{text.slice(index, index + query.length)}</mark>);
    start = index + query.length;
    index = text.toLowerCase().indexOf(query.toLowerCase(), start);
  }
  result.push(text.slice(start));
  return result;
}

export function WorkspaceSearchDialog({ open, onOpenChange, workspaceId, onNavigate }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  workspaceId: string;
  onNavigate?: () => void;
}) {
  // Mount a fresh search session on every open; closed dialogs do no requests.
  return <Dialog open={open} onOpenChange={onOpenChange}>
    {open && <WorkspaceSearchContent workspaceId={workspaceId} onClose={() => onOpenChange(false)} onNavigate={onNavigate} />}
  </Dialog>;
}

function WorkspaceSearchContent({ workspaceId, onClose, onNavigate }: { workspaceId: string; onClose: () => void; onNavigate?: () => void }) {
  useUiLocale();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [composing, setComposing] = useState(false);
  const [kind, setKind] = useState<WorkspaceSearchKind>("all");
  const [active, setActive] = useState(-1);
  const resultsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (composing) return;
    const timer = window.setTimeout(() => setDebouncedQuery(query.trim()), 250);
    return () => window.clearTimeout(timer);
  }, [query, composing]);
  const waiting = composing || query.trim() !== debouncedQuery;
  const search = useInfiniteQuery({
    queryKey: workspaceQueryKey(workspaceId, "workspace-search", debouncedQuery, kind),
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) => searchWorkspace(debouncedQuery, kind, pageParam, signal),
    getNextPageParam: (page) => page.has_more ? page.next_offset : undefined,
    staleTime: 0,
    gcTime: 0,
    retry: 1,
    enabled: !waiting,
  });
  const items = waiting ? [] : search.data?.pages.flatMap((page) => page.items) ?? [];
  const busy = waiting || search.isPending;
  function select(hit: WorkspaceSearchHit) {
    onClose();
    if (hit.kind === "file") {
      navigate(`/w/${workspaceId}/documents/${encodeURIComponent(hit.id)}`);
    } else {
      navigate(`/w/${workspaceId}/chat/${encodeURIComponent(hit.session_id ?? hit.id)}`, {
        state: hit.kind === "message" ? { targetMessageId: hit.id } : null,
      });
    }
    onNavigate?.();
  }
  function moveActive(direction: number) {
    if (!items.length) return;
    const next = active < 0 ? (direction > 0 ? 0 : items.length - 1) : (active + direction + items.length) % items.length;
    setActive(next);
    resultsRef.current?.querySelectorAll<HTMLButtonElement>("[data-search-result]")[next]?.scrollIntoView?.({ block: "nearest" });
  }
  return <DialogContent className="workspace-search-dialog" showCloseButton={false}>
    <DialogTitle className="sr-only">{translateUi("搜索工作区", "Search workspace")}</DialogTitle>
    <DialogDescription className="sr-only">{translateUi("搜索文件、会话、会话内容、会话 ID 或消息 ID。使用方向键选择，回车打开。", "Search files, conversations, messages or IDs. Use arrow keys to select and Enter to open.")}</DialogDescription>
    <div className="workspace-search-input-row">
      <Search aria-hidden="true" />
      <input autoFocus aria-label={translateUi("搜索文件、会话、消息或 ID", "Search files, conversations, messages or IDs")} placeholder={translateUi("搜索文件、会话、消息或 ID…", "Search files, conversations, messages or IDs…")}
        maxLength={240} value={query} onChange={(event) => { setQuery(event.target.value); setActive(-1); }}
        onCompositionStart={() => setComposing(true)} onCompositionEnd={() => setComposing(false)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault(); moveActive(event.key === "ArrowDown" ? 1 : -1);
          } else if (event.key === "Enter" && items.length && !busy) {
            event.preventDefault(); select(items[active < 0 || active >= items.length ? 0 : active]);
          }
        }} />
      {query && <button type="button" aria-label={translateUi("清空搜索", "Clear search")} onClick={() => { setQuery(""); setActive(-1); }}><X /></button>}
      <button type="button" aria-label={translateUi("关闭搜索", "Close search")} onClick={onClose}><X /></button>
    </div>
    <div className="workspace-search-filters" aria-label={translateUi("搜索范围", "Search scope")}>
      {filters.map(([value, label]) => <button key={value} type="button" aria-pressed={kind === value}
        onClick={() => { setKind(value); setActive(-1); }}>{label}</button>)}
    </div>
    <div className="workspace-search-results" ref={resultsRef} aria-busy={busy}>
      <p className="workspace-search-heading">{query.trim() ? translateUi("搜索结果", "Search results") : kind === "file" ? translateUi("搜索文件", "Search files") : kind === "message" ? translateUi("搜索消息", "Search messages") : translateUi("最近会话", "Recent chats")}</p>
      {busy ? <div className="workspace-search-empty" role="status"><LoaderCircle className="animate-spin" />{translateUi("正在搜索…", "Searching…")}</div>
        : search.isError && !search.data ? <div className="workspace-search-empty" role="alert">{translateUi("搜索暂时不可用", "Search unavailable")}<button onClick={() => void search.refetch()}>{translateUi("重试", "Retry")}</button></div>
        : !items.length ? <div className="workspace-search-empty" role="status">{query.trim() ? translateUi("没有找到相关结果", "No related results found") : kind === "file" || kind === "message" ? translateUi("输入关键词开始搜索", "Enter keywords to search") : translateUi("暂无最近会话", "No recent conversations")}<span>{query.trim() ? translateUi("试试其他关键词，或粘贴完整的会话 / 消息 ID", "Try different keywords or paste a full conversation / message ID") : kind === "file" || kind === "message" ? translateUi("支持名称、正文关键词和 ID", "Search names, content keywords and IDs") : translateUi("开始一段对话后，可以在这里快速找到它", "Your conversations will appear here once you start chatting")}</span></div>
        : <ul aria-label={translateUi("搜索结果", "Search results")}>
          {items.map((hit, index) => <li key={`${hit.kind}:${hit.id}`}>
            <button type="button" data-search-result aria-current={index === active ? "true" : undefined}
              className="workspace-search-result" onClick={() => select(hit)} onFocus={() => setActive(index)}>
              {hit.kind === "file" ? <FileText aria-hidden="true" /> : <MessageCircle aria-hidden="true" />}
              <span className="workspace-search-result-text">
                <span className="workspace-search-result-title"><Highlight text={hit.title} query={debouncedQuery} /></span>
                {hit.snippet && <span className="workspace-search-result-snippet"><Highlight text={hit.snippet} query={debouncedQuery} /></span>}
              </span>
              {query.trim() && <span className="workspace-search-result-kind">{labels[hit.kind]}</span>}
              <ArrowUpRight className="workspace-search-result-arrow" aria-hidden="true" />
            </button>
          </li>)}
        </ul>}
      {!busy && search.hasNextPage && <button type="button" className="workspace-search-more"
        disabled={search.isFetchingNextPage} onClick={() => void search.fetchNextPage()}>
        {search.isFetchingNextPage ? translateUi("加载中…", "Loading…") : search.isFetchNextPageError ? translateUi("加载失败，点击重试", "Failed to load. Click to retry") : translateUi("加载更多", "Load more")}
      </button>}
    </div>
    <div className="workspace-search-footer"><span>{translateUi("搜索当前工作区", "Search this workspace")}</span><span><kbd>↑</kbd><kbd>↓</kbd> {translateUi("选择", "Select")} <kbd>↵</kbd> {translateUi("打开", "Open")} <kbd>Esc</kbd> {translateUi("关闭", "Close")}</span></div>
  </DialogContent>;
}
