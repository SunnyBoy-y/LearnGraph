import { useId, useState } from "react";
import { Download, LoaderCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { downloadBlobInBrowser } from "@/lib/browser-download";
import { nativeDownloadSupported, nativeLargeDownloadSupported, saveBlobViaNative } from "@/lib/native-download";
import { toast } from "@/lib/notifications";
import { tx, useI18n } from "@/lib/i18n";
import type { ReaderMark } from "./reader-marks";
import { readerVocabularyContext } from "./reader-vocabulary";
import { buildVocabularyExport, type VocabularyExportFormat, type VocabularyExportSource } from "./reader-vocabulary-export";

export function ReaderVocabularyExportDialog({ sourceFile, marks, onClose }: { sourceFile: VocabularyExportSource; marks: ReaderMark[]; onClose: () => void }) {
  useI18n();
  const formatId = useId();
  const [format, setFormat] = useState<VocabularyExportFormat>("csv");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const entries = marks.filter(mark => readerVocabularyContext(mark) && mark.note?.trim());

  async function save() {
    if (saving || !entries.length) return;
    setSaving(true);
    setError(undefined);
    try {
      const packet = buildVocabularyExport(sourceFile, entries, format);
      const blob = new Blob([packet.content], { type: packet.mime });
      const nativeExpected = nativeDownloadSupported() || nativeLargeDownloadSupported();
      if (await saveBlobViaNative(blob, packet.filename)) {
        toast.success(tx("已交给本机保存", "Submitted to device storage"));
      } else {
        if (nativeExpected) throw new Error(tx("本机保存未完成，请重试或使用桌面浏览器导出。", "Device saving did not complete. Retry or export in a desktop browser."));
        downloadBlobInBrowser(blob, packet.filename);
        toast.success(tx("已开始下载", "Download started"));
      }
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : tx("词句导出失败", "Vocabulary export failed"));
    } finally {
      setSaving(false);
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !saving) onClose(); }}>
    <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto" showCloseButton={!saving}>
      <DialogHeader>
        <DialogTitle>{tx("导出词句", "Export vocabulary")}</DialogTitle>
        <DialogDescription className="break-words [overflow-wrap:anywhere]">{sourceFile.original_name}</DialogDescription>
      </DialogHeader>
      <p role="status" className="text-sm text-muted-foreground">{tx(`当前筛选：${entries.length} 条词句`, `Current filter: ${entries.length} vocabulary notes`)}</p>
      <div className="space-y-1.5">
        <Label htmlFor={formatId}>{tx("导出格式", "Export format")}</Label>
        <Select value={format} disabled={saving} onValueChange={value => { setFormat(value as VocabularyExportFormat); setError(undefined); }}>
          <SelectTrigger id={formatId} className="w-full"><SelectValue /></SelectTrigger>
          <SelectContent><SelectItem value="csv">{tx("CSV（表格文本）", "CSV (spreadsheet text)")}</SelectItem><SelectItem value="json">{tx("JSON（原值与定位）", "JSON (values and locations)")}</SelectItem></SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">{format === "csv" ? tx("CSV 将对潜在公式前缀添加单引号。", "Potential formula prefixes receive an apostrophe in CSV.") : tx("JSON 为数据导出，不是阅读标记恢复文件。", "JSON is a data export, not a reader-mark restore file.")}</p>
      </div>
      <ul className="max-h-48 divide-y overflow-y-auto" data-vocabulary-export-preview>
        {entries.slice(0, 5).map(mark => <li key={mark.id} className="min-w-0 space-y-1 py-2 text-sm">
          <div className="flex items-start justify-between gap-2"><span className="min-w-0 break-words font-medium [overflow-wrap:anywhere]">{mark.text}</span><small className="shrink-0 text-muted-foreground">{tx(`第 ${mark.page} 页`, `Page ${mark.page}`)}</small></div>
          <p className="line-clamp-2 whitespace-pre-wrap break-words text-muted-foreground [overflow-wrap:anywhere]">{mark.note}</p>
        </li>)}
      </ul>
      {entries.length > 5 ? <p className="text-xs text-muted-foreground">{tx(`另有 ${entries.length - 5} 条`, `${entries.length - 5} more notes`)}</p> : null}
      {error ? <p role="alert" className="break-words text-sm text-destructive [overflow-wrap:anywhere]">{error}</p> : null}
      <DialogFooter>
        <Button type="button" variant="outline" disabled={saving} onClick={onClose}>{tx("取消", "Cancel")}</Button>
        <Button type="button" disabled={saving || !entries.length} onClick={() => void save()}>{saving ? <LoaderCircle className="animate-spin" /> : <Download />}{saving ? tx("导出中…", "Exporting...") : tx("开始导出", "Start export")}</Button>
      </DialogFooter>
    </DialogContent>
  </Dialog>;
}
