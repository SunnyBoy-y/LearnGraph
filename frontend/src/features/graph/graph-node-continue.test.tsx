import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import type { KnowledgeNode } from "@/components/graph/knowledge-graph";
import { TooltipProvider } from "@/components/ui/tooltip";
import { workspaceQueryKey } from "@/lib/query-keys";
import { createTestQueryClient } from "@/test/render";
import type { Graph } from "@/types/graphs";
import { GraphWorkspacePage } from "./graph-pages";

vi.mock("@/features/auth/auth-context-value", () => ({
  useAuth: () => ({ workspaceId: "test-workspace", username: "tester", effectivePermissions: [] }),
}));

vi.mock("@/components/graph/knowledge-graph", () => ({
  KnowledgeGraph: (props: {
    nodes: KnowledgeNode[];
    onStudy?: (node: KnowledgeNode["data"] & { id: string }) => void;
  }) => (
    <div>
      {props.nodes.map((node) => (
        <button
          key={node.id}
          type="button"
          onClick={() => props.onStudy?.({ ...node.data, id: node.id })}
        >
          学习:{node.data.label}
        </button>
      ))}
    </div>
  ),
}));

const testGraph: Graph = {
  id: "graph-os",
  workspace_id: "test-workspace",
  goal_id: "goal-os",
  title: "操作系统",
  status: "published",
  revision: 1,
  nodes: [
    {
      id: "root",
      label: "操作系统",
      node_type: "root",
      description: "",
      mastery_stars: 0,
      retrieval_state: "unlearned",
      evidence_state: "none",
      attention_state: "normal",
    },
    {
      id: "node-learning",
      label: "第1章 操作系统概论",
      node_type: "concept",
      description: "",
      mastery_stars: 1,
      retrieval_state: "learning",
      evidence_state: "none",
      attention_state: "normal",
    },
    {
      id: "node-unlearned",
      label: "第3章 进程管理",
      node_type: "concept",
      description: "",
      mastery_stars: 0,
      retrieval_state: "unlearned",
      evidence_state: "none",
      attention_state: "normal",
    },
  ],
  edges: [
    { id: "e1", source_node_id: "root", target_node_id: "node-learning", relation: "contains" },
    { id: "e2", source_node_id: "root", target_node_id: "node-unlearned", relation: "contains" },
  ],
} as Graph;

describe("图谱节点继续学习跳转", () => {
  it("点击学习中节点不再携带自动发送 prompt，未学习节点仍携带首轮学习 prompt", async () => {
    const queryClient = createTestQueryClient();
    queryClient.setQueryData(workspaceQueryKey("test-workspace", "graph", testGraph.id), testGraph);
    queryClient.setQueryData(workspaceQueryKey("test-workspace", "graphs"), [testGraph]);
    queryClient.setQueryData(workspaceQueryKey("test-workspace", "goals"), []);

    const events: Array<{ nodeId?: string; prompt?: string; intent?: string }> = [];
    const listener = (event: Event) => {
      events.push((event as CustomEvent).detail);
    };
    window.addEventListener("learngraph:open-learning-project", listener);

    try {
      render(
        <QueryClientProvider client={queryClient}>
          <TooltipProvider>
            <MemoryRouter initialEntries={[`/w/test-workspace/graphs/${testGraph.id}`]}>
              <Routes>
                <Route path="/w/:workspaceId/graphs/:graphId" element={<GraphWorkspacePage />} />
              </Routes>
            </MemoryRouter>
          </TooltipProvider>
        </QueryClientProvider>,
      );

      fireEvent.click(await screen.findByRole("button", { name: "学习:第1章 操作系统概论" }));
      fireEvent.click(screen.getByRole("button", { name: "学习:第3章 进程管理" }));

      expect(events).toHaveLength(2);
      expect(events[0]).toMatchObject({
        graphId: testGraph.id,
        nodeId: "node-learning",
        intent: "study",
      });
      expect(events[0].prompt).toBeUndefined();

      expect(events[1]).toMatchObject({
        graphId: testGraph.id,
        nodeId: "node-unlearned",
        intent: "study",
      });
      expect(events[1].prompt).toContain("带我学习「第3章 进程管理」");
    } finally {
      window.removeEventListener("learngraph:open-learning-project", listener);
    }
  });
});
