import type { PdfPageRect } from "./document-previewers";

export type PdfLink = { id: string; rect: PdfPageRect; destination: string | unknown[] };

export interface RenderedPdfPage {
  canvas: HTMLCanvasElement;
  text: HTMLDivElement;
  links: PdfLink[];
  scale: number;
  pixelRatio: number;
  viewport: { width: number; height: number; scale: number };
}

export function sizePdfLayers(element: HTMLElement, canvas: HTMLCanvasElement, viewport: RenderedPdfPage["viewport"]) {
  element.style.width = canvas.style.width = `${viewport.width}px`;
  element.style.height = canvas.style.height = `${viewport.height}px`;
  element.style.setProperty("--total-scale-factor", String(viewport.scale));
}

// Only detached, completed pages count against this budget. Bound the text
// layers separately so zooming out cannot retain hundreds of DOM trees.
const MAX_PAGES = 16;
const MAX_PIXELS = 16 * 1024 * 1024;

export class PdfPageCache {
  private readonly pages = new Map<number, RenderedPdfPage>();
  private pixels = 0;

  take(number: number) {
    const page = this.pages.get(number);
    if (page) {
      this.pages.delete(number);
      this.pixels -= page.canvas.width * page.canvas.height;
    }
    return page;
  }

  put(number: number, page: RenderedPdfPage) {
    this.take(number);
    const pixels = page.canvas.width * page.canvas.height;
    if (pixels > MAX_PIXELS) return;
    this.pages.set(number, page);
    this.pixels += pixels;
    while (this.pages.size > MAX_PAGES || this.pixels > MAX_PIXELS) {
      const oldest = this.pages.keys().next().value;
      if (oldest === undefined) break;
      const evicted = this.take(oldest);
      if (evicted) evicted.canvas.width = 0;
    }
  }
}
