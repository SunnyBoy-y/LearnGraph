import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";

export function downloadContentSource(source: string, title: string, format: "svg" | "html") {
  const name = title.replace(/[\\/:*?"<>|]+/g, "_").trim() || "artifact";
  const filename = (format === "svg" ? /\.svg$/i : /\.html?$/i).test(name) ? name : `${name}.${format}`;
  const url = URL.createObjectURL(new Blob([source], { type: format === "svg" ? "image/svg+xml;charset=utf-8" : "text/html;charset=utf-8" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 2_000);
}

export function ContentTextDialog({ title, text, open, onOpenChange }: {
  title: string;
  text: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="min-w-0 sm:max-w-3xl" aria-describedby={undefined}>
        <DialogHeader><DialogTitle>{title}</DialogTitle></DialogHeader>
        <pre className="unified-artifact-card__source"><code>{text}</code></pre>
      </DialogContent>
    </Dialog>
  );
}
