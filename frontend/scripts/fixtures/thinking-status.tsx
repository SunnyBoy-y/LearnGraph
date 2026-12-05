import { useState } from "react";
import { createRoot } from "react-dom/client";
import { ChevronDown } from "lucide-react";
import "@/index.css";
import { ThinkingChain } from "@/components/chat/thinking-chain";
import { StreamStatsBadge } from "@/components/chat/stream-stats-badge";
import type { MessagePart } from "@/types/sessions";

const phases = ["开始思考", "搜索网页", "继续思考", "生成正文", "本轮结束"] as const;
const older = ["正在思考", "正在思考", "正在思考", "思考了 22s", "思考了 22s"];
const elapsed = [5, 12, 18, 22, 30];

function Preview() {
  const [phase, setPhase] = useState(4);
  const [startedAt, setStartedAt] = useState(() => new Date().toISOString());
  const complete = phase === 4;
  const status = complete ? "completed" : "streaming";
  const parts: MessagePart[] = [
    { id: "reasoning", type: "reasoning_summary", status: phase === 0 || phase === 2 ? "streaming" : "completed", content: "核对检索到的资料" },
    ...(phase > 0 ? [{ id: "search", type: "tool_call" as const, status: phase === 1 ? "streaming" as const : "completed" as const, data: { tool_name: "search_web" } }] : []),
  ];
  const answer = phase >= 3 ? <p className="mt-3 text-sm">已整理出两条可用于复习的结论。</p> : null;
  const stars = <StreamStatsBadge messageId="thinking-preview" status={status} providerTrace={{}} showCompleted={false} />;
  return <main className="mx-auto max-w-2xl space-y-5 px-4 py-10">
    <h1 className="text-xl font-semibold">LearnGraph 思考状态预览</h1>
    <p className="text-sm text-muted-foreground">使用模拟事件驱动。修改前为旧折叠样式对照，修改后使用实际组件。</p>
    <div className="flex flex-wrap gap-2" aria-label="切换执行阶段">
      {phases.map((label, i) => <button type="button" key={label} aria-pressed={phase === i}
        className="rounded-md border px-3 py-2 text-sm aria-pressed:bg-muted" onClick={() => {
          setStartedAt(new Date(Date.now() - elapsed[i] * 1000).toISOString()); setPhase(i);
        }}>{label}</button>)}
    </div>
    <section className="min-h-28 rounded-lg border p-4" aria-label="修改前">
      <h2 className="mb-3 text-xs text-muted-foreground">修改前</h2>
      <div className="thinking-chain__trigger">
        <span className="text-[13px] font-medium text-muted-foreground">{older[phase]}</span>
        {phase === 0 || phase === 2 ? <span className="thinking-chain__chip">正在思考</span> : null}
        {phase === 1 ? <span className="thinking-chain__chip">search 学习策略</span> : null}
        {phase >= 3 ? <span className="thinking-chain__chip">1 次工具调用</span> : null}
        <ChevronDown className="size-3.5 -rotate-90 text-muted-foreground" />
      </div>
      {answer}{stars}
    </section>
    <section className="min-h-28 rounded-lg border p-4" aria-label="修改后">
      <h2 className="mb-3 text-xs text-muted-foreground">修改后</h2>
      <ThinkingChain key={phase} chainParts={parts} messageStatus={status} startedAt={startedAt}
        finalAnswerStarted={phase >= 3} thinkingDurationMs={phase >= 3 ? 22_000 : undefined}
        toolCallCount={phase >= 2 ? 1 : 0}
        renderPart={(part) => <p className="text-sm">{part.type === "tool_call" ? "搜索网页" : part.content}</p>} />
      {answer}{stars}
    </section>
  </main>;
}

createRoot(document.getElementById("root")!).render(<Preview />);
