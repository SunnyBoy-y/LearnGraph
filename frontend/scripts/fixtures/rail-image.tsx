import { useState } from "react";
import { createRoot } from "react-dom/client";
import { FilePreviewCanvas } from "@/components/resources/file-preview";
import "@/index.css";
import "@/features/chat/session-file-preview.css";
import "@/features/resources/document-learning.css";

function Preview() {
  const [before, setBefore] = useState(new URLSearchParams(location.search).has("before"));
  const [dark, setDark] = useState(false);
  return <main style={{ height: "100dvh", display: "grid", gridTemplateRows: "auto minmax(0, 1fr)", background: "var(--background)", color: "var(--foreground)" }}>
    <header style={{ display: "flex", flexWrap: "wrap", gap: 16, padding: 12, borderBottom: "1px solid var(--border)" }}>
      <strong>LearnGraph 图片侧栏</strong>
      <label><input type="checkbox" checked={before} onChange={event => setBefore(event.target.checked)} /> 修复前（原样式重建）</label>
      <label><input type="checkbox" checked={dark} onChange={event => { setDark(event.target.checked); document.documentElement.classList.toggle("dark", event.target.checked); }} /> 深色</label>
      <span>实际 FilePreviewCanvas 组件，非线上会话</span>
    </header>
    {before && <style>{`.right-rail-files__preview-body:has(> .file-preview-canvas[data-image-interactive="true"]) {display:block;overflow:auto} .right-rail-files__preview-body > .file-preview-canvas[data-image-interactive="true"] {display:block;flex:initial} .document-image-preview.document-image-preview--interactive {display:grid;padding:12px} .right-rail-files__preview-body .inline-image-viewer {min-height:16rem} .inline-image-viewer__image {max-width:calc(100% - 32px);max-height:calc(100% - 32px)}`}</style>}
    <section className="session-file-preview-panel" style={{ width: "min(100%, 820px)", justifySelf: "end", borderLeft: "1px solid var(--border)" }}>
      <header className="right-rail-files__preview-head"><strong>history.jpg</strong></header>
      <div className="right-rail-files__preview-body">
        <FilePreviewCanvas filename="history.jpg" mimeType="image/jpeg" mediaUrl="/graph-covers/history.jpg" imageInteractive className="right-rail-files__canvas" />
      </div>
      <footer className="session-file-reader-footer">工作区上下文已就绪</footer>
    </section>
  </main>;
}

createRoot(document.getElementById("root")!).render(<Preview />);
