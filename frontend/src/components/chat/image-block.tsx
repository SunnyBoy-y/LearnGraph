import { useState, type ReactNode } from "react";
import { ImageOff } from "lucide-react";
import { saveFileToLibrary } from "@/api/files";
import { useFileStreamUrl } from "@/hooks/use-file-stream-url";
import type { ImageBlockAspectRatio, ImageBlockItem, ImageBlockLayout, MediaItem } from "@/lib/stream-ui";
import { ImageLightbox } from "./image-lightbox";
import { SvgIllustration } from "./svg-illustration";
import "./image-block.css";

export type ImageFollowUp = (fileId: string, title: string) => void | Promise<void>;
const initialCount = { gallery: 3, bento: 3, comparison: 2, figure: 1, thumbnail: 1, image_text: 2 };
const reasons: Record<string, string> = {
  no_results: "未找到相关图片", search_failed: "图片检索失败", download_failed: "候选图片暂时无法获取",
  timeout: "图片检索超时", disabled: "本轮未开启联网检索", provider_unavailable: "尚未配置图片搜索",
  capacity: "图片任务繁忙", storage_failed: "图片暂时无法保存",
};
type Slot = Partial<ImageBlockItem> & { id: string };

function ImageTile({ slot, pending, onOpen }: { slot: Slot; pending: boolean; onOpen: (src: string) => void }) {
  // Never hotlink result URLs from the message. The server-validated cached file is the preview.
  const { source, failed: ticketFailed } = useFileStreamUrl(slot.media?.file_id ?? undefined);
  const [failed, setFailed] = useState(false);
  const title = slot.media?.title || slot.alt || slot.title || "检索图片";
  const waiting = pending || (Boolean(slot.media?.file_id) && !source && !ticketFailed);
  if (!source || ticketFailed || failed) return (
    <div className="lg-image-block__tile lg-image-block__placeholder" role="status" aria-busy={waiting && !failed && !ticketFailed}>
      {!waiting || failed || ticketFailed ? <><ImageOff aria-hidden="true" />{reasons[slot.resource_reason || ""] || "图片暂时无法加载"}</> : <span className="sr-only">正在加载图片…</span>}
    </div>
  );
  return <button type="button" className="lg-image-block__tile" aria-label={`放大图片：${title}`} onClick={() => onOpen(source)}>
    <img src={source} alt={title} loading="lazy" decoding="async" referrerPolicy="no-referrer" onError={() => setFailed(true)} />
  </button>;
}

function ImageViewer({ media, src, close, onFollowUp, canSave }: { media: MediaItem; src: string; close: () => void; onFollowUp?: ImageFollowUp; canSave: boolean }) {
  const [notice, setNotice] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const title = media.title || "检索图片";
  async function save() {
    if (!media.file_id || saving || saved) return;
    setSaving(true);
    try { await saveFileToLibrary(media.file_id); setSaved(true); setNotice("已保存到文件库"); }
    catch { setNotice("保存失败，请重试"); }
    finally { setSaving(false); }
  }
  return <ImageLightbox open src={src} alt={title} dialogTitle={title} onOpenChange={(open) => { if (!open) close(); }} actions={<>
    <a href={media.url} target="_blank" rel="noopener noreferrer">原图</a>
    {media.source_url && <a href={media.source_url} target="_blank" rel="noopener noreferrer">来源网页</a>}
    <button type="button" onClick={async () => {
      try { await navigator.clipboard.writeText(media.url); setNotice("已复制图片链接"); }
      catch { setNotice("无法复制，请打开原图后复制链接"); }
    }}>复制链接</button>
    {canSave && media.file_id && <button type="button" disabled={saving || saved} onClick={() => void save()}>{saved ? "已保存" : "保存到文件库"}</button>}
    {onFollowUp && media.file_id && <button type="button" onClick={async () => {
      try { await onFollowUp(media.file_id!, title); close(); }
      catch { setNotice("追问发送失败，请重试"); }
    }}>基于图片追问</button>}
    {(notice || media.attribution || media.license) && <span role="status">{notice || media.attribution || media.license}</span>}
  </>} />;
}

export function ImageBlock({ blockId, layout = "gallery", ratio = "auto", fit, title, description, caption, items = [], media = [], state = "pending", reason, maxImages, settled = false, fallbackSvg, onFollowUp, canSave = false }: {
  blockId: string; layout?: ImageBlockLayout; ratio?: ImageBlockAspectRatio; fit?: "contain" | "cover" | "scale-down" | null;
  title?: string; description?: ReactNode; caption?: string; items?: ImageBlockItem[]; media?: MediaItem[];
  state?: Slot["resource_state"]; reason?: Slot["resource_reason"]; maxImages?: number | null;
  settled?: boolean; fallbackSvg?: string; onFollowUp?: ImageFollowUp; canSave?: boolean;
}) {
  const [selected, setSelected] = useState<{ id: string; src: string; media: MediaItem }>();
  const single = layout === "figure" || layout === "thumbnail";
  const pending = state === "pending" && !settled;
  const slots: Slot[] = items.length ? items : media.length ? media.map((image, i) => ({ id: `${blockId}-${i}`, media: image, resource_state: "ready" })) :
    Array.from({ length: pending ? Math.min(initialCount[layout], maxImages ?? 12) : 1 }, (_, i) => ({ id: `${blockId}-${i}`, resource_state: state, resource_reason: reason }));
  const seen = new Set<string>();
  const distinct = slots.filter(slot => {
    if (!slot.media) return true;
    const key = slot.media.image_id || slot.media.file_id || slot.media.url;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, single ? 1 : layout === "bento" ? 3 : 12);
  if (fallbackSvg && settled && !distinct.some(slot => slot.media?.file_id)) return <SvgIllustration svg={fallbackSvg} alt={title || "内容示意"} />;
  const textInRow = layout === "thumbnail" || layout === "image_text";
  return <figure className="lg-image-block" data-image-layout={layout} data-aspect={ratio} data-fit={layout === "figure" ? "contain" : fit || "cover"} aria-label={title || undefined}>
    {!textInRow && title && <div className="lg-image-block__title">{title}</div>}
    <div className="lg-image-block__items" data-count={Math.min(distinct.length, 4)}>
      {distinct.map((slot, i) => <div key={slot.id} className="lg-image-block__item">
        <ImageTile key={slot.media?.file_id || "placeholder"} slot={slot} pending={!settled && slot.resource_state === "pending"} onOpen={src => { if (slot.media) setSelected({ id: slot.id, src, media: slot.media }); }} />
        {(textInRow || layout === "comparison") && <div className="lg-image-block__text">
          {(slot.title || (layout === "thumbnail" ? title : slot.media?.title)) && <strong>{slot.title || (layout === "thumbnail" ? title : slot.media?.title)}</strong>}
          {(slot.description || slot.caption) && <p>{slot.description || slot.caption}</p>}
          {i === 0 && layout === "thumbnail" && description && <p>{description}</p>}
          {slot.tag && <small>{slot.tag}</small>}
        </div>}
      </div>)}
    </div>
    {(caption || (layout === "figure" && distinct[0]?.media?.caption) || (description && layout !== "thumbnail")) && <figcaption>
      {caption || (layout === "figure" && distinct[0]?.media?.caption)}
      {description && layout !== "thumbnail" && <div>{description}</div>}
    </figcaption>}
    {selected && distinct.some(slot => slot.id === selected.id && slot.media?.file_id === selected.media.file_id) &&
      <ImageViewer media={selected.media} src={selected.src} close={() => setSelected(undefined)} onFollowUp={onFollowUp} canSave={canSave} />}
  </figure>;
}
