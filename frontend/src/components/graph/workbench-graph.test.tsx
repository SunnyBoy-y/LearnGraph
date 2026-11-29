import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { authStore } from '@/api/auth-store';
import { apiClient } from '@/api/client';
import { describe, expect, it, vi } from "vitest";
import type { ComponentType, ReactNode } from "react";
import type { KnowledgeNode } from "./knowledge-graph";
import { graphLayoutFixture } from "./workbench-layout-fixture";
import { WorkbenchGraph } from "./workbench-graph";

vi.mock("@xyflow/react", () => ({
  Background: () => null,
  BackgroundVariant: { Dots: "dots" },
  MiniMap: () => <div data-testid="minimap" />,
  ViewportPortal: ({ children }: { children: ReactNode }) => children,
  ReactFlow: ({
    nodes,
    nodeTypes,
    nodesDraggable,
    onNodeDragStop,
    children,
  }: {
    nodes: KnowledgeNode[];
    nodeTypes?: Record<string, ComponentType<{ id: string; data: KnowledgeNode["data"]; selected?: boolean }>>;
    nodesDraggable?: boolean;
    onNodeDragStop?: (event: unknown, node: KnowledgeNode) => void;
    children: ReactNode;
  }) => {
    const Card = nodeTypes?.knowledge;
    return (
    <div data-testid="canvas" data-draggable={String(Boolean(nodesDraggable))}>
      {nodes.map(node => (
        <div
          key={node.id}
          data-node={node.id}
          data-position={`${node.position.x},${node.position.y}`}
          onClick={() => onNodeDragStop?.({}, { ...node, position: { x: 999, y: 888 } })}
        >
          {Card ? <Card id={node.id} data={node.data} selected={node.selected} /> : null}
        </div>
      ))}
      {children}
    </div>
    );
  },
}));

const canvasPositions = () => Array.from(screen.getByTestId("canvas").querySelectorAll<HTMLElement>("[data-node]"), el => [el.dataset.node, el.dataset.position]);

describe("workbench modes", () => {
  it.each([7, 20, 50, 100])("switches %i nodes independently and renders a canvas-free catalog", { timeout: 15000 }, size => {
    const fixture = graphLayoutFixture(size);
    const select = vi.fn();
    const { container } = render(<WorkbenchGraph {...fixture} onSelect={select} />);
    expect(screen.getByRole("button", { name: "学习路线", pressed: true })).toBeTruthy();
    const route = canvasPositions();
    expect(route).toHaveLength(size);
    fireEvent.click(screen.getByRole("button", { name: "知识关系" }));
    expect(canvasPositions()).not.toEqual(route);
    fireEvent.click(screen.getByRole("button", { name: "节点总览" }));
    expect(screen.queryByTestId("canvas")).toBeNull();
    expect(screen.queryByRole("button", { name: "放大图谱" })).toBeNull();
    expect(container.querySelectorAll("[data-card-id]")).toHaveLength(size);
    const card = container.querySelector<HTMLElement>('[data-card-id="n4"]')!;
    expect(card.classList.contains("wb-card--locked")).toBe(true);
    fireEvent.click(within(card).getByRole("button"));
    expect(select).toHaveBeenCalledWith(expect.objectContaining({ id: "n4" }));
    fireEvent.click(screen.getByRole("button", { name: "学习路线" }));
    expect(canvasPositions()).toEqual(route);
  });

  it("keeps layout positions when learning status, search and selection change", () => {
    const fixture = graphLayoutFixture(7);
    const { rerender } = render(<WorkbenchGraph {...fixture} />);
    const before = canvasPositions();
    rerender(<WorkbenchGraph {...fixture} nodes={fixture.nodes.map(node => ({ ...node, data: { ...node.data, stars: 3 } }))} currentId="n4" selectedId="n4" matchIds={["n4"]} />);
    expect(canvasPositions()).toEqual(before);
  });

  it("highlights connected edges, dims unrelated ones, and reveals association edges on demand without re-layout", () => {
    const fixture = graphLayoutFixture(7);
    const edgesWithAssoc = [
      ...fixture.edges,
      { id: "assoc-1-5", source: "n1", target: "n5", label: "关联", data: { relation: "related" } },
    ];
    const { container, rerender } = render(<WorkbenchGraph nodes={fixture.nodes} edges={edgesWithAssoc} />);
    const before = canvasPositions();
    // Association edge is hidden by default in route view
    expect(container.querySelectorAll(".wb-edge--association")).toHaveLength(0);

    // Selecting n1 reveals its association edge and highlights connected edges without moving nodes
    rerender(<WorkbenchGraph nodes={fixture.nodes} edges={edgesWithAssoc} selectedId="n1" />);
    expect(canvasPositions()).toEqual(before);
    expect(container.querySelectorAll(".wb-edge--association")).toHaveLength(1);
    expect(container.querySelectorAll(".wb-edge--active").length).toBeGreaterThan(0);
    expect(container.querySelectorAll(".wb-edge--dim").length).toBeGreaterThan(0);

    // Toggling "仅显示主要关系" shows all association edges without re-layout
    rerender(<WorkbenchGraph nodes={fixture.nodes} edges={edgesWithAssoc} />);
    expect(container.querySelectorAll(".wb-edge--association")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "仅显示主要关系" }));
    expect(container.querySelectorAll(".wb-edge--association")).toHaveLength(1);
    expect(canvasPositions()).toEqual(before);
  });

  it("persists dragged nodes on the server and resets a view via 整理布局", async () => {
    authStore.setSession({ workspaceId: 'graph-w', userId: 'graph-user', accessToken: 'token' });
    let saved: Record<string, Record<string, { x: number; y: number }>> = {};
    let revision = 0;
    const get = vi.spyOn(apiClient, 'get').mockImplementation(async () => ({ value: saved, revision }));
    const patch = vi.spyOn(apiClient, 'patch').mockImplementation(async (_path, request) => {
      const { view, node_id, position } = request as { view: string; node_id?: string; position?: { x: number; y: number } };
      saved = { ...saved };
      if (node_id && position) saved[view] = { ...saved[view], [node_id]: position };
      else delete saved[view];
      return { value: saved, revision: ++revision };
    });
    try {
    const fixture = graphLayoutFixture(7);
    const mountGraph = () => render(<QueryClientProvider client={new QueryClient()}><WorkbenchGraph {...fixture} graphId="g-free-1" /></QueryClientProvider>);
    const { container, unmount } = mountGraph();
    await waitFor(() => expect(get).toHaveBeenCalled());
    expect(screen.getByTestId("canvas").dataset.draggable).toBe("true");

    // Edge labels are hidden by default
    expect(container.querySelectorAll(".wb-edge text")).toHaveLength(0);

    // Hovering an edge reveals its label
    const hitPath = container.querySelector(".wb-edge__hit")!;
    fireEvent.mouseEnter(hitPath);
    expect(container.querySelectorAll(".wb-edge text").length).toBeGreaterThan(0);
    fireEvent.mouseLeave(hitPath);
    expect(container.querySelectorAll(".wb-edge text")).toHaveLength(0);

    // Dragging n1 updates ONLY n1's position
    const before = Object.fromEntries(canvasPositions());
    fireEvent.click(container.querySelector('[data-node="n1"]')!);
    const afterDrag = Object.fromEntries(canvasPositions());
    expect(afterDrag.n1).toBe("999,888");
    expect(afterDrag.n0).toBe(before.n0);
    expect(afterDrag.n2).toBe(before.n2);

    await waitFor(() => expect(patch).toHaveBeenCalledWith('/graphs/g-free-1/canvas-positions', { view: 'route', node_id: 'n1', position: { x: 999, y: 888 } }, expect.anything()));
    expect(localStorage.getItem('learngraph:wb-canvas-v2:g-free-1') ?? '').not.toContain('999');
    unmount();
    mountGraph();
    await waitFor(() => expect(Object.fromEntries(canvasPositions()).n1).toBe('999,888'));
    expect(Object.fromEntries(canvasPositions()).n2).toBe(before.n2);
    fireEvent.click(screen.getByRole('button', { name: '整理布局' }));
    await waitFor(() => expect(patch).toHaveBeenLastCalledWith('/graphs/g-free-1/canvas-positions', { view: 'route' }, expect.anything()));
    expect(Object.fromEntries(canvasPositions()).n1).toBe(before.n1);
    } finally { get.mockRestore(); patch.mockRestore(); authStore.clear(); }
  });

  it("supports collapsing and expanding subtrees in route view while keeping unaffected nodes intact", () => {
    const fixture = graphLayoutFixture(7);
    const { container } = render(<WorkbenchGraph {...fixture} />);
    const initialNodes = canvasPositions();
    expect(initialNodes).toHaveLength(7);
    // n1 has child n4 (and grandchild n6) in the tree hierarchy
    const beforeN2 = Object.fromEntries(initialNodes).n2;
    const collapseBtn = screen.getByRole("button", { name: /折叠 RAG 企业知识检索/ });
    fireEvent.click(collapseBtn);
    const afterCollapse = Object.fromEntries(canvasPositions());
    expect(afterCollapse.n1).toBeDefined();
    expect(afterCollapse.n4).toBeUndefined();
    expect(afterCollapse.n6).toBeUndefined();
    expect(afterCollapse.n2).toBeDefined();
    expect(beforeN2).toBeDefined();

    // Re-expanding restores all 7 nodes
    const expandBtn = screen.getByRole("button", { name: /展开 RAG 企业知识检索/ });
    fireEvent.click(expandBtn);
    expect(canvasPositions()).toHaveLength(7);
    // Level badges and summary remain visible on rendered cards
    expect(container.querySelectorAll(".wb-card__level").length).toBeGreaterThan(0);
  });
});
