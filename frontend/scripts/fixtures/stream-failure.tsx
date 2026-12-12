import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { apiClient } from "@/api/client";
import { AuthContext, type AuthContextValue } from "@/features/auth/auth-context-value";
import { TooltipProvider } from "@/components/ui/tooltip";
import { setSessionComposerPrefs } from "@/lib/session-composer-prefs";
import "@/index.css";

const session = {
  id: "failure-preview", workspace_id: "failure-preview", title: "消息发送异常回归",
  status: "active", memory_enabled: true, model_snapshot: {}, context_capsule: {},
  created_at: "2026-12-10T14:40:00Z", updated_at: "2026-12-10T14:40:00Z",
};
const provider = { id: "preview-model", provider_type: "openai_compatible_chat", display_name: "测试模型", enabled: true, remote_capability: true, capabilities: { default_model: "preview" } };
const models = { provider_id: provider.id, status: "ok", models: [{ id: "preview", roles: ["llm"], enabled: true, remote: true, streaming: true }] };
const welcome = { id: "welcome", session_id: session.id, role: "assistant", version: 1, status: "completed", content: "你好呀，很高兴见到你。我是 LearnGraph 的助手。", parts: [{ id: "welcome-text", type: "text", status: "completed", content: "你好呀，很高兴见到你。我是 LearnGraph 的助手。" }], provider_trace: {}, created_at: session.created_at };
let sends = 0;
Object.assign(apiClient, {
  get: async (path: string) => {
    if (path === "/providers") return [provider];
    if (path.endsWith("/models")) return models;
    if (path === "/settings") return [{ key: "chat.default_response_mode", value: { response_mode: "fast" } }];
    if (path === "/sessions/summary") return { total: 1, active: 1, archived: 0, memory_enabled: 1 };
    if (path === "/sessions/page") return { items: [session], has_more: false, has_previous: false, next_cursor: null, previous_cursor: null };
    if (path.endsWith("/messages")) return { items: [welcome], total_count: 1, has_more_before: false };
    if (path === `/sessions/${session.id}`) return session;
    return [];
  },
  getConditional: async (path: string) => ({ notModified: false, etag: null, data: await apiClient.get(path) }),
  post: async () => session,
  postSse: () => (async function* () {
    sends += 1;
    document.documentElement.dataset.previewSends = String(sends);
    await new Promise(resolve => setTimeout(resolve, 300));
    yield { event: "message.failed", rawData: "", data: { type: "message.failed", message_id: "", payload: { error: { code: "stream_setup_failed", message: "The message stream could not be initialized" } } } };
  })(),
});
setSessionComposerPrefs(session.id, { responseMode: "fast", thinkingMode: "off", providerId: provider.id, modelId: "preview" });
const unavailable = async (): Promise<never> => { throw new Error("Isolated regression preview"); };
const auth: AuthContextValue = {
  authenticated: true, username: "", avatarUrl: null, workspaceId: session.workspace_id, userId: "preview", workspaceName: "LearnGraph", isSystemAdmin: false,
  effectivePermissions: [], mustChangePassword: null, updateProfile: () => {}, setWorkspaceId: unavailable,
  login: unavailable, demoLogin: unavailable, register: unavailable, changePassword: unavailable, deleteAccount: unavailable, logout: unavailable,
};
const { WorkspaceShell } = await import("@/components/layout/workspace-shell");
const { ChatCanvasPage } = await import("@/features/chat/chat-pages");
const router = createMemoryRouter([{ path: "/w/:workspaceId", element: <WorkspaceShell />, children: [{ path: "chat/:sessionId", element: <ChatCanvasPage /> }] }], { initialEntries: [`/w/${session.workspace_id}/chat/${session.id}`] });
const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
createRoot(document.getElementById("root")!).render(<AuthContext.Provider value={auth}><QueryClientProvider client={queryClient}><TooltipProvider><RouterProvider router={router} /></TooltipProvider></QueryClientProvider></AuthContext.Provider>);
