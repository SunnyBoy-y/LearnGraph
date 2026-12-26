import { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SessionFilePreviewTab } from "@/features/chat/session-file-preview";
import { ContextMenuProvider } from "@/components/shared/context-menu";
import { sessionFileKey } from "@/lib/session-files";
import type { SessionFile } from "@/types/files";
import "@/index.css";

const samples = [
  { filename: "build_ordered_review.py", text: `from pathlib import Path
import json
from collections import Counter

# Generate a review from the current workspace
ROOT = Path(".")
OUTPUT = ROOT / "outputs"

def build_review(title: str, limit: int = 12) -> dict:
    """Keep source order and count each section."""
    sections = ["Introduction", "IT service management", "Summary"]
    counts = Counter(sections)
    return {
        "title": title,
        "sections": sections[:limit],
        "counts": dict(counts),
        "ready": True,
    }

if __name__ == "__main__":
    OUTPUT.mkdir(parents=True, exist_ok=True)
    result = build_review("复习指南")
    print(json.dumps(result, ensure_ascii=False, indent=2))
` },
  { filename: "App.tsx", text: 'import { useState } from "react";\n\n// A small interactive component\nexport function App() {\n  const [count, setCount] = useState<number>(0);\n  return <button onClick={() => setCount(count + 1)}>Count: {count}</button>;\n}\n' },
  { filename: "package.json", text: '{\n  "name": "learngraph",\n  "version": "0.8.6",\n  "private": true,\n  "scripts": { "dev": "vite", "build": "vite build" }\n}\n' },
  { filename: "notes.txt", text: '普通文本继续按原文显示。\n可以选择文件并切换深浅色主题。\n' },
];
const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
const files = samples.map(({ filename, text }): SessionFile => ({
  file_id: null, filename, path: `work/${filename}`, mime_type: "text/plain",
  size_bytes: new Blob([text]).size, origin: "session_workspace", relation: null, source: null,
  message_id: null, is_image: false, storage_status: "stored", prompt_summary: null, created_at: null,
}));
files.forEach((file, index) => client.setQueryData(["workspaces", "code-preview", "sessions", "sample", "file-preview", sessionFileKey(file), file.size_bytes], new Blob([samples[index]!.text], { type: "text/plain" })));

export function Demo() {
  const [selected, setSelected] = useState(0);
  const [before, setBefore] = useState(false);
  const [dark, setDark] = useState(false);
  const file = files[selected]!;
  return <main style={{ height: "100dvh", display: "grid", gridTemplateRows: "auto minmax(0,1fr)", background: "var(--background)", color: "var(--foreground)" }}>
    <style>{`.code-demo-tools{display:flex;flex-wrap:wrap;align-items:center;gap:10px;padding:12px 16px;border-bottom:1px solid var(--border);font-size:13px}.code-demo-tools button,.code-demo-tools select{padding:5px 10px;border:1px solid var(--border);border-radius:6px;background:var(--background)}.code-demo-tools button[aria-pressed=true]{background:var(--muted)}.code-demo-grid{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,65%);min-height:0}.code-demo-chat{display:grid;place-items:center;border-right:1px solid var(--border);color:var(--muted-foreground);font-size:25px}@media(max-width:640px){.code-demo-grid{grid-template-columns:minmax(0,1fr)}.code-demo-chat{display:none}}`}</style>
    <header className="code-demo-tools"><strong>代码预览 · 本地示例</strong>
      <select aria-label="选择代码文件" value={selected} onChange={event => setSelected(Number(event.target.value))}>{files.map((item, index) => <option key={item.filename} value={index}>{item.filename}</option>)}</select>
      <button aria-pressed={before} onClick={() => setBefore(!before)}>{before ? "查看修改后" : "查看修改前（复现）"}</button>
      <button onClick={() => { document.documentElement.classList.toggle("dark", !dark); setDark(!dark); }}>{dark ? "切换浅色" : "切换深色"}</button>
    </header>
    <div className="code-demo-grid"><aside className="code-demo-chat">从一个问题开始</aside>
      {before ? <section className="session-file-preview-panel"><header className="right-rail-files__preview-head"><div><strong>{file.filename}</strong><p>{file.path}</p></div></header><div className="right-rail-files__preview-body"><pre className="m-0 max-h-[calc(100svh-12rem)] overflow-auto bg-muted/20 p-4 text-xs leading-5"><code>{samples[selected]!.text}</code></pre></div></section>
        : <SessionFilePreviewTab key={file.filename} workspaceId="code-preview" sessionId="sample" file={file} />}
    </div>
  </main>;
}

createRoot(document.getElementById("root")!).render(<QueryClientProvider client={client}><ContextMenuProvider><Demo /></ContextMenuProvider></QueryClientProvider>);
