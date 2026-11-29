import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import "@/index.css";

import { UnifiedArtifactCard } from "@/components/chat/unified-artifact-card";
import { SvgIllustration } from "@/components/chat/svg-illustration";
import type { MessagePart } from "@/types/sessions";

const WIDTH_PRESETS = [280, 360, 450, 600, 800, 1200];

const TWO_COL_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 280">
  <rect x="0" y="0" width="800" height="280" rx="16" fill="#f8fafc"/>
  <text x="400" y="42" font-size="20" font-weight="700" text-anchor="middle" fill="#0f172a">两条值得留意的国内风向</text>
  <rect x="28" y="64" width="356" height="188" rx="12" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.5"/>
  <text x="50" y="98" font-size="16" font-weight="700" fill="#b45309">1. 高校“无手机自习室”走红</text>
  <rect x="50" y="118" width="128" height="44" rx="8" fill="#fef3c7"/>
  <text x="114" y="145" font-size="14" text-anchor="middle" fill="#78350f">主动隔绝手机</text>
  <line x1="186" y1="140" x2="222" y2="140" stroke="#d97706" stroke-width="2.5"/>
  <polygon points="222,134 234,140 222,146" fill="#d97706"/>
  <rect x="240" y="118" width="124" height="44" rx="8" fill="#fde68a"/>
  <text x="302" y="145" font-size="14" text-anchor="middle" fill="#78350f">找回深度专注</text>
  <text x="50" y="216" font-size="13" fill="#475569">信息过载下，物理隔离正成为新刚需</text>
  <rect x="416" y="64" width="356" height="188" rx="12" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.5"/>
  <text x="438" y="98" font-size="16" font-weight="700" fill="#047857">2. 高交会 AI 转向“场景落地”</text>
  <rect x="438" y="118" width="128" height="44" rx="8" fill="#d1fae5"/>
  <text x="502" y="145" font-size="14" text-anchor="middle" fill="#065f46">技术迭代升级</text>
  <line x1="574" y1="140" x2="610" y2="140" stroke="#10b981" stroke-width="2.5"/>
  <polygon points="610,134 622,140 610,146" fill="#10b981"/>
  <rect x="628" y="118" width="124" height="44" rx="8" fill="#a7f3d0"/>
  <text x="690" y="145" font-size="14" text-anchor="middle" fill="#065f46">真实场景应用</text>
  <text x="438" y="216" font-size="13" fill="#475569">从拼参数展示走向产业端实际可用</text>
</svg>`;

const ARCH_NODES = [
  { id: "bg", tag: "rect", attrs: { x: "0", y: "0", width: "860", height: "260", rx: "14", fill: "#f8fafc" }, text: "" },
  { id: "n1", tag: "rect", attrs: { x: "32", y: "98", width: "160", height: "64", rx: "10", fill: "#eef2f6", stroke: "#94a3b8", "stroke-width": "1.5" }, text: "" },
  { id: "t1", tag: "text", attrs: { x: "112", y: "136", "font-size": "15", "text-anchor": "middle", fill: "#0f172a" }, text: "用户输入" },
  { id: "l1", tag: "line", attrs: { x1: "192", y1: "130", x2: "256", y2: "130", stroke: "#64748b", "stroke-width": "1.5" }, text: "" },
  { id: "n2", tag: "rect", attrs: { x: "256", y: "98", width: "184", height: "64", rx: "10", fill: "#eef2f6", stroke: "#94a3b8", "stroke-width": "1.5" }, text: "" },
  { id: "t2", tag: "text", attrs: { x: "348", y: "136", "font-size": "15", "text-anchor": "middle", fill: "#0f172a" }, text: "Agent Harness" },
  { id: "l2", tag: "path", attrs: { d: "M440 130 H500 M500 54 V206 M500 54 H552 M500 130 H552 M500 206 H552", fill: "none", stroke: "#64748b", "stroke-width": "1.5" }, text: "" },
  { id: "n3", tag: "rect", attrs: { x: "552", y: "26", width: "268", height: "56", rx: "10", fill: "#eef2f6", stroke: "#94a3b8", "stroke-width": "1.5" }, text: "" },
  { id: "t3", tag: "text", attrs: { x: "686", y: "59", "font-size": "15", "text-anchor": "middle", fill: "#0f172a" }, text: "工具执行与并行调度" },
  { id: "n4", tag: "rect", attrs: { x: "552", y: "102", width: "268", height: "56", rx: "10", fill: "#eef2f6", stroke: "#94a3b8", "stroke-width": "1.5" }, text: "" },
  { id: "t4", tag: "text", attrs: { x: "686", y: "135", "font-size": "15", "text-anchor": "middle", fill: "#0f172a" }, text: "事件溯源记忆系统" },
  { id: "n5", tag: "rect", attrs: { x: "552", y: "178", width: "268", height: "56", rx: "10", fill: "#eef2f6", stroke: "#94a3b8", "stroke-width": "1.5" }, text: "" },
  { id: "t5", tag: "text", attrs: { x: "686", y: "211", "font-size": "15", "text-anchor": "middle", fill: "#0f172a" }, text: "Stream UI 渲染引擎" },
];

const nativeArchPart: MessagePart = {
  id: "qa-svg-arch",
  type: "svg",
  status: "completed",
  sequence: 1,
  content: "",
  data: {
    block_id: "qa_arch",
    title: "系统架构图（原生 SVGBlock）",
    view_box: "0 0 860 260",
    nodes: ARCH_NODES,
    state: "complete",
  },
};

function SvgResponsiveQaApp() {
  const [width, setWidth] = useState(360);
  const [streaming, setStreaming] = useState(false);

  return (
    <div style={{ minHeight: "100vh", padding: "24px", background: "var(--background)", color: "var(--foreground)" }}>
      <div style={{ maxWidth: 1248, margin: "0 auto", display: "grid", gap: 20 }}>
        <header style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <h1 style={{ fontSize: 18, fontWeight: 600, margin: 0 }}>LearnGraph SVG 响应式渲染实机验证</h1>
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
            {WIDTH_PRESETS.map((preset) => (
              <button
                key={preset}
                onClick={() => setWidth(preset)}
                style={{
                  padding: "4px 10px",
                  borderRadius: 8,
                  border: "1px solid var(--border)",
                  background: width === preset ? "var(--foreground)" : "var(--card)",
                  color: width === preset ? "var(--background)" : "var(--foreground)",
                  fontSize: 12,
                  cursor: "pointer",
                }}
                type="button"
              >
                {preset}px
              </button>
            ))}
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, marginLeft: 8 }}>
              <input checked={streaming} onChange={(e) => setStreaming(e.target.checked)} type="checkbox" />
              模拟流式生成中
            </label>
          </div>
        </header>

        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <input
            aria-label="消息容器宽度"
            max={1200}
            min={260}
            onChange={(e) => setWidth(Number(e.target.value))}
            style={{ flex: 1 }}
            type="range"
            value={width}
          />
          <strong style={{ width: 64, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{width}px</strong>
        </div>

        <main
          style={{
            width,
            maxWidth: "100%",
            margin: "0 auto",
            padding: 16,
            border: "1px dashed var(--border)",
            borderRadius: 14,
            background: "var(--card)",
            display: "grid",
            gap: 20,
            boxSizing: "border-box",
          }}
        >
          <p style={{ margin: 0, fontSize: 15, lineHeight: 1.7 }}>
            其中高校“无手机自习室”和高交会 AI 场景落地这两个动向，折射出了当下两条不同的风向：
          </p>

          <SvgIllustration alt="两条值得留意的国内风向" label="两条值得留意的国内风向" svg={TWO_COL_SVG} variant="node" />

          <p style={{ margin: 0, fontSize: 15, lineHeight: 1.7 }}>
            下面是原生流式 SVGBlock 渲染的系统架构图，窄屏下保持最小可读宽度并可横向拖拽/点击放大：
          </p>

          <UnifiedArtifactCard part={nativeArchPart} streaming={streaming} />
        </main>
      </div>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <SvgResponsiveQaApp />
  </StrictMode>,
);
