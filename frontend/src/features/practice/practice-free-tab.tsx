import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Minus, Plus, Sparkles, X } from "lucide-react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  createPracticeSession,
  generateExercises,
  getMastery,
  listGraphs,
} from "@/api";
import { ApiError } from "@/api/client";
import { getFile } from "@/api/files";
import { MoreFileOptions } from "@/features/resources/more-file-options";
import { useFileOptions } from "@/features/resources/use-file-options";
import { ClearableSearchInput } from "@/components/shared/clearable-search-input";
import { ErrorState, Surface } from "@/components/shared/page-elements";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/features/auth/auth-context-value";
import { applyRangeSelection } from "@/lib/list-selection";
import { toast } from "@/lib/notifications";
import { workspaceQueryKey } from "@/lib/query-keys";
import { evidenceStateLabel, retrievalStateLabel } from "./practice-format";
import {
  PRACTICE_MODEL_ERROR_CODES,
  PracticeModelSettingLink,
} from "./practice-shared";

const QUESTION_TYPES = [
  ["mixed", "混合"],
  ["single_choice", "单选题"],
  ["multiple_choice", "多选题"],
  ["true_false", "判断题"],
  ["fill_blank", "填空题"],
  ["short_answer", "简答题"],
] as const;
const DIFFICULTIES = [
  ["auto", "自适应"],
  ["easy", "简单"],
  ["medium", "中等"],
  ["hard", "困难"],
] as const;

function ConfigSelect({
  id,
  label,
  value,
  onChange,
  options,
}: {
  id: string;
  label: string;
  value: string;
  onChange: (value: string) => void;
  options: readonly (readonly [string, string])[];
}) {
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select onValueChange={onChange} value={value}>
        <SelectTrigger className="w-full" id={id}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map(([key, text]) => (
            <SelectItem key={key} value={key}>
              {text}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

export function PracticeFreeTab() {
  const { workspaceId = "" } = useAuth();
  return <PracticeWorkspace key={workspaceId} workspaceId={workspaceId} />;
}

function PracticeWorkspace({ workspaceId }: { workspaceId: string }) {
  useUiLocale();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [params] = useSearchParams();
  const presetNode = params.get("node");
  const presetFile = params.get("file") ?? "";
  const presetKey = `${workspaceId}:${presetFile}`;
  const materialPreset = params.get("material") === "1";
  const [selection, setSelection] = useState<string[] | null>(
    presetNode ? [presetNode] : null,
  );
  const [search, setSearch] = useState("");
  const [project, setProject] = useState("all");
  const [questionType, setQuestionType] =
    useState<(typeof QUESTION_TYPES)[number][0]>("mixed");
  const [difficulty, setDifficulty] =
    useState<(typeof DIFFICULTIES)[number][0]>("auto");
  const [count, setCount] = useState(5);
  const [sources, setSources] = useState(() => new Map<string, string>());
  const fileIds = Array.from(sources.keys());
  function toggleSources(items: { id: string; original_name: string }[], checked: boolean) {
    setSources(current => {
      const next = new Map(current);
      for (const file of items) {
        if (checked) next.set(file.id, file.original_name);
        else next.delete(file.id);
      }
      return next;
    });
  }
  const [filesOpen, setFilesOpen] = useState(materialPreset && !presetFile);
  const [fileSearch, setFileSearch] = useState("");
  const [batch, setBatch] = useState<{ ids: string[]; count: number; config: string }>();
  const [presetResolution, setPresetResolution] = useState<{ key: string; unavailable: boolean }>();
  const [modelError, setModelError] = useState<string>();
  const anchor = useRef<string | null>(null);
  const shift = useRef(false);

  useEffect(() => {
    if (presetNode)
      setSelection((current) =>
        current?.includes(presetNode)
          ? current
          : [presetNode, ...(current ?? [])],
      );
  }, [presetNode]);
  useEffect(() => {
    if (materialPreset && !presetFile) setFilesOpen(true);
  }, [materialPreset, presetFile]);

  const mastery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "mastery"),
    queryFn: getMastery,
  });
  const graphs = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "graphs"),
    queryFn: listGraphs,
  });
  const files = useFileOptions(workspaceId, filesOpen, fileSearch, "indexed");
  const preset = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "files", "detail", presetFile),
    queryFn: ({ signal }) => getFile(presetFile, { signal }),
    enabled: Boolean(workspaceId && presetFile),
    retry: false,
  });
  const nodes = mastery.data ?? [];
  const ids = selection ?? [];
  const selected = new Set(ids);
  const nodeMap = new Map(nodes.map((node) => [node.node_id, node]));
  const titles = new Map(graphs.data?.map((graph) => [graph.id, graph.title]));
  const projectLabel = (id?: string | null) =>
    id ? (titles.get(id) ?? `图谱 ${id.slice(0, 8)}`) : "未关联图谱";
  const projects = [...new Set(nodes.map((node) => node.graph_id ?? "none"))];
  const needle = search.trim().toLocaleLowerCase();
  const visible = nodes.filter(
    (node) =>
      (project === "all" || (node.graph_id ?? "none") === project) &&
      `${node.label} ${projectLabel(node.graph_id)}`
        .toLocaleLowerCase()
        .includes(needle),
  );
  const visibleIds = visible.map((node) => node.node_id);
  const allChecked =
    visibleIds.length > 0 && visibleIds.every((id) => selected.has(id));
  const filteredIndexedFiles = files.items;
  useEffect(() => {
    if (!presetFile || preset.isFetching || presetResolution?.key === presetKey) return;
    const unavailable = preset.error instanceof ApiError && [403, 404].includes(preset.error.status);
    if (!preset.isSuccess && !unavailable) return;
    const source = preset.isSuccess && preset.data.parse_status === "indexed" ? preset.data : null;
    setPresetResolution({ key: presetKey, unavailable: !source });
    if (source) toggleSources([source], true);
  }, [preset.data, preset.error, preset.isSuccess, preset.isFetching, presetFile, presetKey, presetResolution?.key]);
  const presetPending = Boolean(presetFile && presetResolution?.key !== presetKey);
  const presetUnavailable = presetResolution?.key === presetKey && presetResolution.unavailable;
  const sourceBlocked = presetPending || (presetUnavailable && fileIds.length === 0);
  const config = JSON.stringify([
    ids,
    questionType,
    difficulty,
    count,
    fileIds,
  ]);
  const batchIds = batch?.config === config ? batch.ids : undefined;
  const needsBatch = fileIds.length > 0 && !batchIds;

  const onError = (error: unknown, fallback: string) => {
    const message = error instanceof Error ? error.message : fallback;
    setModelError(
      error instanceof ApiError && PRACTICE_MODEL_ERROR_CODES.has(error.code)
        ? message
        : undefined,
    );
    toast.error(message);
  };
  const start = useMutation({
    mutationFn: () => {
      if (sourceBlocked || needsBatch) throw new Error(translateUi("请先按当前参考资料生成题目", "Generate questions for the current reference materials first"));
      return createPracticeSession({
        mode: batchIds ? "material" : "custom",
        node_ids: ids,
        question_type: questionType,
        count,
        difficulty: difficulty === "auto" ? null : difficulty,
        file_ids: fileIds,
        generation_batch_ids: batchIds,
      });
    },
    onSuccess: (view) => {
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "practice-overview"),
      });
      navigate(`/w/${workspaceId}/practice/session/${view.session.id}`);
    },
    onError: (error) => onError(error, "无法开始练习"),
  });
  const generate = useMutation({
    mutationFn: async () => {
      if (sourceBlocked) throw new Error(translateUi("请重新选择可用的参考资料", "Select available reference materials"));
      if (!ids.length || ids.length > 5 || count > 10 || count < ids.length) {
        throw new Error(translateUi("单次生成请选择最多 5 个知识点、最多 10 道题，且题量不少于知识点数", "For one generation, select up to 5 nodes and 10 questions, with at least one question per node"));
      }
      const targets = ids;
      const results = await Promise.all(
        targets.map((id, index) =>
          generateExercises({
            node_id: id,
            question_type: questionType,
            difficulty: difficulty === "auto" ? "medium" : difficulty,
            count: Math.floor(count / targets.length) + (index < count % targets.length ? 1 : 0),
            file_ids: fileIds,
          }),
        ),
      );
      const items = results.flat();
      if (results.some(result => !result.length) || items.some(item => !item.generation_batch_id)) {
        throw new Error(translateUi("生成题目缺少可复用的批次，请重试", "Generated questions have no reusable batch; try again"));
      }
      return { config, items };
    },
    onSuccess: ({ config: generatedConfig, items }) => {
      const batchIds = [...new Set(items.map(item => item.generation_batch_id!))];
      setBatch({ ids: batchIds, count: items.length, config: generatedConfig });
      setModelError(undefined);
      toast.success(`已生成 ${items.length} 道题目`);
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, "exercises"),
      });
    },
    onError: (error) => onError(error, "题目生成失败"),
  });

  if (mastery.isPending) return <Skeleton className="h-40 w-full" />;
  if (mastery.isError)
    return (
      <ErrorState
        message={mastery.error.message}
        onRetry={() => void mastery.refetch()}
      />
    );
  if (!nodes.length)
    return (
      <Surface className="practice-panel text-sm text-muted-foreground">
        还没有可练习的知识点。创建学习目标并生成图谱后即可开始练习。
      </Surface>
    );

  return (
    <div className="practice-split">
      <section className="min-w-0 space-y-3">
        <h2 className="practice-heading">选择知识点</h2>
        <div className="flex flex-wrap items-center gap-2">
          <ClearableSearchInput
            aria-label="搜索知识点"
            containerClassName="min-w-36 flex-1"
            onChange={setSearch}
            placeholder="搜索知识点或图谱…"
            value={search}
          />
          <Select onValueChange={setProject} value={project}>
            <SelectTrigger
              aria-label="按所属图谱筛选"
              className="max-w-full min-w-32"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="all">全部图谱</SelectItem>
              {projects.map((id) => (
                <SelectItem key={id} value={id}>
                  {projectLabel(id === "none" ? null : id)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-wrap items-center gap-2 border-b pb-2">
          <Button
            disabled={!visibleIds.length}
            onClick={() => {
              anchor.current = null;
              setSelection(
                allChecked
                  ? ids.filter((id) => !visibleIds.includes(id))
                  : [...new Set([...ids, ...visibleIds])],
              );
            }}
            size="sm"
            variant="outline"
          >
            {allChecked ? "取消当前全选" : translateUi("全选当前列表", "Select all listed")}
          </Button>
          {ids.length > 1 ? (
            <Button
              onClick={() => {
                anchor.current = null;
                setSelection([ids[0]]);
              }}
              size="sm"
              variant="ghost"
            >
              仅保留首项
            </Button>
          ) : null}
        </div>
        <ul className="practice-picker divide-y">
          {visible.map((node) => (
            <li key={node.node_id}>
              <label className="practice-row cursor-pointer hover:bg-muted/30">
                <Checkbox
                  aria-label={`选择知识点：${node.label} · ${projectLabel(node.graph_id)}`}
                  checked={selected.has(node.node_id)}
                  onClickCapture={(event) => {
                    shift.current = event.shiftKey;
                  }}
                  onCheckedChange={(checked) => {
                    setSelection([
                      ...applyRangeSelection(
                        selected,
                        visibleIds,
                        shift.current ? anchor.current : null,
                        node.node_id,
                        checked === true,
                      ),
                    ]);
                    anchor.current = node.node_id;
                    shift.current = false;
                  }}
                />
                <span className="min-w-0 flex-1 break-words">
                  <span className="block text-sm font-medium">
                    {node.label}
                  </span>
                  <span className="block text-xs text-muted-foreground">
                    {projectLabel(node.graph_id)} ·{" "}
                    {retrievalStateLabel(node.retrieval_state)} ·{" "}
                    {evidenceStateLabel(node.evidence_state)}
                  </span>
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  正确 {node.exercise_correct_count ?? 0}/
                  {node.exercise_attempt_count ?? 0}
                </span>
              </label>
            </li>
          ))}
          {!visible.length ? (
            <li className="py-3 text-sm text-muted-foreground">
              没有匹配的知识点。
            </li>
          ) : null}
        </ul>
      </section>
      <Surface className="practice-panel space-y-4">
        <h2 className="practice-heading">练习配置</h2>
        <div className="space-y-2">
          <p className="text-sm font-medium" aria-live="polite">
            {translateUi("已选", "Selected ")} {ids.length} 个知识点
          </p>
          <ul className="flex max-h-36 flex-wrap gap-1.5 overflow-y-auto">
            {ids.map((id) => {
              const node = nodeMap.get(id);
              const label = node
                ? `${node.label} · ${projectLabel(node.graph_id)}`
                : id;
              return (
                <li className="max-w-full" key={id}>
                  <Button
                    aria-label={`移除知识点：${label}`}
                    className="max-w-full"
                    onClick={() =>
                      setSelection(ids.filter((item) => item !== id))
                    }
                    size="xs"
                    variant="outline"
                  >
                    <span className="truncate" title={label}>
                      {label}
                    </span>
                    <X className="size-3" />
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
        <div className="grid grid-cols-2 gap-3 border-t pt-3">
          <ConfigSelect
            id="practice-type"
            label="题型"
            onChange={(value) => setQuestionType(value as typeof questionType)}
            options={QUESTION_TYPES}
            value={questionType}
          />
          <ConfigSelect
            id="practice-difficulty"
            label="难度"
            onChange={(value) => setDifficulty(value as typeof difficulty)}
            options={DIFFICULTIES}
            value={difficulty}
          />
        </div>
        <div className="space-y-1.5">
          <p className="text-sm font-medium">题量</p>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              aria-label="减少题量"
              disabled={count <= 1}
              onClick={() => setCount(Math.max(1, count - 5))}
              size="icon-sm"
              variant="outline"
            >
              <Minus className="size-4" />
            </Button>
            <output aria-live="polite" className="px-2 text-sm tabular-nums">
              {count}
            </output>
            <Button
              aria-label="增加题量"
              disabled={count >= 30}
              onClick={() => setCount(Math.min(30, count + 5))}
              size="icon-sm"
              variant="outline"
            >
              <Plus className="size-4" />
            </Button>
            {[5, 10, 15, 20].map((preset) => (
              <Button
                aria-label={`${preset} 题`}
                aria-pressed={count === preset}
                key={preset}
                onClick={() => setCount(preset)}
                size="sm"
                variant={count === preset ? "secondary" : "ghost"}
              >
                {preset}
              </Button>
            ))}
          </div>
        </div>
        <div className="space-y-2 border-t pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-sm font-medium">参考资料</p>
            <Button
              onClick={() => {
                setFileSearch("");
                setFilesOpen(true);
              }}
              size="sm"
              variant="outline"
            >
              <Plus className="size-4" />
              添加参考资料
            </Button>
          </div>
          <ul className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
            {fileIds.map((id) => {
              const name = sources.get(id) ?? id;
              return (
                <li className="max-w-full" key={id}>
                  <Button
                    aria-label={`移除资料：${name}`}
                    className="max-w-full"
                    onClick={() =>
                      toggleSources([{ id, original_name: name }], false)
                    }
                    size="xs"
                    variant="outline"
                  >
                    <span className="truncate" title={name}>
                      {name}
                    </span>
                    <X className="size-3" />
                  </Button>
                </li>
              );
            })}
          </ul>
        </div>
        <div className="flex flex-wrap gap-2 border-t pt-3">
          <Button
            disabled={start.isPending || generate.isPending || !ids.length || sourceBlocked || needsBatch}
            onClick={() => start.mutate()}
          >
            <Sparkles className="size-4" />
            {start.isPending ? "准备中…" : "开始练习"}
          </Button>
          <Button
            disabled={start.isPending || generate.isPending || !ids.length || sourceBlocked}
            onClick={() => generate.mutate()}
            variant="outline"
          >
            {generate.isPending ? "生成中…" : "只生成题目"}
          </Button>
        </div>
        {batchIds ? (
          <p role="status" className="text-xs text-muted-foreground">
            {translateUi(`已生成 ${batch?.count} 道题目，可开始练习。`, `${batch?.count} questions generated. Ready to practice.`)}
          </p>
        ) : null}
        {needsBatch ? <p className="text-xs text-muted-foreground">{translateUi("当前参考资料尚未生成题目。", "No questions generated for the current reference materials.")}</p> : null}
        {presetPending && preset.isError ? <ErrorState message={preset.error.message} onRetry={() => void preset.refetch()} /> : null}
        {presetUnavailable ? (
          <div role="alert" className="space-y-2 text-sm text-destructive">
            <p>{translateUi("原文资料不可用或尚未完成索引，请重新选择参考资料。", "The original material is unavailable or not indexed. Select another reference.")}</p>
            <Button size="sm" variant="outline" onClick={() => setPresetResolution({ key: presetKey, unavailable: false })}>
              <X className="size-3" />{translateUi("忽略原文预设", "Dismiss original-material preset")}
            </Button>
          </div>
        ) : null}
        {modelError ? (
          <div role="alert" className="practice-caution space-y-2 text-sm">
            <p>{modelError}</p>
            <PracticeModelSettingLink workspaceId={workspaceId} />
          </div>
        ) : null}
      </Surface>
      <Dialog open={filesOpen} onOpenChange={setFilesOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>添加参考资料</DialogTitle>
            <DialogDescription>
              从已索引的资料中选择，可同时添加多份。
            </DialogDescription>
          </DialogHeader>
          <ClearableSearchInput
            aria-label="搜索参考资料"
            onChange={setFileSearch}
            placeholder="搜索文件名…"
            value={fileSearch}
          />
          {files.isPending || files.searching ? (
            <Skeleton className="h-16 w-full" />
          ) : files.isError && !files.isFetchNextPageError ? (
            <ErrorState
              message={files.error.message}
              onRetry={() => void files.refetch()}
            />
          ) : (
            <div className="space-y-2">
              {filteredIndexedFiles.length > 0 ? (
                <div className="flex items-center justify-between border-b pb-2 text-xs text-muted-foreground">
                  <label className="flex cursor-pointer items-center gap-2 text-sm text-foreground">
                    <Checkbox
                      aria-label="全选当前参考资料"
                      checked={
                        filteredIndexedFiles.every((f) => sources.has(f.id))
                          ? true
                          : filteredIndexedFiles.some((f) => sources.has(f.id))
                            ? "indeterminate"
                            : false
                      }
                      onCheckedChange={(checked) => toggleSources(filteredIndexedFiles, checked === true)}
                    />
                    {translateUi("全选当前列表", "Select all listed")}
                  </label>
                  <span>{translateUi("已选", "Selected ")} {fileIds.length} {translateUi("个", " items")}</span>
                </div>
              ) : null}
              <ul className="max-h-[45vh] divide-y overflow-y-auto">
                {filteredIndexedFiles.map((file) => (
                    <li key={file.id}>
                      <label className="flex cursor-pointer items-center gap-2 py-2 text-sm">
                        <Checkbox
                          aria-label={file.original_name}
                          checked={sources.has(file.id)}
                          onCheckedChange={(checked) => toggleSources([file], checked === true)}
                        />
                        <span className="min-w-0 break-words">
                          {file.original_name}
                        </span>
                      </label>
                    </li>
                  ))}
                {!filteredIndexedFiles.length ? (
                  <li className="py-2 text-sm text-muted-foreground">
                    {fileSearch.trim()
                      ? "没有匹配的资料。"
                      : "暂无已索引资料。"}
                  </li>
                ) : null}
              </ul>
              <MoreFileOptions query={files} />
            </div>
          )}
          <div className="flex items-center justify-between gap-2">
            <span className="text-sm text-muted-foreground">
              {translateUi("已选", "Selected ")} {fileIds.length} 份
            </span>
            <Button onClick={() => setFilesOpen(false)}>{translateUi("完成", "Done")}</Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
