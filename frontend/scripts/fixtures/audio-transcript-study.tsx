import { createRoot } from "react-dom/client";
import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DocumentLearningPage } from "@/features/resources/document-learning-page";
import { AuthProvider } from "@/features/auth/auth-context";
import { applyLocale } from "@/lib/i18n";
import { pauseAllPreviews, resumeAllPreviews } from "@/lib/preview-pause-controller";
import "@/index.css";

const params = new URLSearchParams(location.search);
document.documentElement.classList.toggle("dark", params.has("dark"));
applyLocale(params.has("en") ? "en-US" : "zh-CN");
const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });

function toggle(key: string) {
  const next = new URLSearchParams(params);
  if (next.has(key)) next.delete(key);
  else next.set(key, "");
  return `?${next}`;
}

export function Preview() {
  const [paused, setPaused] = useState(false);
  const location = useLocation();
  const second = location.pathname.endsWith("audio-second");
  return (
    <div className="transcript-study-preview" data-before={params.has("before")} data-before-timeline={params.has("beforeTimeline")} data-before-dictation={params.has("beforeDictation")}>
      <style>{`
        .transcript-study-preview { display: grid; grid-template-rows: auto minmax(0, 1fr); height: 100dvh; background: var(--background); color: var(--foreground); }
        .transcript-study-preview > header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 10px; padding: 10px 16px; border-bottom: 1px solid var(--border); font-size: 12px; }
        .transcript-study-preview > header nav { display: flex; flex-wrap: wrap; gap: 12px; }
        .transcript-study-preview > header a { color: var(--muted-foreground); text-decoration: underline; text-underline-offset: 3px; }
        .transcript-study-preview > main { min-height: 0; overflow: hidden; }
        .transcript-study-preview .document-learning-page { height: 100%; }
        .transcript-study-preview[data-before="true"] .audio-transcript__study-tools { display: none; }
        .transcript-study-preview[data-before="true"] .audio-transcript > [data-slot="tabs"] { gap: 0; }
        .transcript-study-preview[data-before-timeline="true"] [data-audio-timeline] { display: none; }
        .transcript-study-preview[data-before-dictation="true"] [data-audio-dictation-trigger] { display: none; }
      `}</style>
      <header>
        <strong>LearnGraph / {params.has("beforeDictation") ? "Before segment dictation (reconstructed)" : params.has("beforeTimeline") ? "Before timeline (reconstructed)" : params.has("before") ? "Before (reconstructed)" : "After (real document page)"} / 合成音频与示例文稿</strong>
        <nav aria-label="Preview state">
          <a href={toggle(params.has("segmentDictation") ? "beforeDictation" : params.has("timed") ? "beforeTimeline" : "before")}>{params.has("before") || params.has("beforeTimeline") || params.has("beforeDictation") ? "After" : "Before"}</a>
          <a href={toggle("dark")}>{params.has("dark") ? "Light" : "Dark"}</a>
          <a href={toggle("en")}>{params.has("en") ? "中文" : "English"}</a>
          <Link to={`/w/preview/documents/${second ? "audio-study" : "audio-second"}`}>{second ? "First audio" : "Other audio"}</Link>
          {params.has("segmentDictation") ? <Link to="/preview-closed">Close audio preview</Link> : null}
          {params.has("timed") ? <button type="button" onClick={() => {
            if (paused) resumeAllPreviews(); else pauseAllPreviews();
            setPaused(!paused);
          }}>{paused ? "Resume previews" : "Pause previews"}</button> : null}
        </nav>
      </header>
      <main className="workspace-main">
        <Routes><Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" /><Route element={<p className="p-4" data-testid="audio-preview-closed">Isolated preview: audio document unmounted.</p>} path="/preview-closed" /></Routes>
      </main>
    </div>
  );
}

const root = createRoot(document.getElementById("root")!);
root.render(
  <QueryClientProvider client={client}>
    <MemoryRouter initialEntries={["/w/preview/documents/audio-study"]}>
      <TooltipProvider><AuthProvider><Preview /></AuthProvider></TooltipProvider>
    </MemoryRouter>
  </QueryClientProvider>,
);
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount());
