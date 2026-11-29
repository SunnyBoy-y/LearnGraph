import { render, screen, fireEvent } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { workspaceContextBridge } from "./workspace-context-bridge";
import { WorkspaceContextBar } from "./workspace-context-bar";

describe("WorkspaceContextBridge & WorkspaceContextBar", () => {
  beforeEach(() => {
    workspaceContextBridge.reset();
  });

  it("freezes active reading location and preserves pinned references across page turns", () => {
    workspaceContextBridge.setOpenResources(
      "file",
      [{ kind: "file", id: "f1", title: "ITSM 第一讲.pptx" }],
      { kind: "file", id: "f1", title: "ITSM 第一讲.pptx", location: { page: 3, total_pages: 42 } },
    );
    workspaceContextBridge.pinReference({
      kind: "file",
      resource_id: "f1",
      title: "ITSM 第一讲.pptx",
      location: { page: 3 },
      selected_text: "事件管理的核心流程",
    });

    // User flips to page 8; pinned reference must remain at page 3.
    workspaceContextBridge.updateLocation("f1", "ITSM 第一讲.pptx", { page: 8, total_pages: 42 }, "file");

    const snapshot = workspaceContextBridge.buildFrozenSnapshot();
    expect(snapshot?.active_resource?.location.page).toBe(8);
    expect(snapshot?.pinned_references).toHaveLength(1);
    expect(snapshot?.pinned_references[0].location.page).toBe(3);
    expect(snapshot?.pinned_references[0].selected_text).toBe("事件管理的核心流程");
  });

  it("renders auto-awareness and pinned chips and allows pausing follow mode", () => {
    workspaceContextBridge.setOpenResources(
      "file",
      [{ kind: "file", id: "f1", title: "六级写作与翻译复习讲义.pdf" }],
      { kind: "file", id: "f1", title: "六级写作与翻译复习讲义.pdf", location: { page: 12, total_pages: 40 } },
    );
    render(<WorkspaceContextBar />);
    expect(screen.getByText(/六级写作与翻译复习讲义\.pdf · P12\/40/)).toBeInTheDocument();

    // Pin current location
    fireEvent.click(screen.getByLabelText("固定当前阅读位置到对话"));
    expect(workspaceContextBridge.getState().pinnedReferences).toHaveLength(1);

    // Pause auto-follow
    fireEvent.click(screen.getByLabelText("暂停跟随右侧阅读"));
    expect(workspaceContextBridge.getState().followReading).toBe(false);
    expect(workspaceContextBridge.buildFrozenSnapshot()?.active_resource).toBeNull();
    expect(workspaceContextBridge.buildFrozenSnapshot()?.pinned_references).toHaveLength(1);
  });

  it("dispatches reverse navigation requests to subscribers", () => {
    const spy = vi.fn();
    const unsub = workspaceContextBridge.subscribeNavigateResource(spy);
    workspaceContextBridge.requestNavigateResource({
      fileId: "f2",
      filename: "历年六级写作真题.pdf",
      page: 23,
    });
    expect(spy).toHaveBeenCalledWith(
      expect.objectContaining({ fileId: "f2", page: 23 }),
    );
    unsub();
  });
});
