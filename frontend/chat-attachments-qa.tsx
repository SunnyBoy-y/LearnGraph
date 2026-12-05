import { useState } from "react";
import { createRoot } from "react-dom/client";
import { Message, MessageContent } from "./src/components/ai-elements/message";
import { ChatStreamPartRenderer } from "./src/components/chat/chat-stream-part-renderer";
import { ContextReferences } from "./src/components/chat/context-references";
import { RailConversationMessage } from "./src/features/chat/rail-conversation";
import type { Message as ChatMessage, MessagePart } from "./src/types/sessions";
import "./src/index.css";

const pictures: MessagePart[] = ["science", "history", "ancient"].map((name) => ({
  id: name, type: "attachment", status: "completed",
  data: { filename: `${name}.jpg`, mime_type: "image/jpeg", url: `/graph-covers/${name}.jpg` },
}));
const reference = { ...pictures[0], data: { ...pictures[0].data, relation: "context_reference" } };
const renderPart = (part: MessagePart) => <ChatStreamPartRenderer key={part.id} part={part} />;
const message: ChatMessage = {
  id: "demo", workspace_id: "demo", session_id: "demo", parent_message_id: null,
  role: "user", version: 1, status: "completed", content: "可以对比这几张图吗？",
  parts: pictures, provider_trace: {}, created_at: "2026-12-05T00:00:00Z",
};

function AttachmentPreview() {
  const [before, setBefore] = useState(false);
  const [narrow, setNarrow] = useState(false);
  const [single, setSingle] = useState(false);
  const [dark, setDark] = useState(false);
  const parts = single ? pictures.slice(0, 1) : pictures;
  return <main className={dark ? "dark" : undefined}>
    <div className="min-h-dvh bg-background px-4 py-6 text-foreground">
      <div className="mx-auto max-w-3xl">
        <h1 className="mb-3 text-lg font-semibold">LearnGraph · 聊天附件组件预览</h1>
        <nav aria-label="预览设置" className="mb-6 flex flex-wrap gap-2 text-sm">
          <button type="button" aria-pressed={before} onClick={() => setBefore(!before)} className="rounded-md border px-3 py-1.5">{before ? "修改前（重现）" : "修改后（实际组件）"}</button>
          <button type="button" aria-pressed={narrow} onClick={() => setNarrow(!narrow)} className="rounded-md border px-3 py-1.5">{narrow ? "窄栏" : "桌面"}</button>
          <button type="button" aria-pressed={single} onClick={() => setSingle(!single)} className="rounded-md border px-3 py-1.5">{single ? "单图" : "三图"}</button>
          <button type="button" aria-pressed={dark} onClick={() => setDark(!dark)} className="rounded-md border px-3 py-1.5">{dark ? "深色" : "浅色"}</button>
        </nav>
        <section className="rail-chat-surface mx-auto grid gap-8" style={{ maxWidth: narrow ? 240 : 720 }}>
          {before ? <Message from="user">
            <MessageContent data-message-content className="w-full">
              <div className="flex gap-2 overflow-x-auto">{parts.map(renderPart)}</div>
              <p>{message.content}</p>
            </MessageContent>
          </Message> : <RailConversationMessage message={{ ...message, parts }} />}
          <Message from="assistant">
            {before ? renderPart(reference) : <ContextReferences parts={[reference]} renderPart={renderPart} />}
            <MessageContent>可以，我们先看三张图的构图和细节。</MessageContent>
          </Message>
        </section>
      </div>
    </div>
  </main>;
}

createRoot(document.getElementById("root")!).render(<AttachmentPreview />);
