import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DocumentLearningPage } from "@/features/resources/document-learning-page";
import { AuthProvider } from "@/features/auth/auth-context";
import "@/index.css";

const params = new URLSearchParams(location.search);
const before = params.has("before");
const alternate = new URLSearchParams(params);
if (before) alternate.delete("before");
else alternate.set("before", "");
document.documentElement.classList.toggle("dark", params.has("dark"));
const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
const root = createRoot(document.getElementById("root")!);
root.render(
  <QueryClientProvider client={client}>
    <MemoryRouter initialEntries={["/w/preview/documents/reader-height?panel=chat"]}>
      <TooltipProvider>
        <AuthProvider>
        <style>{`
          .reader-preview-shell { display: grid; grid-template-columns: 52px minmax(0, 1fr); height: 100dvh; }
          .reader-preview-nav { border-right: 1px solid var(--border); display: flex; flex-direction: column; align-items: center; gap: 22px; padding-top: 18px; }
          .reader-preview-nav a { color: var(--muted-foreground); font-size: 12px; writing-mode: vertical-rl; }
          .reader-preview-mobile { display: none; }
          @media (max-width: 1023px) {
            .reader-preview-shell { grid-template-columns: minmax(0, 1fr); }
            .reader-preview-nav { display: none; }
            .reader-preview-mobile { display: flex; align-items: center; height: 56px; padding: 12px; border-bottom: 1px solid var(--border); }
          }
        `}</style>
        {before ? <style>{`
          .document-learning-page { display: block; height: auto; min-height: calc(100svh - 3.5rem); overflow: visible; }
          @media (min-width: 1024px) { .document-learning-page { min-height: 100svh; } }
          .document-learning-workspace { min-height: calc(100svh - 7rem); flex: 0 1 auto; overflow: visible; }
          .document-learning-main > .file-preview-canvas:is([data-preview-kind="powerpoint"], [data-preview-kind="pdf"]) { display: block; flex: 0 1 auto; overflow: visible; }
          .document-learning-main .document-ppt-viewer { flex: 0 1 auto; }
          .document-learning-main .document-ppt-surface { flex: 0 1 auto; max-height: min(78dvh, 72rem); }
          .document-learning-main .document-pdf-surface--continuous { flex: 0 1 auto; height: max(24rem, calc(100dvh - 8rem)); }
        `}</style> : null}
        <div className="reader-preview-shell">
          <nav className="reader-preview-nav" aria-label="Preview state">
            <a href={`?${alternate}`}>{before ? "After" : "Before"}</a>
            <a href={`?kind=pptx${params.has("dark") ? "" : "&dark"}`}>Theme</a>
          </nav>
          <main className="workspace-main relative min-h-svh">
            <header className="reader-preview-mobile">LearnGraph</header>
            <Routes><Route element={<DocumentLearningPage />} path="/w/:workspaceId/documents/:fileId" /></Routes>
          </main>
        </div>
        </AuthProvider>
      </TooltipProvider>
    </MemoryRouter>
  </QueryClientProvider>,
);
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount());
