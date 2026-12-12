import { useState } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ArrowUp, ChevronDown, ExternalLink, MessageSquareText, Mic, Paperclip, Plus, X } from "lucide-react";
import { AuthContext, type AuthContextValue } from "@/features/auth/auth-context-value";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DocumentChatPanel } from "@/features/resources/document-chat-panel";
import { documentPreviewFile, documentPreviewModels, documentPreviewProviders } from "@/test/fixtures/document-model";
import { workspaceQueryKey } from "@/lib/query-keys";
import { apiClient } from "@/api/client";
import type { Message, Session } from "@/types/sessions";
import "@/index.css";
import "@/styles/chat-answer-alignment.css";
import "./document-chat-rail.css";

const workspaceId = documentPreviewFile.workspace_id;
const sessionId = "document-chat-rail-preview";
const file = { ...documentPreviewFile, original_name: "微服务架构课程笔记.md", mime_type: "text/markdown", parse_status: "indexed" as const, parse_capability: "text" as const };
const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
const session = { id: sessionId, workspace_id: workspaceId, title: "文档学习对话", status: "active", model_snapshot: {}, context_capsule: {} } as Session;
const sample = [
  { id: "preview-user", role: "user", content: "总结资料中的核心观点，并解释服务拆分时的取舍。" },
  { id: "preview-assistant", role: "assistant", content: "## 微服务的核心观点\n\n微服务按业务能力拆分服务，各自独立部署，通过明确的接口协作。\n\n- **优势**：独立发布、按需扩容、故障隔离。\n- **代价**：分布式事务、网络延迟、运维复杂度。\n\n先明确业务边界，再决定拆分粒度。对于较小的项目，模块化单体也可能是合适的起点。" },
].map((message) => ({ ...message, session_id: sessionId, workspace_id: workspaceId, status: "completed", parts: [{ id: `${message.id}-text`, type: "text", status: "completed", content: message.content }], provider_trace: {}, created_at: "2026-12-11T00:00:00Z" })) as Message[];
const messagesKey = workspaceQueryKey(workspaceId, "messages", sessionId);
client.setQueryData(workspaceQueryKey(workspaceId, "providers"), documentPreviewProviders);
for (const provider of documentPreviewProviders) client.setQueryData(workspaceQueryKey(workspaceId, "provider-models", provider.id), { provider_id: provider.id, status: "ok", models: documentPreviewModels(provider) });
client.setQueryData(workspaceQueryKey(workspaceId, "sessions", "detail", sessionId), session);
client.setQueryData(messagesKey, []);
apiClient.get = (async (path: string) => {
  if (path === "/providers") return documentPreviewProviders;
  if (path.endsWith("/models")) { const provider = documentPreviewProviders.find(item => path.includes(item.id))!; return { provider_id: provider.id, status: "ok", models: documentPreviewModels(provider) }; }
  if (path.endsWith("/messages")) return client.getQueryData(messagesKey) ?? [];
  if (path.includes("/sessions/")) return session;
  if (path === "/stickers/search") return { candidates: [], total: 0 };
  if (path === "/stickers/pipeline") return { assets: [], packs: [] };
  if (path.includes("readiness")) return { available: true };
  return [];
}) as typeof apiClient.get;
apiClient.post = (async () => session) as typeof apiClient.post;
apiClient.postSse = (async function* () {
  client.setQueryData(messagesKey, sample);
  yield { event: "message.completed", rawData: "", data: { type: "message.completed" } };
}) as typeof apiClient.postSse;
const auth = { workspaceId, userId: "document-preview", authenticated: true } as AuthContextValue;

function Before({ populated }: { populated: boolean }) {
  return <div className="document-preview__before">
    <header><span>文档学习对话 <ChevronDown size={14} /></span><span className="document-preview__old-model">中 <ChevronDown size={14} /></span><ExternalLink size={15} /><Plus size={15} /><X size={15} /></header>
    <div className="document-preview__old-messages">{populated ? <><p className="document-preview__old-user">{sample[0].content}</p><p>{sample[1].content}</p></> : <div className="document-preview__empty"><MessageSquareText size={25} /><strong>一起阅读这份资料</strong><p>可以针对当前资料中的任何内容提问。</p><button>概括本文的核心观点</button><button>解释其中的关键概念</button></div>}</div>
    <footer><div><textarea aria-label="修改前输入（重建）" readOnly placeholder="询问这份资料中的内容…" /><nav><Plus size={19} /><Paperclip size={17} /><span /><Mic size={20} /><ArrowUp size={20} /></nav></div></footer>
  </div>;
}
function Preview() {
  const [dark, setDark] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [populated, setPopulated] = useState(false);
  const [selection, setSelection] = useState(false);
  return <main className="document-preview">
    <div className="document-preview__toolbar"><h1>文件问答</h1><label><input type="checkbox" checked={dark} onChange={e => { setDark(e.target.checked); document.documentElement.classList.toggle("dark", e.target.checked); }} />深色</label><label><input type="checkbox" checked={narrow} onChange={e => setNarrow(e.target.checked)} />窄栏</label><label><input type="checkbox" checked={populated} onChange={e => { setPopulated(e.target.checked); client.setQueryData(messagesKey, e.target.checked ? sample : []); }} />有消息</label><label><input type="checkbox" checked={selection} onChange={e => setSelection(e.target.checked)} />原文引用</label></div>
    <p className="document-preview__notice">修改前为重建；修改后使用实际文件问答组件。模型、会话与回复均为测试数据，不连接真实服务。</p>
    <div className={`document-preview__comparison ${narrow ? "is-narrow" : ""}`}>
      <section aria-label="修改前"><h2>修改前（重建）</h2><Before populated={populated} /></section>
      <section aria-label="修改后"><h2>修改后（实际组件）</h2><div className="document-preview__after"><DocumentChatPanel compactHeader libraryLayout file={file} sessionId={sessionId} workspaceId={workspaceId} onSessionChange={() => { client.setQueryData(messagesKey, []); setPopulated(false); }} onClearSelection={() => setSelection(false)} onClose={() => {}} onAddFiles={() => setSelection(true)} onPickSession={() => {}} selection={selection ? { file_id: file.id, document_revision_id: "preview-revision", chunk_id: null, locator: { page: 2 }, locator_label: "第 2 页", selected_text: "微服务应当按业务能力划分，通过明确的接口协作。" } : null} /></div></section>
    </div>
  </main>;
}
const root = createRoot(document.getElementById("root")!);
root.render(<QueryClientProvider client={client}><MemoryRouter><AuthContext.Provider value={auth}><TooltipProvider><Preview /></TooltipProvider></AuthContext.Provider></MemoryRouter></QueryClientProvider>);
if (import.meta.hot) import.meta.hot.dispose(() => root.unmount());
