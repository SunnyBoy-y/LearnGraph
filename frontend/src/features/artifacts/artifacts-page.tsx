import { useStopSharing } from "@/components/shared/stop-sharing-dialog";
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useCallback, useMemo, useRef, useState, type ChangeEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { WorkspaceFileLink } from "@/components/resources/workspace-file-link";
import { useNavigate } from "react-router-dom";
import {
  Check,
  Copy,
  Ellipsis,
  ExternalLink,
  FileText,
  Link2,
  LoaderCircle,
  Package,
  Pencil,
  Plus,
  RefreshCw,
  Trash2,
  Upload,
} from "lucide-react";
import { toast } from '@/lib/notifications';
import { applyRangeSelection, useEscapeKey } from "@/lib/list-selection";

import {
  artifactShareUrl,
  batchArtifactCardShareTokens,
  cardShareUrl,
  createArtifact,
  createArtifactShareToken,
  deleteArtifact,
  deleteArtifactCardShareTokenRecord,
  deleteArtifactVersion,
  listArtifactShareTokens,
  listAllArtifactCardShares,
  listArtifactVersions,
  listArtifacts,
  publishArtifactVersion,
  revealArtifactCardShareToken,
  revokeArtifactShareToken,
  revokeArtifactCardShareToken,
  updateArtifact,
  updateArtifactVersion,
} from "@/api/artifacts";
import { uploadFile } from "@/api/files";
import { MoreFileOptions } from "@/features/resources/more-file-options";
import { useFileOptions } from "@/features/resources/use-file-options";
import {
  PageFrame,
  SectionHeading,
} from "@/components/shared/page-elements";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Textarea } from "@/components/ui/textarea";
import { useAuth } from "@/features/auth/auth-context-value";
import { CardArtifactsPanel, useGalleryCards } from "@/features/artifacts/card-artifacts-panel";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { DECLARATIVE_COMPONENT_CARD_TYPE } from "@/features/artifacts/card-types";
import { ArtifactCardShell } from "@/features/artifacts/card-preview";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { FileRecord } from "@/types/files";
import type {
  ArtifactCard,
  ArtifactShareTokenCreated,
  ArtifactSummary,
  ArtifactVersion,
  ArtifactCardShareManagement,
} from "@/types/artifacts";

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  const value = bytes / 1024 ** index;
  return `${value >= 10 || index === 0 ? value.toFixed(0) : value.toFixed(1)} ${units[index]}`;
}

function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString();
}

function artifactQueryKey(workspaceId: string) {
  return workspaceQueryKey(workspaceId, "artifacts");
}

function artifactVersionsQueryKey(workspaceId: string, artifactId: string) {
  return workspaceQueryKey(workspaceId, "artifacts", artifactId, "versions");
}

function shareTokensQueryKey(workspaceId: string, versionId: string) {
  return workspaceQueryKey(workspaceId, "artifacts", "versions", versionId, "share-tokens");
}

export function ArtifactsPage() {
  useUiLocale();
  const { workspaceId } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [createOpen, setCreateOpen] = useState(false);
  const [publishTarget, setPublishTarget] = useState<ArtifactSummary | null>(null);
  const [shareVersion, setShareVersion] = useState<ArtifactVersion | null>(null);
  const [editArtifactTarget, setEditArtifactTarget] = useState<ArtifactSummary | null>(null);
  const [deleteArtifactTarget, setDeleteArtifactTarget] = useState<ArtifactSummary | null>(null);
  const [editVersionTarget, setEditVersionTarget] = useState<ArtifactVersion | null>(null);
  const [deleteVersionTarget, setDeleteVersionTarget] = useState<ArtifactVersion | null>(null);
  const [expandedId, setExpandedId] = useState<string | null>(null);

  const artifacts = useQuery({
    queryKey: artifactQueryKey(workspaceId),
    queryFn: listArtifacts,
  });

  const versions = useQuery({
    queryKey: artifactVersionsQueryKey(workspaceId, expandedId ?? "__none__"),
    queryFn: () => listArtifactVersions(expandedId as string),
    enabled: Boolean(expandedId),
  });

  const invalidateArtifacts = () =>
    queryClient.invalidateQueries({ queryKey: artifactQueryKey(workspaceId) });

  const createMutation = useMutation({
    mutationFn: createArtifact,
    onSuccess: async () => {
      await invalidateArtifacts();
      toast.success(translateUi("产物已创建", "Artifact created"));
      setCreateOpen(false);
    },
    onError: (error: Error) => toast.error(error),
  });

  const updateArtifactMutation = useMutation({
    mutationFn: (payload: { artifactId: string; name: string; description: string }) =>
      updateArtifact(payload.artifactId, {
        name: payload.name,
        description: payload.description,
      }),
    onSuccess: async () => {
      await invalidateArtifacts();
      toast.success(translateUi("产物已更新", "Artifact updated"));
      setEditArtifactTarget(null);
    },
    onError: (error: Error) => toast.error(error),
  });

  const deleteArtifactMutation = useMutation({
    mutationFn: deleteArtifact,
    onSuccess: async (deleted) => {
      await invalidateArtifacts();
      setExpandedId((current) => (current === deleted.id ? null : current));
      toast.success(translateUi("产物已删除", "Artifact deleted"));
      setDeleteArtifactTarget(null);
    },
    onError: (error: Error) => toast.error(error),
  });

  const updateVersionMutation = useMutation({
    mutationFn: (payload: { versionId: string; releaseNotes: string }) =>
      updateArtifactVersion(payload.versionId, { release_notes: payload.releaseNotes }),
    onSuccess: async () => {
      if (expandedId) {
        await queryClient.invalidateQueries({
          queryKey: artifactVersionsQueryKey(workspaceId, expandedId),
        });
      }
      toast.success(translateUi("版本说明已更新", "Version notes updated"));
      setEditVersionTarget(null);
    },
    onError: (error: Error) => toast.error(error),
  });

  const deleteVersionMutation = useMutation({
    mutationFn: deleteArtifactVersion,
    onSuccess: async () => {
      await invalidateArtifacts();
      if (expandedId) {
        await queryClient.invalidateQueries({
          queryKey: artifactVersionsQueryKey(workspaceId, expandedId),
        });
      }
      toast.success(translateUi("版本已删除", "Version deleted"));
      setDeleteVersionTarget(null);
    },
    onError: (error: Error) => toast.error(error),
  });

  const galleryCards = useGalleryCards(workspaceId);
  const galleryShares = useGalleryShares(workspaceId);

  return (
    <PageFrame className="min-w-0 max-w-[1760px] gap-4 sm:gap-5">
      <header className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <h1
            className="break-words text-balance text-xl font-semibold tracking-tight sm:text-2xl"
            data-page-title
          >
            {translateUi("产物库", "Artifacts")}
          </h1>
          <p className="mt-1 text-xs leading-5 text-muted-foreground sm:text-sm">
            {translateUi("探索、管理与分享你的学习成果。", "Explore, manage and share your learning outcomes.")}
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <Button
            onClick={() => navigate(`/w/${workspaceId}/chat/new`)}
            size="sm"
            type="button"
          >
            <Plus className="size-4" />
            {translateUi("新建产物", "New artifact")}
          </Button>
        </div>
      </header>

      <Tabs className="artifact-gallery-area" defaultValue="cards">
        <TabsList>
          <TabsTrigger value="cards">我的产物{galleryCards.data && <GalleryCount count={galleryCards.data.length} />}</TabsTrigger>
          {/* 「文件产物」入口已永久下线：不再提供 tab 触发器，页面内无法进入该视图。
              仅断入口——后端 /artifacts 系列接口、Artifact / ArtifactVersion 数据与
              已发出的分享链接原样保留；实现（含下方 value="files" 的 TabsContent）
              也一并保留，后续若需恢复只需把触发器加回此处。 */}
          <TabsTrigger value="shared">已分享{galleryShares.data && <GalleryCount count={galleryShares.data.length} />}</TabsTrigger>
        </TabsList>

        <TabsContent className="mt-3" value="cards">
          <CardArtifactsPanel workspaceId={workspaceId} />
        </TabsContent>

        {/* 已下线保留：value="files" 已无对应触发器，Tabs 为受控于 defaultValue="cards"
            的非受控组件，该视图永远不会被激活，仅作实现留存。 */}
        <TabsContent className="mt-3 grid gap-4" value="files">
          <CreateArtifactDialog
            busy={createMutation.isPending}
            onOpenChange={setCreateOpen}
            open={createOpen}
            onSubmit={(payload) => createMutation.mutate(payload)}
          />

          {/* 扁平化：Tab 已表达「文件产物」，不再叠一层 section card 与重复标题。 */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <p className="text-xs leading-5 text-muted-foreground">
              每个产物可以发布多个不可变版本，分享令牌只作用于单个版本。
            </p>
            <div className="flex items-center gap-2">
              <Button onClick={() => setCreateOpen(true)} size="sm" type="button" variant="outline">
                <Plus className="size-4" />
                {translateUi("新建产物", "New artifact")}
              </Button>
              <Button
                disabled={artifacts.isFetching}
                onClick={() => void artifacts.refetch()}
                size="sm"
                type="button"
                variant="ghost"
              >
                <RefreshCw className={`size-4 ${artifacts.isFetching ? "animate-spin" : ""}`} />
                {translateUi("刷新", "Refresh")}
              </Button>
            </div>
          </div>

          {artifacts.isPending ? (
            <div className="grid gap-3">
              <Skeleton className="h-20 w-full" />
              <Skeleton className="h-20 w-full" />
            </div>
          ) : artifacts.isError ? (
            <p className="text-sm text-destructive">
              {artifacts.error instanceof Error ? artifacts.error.message : "加载产物失败"}
            </p>
          ) : artifacts.data?.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-xl border border-dashed p-8 text-center">
              <Package className="size-6 text-muted-foreground" />
              <p className="text-sm font-medium">还没有产物</p>
              <p className="text-xs text-muted-foreground">
                创建产物后，可以从工作区文件发布不可变版本。
              </p>
            </div>
          ) : (
            <div className="flex flex-col divide-y rounded-xl border">
              {artifacts.data?.map((artifact) => (
                <ArtifactRow
                  artifact={artifact}
                  expanded={expandedId === artifact.id}
                  key={artifact.id}
                  onExpand={() =>
                    setExpandedId((current) => (current === artifact.id ? null : artifact.id))
                  }
                  onPublish={() => setPublishTarget(artifact)}
                  versions={versions.data}
                  versionsPending={versions.isPending && expandedId === artifact.id}
                  onShare={setShareVersion}
                  onEdit={() => setEditArtifactTarget(artifact)}
                  onDelete={() => setDeleteArtifactTarget(artifact)}
                  onEditVersion={setEditVersionTarget}
                  onDeleteVersion={setDeleteVersionTarget}
                />
              ))}
            </div>
          )}

      <EditArtifactDialog
        artifact={editArtifactTarget}
        busy={updateArtifactMutation.isPending}
        key={editArtifactTarget?.id ?? "none"}
        onOpenChange={(next) => {
          if (!next) setEditArtifactTarget(null);
        }}
        onSubmit={(payload) =>
          updateArtifactMutation.mutate({
            artifactId: editArtifactTarget!.id,
            ...payload,
          })
        }
        open={Boolean(editArtifactTarget)}
      />

      <DeleteArtifactDialog
        artifact={deleteArtifactTarget}
        busy={deleteArtifactMutation.isPending}
        onClose={() => setDeleteArtifactTarget(null)}
        onConfirm={() => deleteArtifactMutation.mutate(deleteArtifactTarget!.id)}
      />

      <EditVersionDialog
        version={editVersionTarget}
        busy={updateVersionMutation.isPending}
        key={editVersionTarget?.id ?? "none"}
        onOpenChange={(next) => {
          if (!next) setEditVersionTarget(null);
        }}
        onSubmit={(releaseNotes) =>
          updateVersionMutation.mutate({
            versionId: editVersionTarget!.id,
            releaseNotes,
          })
        }
        open={Boolean(editVersionTarget)}
      />

      <DeleteVersionDialog
        version={deleteVersionTarget}
        busy={deleteVersionMutation.isPending}
        onClose={() => setDeleteVersionTarget(null)}
        onConfirm={() => deleteVersionMutation.mutate(deleteVersionTarget!.id)}
      />

      <PublishVersionDialog
        artifact={publishTarget}
        onClose={() => setPublishTarget(null)}
        onPublished={async () => {
          await invalidateArtifacts();
          if (publishTarget) {
            await queryClient.invalidateQueries({
              queryKey: artifactVersionsQueryKey(workspaceId, publishTarget.id),
            });
          }
          setPublishTarget(null);
        }}
        workspaceId={workspaceId}
      />

      {shareVersion ? (
        <ShareVersionDialog
          onClose={() => setShareVersion(null)}
          version={shareVersion}
          workspaceId={workspaceId}
        />
      ) : null}
        </TabsContent>
        <TabsContent className="mt-3" value="shared">
          <SharedCardPagesPanel workspaceId={workspaceId} />
        </TabsContent>
      </Tabs>
    </PageFrame>
  );
}

/** 「已分享页面」卡片状态：失效的链接才允许删除记录。 */
function cardShareStatus(share: ArtifactCardShareManagement): {
  label: string;
  usable: boolean;
} {
  if (share.revoked_at) return { label: "已撤销", usable: false };
  if (share.expires_at && new Date(share.expires_at).getTime() <= Date.now()) {
    return { label: "已到期", usable: false };
  }
  if (share.max_views && share.view_count >= share.max_views) {
    return { label: "次数已用完", usable: false };
  }
  return { label: "分享中", usable: true };
}

/**
 * The share-management endpoint intentionally returns metadata only.  Adapt a
 * share row to the card shape consumed by the preview wall while keeping the
 * share id as the playback identity (the same card may have several shares).
 */
function sharedCardPreviewModel(share: ArtifactCardShareManagement): ArtifactCard {
  return {
    id: share.id,
    card_id: share.card_id,
    card_instance_id: share.card_id,
    card_type: share.card_type === "component" ? "component" : "magic_card",
    interactive: false,
    title: share.card_title,
    status: "published",
    chat_session_id: null,
    message_id: null,
    version_count: 1,
    latest_version: share.card_version,
    draft_dirty: false,
    created_at: share.created_at,
    updated_at: share.created_at,
  };
}

function GalleryCount({ count }: { count: number }) {
  return <span className="rounded-full bg-muted px-1.5 text-xs tabular-nums text-muted-foreground">{count}</span>;
}

function useGalleryShares(workspaceId: string) {
  return useQuery({
    queryKey: workspaceQueryKey(workspaceId, "cards", "share-tokens", "all"),
    queryFn: () => listAllArtifactCardShares({ exclude_card_type: DECLARATIVE_COMPONENT_CARD_TYPE }),
  });
}

export function SharedCardPagesPanel({ workspaceId }: { workspaceId: string }) {
  useUiLocale();
  const queryClient = useQueryClient();
  const [deleteTarget, setDeleteTarget] = useState<ArtifactCardShareManagement | null>(null);
  const [manualCopy, setManualCopy] = useState<{ text: string; skipped: number } | null>(null);
  const [expandedCardId, setExpandedCardId] = useState<string | null>(null);
  const [selecting, setSelecting] = useState(false);
  const [batchTarget, setBatchTarget] = useState<"revoke" | "purge" | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const shares = useGalleryShares(workspaceId);

  // 选择集只保存 id：列表刷新后自动收敛，不留幽灵选中项。
  const rows = shares.data ?? [];
  const groupedRows = useMemo(() => {
    const source = shares.data ?? [];
    const groups = new Map<string, ArtifactCardShareManagement[]>();
    source.forEach((share) => groups.set(share.card_id, [...(groups.get(share.card_id) ?? []), share]));
    return Array.from(groups, ([cardId, items]) => ({
      cardId,
      shares: items,
      representative: items.find((item) => item.share_token_available && cardShareStatus(item).usable)
        ?? items.find((item) => cardShareStatus(item).usable)
        ?? items.find((item) => item.share_token_available)
        ?? items[0],
    }));
  }, [shares.data]);
  const selectedShares = rows.filter((share) => selectedIds.has(share.id));
  const copyableShares = selectedShares.filter((share) => share.share_token_available);
  const revocableShares = selectedShares.filter((share) => !share.revoked_at);
  const purgeableShares = selectedShares.filter((share) => !cardShareStatus(share).usable);
  const allSelected = rows.length > 0 && selectedShares.length >= rows.length;
  const someSelected = selectedShares.length > 0 && !allSelected;

  const openSharePreview = useCallback(async (share: ArtifactCardShareManagement) => {
    const status = cardShareStatus(share);
    if (!status.usable) {
      toast.info("该分享链接已失效");
      return;
    }
    if (!share.share_token_available) {
      toast.info("该分享未留存完整令牌，请重新生成分享链接");
      return;
    }
    try {
      const revealed = await revealArtifactCardShareToken(share.id);
      window.open(window.location.origin + cardShareUrl(revealed.token), "_blank", "noopener,noreferrer");
    } catch (error) {
      toast.error(error instanceof Error ? error : "打开分享页面失败");
    }
  }, []);

  const shareAnchorRef = useRef<string | null>(null);
  const shareShiftRef = useRef(false);
  const orderedShareIds = useMemo(() => (shares.data ?? []).map((share) => share.id), [shares.data]);
  const exitShareSelecting = useCallback(() => {
    setSelecting(false);
    setSelectedIds(new Set());
    shareAnchorRef.current = null;
  }, []);
  useEscapeKey(selecting, exitShareSelecting);

  const toggleGroup = (items: ArtifactCardShareManagement[], checked: boolean) =>
    setSelectedIds((current) => {
      const next = new Set(current);
      for (const item of items) {
        if (checked) next.add(item.id);
        else next.delete(item.id);
      }
      return next;
    });

  const toggleSelected = (id: string, checked: boolean, shiftKey?: boolean) => {
    const useShift = shiftKey ?? shareShiftRef.current;
    shareShiftRef.current = false;
    setSelectedIds((current) => {
      if (useShift && shareAnchorRef.current) {
        return applyRangeSelection(current, orderedShareIds, shareAnchorRef.current, id, checked);
      }
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
    shareAnchorRef.current = id;
  };

  const invalidateShares = () =>
    queryClient.invalidateQueries({
      queryKey: workspaceQueryKey(workspaceId, "cards", "share-tokens"),
    });

  const stopLink = useStopSharing();
  const revoke = useMutation({
    mutationFn: revokeArtifactCardShareToken,
    onSuccess: async () => {
      await invalidateShares();
      toast.success(translateUi("分享已撤销", "Share revoked"));
    },
    onError: (error: Error) => toast.error(error),
  });

  async function copyShareText(text: string, skipped = 0) {
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      setManualCopy({ text, skipped });
      return;
    }
    const count = text.split("\n").length;
    toast.success(`已复制 ${count} 条分享链接${skipped ? `，已跳过 ${skipped} 条无法复制的链接` : ""}`);
  }

  const copyLink = useMutation({
    mutationFn: async (share: ArtifactCardShareManagement) => {
      const revealed = await revealArtifactCardShareToken(share.id);
      const shareUrl = window.location.origin + cardShareUrl(revealed.token);
      await copyShareText(shareUrl);
    },
    onError: (error: Error) => toast.error(error),
  });

  /** 批量复制：逐条 reveal（顺序请求保持行序），合并成多行文本写入剪贴板。 */
  const copySelected = useMutation({
    mutationFn: async (targets: ArtifactCardShareManagement[]) => {
      const urls: string[] = [];
      for (const share of targets) {
        if (!share.share_token_available) continue;
        const revealed = await revealArtifactCardShareToken(share.id);
        urls.push(window.location.origin + cardShareUrl(revealed.token));
      }
      if (!urls.length) throw new Error("选中的分享都没有留存完整令牌，无法复制；请重新生成分享链接");
      await copyShareText(urls.join("\n"), targets.length - urls.length);
    },
    onError: (error: Error) => toast.error(error),
  });

  const deleteRecord = useMutation({
    mutationFn: deleteArtifactCardShareTokenRecord,
    onSuccess: async () => {
      await invalidateShares();
      toast.success("分享记录已删除");
      setDeleteTarget(null);
    },
    onError: (error: Error) => toast.error(error),
  });

  const batchAction = useMutation({
    mutationFn: ({ ids, action }: { ids: string[]; action: "revoke" | "purge" }) =>
      batchArtifactCardShareTokens(ids, action),
    onSuccess: async (result) => {
      await invalidateShares();
      setSelectedIds(new Set());
      setBatchTarget(null);
      const skippedNote = result.skipped.length ? `，跳过 ${result.skipped.length} 条` : "";
      if (result.action === "revoke") {
        toast.success(`已撤销 ${result.affected_count} 条分享链接${skippedNote}`);
      } else if (result.affected_count) {
        toast.success(`已删除 ${result.affected_count} 条分享记录${skippedNote}`);
      } else {
        toast.warning(`没有可删除的记录${skippedNote}：选中项里仍有效或已不存在`);
      }
    },
    onError: (error: Error) => toast.error(error),
  });

  const batchSkipNote = (mode: "revoke" | "purge") => {
    const rest = selectedShares.length - (mode === "purge" ? purgeableShares.length : revocableShares.length);
    if (!rest) return "";
    return mode === "purge"
      ? ` 选中项里另有 ${rest} 条仍有效或已不存在，不会被删除。`
      : ` 选中项里另有 ${rest} 条已撤销或已不存在，会跳过。`;
  };

  const renderShareRows = (cardShares: ArtifactCardShareManagement[]) => (
    <ul className="mt-3 divide-y border-t border-border/60 px-1" aria-label="分享链接">
      {cardShares.map((share, index) => {
        const status = cardShareStatus(share);
        const name = share.label || `分享链接 ${index + 1}`;
        return (
          <li className="group flex flex-wrap items-center gap-x-2 gap-y-1 py-3" key={share.id}>
            <Checkbox
              aria-label={`选择分享链接 ${index + 1}`}
              className={selecting ? undefined : "opacity-0 focus-visible:opacity-100 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100"}
              checked={selectedIds.has(share.id)}
              onClickCapture={(event) => {
                shareShiftRef.current = event.shiftKey;
              }}
              onCheckedChange={(value) => {
                setSelecting(true);
                toggleSelected(share.id, value === true);
              }}
            />
            <div className="min-w-32 flex-1">
              <p className="break-words text-sm font-medium">{name}</p>
              <p className="text-xs text-muted-foreground">{status.label} · 版本 {share.card_version}{share.view_count > 0 ? ` · ${share.view_count} 次查看` : ""}</p>
              <p className="text-xs text-muted-foreground">{share.expires_at ? `有效期至 ${formatDate(share.expires_at)}` : "不限有效期"} · {share.max_views ? `最多 ${share.max_views} 次访问` : "不限访问次数"}</p>
            </div>
            <Button aria-label={`打开 ${name}`} disabled={!status.usable || !share.share_token_available} onClick={() => void openSharePreview(share)} size="icon-sm" title="打开页面" variant="ghost"><ExternalLink className="size-4" /></Button>
            <Button aria-label={`复制 ${name}`} disabled={!share.share_token_available || copyLink.isPending} onClick={() => copyLink.mutate(share)} size="icon-sm" title={translateUi("复制链接", "Copy link")} variant="ghost"><Copy className="size-4" /></Button>
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button aria-label={`${name} 的更多操作`} size="icon-sm" title="更多分享操作" variant="ghost"><Ellipsis className="size-4" /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                {!share.revoked_at ? <DropdownMenuItem disabled={revoke.isPending} onSelect={() => stopLink.request(name, () => revoke.mutate(share.id))}>停止分享</DropdownMenuItem> : null}
                {!status.usable ? <DropdownMenuItem disabled={deleteRecord.isPending} variant="destructive" onSelect={() => setDeleteTarget(share)}>移除失效记录</DropdownMenuItem> : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </li>
        );
      })}
    </ul>
  );

  return (
    <div className="space-y-4">
      {shares.isPending ? <Skeleton className="h-24 w-full" /> : null}
      {shares.isError ? <p className="text-sm text-destructive">{shares.error.message}</p> : null}
      {!shares.isSuccess ? null : !rows.length ? (
        <p className="rounded-2xl border border-dashed p-8 text-center text-sm text-muted-foreground">还没有分享页面</p>
      ) : (
        <>
          <div className="flex justify-end">
            <Button aria-pressed={selecting} onClick={() => {
              if (selecting) exitShareSelecting();
              else setSelecting(true);
            }} size="sm" variant={selecting ? "secondary" : "outline"}>
              {selecting ? translateUi("退出多选", "Exit selection") : translateUi("多选", "Select multiple")}
            </Button>
          </div>
          {selecting ? <div className="flex flex-wrap items-center justify-between gap-3 border-b pb-3">
            <div className="flex items-center gap-2">
              <Checkbox aria-label="全选已分享页面" checked={allSelected ? true : someSelected ? "indeterminate" : false} disabled={!rows.length} onCheckedChange={(value) => setSelectedIds(value === true ? new Set(rows.map((share) => share.id)) : new Set())} />
              <p className="text-[13px] text-muted-foreground">{translateUi("已选", "Selected ")} {selectedShares.length} {translateUi("项", " items")}</p>
            </div>
            {selectedShares.length ? <div className="flex flex-wrap items-center gap-2">
                <Button
                  disabled={!copyableShares.length || copySelected.isPending}
                  onClick={() => copySelected.mutate(selectedShares)}
                  size="xs"
                  title={
                    copyableShares.length
                      ? "把选中链接合并复制（每行一条）"
                      : "选中的分享都没有留存完整令牌，无法复制"
                  }
                  variant="outline"
                >
                  {copySelected.isPending ? (
                    <LoaderCircle className="size-3.5 animate-spin" />
                  ) : (
                    <Copy className="size-3.5" />
                  )}
                  批量复制链接
                </Button>
                <Button
                  disabled={!revocableShares.length || batchAction.isPending}
                  onClick={() => setBatchTarget("revoke")}
                  size="xs"
                  title={revocableShares.length ? "停止分享选中的链接" : "选中的分享都已撤销"}
                  variant="outline"
                >
                  批量停止分享
                </Button>
                <Button
                  disabled={!purgeableShares.length || batchAction.isPending}
                  onClick={() => setBatchTarget("purge")}
                  size="xs"
                  title={
                    purgeableShares.length
                      ? "移除选中的失效记录"
                      : "选中项里没有失效记录；有效链接需先停止分享"
                  }
                  variant="destructive"
                >
                  <Trash2 className="size-3.5" />
                  批量移除失效记录
                </Button>
                <Button onClick={() => setSelectedIds(new Set())} size="xs" variant="ghost">
                  {translateUi("取消选择", "Deselect")}
                </Button>
              </div>
            : null}
          </div> : null}

          <div className="artifact-gallery-grid items-start">
            {groupedRows.map(({ cardId, shares: cardShares, representative: share }) => {
              const activeCount = cardShares.filter((item) => cardShareStatus(item).usable).length;
              const cardSelected = cardShares.some((item) => selectedIds.has(item.id));
              const allCardSelected = cardShares.every((item) => selectedIds.has(item.id));
              const previewCard = sharedCardPreviewModel(share);
              return (
                <ArtifactCardShell
                  ariaLabel={`${share.card_title}，${cardShares.length} 个分享链接`}
                  card={previewCard}
                  activationLabel={selecting ? `${allCardSelected ? translateUi("取消选择", "Deselect") : translateUi("选择", "Select")} ${share.card_title} 的分享` : undefined}
                  headerAction={selecting ? <Checkbox
                    aria-label={`全选 ${share.card_title} 的分享链接`}
                    checked={allCardSelected ? true : cardSelected ? "indeterminate" : false}
                    onCheckedChange={(value) => toggleGroup(cardShares, value === true)}
                  /> : null}
                  expandedContent={expandedCardId === cardId ? renderShareRows(cardShares) : null}
                  footer={
                    <>
                      {selecting ? <p className="text-xs text-muted-foreground">{cardShares.filter((item) => selectedIds.has(item.id)).length} / {cardShares.length} 条已选</p> : <Button className="rounded-xl" onClick={() => void openSharePreview(share)} size="sm" type="button">
                        <ExternalLink className="size-4" />打开页面
                      </Button>}
                      <Button aria-label={`复制 ${share.card_title} 的分享链接`} className="ml-auto" disabled={!share.share_token_available || copyLink.isPending} onClick={() => copyLink.mutate(share)} size="icon-sm" title="复制分享链接" type="button" variant="ghost">
                        <Copy className="size-4" />
                      </Button>
                      <Button aria-expanded={expandedCardId === cardId} aria-label="分享详情" className="text-muted-foreground" onClick={() => setExpandedCardId(expandedCardId === cardId ? null : cardId)} size="icon-sm" title="分享详情" type="button" variant="ghost">
                        <Ellipsis className="size-4" />
                      </Button>
                    </>
                  }
                  key={cardId}
                  meta={<span className="inline-flex items-center gap-1.5"><span className={`size-2 rounded-full ${activeCount ? "bg-emerald-500" : "bg-muted-foreground/50"}`} />{activeCount ? `${activeCount} 个链接分享中` : "暂无有效分享"} · {cardShares.length} {translateUi("个链接", " links")}</span>}
                  metaAriaLabel="分享链接状态"
                  onActivate={() => selecting ? toggleGroup(cardShares, !allCardSelected) : void openSharePreview(share)}
                  selected={cardSelected}
                  version={share.card_version}
                  workspaceId={workspaceId}
                />
              );
            })}
          </div>
        </>
      )}

      <Dialog open={manualCopy !== null} onOpenChange={(open) => { if (!open) setManualCopy(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>手动复制分享链接</DialogTitle>
            <DialogDescription>浏览器未允许写入剪贴板。请在下方复制链接。{manualCopy?.skipped ? ` 已跳过 ${manualCopy.skipped} 条无法复制的链接。` : ""}</DialogDescription>
          </DialogHeader>
          <Textarea aria-label="分享链接" rows={4} readOnly value={manualCopy?.text ?? ""} onFocus={(event) => event.currentTarget.select()} />
          <DialogFooter><Button type="button" onClick={() => setManualCopy(null)}>{translateUi("完成", "Done")}</Button></DialogFooter>
        </DialogContent>
      </Dialog>
      <AlertDialog
        onOpenChange={(next) => {
          if (!next) setBatchTarget(null);
        }}
        open={Boolean(batchTarget)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {batchTarget === "purge"
                ? `移除选中的 ${purgeableShares.length} 条失效记录？`
                : `停止分享选中的 ${revocableShares.length} 条链接？`}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {batchTarget === "purge"
                ? "所选失效链接的记录和查看次数将永久移除。产物及其版本会保留。"
                : "撤销后，原链接将立即失效。分享记录会保留。"}
              {batchSkipNote(batchTarget ?? "revoke")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={batchAction.isPending}>{translateUi("取消", "Cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={batchAction.isPending}
              onClick={() =>
                batchAction.mutate({
                  action: batchTarget ?? "revoke",
                  ids: (batchTarget === "purge" ? purgeableShares : revocableShares).map(
                    (share) => share.id,
                  ),
                })
              }
              variant={batchTarget === "purge" ? "destructive" : "default"}
            >
              {batchAction.isPending ? <LoaderCircle className="size-4 animate-spin" /> : null}
              {batchTarget === "purge" ? "移除失效记录" : "停止分享"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {stopLink.dialog}
      <AlertDialog
        onOpenChange={(next) => {
          if (!next) setDeleteTarget(null);
        }}
        open={Boolean(deleteTarget)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>移除“{deleteTarget?.card_title ?? ""}”的失效记录？</AlertDialogTitle>
            <AlertDialogDescription>
              此链接的记录和查看次数将永久移除。产物及其版本会保留。
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteRecord.isPending}>{translateUi("取消", "Cancel")}</AlertDialogCancel>
            <AlertDialogAction
              disabled={deleteRecord.isPending}
              onClick={() => {
                if (deleteTarget) deleteRecord.mutate(deleteTarget.id);
              }}
              variant="destructive"
            >
              {deleteRecord.isPending ? <LoaderCircle className="size-4 animate-spin" /> : null}
              移除失效记录
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function ArtifactRow({
  artifact,
  expanded,
  onExpand,
  onPublish,
  versions,
  versionsPending,
  onShare,
  onEdit,
  onDelete,
  onEditVersion,
  onDeleteVersion,
}: {
  artifact: ArtifactSummary;
  expanded: boolean;
  onExpand: () => void;
  onPublish: () => void;
  versions?: ArtifactVersion[];
  versionsPending: boolean;
  onShare: (version: ArtifactVersion) => void;
  onEdit: () => void;
  onDelete: () => void;
  onEditVersion: (version: ArtifactVersion) => void;
  onDeleteVersion: (version: ArtifactVersion) => void;
}) {
  useUiLocale();
  return (
    <div>
      <div className="flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between">
        <button
          className="flex min-w-0 flex-1 items-start gap-3 text-left"
          onClick={onExpand}
          type="button"
        >
          <span className="mt-0.5 grid size-9 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
            <Package className="size-4" />
          </span>
          <span className="min-w-0">
            <span className="flex flex-wrap items-center gap-2">
              <span className="truncate text-sm font-semibold">{artifact.name}</span>
              <Badge variant="secondary">{artifact.version_count} 个版本</Badge>
            </span>
            <span className="mt-0.5 line-clamp-2 block text-xs text-muted-foreground">
              {artifact.description || "无描述"}
            </span>
            <span className="mt-1 block text-xs text-muted-foreground">
              创建于 {formatDate(artifact.created_at)}
            </span>
          </span>
        </button>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button onClick={onPublish} size="sm" type="button" variant="outline">
            <Plus className="size-4" />
            发布版本
          </Button>
          <Button
            aria-label={`编辑 ${artifact.name}`}
            onClick={onEdit}
            size="icon"
            title="编辑产物"
            type="button"
            variant="ghost"
          >
            <Pencil className="size-4" />
          </Button>
          <Button
            aria-label={`删除整个产物 ${artifact.name}`}
            onClick={onDelete}
            size="icon"
            title="删除整个产物"
            type="button"
            variant="ghost"
          >
            <Trash2 className="size-4 text-destructive" />
          </Button>
        </div>
      </div>

      {expanded ? (
        <div className="border-t bg-muted/20 p-4">
          {versionsPending ? (
            <Skeleton className="h-12 w-full" />
          ) : versions?.length === 0 ? (
            <p className="text-xs text-muted-foreground">尚未发布版本。</p>
          ) : (
            <div className="flex flex-col divide-y rounded-xl border bg-background">
              {versions?.map((version) => (
                <div
                  className="flex flex-col gap-3 p-3 sm:flex-row sm:items-center sm:justify-between"
                  key={version.id}
                >
                  <div className="flex min-w-0 items-start gap-3">
                    <span className="mt-0.5 grid size-8 shrink-0 place-items-center rounded-lg bg-muted text-muted-foreground">
                      <FileText className="size-4" />
                    </span>
                    <div className="min-w-0">
                      <p className="text-sm font-medium">
                        v{version.version} · {version.original_name}
                      </p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {formatBytes(version.size_bytes)} · {formatDate(version.created_at)}
                      </p>
                      {version.release_notes ? (
                        <p className="mt-1 line-clamp-2 text-xs text-muted-foreground">
                          {version.release_notes}
                        </p>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <WorkspaceFileLink fileId={version.file_id} />
                    <Button onClick={() => onShare(version)} size="sm" type="button" variant="outline">
                      <Link2 className="size-4" />
                      {translateUi("分享", "Share")}
                    </Button>
                    <Button
                      aria-label={`编辑 v${version.version} 说明`}
                      onClick={() => onEditVersion(version)}
                      size="icon"
                      title="编辑版本说明"
                      type="button"
                      variant="ghost"
                    >
                      <Pencil className="size-4" />
                    </Button>
                    <Button
                      aria-label={`删除此版本 v${version.version}`}
                      onClick={() => onDeleteVersion(version)}
                      size="icon"
                      title="删除此版本"
                      type="button"
                      variant="ghost"
                    >
                      <Trash2 className="size-4 text-destructive" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function CreateArtifactDialog({
  open,
  onOpenChange,
  onSubmit,
  busy,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (payload: { name: string; description: string }) => void;
  busy: boolean;
}) {
  useUiLocale();
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");

  return (
    <Dialog onOpenChange={(next) => (next ? undefined : onOpenChange(false))} open={open}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{translateUi("新建产物", "New artifact")}</DialogTitle>
          <DialogDescription>产物是工作区内可复用发布物的逻辑集合。</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim()) onSubmit({ name: name.trim(), description: description.trim() });
          }}
        >
          <div className="grid gap-2">
            <Label htmlFor="artifact-name">{translateUi("名称", "Name")}</Label>
            <Input
              autoFocus
              id="artifact-name"
              maxLength={240}
              onChange={(event) => setName(event.target.value)}
              placeholder="例如：FastAPI 入门路线图"
              required
              value={name}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="artifact-description">{translateUi("描述", "Description")}</Label>
            <Textarea
              id="artifact-description"
              maxLength={2000}
              onChange={(event) => setDescription(event.target.value)}
              placeholder="这个产物包含什么，适合谁使用"
              rows={3}
              value={description}
            />
          </div>
          <DialogFooter>
            <Button
              disabled={busy || !name.trim()}
              onClick={() => onOpenChange(false)}
              type="button"
              variant="ghost"
            >
              {translateUi("取消", "Cancel")}
            </Button>
            <Button disabled={busy || !name.trim()} type="submit">
              {busy ? <LoaderCircle className="size-4 animate-spin" /> : <Plus className="size-4" />}
              {translateUi("创建", "Create")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function EditArtifactDialog({
  artifact,
  open,
  onOpenChange,
  onSubmit,
  busy,
}: {
  artifact: ArtifactSummary | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (payload: { name: string; description: string }) => void;
  busy: boolean;
}) {
  useUiLocale();
  const [name, setName] = useState(artifact?.name ?? "");
  const [description, setDescription] = useState(artifact?.description ?? "");

  return (
    <Dialog onOpenChange={(next) => (next ? undefined : onOpenChange(false))} open={open}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>编辑产物</DialogTitle>
          <DialogDescription>修改名称与描述，不影响已发布版本与分享链接。</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (name.trim()) onSubmit({ name: name.trim(), description: description.trim() });
          }}
        >
          <div className="grid gap-2">
            <Label htmlFor="artifact-edit-name">{translateUi("名称", "Name")}</Label>
            <Input
              autoFocus
              id="artifact-edit-name"
              maxLength={240}
              onChange={(event) => setName(event.target.value)}
              required
              value={name}
            />
          </div>
          <div className="grid gap-2">
            <Label htmlFor="artifact-edit-description">{translateUi("描述", "Description")}</Label>
            <Textarea
              id="artifact-edit-description"
              maxLength={2000}
              onChange={(event) => setDescription(event.target.value)}
              rows={3}
              value={description}
            />
          </div>
          <DialogFooter>
            <Button
              disabled={busy}
              onClick={() => onOpenChange(false)}
              type="button"
              variant="ghost"
            >
              {translateUi("取消", "Cancel")}
            </Button>
            <Button disabled={busy || !name.trim()} type="submit">
              {busy ? <LoaderCircle className="size-4 animate-spin" /> : <Check className="size-4" />}
              {translateUi("保存", "Save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteArtifactDialog({
  artifact,
  onClose,
  onConfirm,
  busy,
}: {
  artifact: ArtifactSummary | null;
  onClose: () => void;
  onConfirm: () => void;
  busy: boolean;
}) {
  useUiLocale();
  return (
    <AlertDialog
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      open={Boolean(artifact)}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>删除整个产物“{artifact?.name ?? ""}”？</AlertDialogTitle>
          <AlertDialogDescription>
            产物将从列表移除，其所有版本的分享链接都会被立即撤销。该操作不可恢复。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{translateUi("取消", "Cancel")}</AlertDialogCancel>
          <AlertDialogAction disabled={busy} onClick={onConfirm} variant="destructive">
            {busy ? <LoaderCircle className="size-4 animate-spin" /> : null}
            删除整个产物
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function EditVersionDialog({
  version,
  open,
  onOpenChange,
  onSubmit,
  busy,
}: {
  version: ArtifactVersion | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onSubmit: (releaseNotes: string) => void;
  busy: boolean;
}) {
  useUiLocale();
  const [releaseNotes, setReleaseNotes] = useState(version?.release_notes ?? "");

  return (
    <Dialog onOpenChange={(next) => (next ? undefined : onOpenChange(false))} open={open}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>编辑版本说明 · v{version?.version ?? ""}</DialogTitle>
          <DialogDescription>
            {version?.original_name ?? ""} · 文件内容不可变，只能修改说明文字。
          </DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit(releaseNotes.trim());
          }}
        >
          <div className="grid gap-2">
            <Label htmlFor="version-edit-notes">版本说明</Label>
            <Textarea
              autoFocus
              id="version-edit-notes"
              maxLength={4000}
              onChange={(event) => setReleaseNotes(event.target.value)}
              placeholder="这个版本包含什么变化"
              rows={4}
              value={releaseNotes}
            />
          </div>
          <DialogFooter>
            <Button
              disabled={busy}
              onClick={() => onOpenChange(false)}
              type="button"
              variant="ghost"
            >
              {translateUi("取消", "Cancel")}
            </Button>
            <Button disabled={busy} type="submit">
              {busy ? <LoaderCircle className="size-4 animate-spin" /> : <Check className="size-4" />}
              {translateUi("保存", "Save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function DeleteVersionDialog({
  version,
  onClose,
  onConfirm,
  busy,
}: {
  version: ArtifactVersion | null;
  onClose: () => void;
  onConfirm: () => void;
  busy: boolean;
}) {
  useUiLocale();
  return (
    <AlertDialog
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      open={Boolean(version)}
    >
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>删除此版本 v{version?.version ?? ""}？</AlertDialogTitle>
          <AlertDialogDescription>
            该版本的分享链接会被立即撤销，版本将从列表移除且不可恢复。产物的其他版本不受影响。
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy}>{translateUi("取消", "Cancel")}</AlertDialogCancel>
          <AlertDialogAction disabled={busy} onClick={onConfirm} variant="destructive">
            {busy ? <LoaderCircle className="size-4 animate-spin" /> : null}
            删除此版本
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function PublishVersionDialog({
  artifact,
  onClose,
  onPublished,
  workspaceId,
}: {
  artifact: ArtifactSummary | null;
  onClose: () => void;
  onPublished: () => Promise<void>;
  workspaceId: string;
}) {
  useUiLocale();
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedFileId, setSelectedFileId] = useState<string>("");
  const [releaseNotes, setReleaseNotes] = useState("");

  const files = useFileOptions(workspaceId, Boolean(artifact));

  const uploadMutation = useMutation({
    mutationFn: (file: File) => uploadFile(file),
    onSuccess: async (file) => {
      setSelectedFileId(file.id);
      queryClient.setQueryData<FileRecord[]>(
        workspaceQueryKey(workspaceId, "files"),
        (current) => current && [file, ...current.filter((item) => item.id !== file.id)],
      );
      toast.success("文件已上传");
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files") }),
        queryClient.invalidateQueries({ queryKey: workspaceQueryKey(workspaceId, "files-storage-summary") }),
      ]);
    },
    onError: (error: Error) => toast.error(error),
  });

  const publishMutation = useMutation({
    mutationFn: (payload: { file_id: string; release_notes: string }) =>
      publishArtifactVersion(artifact!.id, payload),
    onSuccess: async () => {
      toast.success("版本已发布");
      await onPublished();
    },
    onError: (error: Error) => toast.error(error),
  });

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (file) uploadMutation.mutate(file);
    event.target.value = "";
  };

  const canSubmit = Boolean(artifact && selectedFileId && !publishMutation.isPending);

  return (
    <Dialog
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
      open={Boolean(artifact)}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>发布版本 · {artifact?.name ?? ""}</DialogTitle>
          <DialogDescription>选择一个工作区文件作为不可变版本内容。</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (artifact && selectedFileId) {
              publishMutation.mutate({
                file_id: selectedFileId,
                release_notes: releaseNotes.trim(),
              });
            }
          }}
        >
          <div className="grid gap-2">
            <div className="flex items-center justify-between gap-3">
              <Label>来源文件</Label>
              <Button
                disabled={uploadMutation.isPending}
                onClick={() => fileInputRef.current?.click()}
                size="sm"
                type="button"
                variant="outline"
              >
                {uploadMutation.isPending ? (
                  <LoaderCircle className="size-4 animate-spin" />
                ) : (
                  <Upload className="size-4" />
                )}
                上传新文件
              </Button>
              <input
                className="hidden"
                onChange={handleFileChange}
                ref={fileInputRef}
                type="file"
              />
            </div>
            <Select onValueChange={setSelectedFileId} value={selectedFileId || undefined}>
              <SelectTrigger>
                <SelectValue placeholder={files.isPending ? "加载文件中…" : "选择工作区文件"} />
              </SelectTrigger>
              <SelectContent>
                {files.items.map((file) => (
                  <SelectItem key={file.id} value={file.id}>
                    {file.original_name} · {formatBytes(file.size_bytes)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <MoreFileOptions query={files} />
            {!files.items.length && files.isSuccess ? (
              <p className="text-xs text-muted-foreground">
                工作区暂无文件，请先上传一个文件。
              </p>
            ) : null}
          </div>
          <div className="grid gap-2">
            <Label htmlFor="release-notes">版本说明</Label>
            <Textarea
              id="release-notes"
              maxLength={4000}
              onChange={(event) => setReleaseNotes(event.target.value)}
              placeholder="这个版本包含什么变化"
              rows={3}
              value={releaseNotes}
            />
          </div>
          <DialogFooter>
            <Button disabled={publishMutation.isPending} onClick={onClose} type="button" variant="ghost">
              {translateUi("取消", "Cancel")}
            </Button>
            <Button disabled={!canSubmit} type="submit">
              {publishMutation.isPending ? (
                <LoaderCircle className="size-4 animate-spin" />
              ) : (
                <Package className="size-4" />
              )}
              发布
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function ShareVersionDialog({
  version,
  workspaceId,
  onClose,
}: {
  version: ArtifactVersion;
  workspaceId: string;
  onClose: () => void;
}) {
  useUiLocale();
  const queryClient = useQueryClient();
  const [label, setLabel] = useState("");
  const [maxDownloads, setMaxDownloads] = useState("");
  const [createdToken, setCreatedToken] = useState<ArtifactShareTokenCreated | null>(null);

  const tokens = useQuery({
    queryKey: shareTokensQueryKey(workspaceId, version.id),
    queryFn: () => listArtifactShareTokens(version.id),
  });

  const invalidateTokens = () =>
    queryClient.invalidateQueries({
      queryKey: shareTokensQueryKey(workspaceId, version.id),
    });

  const createTokenMutation = useMutation({
    mutationFn: (payload: {
      label?: string;
      expires_at?: string | null;
      max_downloads?: number | null;
    }) => createArtifactShareToken(version.id, payload),
    onSuccess: (token) => {
      setCreatedToken(token);
      void invalidateTokens();
    },
    onError: (error: Error) => toast.error(error),
  });

  const stopSharing = useStopSharing();
  const revokeMutation = useMutation({
    mutationFn: revokeArtifactShareToken,
    onSuccess: () => {
      toast.success("分享链接已撤销");
      void invalidateTokens();
    },
    onError: (error: Error) => toast.error(error),
  });

  return (
    <Dialog onOpenChange={(next) => { if (!next) onClose(); }} open>
      <DialogContent className="max-h-[85vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>分享版本 v{version.version}</DialogTitle>
          <DialogDescription>
            {version.original_name} · {formatBytes(version.size_bytes)} · 只读下载
          </DialogDescription>
        </DialogHeader>

        <div className="grid gap-4">
          {createdToken ? (
            <ShareLinkCreatedPanel
              onDone={() => {
                setCreatedToken(null);
                onClose();
              }}
              token={createdToken}
            />
          ) : (
            <>
              <div className="grid gap-2">
                <Label htmlFor="share-label">标签（可选）</Label>
                <Input
                  id="share-label"
                  maxLength={120}
                  onChange={(event) => setLabel(event.target.value)}
                  placeholder="例如：给朋友的路线图"
                  value={label}
                />
              </div>
              <div className="grid gap-2">
                <Label htmlFor="max-downloads">下载次数上限（可选）</Label>
                <Input
                  id="max-downloads"
                  min={1}
                  onChange={(event) => setMaxDownloads(event.target.value)}
                  placeholder="留空表示不限次数"
                  type="number"
                  value={maxDownloads}
                />
              </div>
              <Button
                disabled={createTokenMutation.isPending}
                onClick={() =>
                  createTokenMutation.mutate({
                    label: label.trim(),
                    max_downloads: maxDownloads.trim() ? Number(maxDownloads) : null,
                    expires_at: null,
                  })
                }
                type="button"
              >
                {createTokenMutation.isPending ? (
                  <LoaderCircle className="size-4 animate-spin" />
                ) : (
                  <Link2 className="size-4" />
                )}
                生成分享链接
              </Button>
            </>
          )}

          <div>
            <SectionHeading description="所有令牌只显示前缀，完整链接仅在生成时可见。" title="已有分享链接" />
            {tokens.isPending ? (
              <Skeleton className="mt-3 h-10 w-full" />
            ) : tokens.data?.length === 0 ? (
              <p className="mt-3 text-xs text-muted-foreground">暂无分享链接。</p>
            ) : (
              <div className="mt-3 flex flex-col divide-y rounded-xl border">
                {tokens.data?.map((token) => (
                  <div
                    className="flex flex-col gap-2 p-3 sm:flex-row sm:items-center sm:justify-between"
                    key={token.id}
                  >
                    <div className="min-w-0">
                      <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                        {token.label || token.token_prefix}
                        {token.revoked_at ? (
                          <Badge variant="destructive">已撤销</Badge>
                        ) : token.expires_at && new Date(token.expires_at) < new Date() ? (
                          <Badge variant="secondary">{translateUi("已过期", "Expired")}</Badge>
                        ) : (
                          <Badge>有效</Badge>
                        )}
                      </p>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        {token.token_prefix}… · 下载 {token.download_count}
                        {token.max_downloads ? ` / ${token.max_downloads}` : ""}
                        {token.expires_at ? ` · 过期 ${formatDate(token.expires_at)}` : ""}
                      </p>
                    </div>
                    <Button
                      disabled={Boolean(token.revoked_at) || revokeMutation.isPending}
                      onClick={() => stopSharing.request(token.label || token.token_prefix + "…", () => revokeMutation.mutate(token.id))}
                      size="sm"
                      type="button"
                      variant="outline"
                    >
                      <Trash2 className="size-4" />
                      停止分享
                    </Button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
        {stopSharing.dialog}
      </DialogContent>
    </Dialog>
  );
}

function ShareLinkCreatedPanel({
  token,
  onDone,
}: {
  token: ArtifactShareTokenCreated;
  onDone: () => void;
}) {
  useUiLocale();
  const [copied, setCopied] = useState(false);
  const shareUrl = useMemo(() => window.location.origin + artifactShareUrl(token.token), [token.token]);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopied(true);
      toast.success(translateUi("分享链接已复制", "Share link copied"));
      window.setTimeout(() => setCopied(false), 1_600);
    } catch {
      toast.error("无法复制，请手动复制链接");
    }
  };

  return (
    <div className="grid gap-3 rounded-xl border bg-muted/30 p-4">
      <p className="text-sm font-medium">{translateUi("分享链接已生成", "Share link ready")}</p>
      <div className="flex min-w-0 items-center gap-2">
        <code className="min-w-0 flex-1 truncate rounded-lg border bg-background px-3 py-2 text-xs">
          {shareUrl}
        </code>
        <Button onClick={() => void copy()} size="icon" type="button" variant="outline">
          {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        完整令牌只在本次生成时显示。链接可被随时撤销。
      </p>
      <div className="flex flex-wrap gap-2">
        <Button asChild size="sm" variant="outline">
          <a href={shareUrl} rel="noreferrer noopener" target="_blank">
            <ExternalLink className="size-4" />
            {translateUi("打开链接", "Open link")}
          </a>
        </Button>
        <Button onClick={onDone} size="sm" type="button">
          {translateUi("完成", "Done")}
        </Button>
      </div>
    </div>
  );
}
