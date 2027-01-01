import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useState } from "react";
import { useParams } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Check,
  ChevronRight,
  ExternalLink,
  FileText,
  Globe,
  PlayCircle,
  Plus,
  Sparkles,
  Trash2,
  Upload,
} from "lucide-react";
import { uploadFile } from "@/api/files";
import { MoreFileOptions } from "@/features/resources/more-file-options";
import { useFileOptions } from "@/features/resources/use-file-options";
import {
  linkNodeResource,
  listNodeResources,
  unlinkNodeResource,
  updateNodeResource,
} from "@/api/node-resources";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { workspaceContextBridge } from "@/features/chat/workspace-context-bridge";
import { toast } from "@/lib/notifications";
import type {
  NodeProgressBreakdown,
  NodeResourceItem,
  NodeResourceRelationType,
} from "@/types/node-resources";
import "./node-resources-panel.css";

const RELATION_LABELS: Record<NodeResourceRelationType, string> = {
  core: "主要教材",
  supplement: "补充阅读",
  exercise: "补充练习",
  example: "案例参考",
  extension: "拓展延伸",
};

function resourceKindStyle(item: NodeResourceItem) {
  if (item.resource_kind === "source") {
    return { className: "is-web", Icon: Globe };
  }
  if (item.mime_type.startsWith("video/") || /\.(mp4|mov|webm)$/i.test(item.title)) {
    return { className: "is-video", Icon: PlayCircle };
  }
  if (item.mime_type === "application/pdf" || /\.pdf$/i.test(item.title)) {
    return { className: "is-pdf", Icon: FileText };
  }
  return { className: "", Icon: FileText };
}

export function NodeProgressBreakdownCard({
  progress,
}: {
  progress?: NodeProgressBreakdown;
}) {
  if (!progress) return null;
  return (
    <section className="node-progress-card" aria-label="三维学习进度">
      <div className="node-progress-row">
        <div className="node-progress-row__head">
          <span>材料阅读进度</span>
          <strong>{progress.has_linked_resources ? `${progress.reading_progress}%` : "未关联"}</strong>
        </div>
        <div className="node-progress-row__track">
          <div
            className="node-progress-row__fill is-reading"
            style={{ width: `${progress.has_linked_resources ? progress.reading_progress : 0}%` }}
          />
        </div>
      </div>
      <div className="node-progress-row">
        <div className="node-progress-row__head">
          <span>知识掌握程度</span>
          <strong>{progress.mastery_progress}%</strong>
        </div>
        <div className="node-progress-row__track">
          <div
            className="node-progress-row__fill is-mastery"
            style={{ width: `${progress.mastery_progress}%` }}
          />
        </div>
      </div>
      <div className="node-progress-row">
        <div className="node-progress-row__head">
          <span>
            练习完成程度
            {progress.practice_total > 0
              ? ` (${progress.practice_completed}/${progress.practice_total})`
              : ""}
          </span>
          <strong>{progress.practice_progress}%</strong>
        </div>
        <div className="node-progress-row__track">
          <div
            className="node-progress-row__fill is-practice"
            style={{ width: `${progress.practice_progress}%` }}
          />
        </div>
      </div>
      {progress.next_step_hint ? (
        <p className="node-progress-hint">{progress.next_step_hint}</p>
      ) : null}
    </section>
  );
}

export function NodeResourcesPanel({
  graphId,
  nodeId,
  nodeLabel,
  onAskAiForResources,
}: {
  graphId: string;
  nodeId: string;
  nodeLabel: string;
  onAskAiForResources?: (prompt: string) => void;
}) {
  useUiLocale();
  const { workspaceId = "" } = useParams();
  const queryClient = useQueryClient();
  const [showLinkForm, setShowLinkForm] = useState(false);
  const [selectedFileId, setSelectedFileId] = useState("");
  const [relationType, setRelationType] = useState<NodeResourceRelationType>("core");
  const [pageStart, setPageStart] = useState("");
  const [pageEnd, setPageEnd] = useState("");
  const [fragmentLabel, setFragmentLabel] = useState("");
  const [uploading, setUploading] = useState(false);

  const resourcesKey = ["graph-node-resources", graphId, nodeId];
  const resourcesQuery = useQuery({
    queryKey: resourcesKey,
    queryFn: () => listNodeResources(graphId, nodeId),
    staleTime: 10_000,
  });

  const filesQuery = useFileOptions(workspaceId, showLinkForm);

  const linkMutation = useMutation({
    mutationFn: () =>
      linkNodeResource(graphId, nodeId, {
        resource_kind: "file",
        file_id: selectedFileId,
        relation_type: relationType,
        page_start: pageStart ? Number(pageStart) : undefined,
        page_end: pageEnd ? Number(pageEnd) : undefined,
        fragment_label: fragmentLabel.trim() || undefined,
        source: "user",
        status: "confirmed",
      }),
    onSuccess: async () => {
      setSelectedFileId("");
      setPageStart("");
      setPageEnd("");
      setFragmentLabel("");
      setShowLinkForm(false);
      toast.success("已关联学习材料");
      await queryClient.invalidateQueries({ queryKey: resourcesKey });
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err : "关联失败");
    },
  });

  const confirmMutation = useMutation({
    mutationFn: (item: NodeResourceItem) =>
      updateNodeResource(graphId, nodeId, item.link_id, {
        resource_kind: item.resource_kind,
        status: "confirmed",
      }),
    onSuccess: async () => {
      toast.success("已确认该学习资源");
      await queryClient.invalidateQueries({ queryKey: resourcesKey });
    },
  });

  const unlinkMutation = useMutation({
    mutationFn: (item: NodeResourceItem) =>
      unlinkNodeResource(graphId, nodeId, item.link_id, item.resource_kind),
    onSuccess: async () => {
      toast.success("已解除关联");
      await queryClient.invalidateQueries({ queryKey: resourcesKey });
    },
  });

  const handleUploadAndLink = async (file: File) => {
    setUploading(true);
    try {
      const uploaded = await uploadFile(file);
      await linkNodeResource(graphId, nodeId, {
        resource_kind: "file",
        file_id: uploaded.id,
        relation_type: "core",
        source: "user",
        status: "confirmed",
      });
      toast.success(`已上传并关联「${uploaded.original_name}」`);
      await queryClient.invalidateQueries({ queryKey: resourcesKey });
    } catch (err) {
      toast.error(err instanceof Error ? err : translateUi("上传失败", "Upload failed"));
    } finally {
      setUploading(false);
    }
  };

  const openResource = (item: NodeResourceItem) => {
    if (item.resource_kind === "source" && item.url) {
      window.open(item.url, "_blank", "noopener,noreferrer");
      return;
    }
    if (item.locator.startsWith("chunk:")) {
      const href = `/w/${encodeURIComponent(workspaceId)}/documents/${encodeURIComponent(item.resource_id)}?chunk=${encodeURIComponent(item.locator.slice(6))}`;
      window.open(href, "_blank", "noopener,noreferrer");
      return;
    }
    workspaceContextBridge.requestNavigateResource({
      fileId: item.resource_id,
      filename: item.title,
      mimeType: item.mime_type,
      page: item.page_start ?? undefined,
      locator: item.locator || undefined,
    });
  };

  const items = resourcesQuery.data?.items ?? [];

  return (
    <div className="node-resources-panel">
      <div className="node-resources-panel__head">
        <h3>关联材料</h3>
        <div className="flex items-center gap-1">
          <label className="inline-flex cursor-pointer items-center gap-1 rounded-md border px-2 py-1 text-xs hover:bg-muted">
            <Upload className="size-3" />
            <span>{uploading ? "上传中…" : "上传"}</span>
            <input
              type="file"
              className="hidden"
              disabled={uploading}
              onChange={(event) => {
                const chosen = event.currentTarget.files?.[0];
                event.currentTarget.value = "";
                if (chosen) void handleUploadAndLink(chosen);
              }}
            />
          </label>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => setShowLinkForm((v) => !v)}
          >
            <Plus className="size-3" />
            关联资源
          </Button>
        </div>
      </div>

      {showLinkForm ? (
        <form
          className="node-resources-link-form"
          onSubmit={(event) => {
            event.preventDefault();
            if (selectedFileId && !linkMutation.isPending) {
              linkMutation.mutate();
            }
          }}
        >
          <select
            aria-label="选择工作区文件"
            value={selectedFileId}
            onChange={(event) => setSelectedFileId(event.target.value)}
          >
            <option value="">选择文件库中的学习材料…</option>
            {filesQuery.items.map((file) => (
              <option key={file.id} value={file.id}>
                {file.original_name}
              </option>
            ))}
          </select>
          <MoreFileOptions query={filesQuery} />
          <div className="node-resources-link-form__row">
            <select
              aria-label="关联类型"
              value={relationType}
              onChange={(event) =>
                setRelationType(event.target.value as NodeResourceRelationType)
              }
            >
              {Object.entries(RELATION_LABELS).map(([key, label]) => (
                <option key={key} value={key}>
                  {label}
                </option>
              ))}
            </select>
            <Input
              aria-label="片段说明"
              placeholder="片段说明（如：三段式模板）"
              value={fragmentLabel}
              onChange={(event) => setFragmentLabel(event.target.value)}
            />
          </div>
          <div className="node-resources-link-form__row">
            <Input
              type="number"
              min={1}
              aria-label="起始页码"
              placeholder="起始页码（可选）"
              value={pageStart}
              onChange={(event) => setPageStart(event.target.value)}
            />
            <Input
              type="number"
              min={1}
              aria-label="结束页码"
              placeholder="结束页码（可选）"
              value={pageEnd}
              onChange={(event) => setPageEnd(event.target.value)}
            />
          </div>
          <div className="flex justify-end gap-1.5">
            <Button
              size="xs"
              variant="ghost"
              type="button"
              onClick={() => setShowLinkForm(false)}
            >
              {translateUi("取消", "Cancel")}
            </Button>
            <Button
              size="xs"
              type="submit"
              disabled={!selectedFileId || linkMutation.isPending}
            >
              确认关联
            </Button>
          </div>
        </form>
      ) : null}

      {resourcesQuery.isPending ? (
        <p className="text-xs text-muted-foreground" role="status">
          正在加载学习材料…
        </p>
      ) : items.length === 0 ? (
        <div className="node-resources-empty">
          <p className="m-0">此知识节点暂未关联真实学习材料。</p>
          <p className="m-0">你可以上传讲义/教材、从文件库关联片段，或让 AI 主动检索资料。</p>
        </div>
      ) : (
        <div className="node-resources-panel__list">
          {items.map((item) => {
            const { className, Icon } = resourceKindStyle(item);
            const pct = Math.round((item.reading_progress ?? 0) * 100);
            return (
              <article
                key={`${item.resource_kind}:${item.link_id}`}
                className={`node-resource-card ${item.status === "candidate" ? "is-candidate" : ""}`}
              >
                <div className="node-resource-card__top">
                  <span className={`node-resource-card__icon ${className}`}>
                    <Icon className="size-4" />
                  </span>
                  <div className="node-resource-card__main">
                    <div className="node-resource-card__title-row">
                      <button
                        type="button"
                        className="node-resource-card__title"
                        title={item.title}
                        onClick={() => openResource(item)}
                      >
                        {item.title}
                      </button>
                      <button
                        type="button"
                        className="text-muted-foreground hover:text-foreground"
                        aria-label={`打开 ${item.title}`}
                        onClick={() => openResource(item)}
                      >
                        {item.resource_kind === "source" ? (
                          <ExternalLink className="size-3.5" />
                        ) : (
                          <ChevronRight className="size-3.5" />
                        )}
                      </button>
                    </div>
                    {item.fragment_label ? (
                      <span className="node-resource-card__fragment" title={item.fragment_label}>
                        {item.fragment_label}
                      </span>
                    ) : null}
                    <div className="node-resource-card__meta">
                      {item.status === "candidate" ? (
                        <span className="node-resource-badge is-candidate">AI 推荐候选</span>
                      ) : (
                        <span className="node-resource-badge is-linked">原文已关联</span>
                      )}
                      <span>{RELATION_LABELS[item.relation_type] ?? "学习材料"}</span>
                      <span>{pct > 0 ? `已读 ${pct}%` : "未阅读"}</span>
                    </div>
                  </div>
                </div>

                {pct > 0 ? (
                  <div className="node-resource-card__progress">
                    <div className="node-resource-card__track">
                      <div
                        className="node-resource-card__fill"
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                    <span className="node-resource-card__pct">{pct}%</span>
                  </div>
                ) : null}

                <div className="node-resource-card__actions">
                  {item.status === "candidate" ? (
                    <Button
                      size="xs"
                      variant="secondary"
                      disabled={confirmMutation.isPending}
                      onClick={() => confirmMutation.mutate(item)}
                    >
                      <Check className="size-3" />
                      确认关联
                    </Button>
                  ) : null}
                  <Button
                    size="icon-xs"
                    variant="ghost"
                    aria-label={`解除关联 ${item.title}`}
                    title="解除关联"
                    disabled={unlinkMutation.isPending}
                    onClick={() => unlinkMutation.mutate(item)}
                  >
                    <Trash2 className="size-3" />
                  </Button>
                </div>
              </article>
            );
          })}
        </div>
      )}

      <Button
        size="sm"
        variant="outline"
        className="w-full border-dashed"
        onClick={() => {
          const prompt = `请为知识节点「${nodeLabel}」检索工作区已有材料或优质学习资料，并用 resource_link_node 建立候选关联（附上具体页码或来源依据）。`;
          if (onAskAiForResources) {
            onAskAiForResources(prompt);
          } else {
            workspaceContextBridge.requestQuickAsk({
              action: "ask",
              resourceId: nodeId,
              title: nodeLabel,
              selectedText: prompt,
              location: {},
            });
            toast.success("已将找资料请求填入对话输入框");
          }
        }}
      >
        <Sparkles className="size-3.5" />
        AI 寻找更多学习资料
      </Button>
    </div>
  );
}
