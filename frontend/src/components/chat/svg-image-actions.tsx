import { Copy, Download } from "lucide-react";

import { saveBlobViaNative } from "@/lib/native-download";
import { toast } from "@/lib/notifications";

const PNG = "image/png";

async function svgToPng(source: string): Promise<Blob> {
  const image = new Image();
  if (!/^(?:data|blob):/i.test(source)) image.crossOrigin = "anonymous";
  await new Promise<void>((resolve, reject) => {
    image.onload = () => resolve();
    image.onerror = () => reject(new Error("Could not load SVG image"));
    image.src = source;
  });
  const { naturalWidth, naturalHeight } = image;
  if (!naturalWidth || !naturalHeight) throw new Error("SVG has no image dimensions");

  // Make viewBox-only SVGs readable without allocating a giant canvas.
  const longestEdge = Math.max(naturalWidth, naturalHeight);
  const scale = Math.min(4096, Math.max(1024, longestEdge)) / longestEdge;
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(naturalHeight * scale));
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not create image canvas");
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("Could not encode PNG")), PNG);
  });
}

export async function downloadSvgImageBlob(blob: Blob, filename: string) {
  if (await saveBlobViaNative(blob, filename)) return;
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  try {
    anchor.click();
  } finally {
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 2_000);
  }
}

async function copyImage(source: string) {
  if (typeof ClipboardItem === "undefined" || !navigator.clipboard?.write) {
    toast.error("当前浏览器不支持复制图片，请改用下载 PNG");
    return;
  }
  const png = svgToPng(source);
  try {
    // Start the clipboard write during the gesture, before PNG encoding finishes.
    await navigator.clipboard.write([new ClipboardItem({ [PNG]: png })]);
    toast.success("图片已复制");
  } catch {
    // Permission denial may reject before the clipboard reads the image promise.
    void png.catch(() => {});
    toast.error("未能复制图片，请允许剪贴板访问或改用下载 PNG");
  }
}

export function svgImageActions({ source, title, filename, downloadOriginal, downloading }: {
  source: string;
  title: string;
  filename: string;
  downloadOriginal: () => void | Promise<void>;
  downloading?: boolean;
}) {
  const original = async () => {
    try {
      await downloadOriginal();
    } catch {
      toast.error("SVG 下载失败，请重试");
    }
  };
  const png = async () => {
    try {
      const blob = await svgToPng(source);
      await downloadSvgImageBlob(blob, `${filename.replace(/\.svgz?$/i, "")}.png`);
    } catch {
      toast.error("PNG 下载失败，请重试或下载 SVG");
    }
  };
  return {
    copy: { id: "copy-image", label: "复制图片", ariaLabel: `复制图片 ${title}`, icon: <Copy />, onSelect: () => void copyImage(source) },
    download: {
      id: "download", label: "下载", ariaLabel: `下载 ${title}`, disabled: downloading,
      icon: <Download />,
      children: [
        { id: "download-svg", label: "下载 SVG", onSelect: () => void original() },
        { id: "download-png", label: "下载 PNG", onSelect: () => void png() },
      ],
    },
  };
}

export function SvgDownloadButtons({ action }: { action: ReturnType<typeof svgImageActions>["download"] }) {
  return action.children.map(({ id, label, onSelect }) => (
    <button key={id} onClick={onSelect} disabled={action.disabled} type="button">
      <Download className="size-4" />{label}
    </button>
  ));
}
