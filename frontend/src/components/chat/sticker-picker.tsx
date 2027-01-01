import { isEnglish, tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Smile, Search, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { FrimousseEmojiData } from '@blocknote/core/emoji-data';
import { getStickerPipeline, searchStickers, type Sticker } from '@/api/stickers';
import { adaptivePollInterval } from '@/lib/network-quality';
import { useAuth } from '@/features/auth/auth-context-value';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover';
import { Sheet, SheetClose, SheetContent, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import { ComposerSheetBody } from './composer-sheet-body';
import { StickerImage } from './sticker-image';
import { StickerAnalysisDialog } from './sticker-analysis-dialog';

const commonEmojis = [
  ['开心', '😀'], ['微笑', '😊'], ['大笑', '😂'], ['喜欢', '😍'], ['思考', '🤔'], ['惊讶', '😮'],
  ['难过', '🥺'], ['哭泣', '😢'], ['庆祝', '🎉'], ['赞', '👍'], ['鼓掌', '👏'], ['感谢', '🙏'],
  ['支持', '❤️'], ['加油', '💪'], ['灵感', '💡'], ['完成', '✅'], ['挥手', '👋'], ['闪亮', '✨'],
] as const;

type EmojiItem = { emoji: string; label: string };
const kaomoji = [
  ['开心', '(＾▽＾)'], ['微笑', '(｡･ω･｡)'], ['可爱', '(๑•̀ㅂ•́)و✧'], ['谢谢', '(人´∀`)'],
  ['加油', '٩(ˊᗜˋ*)و'], ['鼓掌', '(ﾉ◕ヮ◕)ﾉ*:･ﾟ✧'], ['害羞', '(⁄ ⁄•⁄ω⁄•⁄ ⁄)'], ['思考', '(・・?)'],
  ['惊讶', '(⊙_⊙)'], ['难过', '(｡•́︿•̀｡)'], ['哭泣', '(╥﹏╥)'], ['拥抱', '(づ｡◕‿‿◕｡)づ'],
  ['挥手', '(￣▽￣)ノ'], ['得意', '(￣▽￣)✧'], ['无奈', '¯\\_(ツ)_/¯'], ['睡觉', '(－_－) zzZ'],
] as const;

export function StickerPicker({
  onSelect,
  onInsertText,
  disabled = false,
  open: controlledOpen,
  onOpenChange,
  triggerClassName,
  hideTrigger = false,
  phone = false,
}: {
  onSelect: (sticker: Sticker) => void;
  onInsertText: (text: string) => void;
  disabled?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  triggerClassName?: string;
  hideTrigger?: boolean;
  phone?: boolean;
}) {
  useUiLocale();
  const auth = useAuth();
  const [internalOpen, setInternalOpen] = useState(false);
  const open = controlledOpen ?? internalOpen;
  const setOpen = (next: boolean) => {
    if (controlledOpen === undefined) setInternalOpen(next);
    onOpenChange?.(next);
  };
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openedFromTrigger = useRef(false);
  const selectionPendingRef = useRef(false);
  const openRef = useRef(open);
  openRef.current = open;
  const [tab, setTab] = useState<'stickers' | 'emoji' | 'kaomoji'>(phone ? 'emoji' : 'stickers');
  const [query, setQuery] = useState('');
  const [analyzing, setAnalyzing] = useState<Sticker | null>(null);
  const [emojiData, setEmojiData] = useState<FrimousseEmojiData | null>(null);
  const [emojiCategory, setEmojiCategory] = useState<number | 'frequent'>('frequent');
  const [previewEmoji, setPreviewEmoji] = useState<{ emoji: string; label: string } | null>(null);
  const english = isEnglish();
  useEffect(() => {
    if (!open || tab !== 'emoji') return;
    let cancelled = false;
    void import('@blocknote/core/emoji-data')
      .then(({ loadFrimousseData }) => loadFrimousseData(english ? 'en' : 'zh'))
      .then(data => {
        if (!cancelled) setEmojiData(data);
      })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [english, open, tab]);
  const emojiCategories = useMemo(() => {
    const frequent = { id: 'frequent' as const, label: translateUi("常用", "Frequent") };
    if (!emojiData) return [frequent];
    return [frequent, ...emojiData.categories.map(c => ({ id: c.index, label: c.label }))];
  }, [emojiData]);
  const visibleEmojis = useMemo<EmojiItem[]>(() => {
    const q = query.trim().toLowerCase();
    if (!emojiData) {
      return commonEmojis
        .filter(([name, text]) => !q || `${name} ${text}`.toLowerCase().includes(q))
        .map(([name, text]) => ({ emoji: text, label: name }));
    }
    if (q) {
      const matched: EmojiItem[] = [];
      for (const [name, text] of commonEmojis) {
        if (`${name} ${text}`.toLowerCase().includes(q)) matched.push({ emoji: text, label: name });
      }
      const seen = new Set(matched.map(item => item.emoji));
      for (const item of emojiData.emojis) {
        if (seen.has(item.emoji)) continue;
        const haystack = `${item.label} ${item.tags.join(' ')} ${item.emoji}`.toLowerCase();
        if (haystack.includes(q)) {
          matched.push({ emoji: item.emoji, label: item.label });
          if (matched.length >= 120) break;
        }
      }
      return matched;
    }
    if (emojiCategory === 'frequent') {
      const frequentList: EmojiItem[] = commonEmojis.map(([name, text]) => ({ emoji: text, label: name }));
      const seen = new Set(frequentList.map(item => item.emoji));
      for (const item of emojiData.emojis) {
        if (item.category === 0 && !seen.has(item.emoji)) {
          frequentList.push({ emoji: item.emoji, label: item.label });
          if (frequentList.length >= 63) break;
        }
      }
      return frequentList;
    }
    return emojiData.emojis
      .filter(item => item.category === emojiCategory)
      .map(item => ({ emoji: item.emoji, label: item.label }));
  }, [emojiCategory, emojiData, query]);
  const result = useQuery({ queryKey: ['stickers', auth.workspaceId, auth.userId, 'search', query], queryFn: () => searchStickers(query), enabled: open && tab === 'stickers', staleTime: 5000 });
  const pipeline = useQuery({ queryKey: ['stickers', auth.workspaceId, auth.userId, 'pipeline'], queryFn: getStickerPipeline, enabled: open && tab === 'stickers', refetchInterval: () => adaptivePollInterval(open && tab === 'stickers' ? 3000 : false) });
  const items = kaomoji;
  const trigger = (
      <Button
        ref={triggerRef}
        aria-hidden={hideTrigger || undefined}
        aria-label={translateUi("选择表情包", "Select sticker pack")}
        title={translateUi('表情与颜文字', 'Stickers & emoticons')}
        className={hideTrigger ? "chat-composer__hidden-anchor" : (triggerClassName ? `chat-composer__sticker size-8 shrink-0 ${triggerClassName}` : "chat-composer__sticker size-8 shrink-0")}
        disabled={disabled}
        onClick={() => { openedFromTrigger.current = true; }}
        size="icon"
        tabIndex={hideTrigger ? -1 : undefined}
        type="button"
        variant="ghost"
      >
        <Smile className="size-[18px]" />
      </Button>
  );
  const restoreFocus = (event: Event) => {
    if (openRef.current) { event.preventDefault(); return; }
    const returnToMenu = phone && !openedFromTrigger.current;
    openedFromTrigger.current = false;
    if (!selectionPendingRef.current && !returnToMenu) return;
    event.preventDefault();
    const selector = selectionPendingRef.current ? 'textarea' : '.chat-composer__add';
    selectionPendingRef.current = false;
    triggerRef.current?.closest('form')?.querySelector<HTMLElement>(selector)?.focus({ preventScroll: true });
  };
  const insert = (text: string) => {
    selectionPendingRef.current = true;
    setOpen(false);
    onInsertText(text);
  };
  const content = <>
      <div className="mb-3 flex items-center justify-between gap-2">
        <span className={phone ? 'text-lg font-semibold' : 'text-sm font-medium'}>{translateUi("表情", "Sticker")}</span>
        <div className="ml-auto flex min-w-0 flex-wrap gap-x-3 gap-y-1">
          <Link className="text-xs text-muted-foreground hover:text-foreground" onClick={() => setOpen(false)} to={`/w/${auth.workspaceId}/settings/conversation#sticker-market`}>{translateUi("表情市场", "Sticker market")}</Link>
          <Link className="text-xs text-muted-foreground hover:text-foreground" onClick={() => setOpen(false)} to={`/w/${auth.workspaceId}/settings/conversation#stickers`}>{translateUi("管理与导入", "Manage & import")}</Link>
        </div>
        {phone && <SheetClose aria-label={translateUi('关闭', 'Close')} className="grid size-11 shrink-0 place-items-center"><X size={20} /></SheetClose>}
      </div>
      <div aria-label={translateUi("表情分类", "Sticker categories")} className="mb-3 flex gap-1" role="group">{([['stickers', translateUi("表情包", "Stickers")], ['emoji', '小表情'], ['kaomoji', '颜文字']] as const).map(([value, label]) => <Button aria-pressed={tab === value} className="h-8" key={value} onClick={() => { setTab(value); setQuery(''); }} size="sm" type="button" variant={tab === value ? 'secondary' : 'ghost'}>{label}</Button>)}</div>
      <div className="relative"><Search aria-hidden="true" className="absolute left-2.5 top-2.5 size-4 text-muted-foreground" /><Input aria-label={tab === 'stickers' ? translateUi("搜索表情包", "Search sticker packs") : translateUi("搜索表情", "Search stickers")} className="pl-9" onChange={event => setQuery(event.target.value)} placeholder={translateUi("搜索心情、配字或场景", "Search moods, captions or contexts")} value={query} /></div>
      {tab === 'stickers' ? <>
        <div className="mt-3 grid max-h-64 grid-cols-4 gap-1 overflow-y-auto">
          {result.data?.candidates.map(sticker => { const job = pipeline.data?.assets?.find(entry => entry.sticker_id === sticker.id); return <button aria-label={`${sticker.needs_description ? translateUi("分析表情", "Analyze sticker") : translateUi("添加表情", "Add sticker")}：${sticker.name}`} className="flex min-h-20 min-w-0 flex-col items-center rounded-lg p-2 hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring" key={sticker.id} onClick={() => { selectionPendingRef.current = !sticker.needs_description; setOpen(false); if (sticker.needs_description) setAnalyzing(sticker); else onSelect(sticker); }} title={sticker.needs_description ? translateUi("点击分析画面、配字和使用场景", "Analyze the image, caption and context") : sticker.semantics.description} type="button"><StickerImage alt={sticker.name} className="size-12" id={sticker.id} poster version={sticker.content_hash} /><span className="mt-1 max-w-full truncate text-[11px] text-muted-foreground">{sticker.name}</span>{sticker.needs_description ? <span className="mt-0.5 text-[10px] text-primary">{job?.status === 'queued' || job?.status === 'leased' ? translateUi("分析中…", "Analyzing…") : job?.status === 'failed' ? translateUi("失败 · 点击重试", "Failed · Click to retry") : translateUi("待分析 · 点击识别", "Not analyzed · Click to analyze")}</span> : null}</button>; })}
        </div>
        {result.isPending ? <p className="py-4 text-center text-xs text-muted-foreground">{translateUi("正在加载表情…", "Loading stickers…")}</p> : result.error ? <p className="py-4 text-xs text-destructive" role="alert">{translateUi("表情加载失败，请重新打开重试。", "Stickers failed to load. Reopen to retry.")}</p> : result.data?.candidates.length === 0 ? <p className="py-4 text-center text-xs text-muted-foreground">{translateUi("没有找到合适的表情，试试其他关键词。", "No matching stickers. Try other keywords.")}</p> : null}
        <Link className="mt-2 block text-[10px] text-muted-foreground underline" onClick={() => setOpen(false)} to={`/w/${auth.workspaceId}/settings/conversation#sticker-market`}>{translateUi("素材来源、署名与许可", "Sources, attribution & licenses")}</Link>
      </> : tab === 'emoji' ? <>
        {!query.trim() && emojiCategories.length > 1 ? (
          <div aria-label={translateUi("小表情分类", "Emoji categories")} className="mt-2.5 flex gap-1 overflow-x-auto pb-1" role="tablist">
            {emojiCategories.map(cat => (
              <button
                aria-selected={emojiCategory === cat.id}
                className={`shrink-0 rounded-md px-2 py-1 text-[11px] transition-colors ${emojiCategory === cat.id ? 'bg-secondary font-medium text-foreground' : 'text-muted-foreground hover:bg-muted hover:text-foreground'}`}
                key={String(cat.id)}
                onClick={() => setEmojiCategory(cat.id)}
                role="tab"
                type="button"
              >{cat.label}</button>
            ))}
          </div>
        ) : null}
        <div className="mt-2 max-h-56 overflow-y-auto pr-0.5">
          {visibleEmojis.length ? (
            <div className="grid grid-cols-7 gap-0.5">
              {visibleEmojis.map((item, idx) => (
                <button
                  aria-label={`插入小表情：${item.label}`}
                  className="flex h-10 items-center justify-center rounded-md text-xl hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring"
                  key={`${item.emoji}:${idx}`}
                  onClick={() => insert(item.emoji)}
                  onFocus={() => setPreviewEmoji({ emoji: item.emoji, label: item.label })}
                  onMouseEnter={() => setPreviewEmoji({ emoji: item.emoji, label: item.label })}
                  title={item.label}
                  type="button"
                >{item.emoji}</button>
              ))}
            </div>
          ) : <p className="py-4 text-center text-xs text-muted-foreground">{translateUi("没有找到匹配的小表情。", "No matching emojis.")}</p>}
        </div>
        {!phone && <div className="mt-2 flex h-7 items-center gap-2 border-t border-border/60 pt-1.5 text-xs text-muted-foreground">
          {previewEmoji ? <>
            <span className="text-base leading-none">{previewEmoji.emoji}</span>
            <span className="truncate text-foreground">{previewEmoji.label}</span>
          </> : <span>{translateUi("悬停或选择小表情可查看含义", "Hover an emoji to preview its meaning")}</span>}
        </div>}
      </> : <div className="mt-3 grid max-h-64 grid-cols-2 gap-1 overflow-y-auto">
        {items.filter(([name, text]) => `${name} ${text}`.toLowerCase().includes(query.trim().toLowerCase())).map(([name, text]) => <button aria-label={`插入颜文字：${name}`} className="min-h-12 rounded-lg p-2 text-sm hover:bg-muted focus-visible:outline-2 focus-visible:outline-ring" key={text} onClick={() => insert(text)} title={name} type="button">{text}</button>)}
      </div>}
  </>;
  return <>{phone ? <Sheet open={open} onOpenChange={setOpen}>
    <SheetTrigger asChild>{trigger}</SheetTrigger>
    <SheetContent side="bottom" className="composer-sheet composer-stickers-sheet" showCloseButton={false} aria-describedby={undefined} onCloseAutoFocus={restoreFocus}>
      <SheetTitle className="sr-only">{translateUi('表情与颜文字', 'Stickers & emoticons')}</SheetTitle>
      <ComposerSheetBody onDismiss={() => setOpen(false)}>{content}</ComposerSheetBody>
    </SheetContent>
  </Sheet> : <Popover open={open} onOpenChange={setOpen}>
    <PopoverTrigger asChild>{trigger}</PopoverTrigger>
    <PopoverContent align="start" className="w-[min(22rem,calc(100vw-2rem))] p-3" side="top" onCloseAutoFocus={restoreFocus}>
      {content}
    </PopoverContent>
  </Popover>}<StickerAnalysisDialog onClose={() => setAnalyzing(null)} onSelect={onSelect} sticker={analyzing} /></>;
}
