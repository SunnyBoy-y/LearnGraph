import { FileText, Pin, X } from "lucide-react";
import {
  useWorkspaceContextBridge,
  workspaceContextBridge,
} from "./workspace-context-bridge";
import "./workspace-context-bar.css";

function formatLocationTag(location: Record<string, unknown>): string {
  const page = typeof location.page === "number" ? location.page : undefined;
  const total = typeof location.total_pages === "number" ? location.total_pages : undefined;
  if (page) return total ? `P${page}/${total}` : `P${page}`;
  const slide = typeof location.slide === "number" ? location.slide : undefined;
  if (slide) return `S${slide}`;
  const section = typeof location.section === "string" ? location.section.trim() : "";
  if (section) return section.slice(0, 16);
  return "";
}

export function WorkspaceContextBar() {
  const { activeResource, selection, pinnedReferences, followReading } =
    useWorkspaceContextBridge();

  const showAutoChip = Boolean(activeResource && activeResource.kind === "file");
  if (!showAutoChip && pinnedReferences.length === 0) {
    return null;
  }

  const autoLocation = activeResource ? formatLocationTag(activeResource.location) : "";

  return (
    <div className="workspace-context-bar" aria-label="右侧工作区上下文">
      {pinnedReferences.map((ref) => {
        const loc = formatLocationTag(ref.location);
        const snippet = ref.selected_text
          ? ` · ${ref.selected_text.slice(0, 18)}${ref.selected_text.length > 18 ? "…" : ""}`
          : "";
        return (
          <span
            key={ref.key}
            className="workspace-context-chip is-pinned"
            title={ref.selected_text || ref.title}
          >
            <Pin className="size-3 shrink-0" />
            <span className="workspace-context-chip__label">
              {ref.title}
              {loc ? ` · ${loc}` : ""}
              {snippet}
            </span>
            <button
              type="button"
              className="workspace-context-chip__action"
              aria-label={`移除固定引用 ${ref.title}`}
              onClick={() => workspaceContextBridge.unpinReference(ref.key)}
            >
              <X className="size-3" />
            </button>
          </span>
        );
      })}

      {showAutoChip && activeResource ? (
        <span
          className={`workspace-context-chip ${followReading ? "" : "is-paused"}`}
          title={
            followReading
              ? "自动跟随右侧当前阅读位置，发送消息时冻结上下文"
              : "已暂停自动跟随右侧阅读位置"
          }
        >
          <span className="workspace-context-chip__dot" aria-hidden="true" />
          <FileText className="size-3 shrink-0" />
          <span className="workspace-context-chip__label">
            {activeResource.title}
            {autoLocation ? ` · ${autoLocation}` : ""}
            {selection?.text ? " · 已选中片段" : ""}
          </span>
          <button
            type="button"
            className="workspace-context-chip__action"
            aria-label="固定当前阅读位置到对话"
            title="固定到对话（翻页后仍保留）"
            onClick={() =>
              workspaceContextBridge.pinReference({
                kind: activeResource.kind,
                resource_id: activeResource.id,
                title: activeResource.title,
                location: activeResource.location,
                selected_text: selection?.text ?? null,
              })
            }
          >
            <Pin className="size-3" />
          </button>
          <button
            type="button"
            className="workspace-context-chip__action"
            aria-label={followReading ? "暂停跟随右侧阅读" : "恢复跟随右侧阅读"}
            title={followReading ? "暂停自动跟随" : "恢复自动跟随"}
            onClick={() => workspaceContextBridge.setFollowReading(!followReading)}
          >
            <X className="size-3" />
          </button>
        </span>
      ) : null}
    </div>
  );
}
