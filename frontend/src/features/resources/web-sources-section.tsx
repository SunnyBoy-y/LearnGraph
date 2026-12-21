import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useMemo, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Globe2, Trash2, SquareCheck } from "lucide-react";
import { toast } from '@/lib/notifications';
import { deleteSourceConfirmed, getSourceDeleteImpact } from "@/api";
import { ClearableSearchInput } from "@/components/shared/clearable-search-input";
import { useActionConfirmation } from "@/components/shared/use-action-confirmation";
import { useListSelection } from "@/lib/list-selection";
import { SectionHeading, StatePill, Surface } from "@/components/shared/page-elements";
import { Pagination } from "@/components/shared/pagination";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import type { SourceRecord } from "@/types/workflow";

export function WebSourcesSection({
  sources,
  onInspect,
  onRequestDelete,
}: {
  sources: SourceRecord[];
  onInspect: (source: SourceRecord) => void;
  onRequestDelete: (source: SourceRecord) => void;
}) {
  useUiLocale();
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(12);
  const { confirm, dialog } = useActionConfirmation();

  const filtered = useMemo(() => {
    const q = search.trim().toLocaleLowerCase();
    if (!q) return sources;
    return sources.filter((source) =>
      `${source.title || ""} ${source.final_url || ""} ${source.authorized_domain || ""}`
        .toLocaleLowerCase()
        .includes(q),
    );
  }, [search, sources]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  const safePage = Math.min(page, totalPages);
  const paged = useMemo(
    () => filtered.slice((safePage - 1) * pageSize, safePage * pageSize),
    [filtered, pageSize, safePage],
  );
  const visibleIds = useMemo(() => paged.map((source) => source.id), [paged]);
  const selection = useListSelection(visibleIds);

  const selectedSources = useMemo(
    () => sources.filter((source) => selection.selectedIds.has(source.id)),
    [selection.selectedIds, sources],
  );

  const batchDelete = useMutation({
    mutationFn: async (targets: SourceRecord[]) => {
      const deleted: string[] = [];
      for (const source of targets) {
        try {
          const impact = await getSourceDeleteImpact(source.id);
          await deleteSourceConfirmed(source.id, impact.confirmation_text);
          deleted.push(source.id);
        } catch {
          // continue deleting remaining selected web sources
        }
      }
      return { deleted, failed: targets.length - deleted.length };
    },
    onSuccess: async ({ deleted, failed }) => {
      selection.removeIds(deleted);
      await queryClient.invalidateQueries({ queryKey: ["source-records"] });
      if (failed === 0) toast.success(`已删除 ${deleted.length} 条网页资料`);
      else if (deleted.length > 0) toast.warning(`已删除 ${deleted.length} 条网页资料，${failed} 条失败`);
      else toast.error("批量删除网页资料失败");
    },
    onError: (error) => toast.error(error instanceof Error ? error : "批量删除网页资料失败"),
  });

  const allFilteredIds = useMemo(() => filtered.map((item) => item.id), [filtered]);
  const allFilteredSelected =
    allFilteredIds.length > 0 && allFilteredIds.every((id) => selection.selectedIds.has(id));

  return (
    <Surface className="p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <SectionHeading
          description="正文按规范化 URL 或内容哈希复用，关联关系单独保存。"
          title="网页资料"
        />
        <Button
          aria-pressed={selection.multiSelect}
          onClick={selection.toggleMultiSelect}
          size="sm"
          type="button"
          variant={selection.multiSelect ? "secondary" : "outline"}
        >
          <SquareCheck className="size-4" />
          {selection.multiSelect ? translateUi("退出多选", "Exit selection") : translateUi("多选", "Select multiple")}
        </Button>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <ClearableSearchInput
          aria-label="搜索网页资料"
          containerClassName="min-w-48 flex-1 sm:max-w-sm"
          inputClassName="h-9"
          onChange={(value) => {
            setSearch(value);
            setPage(1);
          }}
          placeholder="搜索标题、网址或域名…"
          value={search}
        />
        {selection.multiSelect && paged.length > 0 ? (
          <>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox
                aria-label="全选当前页网页资料"
                checked={selection.visibleCheckboxState}
                disabled={batchDelete.isPending}
                onCheckedChange={(checked) => selection.toggleVisible(checked === true)}
              />
              全选当前页
            </label>
            {filtered.length > paged.length ? (
              <Button
                disabled={batchDelete.isPending}
                onClick={() =>
                  allFilteredSelected ? selection.clear() : selection.selectAll(allFilteredIds)
                }
                size="xs"
                type="button"
                variant="link"
              >
                {allFilteredSelected ? translateUi("取消全选", "Deselect all") : `全选筛选结果 (${filtered.length})`}
              </Button>
            ) : null}
          </>
        ) : null}
      </div>

      {selection.multiSelect && selection.selectedCount > 0 ? (
        <div
          aria-label="网页资料批量操作"
          className="mt-3 flex flex-wrap items-center gap-2 rounded-lg border bg-muted/35 px-3 py-2 text-xs"
          role="region"
        >
          <span className="font-medium tabular-nums">
            {translateUi("已选", "Selected ")} {selection.selectedCount} {translateUi("条", " items")}
            {selection.otherSelectedCount > 0
              ? `（本页 ${selection.selectedVisibleCount} 条，其他页 ${selection.otherSelectedCount} 条）`
              : ""}
          </span>
          <div className="ml-auto flex items-center gap-1.5">
            <Button
              disabled={batchDelete.isPending}
              onClick={() =>
                confirm({
                  title: `删除选中的 ${selectedSources.length} 条网页资料？`,
                  description: "删除后将解除对应来源引用并永久移除网页缓存，此操作不可撤销。",
                  label: `删除 ${selectedSources.length} 条`,
                  destructive: true,
                  run: () => batchDelete.mutate(selectedSources),
                })
              }
              size="xs"
              type="button"
              variant="destructive"
            >
              <Trash2 className="size-3.5" />
              {batchDelete.isPending ? "删除中…" : translateUi("批量删除", "Delete selected")}
            </Button>
            <Button disabled={batchDelete.isPending} onClick={selection.clear} size="xs" type="button" variant="ghost">
              {translateUi("取消选择", "Deselect")}
            </Button>
          </div>
        </div>
      ) : null}

      {!filtered.length ? (
        <p className="py-8 text-center text-sm text-muted-foreground">
          {translateUi("没有匹配「", "No files matching “")}{search.trim()}」的网页资料。
        </p>
      ) : (
        <div className="mt-4 divide-y">
          {paged.map((source) => {
            const selected = selection.selectedIds.has(source.id);
            return (
              <div
                className={`flex items-center gap-3 py-3 ${selected ? "rounded-lg bg-primary/5 px-2" : ""}`}
                key={source.id}
              >
                {selection.multiSelect ? (
                  <Checkbox
                    aria-label={`选择网页资料 ${source.title}`}
                    disabled={batchDelete.isPending}
                    {...selection.checkboxProps(source.id)}
                  />
                ) : null}
                <Globe2 className="size-4 shrink-0 text-muted-foreground" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">{source.title}</p>
                  <p className="truncate text-xs text-muted-foreground">
                    {source.final_url}
                  </p>
                </div>
                <StatePill
                  label={source.cache_status}
                  status={source.cache_status}
                />
                <Button
                  aria-label={`查看 ${source.title} 的详情与关联`}
                  onClick={() => onInspect(source)}
                  size="xs"
                  variant="outline"
                >
                  详情与关联
                </Button>
                <Button
                  aria-label={`删除网页资料 ${source.title}`}
                  disabled={batchDelete.isPending}
                  onClick={() => onRequestDelete(source)}
                  size="icon-xs"
                  title="删除网页资料"
                  variant="ghost"
                >
                  <Trash2 className="size-3.5 text-destructive" />
                </Button>
              </div>
            );
          })}
        </div>
      )}
      {filtered.length > pageSize || pageSize !== 12 ? (
        <div className="mt-3 border-t pt-3">
          <Pagination
            onPageChange={setPage}
            onPageSizeChange={(size) => {
              setPageSize(size);
              setPage(1);
            }}
            page={safePage}
            pageSize={pageSize}
            sizes={[12, 24, 48]}
            total={filtered.length}
          />
        </div>
      ) : null}
      {dialog}
    </Surface>
  );
}
