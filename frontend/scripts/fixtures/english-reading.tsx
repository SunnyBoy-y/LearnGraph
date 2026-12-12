import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DocumentLearningPage } from "@/features/resources/document-learning-page";
import { AuthProvider } from "@/features/auth/auth-context";
import { AuthContext, useAuth } from "@/features/auth/auth-context-value";
import { PracticeCenterPage } from "@/features/practice/practice-center-page";
import { SourcesPage } from "@/features/resources/resource-pages";
import { applyLocale } from "@/lib/i18n";
import { installReaderPronunciationMock } from "./reader-pronunciation-mock.mjs";
import "@/index.css";

const params = new URLSearchParams(location.search);
if (params.has("pronunciationFixture")) installReaderPronunciationMock();
document.documentElement.classList.toggle("dark", params.has("dark"));
applyLocale(params.has("en") ? "en-US" : "zh-CN");
const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
function toggle(key: string) {
  const next = new URLSearchParams(params);
  if (next.has(key)) next.delete(key); else next.set(key, "");
  return `?${next}`;
}

function PracticeFixture() {
  const auth = useAuth();
  return <AuthContext.Provider value={{ ...auth, workspaceId: "preview" }}><div className="h-full overflow-y-auto"><PracticeCenterPage /></div></AuthContext.Provider>;
}

export function Preview() {
  return (
    <div className="english-reading-preview" data-before={params.has("before")} data-before-vocabulary={params.has("beforeVocabulary")} data-before-handoff={params.has("beforeHandoff")} data-before-spelling={params.has("beforeSpelling")} data-before-export={params.has("beforeExport")} data-before-collection={params.has("beforeCollection")} data-before-contexts={params.has("beforeContexts")} data-before-cloze={params.has("beforeCloze")}>
      <style>{`
        .english-reading-preview { display: grid; grid-template-rows: auto minmax(0, 1fr); height: 100dvh; background: var(--background); color: var(--foreground); }
        .english-reading-preview > header { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 10px; border-bottom: 1px solid var(--border); padding: 10px 16px; font-size: 12px; }
        .english-reading-preview > header nav { display: flex; flex-wrap: wrap; gap: 12px; }
        .english-reading-preview > header nav a { color: var(--muted-foreground); text-decoration: underline; text-underline-offset: 3px; }
        .english-reading-preview > main { min-height: 0; overflow: hidden; }
        .english-reading-preview .document-learning-page { height: 100%; }
        body:has(.english-reading-preview[data-before="true"]) [data-reader-english-trigger] { display: none; }
        body:has(.english-reading-preview[data-before-vocabulary="true"]) :is([data-reader-vocabulary-create], [data-reader-vocabulary-review]) { display: none; }
        body:has(.english-reading-preview[data-before-handoff="true"]) [data-reader-practice-handoff] { display: none; }
        body:has(.english-reading-preview[data-before-spelling="true"]) [data-reader-recall-modes] { display: none; }
        body:has(.english-reading-preview[data-before-export="true"]) [data-reader-vocabulary-export] { display: none; }
        body:has(.english-reading-preview[data-before-collection="true"]) [data-local-vocabulary-trigger] { display: none; }
        body:has(.english-reading-preview[data-before-contexts="true"]) [data-vocabulary-context-compare] { display: none; }
        body:has(.english-reading-preview[data-before-cloze="true"]) [data-reader-cloze-trigger] { display: none; }
        body:has(.english-reading-preview[data-before-cloze="true"]) [data-reader-recall-modes] { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      `}</style>
      <header>
        <strong>LearnGraph / {params.has("pronunciationFixture") ? "Pronunciation controls: authored speech queue, no real voice" : params.has("vocabularyCapacity") ? "Capacity fixture: 60 files / 1500 synthetic notes (not source verification)" : params.has("beforeCloze") ? "Before cloze (reconstructed)" : params.has("beforeContexts") ? "Before contexts (reconstructed)" : params.has("beforeCollection") ? "Before collection (reconstructed)" : params.has("beforeExport") ? "Before export (reconstructed)" : params.has("beforeSpelling") ? "Before spelling (reconstructed)" : params.has("beforeHandoff") ? "Before handoff (reconstructed)" : params.has("beforeVocabulary") ? "Before vocabulary (reconstructed)" : params.has("before") ? "Before (reconstructed)" : "After (real document/library page)"} / 示例 PDF 与模拟回复</strong>
        <nav aria-label="Preview state"><a href={toggle(params.has("clozeStudy") ? "beforeCloze" : params.has("compareVocabulary") ? "beforeContexts" : params.has("localVocabulary") ? "beforeCollection" : params.has("exportVocabulary") ? "beforeExport" : params.has("spellingRecall") ? "beforeSpelling" : params.has("practiceHandoff") ? "beforeHandoff" : params.has("vocabulary") || params.has("beforeVocabulary") ? "beforeVocabulary" : "before")}>{params.has("before") || params.has("beforeVocabulary") || params.has("beforeHandoff") || params.has("beforeSpelling") || params.has("beforeExport") || params.has("beforeCollection") || params.has("beforeContexts") || params.has("beforeCloze") ? "After" : "Before"}</a><a href={toggle("dark")}>{params.has("dark") ? "Light" : "Dark"}</a><a href={toggle("en")}>{params.has("en") ? "中文" : "English"}</a></nav>
      </header>
      <main className="workspace-main"><Routes>
        <Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" />
        <Route element={<SourcesPage />} path="/w/:workspaceId/sources" />
        <Route element={<PracticeFixture />} path="/w/:workspaceId/practice" />
        <Route element={<p className="p-4" data-testid="fixture-practice-created">Isolated preview: practice session created (simulated response).</p>} path="/w/:workspaceId/practice/session/:sessionId" />
      </Routes></main>
    </div>
  );
}

const root = createRoot(document.getElementById("root")!);
root.render(
  <QueryClientProvider client={client}><MemoryRouter initialEntries={[params.has("vocabularyCapacity") ? "/w/preview/sources?view=list" : params.has("localVocabulary") ? "/w/preview/sources" : params.has("practiceOnly") ? "/w/preview/practice?tab=free&node=english-node&material=1&file=english-reading" : params.has("clozeStudy") ? "/w/preview/documents/cloze-reading" : "/w/preview/documents/english-reading?panel=chat"]}>
    <TooltipProvider><AuthProvider><Preview /></AuthProvider></TooltipProvider>
  </MemoryRouter></QueryClientProvider>,
);
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount());
