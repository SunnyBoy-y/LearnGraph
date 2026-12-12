import { act, render, screen, fireEvent } from "@testing-library/react";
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

  it("removes the automatic chip and outbound file context without removing pinned references", () => {
    const file = { kind: "file", id: "f1", title: "六级写作与翻译复习讲义.pdf" };
    const other = { kind: "file", id: "f2", title: "另一份资料.pdf" };
    workspaceContextBridge.setOpenResources("file", [file, other], { ...file, location: { page: 12, total_pages: 40 } });
    render(<WorkspaceContextBar />);
    expect(screen.getByText(/六级写作与翻译复习讲义\.pdf · P12\/40/)).toBeInTheDocument();

    // Pin current location
    fireEvent.click(screen.getByLabelText("固定当前阅读位置到对话"));
    expect(workspaceContextBridge.getState().pinnedReferences).toHaveLength(1);

    fireEvent.click(screen.getByLabelText("从对话中移除当前阅读文件"));
    expect(screen.queryByLabelText("从对话中移除当前阅读文件")).not.toBeInTheDocument();
    act(() => workspaceContextBridge.updateLocation(file.id, file.title, { page: 13 }));
    expect(workspaceContextBridge.buildFrozenSnapshot()).toMatchObject({ active_resource: null, open_resources: [other], pinned_references: [{ resource_id: file.id, location: { page: 12 } }] });

    act(() => workspaceContextBridge.setOpenResources("file", [file, other], { ...other, location: {} }));
    expect(screen.getByText(other.title)).toBeInTheDocument();
    act(() => workspaceContextBridge.setOpenResources("file", [file, other], { ...file, location: {} }));
    expect(screen.queryByLabelText("从对话中移除当前阅读文件")).not.toBeInTheDocument();
    act(() => workspaceContextBridge.setFileReadingIncluded(file.id, true));
    expect(screen.getByLabelText("从对话中移除当前阅读文件")).toBeInTheDocument();
    expect(workspaceContextBridge.buildFrozenSnapshot()?.active_resource?.id).toBe(file.id);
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

  it("clamps oversized resource ids and titles in frozen snapshots", () => {
    workspaceContextBridge.reset();
    const longId = "path:session:" + "x".repeat(2500);
    const longTitle = "t".repeat(300);
    workspaceContextBridge.setOpenResources(
      "file",
      [{ kind: "file", id: longId, title: longTitle }],
      { kind: "file", id: longId, title: longTitle, location: {} },
    );
    const snapshot = workspaceContextBridge.buildFrozenSnapshot();
    expect(snapshot?.open_resources[0]?.id).toHaveLength(2048);
    expect(snapshot?.open_resources[0]?.title).toHaveLength(240);
    expect(snapshot?.active_resource?.id).toHaveLength(2048);
    expect(snapshot?.active_resource?.title).toHaveLength(240);
  });
});
