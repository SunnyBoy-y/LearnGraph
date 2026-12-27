import { useState } from "react";
import { createRoot } from "react-dom/client";
import "@xyflow/react/dist/style.css";
import "@/index.css";
import { KnowledgeGraph } from "@/components/graph/knowledge-graph";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { graphLayoutFixture } from "@/test/fixtures/graph-layout";
import { applyAppearance } from "@/lib/appearance";

const params = new URLSearchParams(location.search);
const raw = Number(params.get("nodes"));
if (params.get("theme") === "dark") applyAppearance({ theme: "dark", colorTheme: params.get("color") }, false);
const size = [7, 20, 50, 100].includes(raw) ? raw : 7;
const { nodes, edges } = graphLayoutFixture(size);
function Preview() {
  const [selected, setSelected] = useState("n1");
  return <main style={{ display: "grid", gridTemplateRows: "auto minmax(0, 1fr)", height: "100dvh", padding: "16px 20px", gap: 12, background: "var(--background)", color: "var(--foreground)" }}>
    <header><h1 style={{ fontWeight: 700, fontSize: 21 }}>LearnGraph · 图谱布局验收</h1><p style={{ color: "var(--muted-foreground)" }}>合成图谱 · {size} 个节点</p></header>
    <div style={{ border: "1px solid var(--border)", borderRadius: 14, overflow: "hidden" }}>
      <KnowledgeGraph layout="tree" initialFit="view" minimumZoom={0.01} allowLayoutSwitch nodes={nodes} edges={edges} title={`合成图谱 · ${size} 个节点`} currentId="n1" selectedId={selected} onSelect={node => setSelected(node.id)} onStudy={() => undefined} onOpenExplore={() => undefined} />
    </div>
  </main>;
}

const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
createRoot(document.getElementById("root")!).render(<QueryClientProvider client={queryClient}><Preview /></QueryClientProvider>);
