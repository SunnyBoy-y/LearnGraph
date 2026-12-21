import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { Children, isValidElement, useState, type ReactNode } from "react";
import { LockKeyhole, Search } from "lucide-react";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { ScrollArea } from "@/components/ui/scroll-area";
import type { HostBridgeStatus, ProviderTypeCatalogItem } from "@/types/providers";
import { fuzzyMatchesModelId } from "./provider-options";

export function SearchableModelSelect({
  ariaLabel,
  children,
  onValueChange,
  value,
}: {
  ariaLabel?: string;
  children?: ReactNode;
  onValueChange: (value: string) => void;
  value: string;
}) {
  useUiLocale();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const models = (() => {
    const values = new Map<string, boolean>();
    const visit = (nodes: ReactNode) => {
      Children.forEach(nodes, (node) => {
        if (!isValidElement(node)) return;
        const props = node.props as {
          children?: ReactNode;
          disabled?: boolean;
          value?: unknown;
        };
        const itemValue = props.value;
        if (typeof itemValue === "string") {
          values.set(
            itemValue,
            (values.get(itemValue) ?? false) || props.disabled === true,
          );
        }
        visit(props.children);
      });
    };
    visit(children);
    return [...values].map(([id, disabled]) => ({ disabled, id }));
  })();
  // 过滤与排序在本地完成；cmdk 内建排序会移动 DOM 节点，与 ScrollArea 的包裹结构冲突
  const query = search.trim().toLowerCase();
  const visibleModels = query
    ? models
        .map((model) => {
          const id = model.id.toLowerCase();
          const score = id.includes(query)
            ? 0
            : fuzzyMatchesModelId(id, query)
              ? 1
              : -1;
          return { model, score };
        })
        .filter((entry) => entry.score >= 0)
        .sort((left, right) => left.score - right.score)
        .map((entry) => entry.model)
    : models;
  const selectedLabel = value || translateUi("选择已发现的模型", "Select a discovered model");

  return (
    <Popover
      onOpenChange={(nextOpen) => {
        setOpen(nextOpen);
        setSearch("");
      }}
      open={open}
    >
      <PopoverTrigger asChild>
        <button
          aria-expanded={open}
          aria-label={ariaLabel ?? translateUi("默认模型", "Default model")}
          className="flex h-7 w-full min-w-0 items-center justify-between gap-2 rounded-lg border border-input bg-transparent px-2.5 text-left font-mono text-xs whitespace-nowrap transition-colors outline-none hover:bg-muted/50 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50"
          type="button"
        >
          <span className={value ? "truncate" : "truncate text-muted-foreground"}>
            {selectedLabel}
          </span>
          <Search className="size-3.5 shrink-0 text-muted-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-64 p-0">
        <Command shouldFilter={false}>
          <CommandInput
            onValueChange={setSearch}
            placeholder={translateUi("搜索模型名称…", "Search model names…")}
            value={search}
          />
          {/* CommandList 自带 no-scrollbar，改由 ScrollArea 承担滚动并常驻显示滚动条 */}
          <CommandList className="max-h-none">
            <ScrollArea
              className="[&>[data-slot=scroll-area-viewport]]:max-h-64"
              type="always"
            >
              <CommandEmpty>{translateUi("没有匹配的模型", "No matching models")}</CommandEmpty>
              {visibleModels.map(({ disabled, id: modelId }) => (
                <CommandItem
                  className="pr-4"
                  disabled={disabled}
                  key={modelId}
                  onSelect={() => {
                    if (disabled) return;
                    onValueChange(modelId);
                    setOpen(false);
                  }}
                  title={disabled ? translateUi("该模型已在供应商配置中停用", "This model is disabled in provider settings") : undefined}
                  value={modelId}
                >
                  <span
                    className={`truncate font-mono text-xs ${
                      disabled ? "text-muted-foreground" : ""
                    }`}
                  >
                    {modelId}
                  </span>
                  {disabled ? (
                    <span className="ml-auto flex shrink-0 items-center gap-1 text-[10px] text-muted-foreground">
                      <LockKeyhole className="size-3" />
                      {translateUi("已停用", "Disabled")}
                    </span>
                  ) : modelId === value ? (
                    <span className="ml-auto text-xs">✓</span>
                  ) : null}
                </CommandItem>
              ))}
            </ScrollArea>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

export function HostBridgeHint({ status }: { status?: HostBridgeStatus }) {
  useUiLocale();
  // 仅当工作区配置了依赖宿主服务的本地 loopback provider（Ollama 等）时提示；
  // 容器化部署按宿主访问策略分别展示：bridge（安全桥接）或 direct（可信桌面
  // 直连）；源码模式或无关 provider 不打扰。
  if (!status?.has_local_loopback_providers) return null;
  if (status.host_access_mode === "direct") {
    if (status.host_gateway_reachable === true) return null;
    return (
      <div className="mx-5 mt-5 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200">
        <p className="font-medium">{translateUi("可信桌面直连已启用，但宿主机网关不可达", "Trusted desktop access is enabled, but the host gateway is unreachable")}</p>
        <p className="mt-1 whitespace-pre-line text-xs leading-relaxed">
          {status.guidance}
        </p>
      </div>
    );
  }
  if (!status.host_bridge_url) return null;
  const ready = status.bridge_reachable === true && status.bridge_token_ready;
  const title = ready
    ? translateUi("宿主机 Host Service Bridge 已就绪", "Host Service Bridge is ready")
    : translateUi("要使用本机模型服务，请先启动宿主机 Host Service Bridge", "Start Host Service Bridge to use local model services");
  return (
    <div
      className={
        ready
          ? "mx-5 mt-5 rounded-lg border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900 dark:border-emerald-900 dark:bg-emerald-950/30 dark:text-emerald-200"
          : "mx-5 mt-5 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900 dark:border-amber-900 dark:bg-amber-950/30 dark:text-amber-200"
      }
    >
      <p className="font-medium">{title}</p>
      {!ready && (
        <p className="mt-1 whitespace-pre-line text-xs leading-relaxed">
          {status.guidance}
        </p>
      )}
      {ready && status.bridge_reachable === true && (
        <p className="mt-1 text-xs">
          bridge：{status.host_bridge_url}
          {status.auto_derived ? translateUi("（自动推导）", "(Automatic)") : ""}
        </p>
      )}
    </div>
  );
}

/** 文搜图/图搜图供应商行内标签：免费徽标 + 能力 tag。 */
export function ImageSearchBadges({ spec }: { spec: ProviderTypeCatalogItem }) {
  useUiLocale();
  const modes = spec.image_search_modes ?? [];
  const hasText = modes.includes("text");
  const hasImage = modes.includes("image");
  const modeLabel = hasText
    ? hasImage
      ? translateUi("都支持", "Both supported")
      : translateUi("仅文搜图", "Text-to-image search only")
    : hasImage
      ? translateUi("仅图搜图", "Reverse image search only")
      : null;
  return (
    <>
      {spec.is_free ? (
        <span className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-medium text-emerald-600 dark:text-emerald-400">
          {translateUi("免费", "Free")}
        </span>
      ) : null}
      {modeLabel ? (
        <span
          className={`rounded-md border px-1.5 py-0.5 text-[10px] font-medium ${
            hasText && hasImage
              ? "border-violet-500/30 bg-violet-500/10 text-violet-600 dark:text-violet-300"
              : "border-sky-500/30 bg-sky-500/10 text-sky-600 dark:text-sky-300"
          }`}
        >
          {modeLabel}
        </span>
      ) : null}
    </>
  );
}

// ---- ASR/转写通道「已测试支持模式」标注 ----
// 各语音 ASR 接口协议不同（实时 WS / 分段上传 / 异步文件 / OpenAI 兼容），
// 必须按 (Provider × 模型 × 通道) 三元组人工标注真实网关的验收状态。

const ASR_TESTED_MODES = [
  "realtime_ws",
  "http_segments",
  "async_file",
  "openai_multipart",
] as const;

const ASR_TESTED_MODE_LABELS: Record<string, string> = {
  get realtime_ws() { return translateUi("实时 WS 流式", "Realtime WebSocket streaming") },
  get http_segments() { return translateUi("分段上传", "Segment uploads") },
  get async_file() { return translateUi("异步文件识别", "Asynchronous file transcription") },
  get openai_multipart() { return translateUi("OpenAI 兼容接口", "OpenAI-compatible API") },
};

function asrModeLabel(mode: string): string {
  return ASR_TESTED_MODE_LABELS[mode] ?? mode;
}

function readAsrModes(
  capabilities: Record<string, unknown> | undefined,
): { tested: string[]; untested: string[] } {
  const cap = capabilities ?? {};
  const asStrings = (value: unknown) =>
    Array.isArray(value)
      ? value.filter((item): item is string => typeof item === "string")
      : [];
  return {
    tested: asStrings(cap.tested_modes),
    untested: asStrings(cap.untested_modes),
  };
}

export function AsrTestedModesBadge({
  capabilities,
  onSave,
}: {
  capabilities: Record<string, unknown> | undefined;
  onSave: (tested: string[], untested: string[]) => void;
}) {
  useUiLocale();
  const { tested, untested } = readAsrModes(capabilities);
  const cycle = (mode: string) => {
    const nextTested = new Set(tested);
    const nextUntested = new Set(untested);
    if (nextTested.has(mode)) {
      nextTested.delete(mode);
      nextUntested.add(mode);
    } else if (nextUntested.has(mode)) {
      nextUntested.delete(mode);
    } else {
      nextTested.add(mode);
    }
    onSave([...nextTested], [...nextUntested]);
  };
  return (
    <div className="grid gap-1">
      <span className="text-[10px] text-muted-foreground">
        {translateUi("已测试支持的模式（点击循环：未标注 → 已验证 → 未验证）", "Tested modes (click to cycle: unmarked → verified → unverified)")}
      </span>
      <div className="flex flex-wrap items-center gap-1">
        {ASR_TESTED_MODES.map((mode) => {
          const isTested = tested.includes(mode);
          const isUntested = untested.includes(mode);
          const label = isTested ? "✅" : isUntested ? "⚠️" : "○";
          return (
            <button
              key={mode}
              type="button"
              title={
                isTested
                  ? translateUi("已验证：点击改为未验证", "Verified: click to mark unverified")
                  : isUntested
                    ? translateUi("未验证：点击清除标注", "Unverified: click to clear")
                    : translateUi("未标注：点击标记为已验证", "Unmarked: click to verify")
              }
              className={`rounded-full border px-2 py-0.5 font-mono text-[10px] transition-colors ${
                isTested
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-400"
                  : isUntested
                    ? "border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-400"
                    : "border-border text-muted-foreground hover:bg-accent"
              }`}
              onClick={() => cycle(mode)}
            >
              {label} {asrModeLabel(mode)}
            </button>
          );
        })}
      </div>
      {!tested.length && !untested.length ? (
        <span className="text-[10px] text-muted-foreground/70">
          {translateUi("尚未标注测试状态；各语音 ASR 接口协议不同，请按真实网关验收后标注。", "Test status is not marked. ASR protocols vary; verify against the actual gateway before marking.")}
        </span>
      ) : null}
    </div>
  );
}
