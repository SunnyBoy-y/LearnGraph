import { useMemo, useState } from "react";
import { BookOpen, Check, ChevronLeft, ChevronRight, Copy, Search, X } from "lucide-react";
import { useCopyFeedback } from "@/components/shared/copy-feedback";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { tx, useI18n } from "@/lib/i18n";
import type { PaperExcerpt } from "@/types/papers";

function physicalPage(excerpt: PaperExcerpt) {
  if (!/^page:[1-9]\d*$/.test(excerpt.locator)) return null;
  const page = Number(excerpt.locator.slice(5));
  return Number.isSafeInteger(page) ? page : null;
}

function paperPageUrl(url: string, excerpt: PaperExcerpt) {
  try {
    const target = new URL(url);
    const page = physicalPage(excerpt);
    if (!["http:", "https:"].includes(target.protocol) || page === null) return undefined;
    target.hash = `page=${page}`;
    return target.href;
  } catch { return undefined; }
}

type ExcerptProps = { excerpt: PaperExcerpt; url: string; title: string; hash: string };

export function PaperExcerptView({ excerpt, url, title, hash }: ExcerptProps) {
  useI18n();
  const destination = paperPageUrl(url, excerpt);
  const page = physicalPage(excerpt);
  const label = page === null ? tx("原文片段", "Source excerpt") : tx(`第 ${page} 页`, `Page ${page}`);
  const { copy, copied } = useCopyFeedback(`${hash}:${excerpt.locator}`);
  return <section className="min-w-0 space-y-3 py-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      {destination ? <a className="text-sm underline underline-offset-4" href={destination} rel="noreferrer" target="_blank">{label}</a> : <span className="text-sm">{label}</span>}
      <Button type="button" size="sm" variant="ghost" onClick={() => void copy(`“${excerpt.content}”\n${title}\n${excerpt.locator}\n${destination ?? url}\nSHA-256: ${hash}`)}>
        {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}{copied ? tx("已复制", "Copied") : tx("复制原文与引用", "Copy excerpt and citation")}
      </Button>
    </div>
    <p data-paper-excerpt className="whitespace-pre-wrap break-words text-sm leading-7">{excerpt.content}</p>
  </section>;
}

type ReaderProps = Omit<ExcerptProps, "excerpt"> & { excerpts: PaperExcerpt[]; truncated?: boolean; notice?: string };

export function PaperExcerptReader(props: ReaderProps) {
  return <ExcerptReader key={`${props.url}:${props.hash}`} {...props} />;
}

function ExcerptReader({ excerpts, url, title, hash, truncated, notice }: ReaderProps) {
  useI18n();
  const [query, setQuery] = useState("");
  const [preferred, setPreferred] = useState("");
  const pages = useMemo(() => excerpts.filter(excerpt => physicalPage(excerpt) !== null)
    .sort((left, right) => physicalPage(left)! - physicalPage(right)!), [excerpts]);
  const term = query.trim().toLocaleLowerCase();
  const matches = useMemo(() => pages.filter(excerpt => !term || excerpt.content.toLocaleLowerCase().includes(term)), [pages, term]);
  const selectedIndex = Math.max(0, matches.findIndex(excerpt => excerpt.locator === preferred));
  const selected = matches[selectedIndex];
  function navigate(index: number) { if (matches[index]) setPreferred(matches[index].locator); }

  return <section aria-label={tx("正文片段阅读器", "Paper excerpt reader")} className="min-w-0 space-y-3 border-t pt-3">
    <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground"><BookOpen className="size-4" /><span className="font-medium text-foreground">{tx("正文片段", "Body excerpts")}</span><span>{pages.length} {tx("页有片段", "pages with excerpts")}</span>{truncated ? <span className="text-amber-700 dark:text-amber-400">{tx("内容已截断", "Content truncated")}</span> : null}</div>
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <div className="relative min-w-0 basis-44 grow"><Search className="pointer-events-none absolute left-2.5 top-2.5 size-4 text-muted-foreground" /><Input type="search" aria-label={tx("搜索正文片段", "Search body excerpts")} placeholder={tx("搜索正文片段", "Search body excerpts")} className="h-9 pl-8 pr-9" value={query} maxLength={500} onChange={event => setQuery(event.target.value)} />{query ? <Button type="button" size="icon-sm" variant="ghost" className="absolute right-0.5 top-0.5" title={tx("清除搜索", "Clear search")} aria-label={tx("清除片段搜索", "Clear excerpt search")} onClick={() => setQuery("")}><X className="size-3.5" /></Button> : null}</div>
      <div className="flex items-center gap-1">
        <Button type="button" size="icon-sm" variant="ghost" title={tx("上一片段", "Previous excerpt")} aria-label={tx("上一片段", "Previous excerpt")} disabled={!selected || selectedIndex === 0} onClick={() => navigate(selectedIndex - 1)}><ChevronLeft className="size-4" /></Button>
        <Select value={selected?.locator ?? ""} onValueChange={setPreferred} disabled={!selected}>
          <SelectTrigger aria-label={tx("跳转到物理页", "Go to physical page")} className="h-8 w-28"><SelectValue placeholder={tx("无匹配", "No matches")} /></SelectTrigger>
          <SelectContent>{matches.map(excerpt => <SelectItem key={excerpt.locator} value={excerpt.locator}>{tx(`第 ${physicalPage(excerpt)} 页`, `Page ${physicalPage(excerpt)}`)}</SelectItem>)}</SelectContent>
        </Select>
        <Button type="button" size="icon-sm" variant="ghost" title={tx("下一片段", "Next excerpt")} aria-label={tx("下一片段", "Next excerpt")} disabled={!selected || selectedIndex >= matches.length - 1} onClick={() => navigate(selectedIndex + 1)}><ChevronRight className="size-4" /></Button>
      </div>
    </div>
    {term ? <p role="status" className="text-xs text-muted-foreground">{matches.length} / {pages.length} {tx("页匹配", "pages match")}</p> : null}
    <div className="max-h-[min(60dvh,36rem)] min-w-0 overflow-y-auto overscroll-contain pr-2 [overflow-wrap:anywhere]" key={selected ? `${selected.locator}:${term}` : "empty"}>
      {selected ? <PaperExcerptView excerpt={selected} url={url} title={title} hash={hash} /> : <p role="status" className="py-6 text-center text-sm text-muted-foreground">{tx("没有匹配的正文片段", "No matching body excerpts")}</p>}
    </div>
    {notice ? <p className="break-words text-xs leading-5 text-muted-foreground">{notice}</p> : null}
  </section>;
}
