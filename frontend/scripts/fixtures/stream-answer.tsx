import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import "@/index.css";
import { AnswerParts } from "@/components/chat/answer-parts";
import { MessageReading } from "@/components/chat/message-reading";
import { groupPartsForDisplay } from "@/features/chat/chat-message-parts";
import { AuthContext, type AuthContextValue } from "@/features/auth/auth-context-value";
import type { MessagePart } from "@/types/sessions";

const marker = "[[artifact:block_id:example|layout=side]]";
const intro = "### 模拟流式回复\n\n下方控件展示本轮学习进度。";
const tail = "\n\n这段总结会继续生成，直到回复完成。";
const card: MessagePart = { id: "example", type: "ui", status: "completed", sequence: 1, data: {
  protocol: "suip/0.1", block_id: "example", component: "metric", revision: 1, state: "completed", props: { title: "本轮学习进度" },
  items: [{ id: "covered", label: "已完成", value: 6 }, { id: "remaining", label: "待复习", value: 2 }],
} };

function Preview() {
  const [step, setStep] = useState(0);
  useEffect(() => {
    if (step >= 4) return;
    const timer = setTimeout(() => setStep(step + 1), 1100);
    return () => clearTimeout(timer);
  }, [step]);
  const first: MessagePart = { id: "intro", type: "text", status: step === 4 ? "completed" : "streaming", sequence: 0, content: intro, data: { kind: "final_answer", answer_flow: "ordinal" } };
  const parts = step === 4 ? [first, { ...card, data: { ...card.data, layout: "side" } }, { ...first, id: "persisted", sequence: 2, content: tail, data: { answer_render_key: `intro:rich:${intro.length + marker.length}` } }] : [
    { ...first, content: intro + (step >= 2 ? marker : step === 1 ? marker.slice(0, 12) : "") + (step >= 3 ? tail : "") },
    ...(step >= 1 ? [card] : []),
  ];
  const answer = groupPartsForDisplay(parts, { live: step < 4 }).find(group => group.kind === "parts");
  return <main className="is-assistant" style={{ maxWidth: 960, margin: "2rem auto", padding: "0 1rem" }} data-step={step}>
    <div data-message-content><MessageReading><div className="message-answer-segment answer-flow"><AnswerParts parts={answer?.parts ?? []} /></div></MessageReading></div>
    <button type="button" className="mt-6 rounded border px-3 py-2" onClick={() => setStep(0)}>重播</button>
  </main>;
}

const unavailable = async (): Promise<never> => { throw new Error("Preview has no backend"); };
const auth: AuthContextValue = {
  authenticated: false, username: "", avatarUrl: null, workspaceId: "preview", userId: "", workspaceName: "", isSystemAdmin: false,
  effectivePermissions: [], mustChangePassword: null, updateProfile: () => {}, setWorkspaceId: unavailable,
  login: unavailable, demoLogin: unavailable, register: unavailable, changePassword: unavailable, deleteAccount: unavailable, logout: unavailable,
};
createRoot(document.getElementById("root")!).render(<AuthContext.Provider value={auth}><MemoryRouter><Preview /></MemoryRouter></AuthContext.Provider>);
