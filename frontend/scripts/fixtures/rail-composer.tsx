import { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { AuthContext, type AuthContextValue } from "@/features/auth/auth-context-value";
import { TooltipProvider } from "@/components/ui/tooltip";
import { RailConversationComposer } from "@/features/chat/rail-conversation";
import { useRailConversationModel } from "@/features/chat/use-rail-conversation-model";
import { ComposerStickers } from "@/components/chat/composer-stickers";
import type { Sticker } from "@/api/stickers";
import { apiClient } from "@/api/client";
import "@/index.css";

const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
client.setQueryData(["workspace", "preview", "providers"], [{
  id: "preview-provider", provider_type: "openai_compatible_chat", display_name: "Preview",
  enabled: true, remote_capability: true, capabilities: { default_model: "preview-model", reasoning_efforts: ["low", "medium", "high"] },
}]);
client.setQueryData(["workspace", "preview", "provider-models", "preview-provider"], {
  provider_id: "preview-provider", status: "ok", models: [{ id: "preview-model", roles: ["llm"], enabled: true, remote: true, streaming: true }],
});
client.setQueryData(["stickers", "preview", "preview", "search", ""], { candidates: [], total: 0 });
client.setQueryData(["stickers", "preview", "preview", "pipeline"], { assets: [], packs: [] });
client.setQueryData(["workspace", "preview", "settings"], []);
apiClient.get = (async (path: string) => {
  if (path === "/providers") return client.getQueryData(["workspace", "preview", "providers"]);
  if (path.endsWith("/models")) return client.getQueryData(["workspace", "preview", "provider-models", "preview-provider"]);
  if (path === "/stickers/search") return { candidates: [], total: 0 };
  if (path === "/stickers/pipeline") return { assets: [], packs: [] };
  return [];
}) as typeof apiClient.get;
const auth = { workspaceId: "preview", userId: "preview", authenticated: true } as AuthContextValue;
function Preview() {
  const [value, setValue] = useState("请帮助我分析这段内容，整理重点并给出详细建议。".repeat(8));
  const [stickers, setStickers] = useState<Sticker[]>([]);
  const [dark, setDark] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const { control } = useRailConversationModel("preview", "preview");
  return <div className={dark ? "dark" : ""} style={{ minHeight: "100vh", background: "var(--background)", color: "var(--foreground)", padding: 24 }}>
    <h1 style={{ fontSize: 20 }}>LearnGraph 侧边输入框</h1>
    <p>独立组件预览；修复前为重建，修复后使用实际组件。模型列表为测试数据，不发送真实请求。</p>
    <style>{`.preview-rail .chat-composer-dock { position: relative; inset: auto; transform: none; width: 100%; padding: 0; } .preview-rail { min-height: 360px; }`}</style>
    <div style={{ display: "flex", gap: 20, marginBlock: 20 }}><label><input type="checkbox" checked={dark} onChange={e => { setDark(e.target.checked); document.documentElement.classList.toggle("dark", e.target.checked); }} /> 深色</label><label><input type="checkbox" checked={narrow} onChange={e => setNarrow(e.target.checked)} /> 窄栏</label></div>
    <main style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit,minmax(min(100%,320px),1fr))", gap: 32, maxWidth: 1400 }}>
      <section style={{ minWidth: 0 }}><h2>修复前（重建）</h2><div style={{ width: narrow ? 320 : "100%", maxWidth: "100%", border: "1px solid #aaa", borderRadius: 24, padding: 12, display: "flex", gap: 8 }}><span>中⌄</span><textarea aria-label="修复前输入" value={value} readOnly style={{ height: 52, minWidth: 0, flex: 1, resize: "none" }} /><span>↑</span></div></section>
      <section className="chat-canvas-page rail-chat-surface preview-rail" style={{ minWidth: 0, width: narrow ? 320 : "100%", maxWidth: "100%", container: "chat-pane / inline-size" }}><h2>修复后（实际组件）</h2><RailConversationComposer workspaceId="preview" value={value} onChange={setValue} onSubmit={() => { setValue(""); setStickers([]); }} onStop={() => {}} busy={false} label="侧边会话输入" placeholder="输入消息…" sendLabel="发送预览" controls={control} hasAttachments={stickers.length > 0} onSelectSticker={s => setStickers(current => [...current, s])}><ComposerStickers stickers={stickers} onRemove={id => setStickers(current => current.filter(s => s.id !== id))} /></RailConversationComposer></section>
    </main>
  </div>;
}
const root = createRoot(document.getElementById("root")!);
root.render(<QueryClientProvider client={client}><MemoryRouter><AuthContext.Provider value={auth}><TooltipProvider><Preview /></TooltipProvider></AuthContext.Provider></MemoryRouter></QueryClientProvider>);
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount());
