import { createRoot } from "react-dom/client";
// Match the app: Tailwind's base styles load before the lazy answer renderer.
import "@/index.css";
import "@/styles/chat-answer-alignment.css";
import { MessageReading } from "@/components/chat/message-reading";
import { StreamUI } from "@/components/chat/stream-ui";

const title = "知识图谱控件示例（可拖拽、缩放）";
const labels = ["LearnGraph 图谱流程", "目标澄清与编辑卡", "图谱生成审阅卡", "节点练习与间隔复习"];
const graph = {
  protocol: "suip/0.1", component: "graph", block_id: "graph-inline", revision: 1, state: "completed",
  props: { title, graph_layout: "mindmap" },
  nodes: labels.map((label, i) => ({ id: `n${i}`, label })),
  edges: labels.slice(1).map((_, i) => ({ id: `e${i}`, source: "n0", target: `n${i + 1}` })),
};

const embedded = new URLSearchParams(location.search).has("document");
const documentSnapshot = {
  ...graph, component: "document", block_id: "embedded-graph-ui", props: { title: "图谱文档" },
  nodes: [], edges: [], blocks: [{ id: "embedded-graph", type: "graph", visual: { props: graph.props, nodes: graph.nodes, edges: graph.edges } }],
};

createRoot(document.getElementById("root")!).render(
  <main className="chat-canvas-page" style={{ height: "100dvh" }}>
    <div data-conversation-scroll style={{ height: "100%", overflow: "auto" }}>
      <div className="chat-messages-content">
        <article className="is-assistant">
          <div data-message-content>
            <MessageReading>
              <div className="message-answer-segment answer-flow">
                <p>图谱前面的正文。</p>
                <StreamUI data={embedded ? documentSnapshot : graph} partId="graph-inline" />
                <p>图谱后面的正文。</p>
              </div>
            </MessageReading>
          </div>
        </article>
      </div>
    </div>
  </main>,
);
