import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useState, type Dispatch, type SetStateAction } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Slider } from "@/components/ui/slider";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { ChevronDown } from "lucide-react";
import type { ProviderModelCapabilities, ReasoningParameter, SearchRoute, ThinkingMode } from "@/types/providers";
import { getThinkingLabel, thinkingLabels } from "@/lib/model-choices";
import {
  clampCompactionPercent,
  previewInputBudget,
  reasoningModes,
  parseThinkingMappingValue,
  searchRoutes,
  searchRouteLabel,
} from "./model-capabilities";

function CompactionRatioField({
  description,
  label,
  onChange,
  ratio,
  tokenLimit,
}: {
  description: string;
  label: string;
  onChange: (ratio: number) => void;
  ratio: number;
  tokenLimit: number;
}) {
  useUiLocale();
  const percent = clampCompactionPercent(ratio * 100);
  const effectiveThreshold = Math.max(1, Math.floor(tokenLimit * Math.min(0.75, ratio)));
  const preTurnThreshold = Math.max(1, Math.floor(tokenLimit * ratio));
  const updatePercent = (value: number) => onChange(clampCompactionPercent(value) / 100);

  return (
    <div className="space-y-3 rounded-lg border p-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <Label>{label}</Label>
          <p className="mt-1 text-xs text-muted-foreground">{description}</p>
        </div>
        <div className="text-xs tabular-nums text-muted-foreground">
          <p>{translateUi("实际门槛", "Effective")} {effectiveThreshold.toLocaleString()} tokens</p>
          {preTurnThreshold !== effectiveThreshold && (
            <p>{translateUi("轮前预检", "Pre-turn")} {preTurnThreshold.toLocaleString()} tokens</p>
          )}
        </div>
      </div>
      <Slider
        aria-label={`${label}百分比`}
        max={100}
        min={10}
        onValueChange={([value]) => updatePercent(value ?? percent)}
        step={1}
        value={[percent]}
      />
      <div className="flex flex-wrap items-center gap-2">
        {[30, 80].map((quickValue) => (
          <Button
            className="h-8 px-3 text-xs"
            key={quickValue}
            onClick={() => updatePercent(quickValue)}
            type="button"
            variant={percent === quickValue ? "default" : "outline"}
          >
            {quickValue}%
          </Button>
        ))}
        <div className="relative ml-auto w-24">
          <Input
            aria-label={`${label}比例`}
            className="h-8 pr-7 text-right tabular-nums"
            max={100}
            min={10}
            onChange={(event) => updatePercent(Number(event.target.value))}
            step={1}
            type="number"
            value={percent}
          />
          <span className="pointer-events-none absolute inset-y-0 right-2 flex items-center text-xs text-muted-foreground">
            %
          </span>
        </div>
      </div>
    </div>
  );
}

export function CapabilityFormFields({
  capabilities,
  idPrefix,
  providerType,
  setCapabilities,
}: {
  capabilities: ProviderModelCapabilities;
  idPrefix: string;
  providerType: string;
  setCapabilities: Dispatch<SetStateAction<ProviderModelCapabilities>>;
}) {
  useUiLocale();
  const [showThinkingAdvanced, setShowThinkingAdvanced] = useState(false);
  const inputBudget = previewInputBudget(capabilities);
  const source = capabilities.capability_source === "provider_probe"
    ? translateUi("供应商探测", "Provider probe")
    : capabilities.capability_source === "runtime_observation"
      ? translateUi("调用记录", "Runtime observation")
      : capabilities.capability_source === "official_catalog"
        ? translateUi("模型目录", "Model catalog")
        : translateUi("手动声明", "Manual declaration");

  function toggleReasoningEffort(
    effort: Exclude<ThinkingMode, "off">,
    checked: boolean,
  ) {
    setCapabilities((current) => {
      const reasoning_efforts = checked
        ? [...new Set([...current.reasoning_efforts, effort])]
        : current.reasoning_efforts.filter((item) => item !== effort);
      return {
        ...current,
        reasoning_efforts,
        default_thinking_mode:
          !checked && current.default_thinking_mode === effort
            ? current.thinking_required ? reasoning_efforts[0] ?? "off" : "off"
            : current.default_thinking_mode,
      };
    });
  }

  return (
    <>
      <section className="space-y-4 rounded-xl border p-4">
        <div>
          <p className="text-sm font-semibold">{translateUi("上下文限制", "Context limits")}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {translateUi("分别设置模型可接收的最大输入和最大输出，并按模式控制历史消息压缩门槛。", "Set maximum input and output sizes, and history compaction thresholds for each mode.")}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">
            {translateUi("当前输入上限来源：", "Input limit source: ")}{capabilities.context_window_source === "provider"
              ? translateUi("供应商声明", "Provider declaration")
              : capabilities.context_window_source === "official_catalog"
                ? translateUi("模型目录", "Model catalog")
                : capabilities.context_window_source === "user_declared"
                  ? translateUi("手动设置", "Manual setting")
                  : translateUi("默认值（供应商未提供，可手动调整）", "Default (not supplied by provider; editable)")}
          </p>
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <Label className="block">
            {translateUi("最大输入上下文", "Maximum input context")}
            <Input
              className="mt-2"
              max={10_000_000}
              min={8_000}
              onChange={(event) => {
                const value = Number(event.target.value);
                setCapabilities((current) => ({
                  ...current,
                  context_window_tokens: value,
                  context_window_source: "user_declared",
                  context_window_confidence: "confirmed",
                }));
              }}
              type="number"
              value={capabilities.context_window_tokens}
            />
          </Label>
          <Label className="block">
            {providerType === "codex_chatgpt"
              ? translateUi("本地输出估算（服务端自行限额）", "Estimated output (server controls limit)")
              : translateUi("最大输出上下文", "Maximum output context")}
            <Input
              className="mt-2"
              max={1_000_000}
              min={1}
              onChange={(event) =>
                setCapabilities((current) => ({
                  ...current,
                  max_output_tokens: Number(event.target.value),
                }))
              }
              type="number"
              value={capabilities.max_output_tokens}
            />
          </Label>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <CompactionRatioField
            description={translateUi("极速与思考模式共用此门槛。", "Fast and Think modes share this threshold.")}
            label={translateUi("对话模式压缩门槛", "Chat compaction threshold")}
            onChange={(ratio) =>
              setCapabilities((current) => ({
                ...current,
                chat_compaction_ratio: ratio,
              }))
            }
            ratio={capabilities.chat_compaction_ratio}
            tokenLimit={inputBudget}
          />
          <CompactionRatioField
            description={translateUi("为后续工具调用和结果预留空间。", "Reserve space for subsequent tool calls and results.")}
            label={translateUi("智能体模式压缩门槛", "Agent compaction threshold")}
            onChange={(ratio) =>
              setCapabilities((current) => ({
                ...current,
                agent_compaction_ratio: ratio,
              }))
            }
            ratio={capabilities.agent_compaction_ratio}
            tokenLimit={inputBudget}
          />
        </div>
      </section>
      <section className="space-y-3 rounded-xl border p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <Label htmlFor={`${idPrefix}-default-thinking`}>{translateUi("默认思考模式", "Default reasoning")}</Label>
          <Select value={capabilities.default_thinking_mode}
            disabled={!capabilities.reasoning_efforts.length}
            onValueChange={(value) => value && setCapabilities((current) => ({
              ...current, default_thinking_mode: value as ThinkingMode,
            }))}>
            <SelectTrigger id={`${idPrefix}-default-thinking`}><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="off" disabled={capabilities.thinking_required}>{getThinkingLabel("off")}</SelectItem>
              {capabilities.reasoning_efforts.map((effort) =>
                <SelectItem value={effort} key={effort}>{getThinkingLabel(effort)}</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        <Collapsible
          open={showThinkingAdvanced}
          onOpenChange={setShowThinkingAdvanced}
        >
          <CollapsibleTrigger asChild>
            <button className="group flex w-full items-center justify-between gap-3 rounded-lg text-left">
              <span>
                <p className="text-sm font-semibold">{translateUi("推理强度与映射（高级）", "Reasoning effort & mapping (advanced)")}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                  {translateUi("配置来源：", "Source: ")}{source}
                </p>
              </span>
              <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform group-data-[state=open]:rotate-180" />
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent className="space-y-3 pt-3">
        <div>
          <p className="text-sm font-semibold">{translateUi("推理强度与映射", "Reasoning effort & mapping")}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {translateUi("选择 LearnGraph 可以请求的级别，并映射为该 Provider 实际接受的参数值。", "Choose the effort levels LearnGraph can request and map them to provider parameter values.")}
          </p>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          {reasoningModes.map((effort) => {
            const inputId = `${idPrefix}-${effort}`;
            const enabled = capabilities.reasoning_efforts.includes(effort);
            return (
              <div className="rounded-lg border p-3" key={effort}>
                <div className="flex items-center gap-2">
                  <Checkbox
                    checked={enabled}
                    id={inputId}
                    onCheckedChange={(checked) =>
                      toggleReasoningEffort(effort, checked === true)
                    }
                  />
                  <Label htmlFor={inputId}>{translateUi("支持", "Supported")} {thinkingLabels[effort]}（{effort}）</Label>
                </div>
                <Input
                  className="mt-3 h-8 font-mono text-xs"
                  disabled={!enabled}
                  onChange={(event) =>
                    setCapabilities((current) => ({
                      ...current,
                      thinking_mapping: {
                        ...current.thinking_mapping,
                        [effort]: parseThinkingMappingValue(
                          event.target.value,
                          current.reasoning_parameter,
                        ),
                      },
                    }))
                  }
                  placeholder={`实际参数值，默认 ${effort}`}
                  value={String(capabilities.thinking_mapping[effort] ?? "")}
                />
              </div>
            );
          })}
        </div>
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-2">
            <Label>{translateUi("实际参数形状", "Parameter format")}</Label>
            <Select
              onValueChange={(value) =>
                value && setCapabilities((current) => ({
                  ...current,
                  reasoning_parameter: value as ReasoningParameter,
                }))
              }
              value={capabilities.reasoning_parameter}
            >
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="reasoning_effort">
                  reasoning_effort
                </SelectItem>
                <SelectItem value="reasoning.effort">
                  reasoning.effort
                </SelectItem>
                <SelectItem value="enable_thinking">
                  {translateUi("enable_thinking（布尔开关）", "enable_thinking (boolean)")}
                </SelectItem>
                <SelectItem value="thinking_budget">
                  {translateUi("thinking_budget（Token 预算）", "thinking_budget (token budget)")}
                </SelectItem>
                <SelectItem value="thinking">
                  thinking（adaptive / disabled）
                </SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
            <Label htmlFor={`${idPrefix}-thinking-required`}>{translateUi("仅支持思考模式", "Reasoning mode only")}</Label>
            <Switch
              disabled={!capabilities.reasoning_efforts.length && !capabilities.thinking_required}
              checked={capabilities.thinking_required === true}
              id={`${idPrefix}-thinking-required`}
              onCheckedChange={(checked) =>
                setCapabilities((current) => ({
                  ...current,
                  thinking_required: checked,
                  default_thinking_mode:
                    checked && current.default_thinking_mode === "off"
                      ? current.reasoning_efforts.includes("medium")
                        ? "medium"
                        : current.reasoning_efforts[0] ?? "medium"
                      : current.default_thinking_mode,
                }))
              }
            />
          </div>
        </div>
          </CollapsibleContent>
        </Collapsible>
      </section>
      <section className="space-y-4 rounded-xl border p-4">
        <div>
          <p className="text-sm font-semibold">{translateUi("联网能力", "Web capabilities")}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {translateUi("设置模型是否可使用原生网页搜索，以及默认的联网方式。", "Configure native web search support and the default search route.")}
          </p>
        </div>
        <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
          <Label htmlFor={`${idPrefix}-hosted-web-search`}>{translateUi("支持托管网页搜索", "Supports hosted web search")}</Label>
          <Switch
            checked={capabilities.hosted_web_search}
            id={`${idPrefix}-hosted-web-search`}
            onCheckedChange={(checked) =>
              setCapabilities((current) => ({
                ...current,
                hosted_web_search: checked,
                default_search_route:
                  !checked && current.default_search_route === "model_native"
                    ? "auto"
                    : current.default_search_route,
              }))
            }
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
            <Label htmlFor={`${idPrefix}-hosted-web-fetch`}>{translateUi("原生网页抓取", "Native web fetching")}</Label>
            <Switch
              checked={capabilities.hosted_web_fetch === true}
              id={`${idPrefix}-hosted-web-fetch`}
              onCheckedChange={(checked) =>
                setCapabilities((current) => ({
                  ...current,
                  hosted_web_fetch: checked,
                }))
              }
            />
          </div>
          <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
            <Label htmlFor={`${idPrefix}-hosted-image-search`}>{translateUi("原生图片搜索", "Native image search")}</Label>
            <Switch
              checked={capabilities.hosted_image_search === true}
              id={`${idPrefix}-hosted-image-search`}
              onCheckedChange={(checked) =>
                setCapabilities((current) => ({
                  ...current,
                  hosted_image_search: checked,
                }))
              }
            />
          </div>
        </div>
        {providerType === "qwen" &&
        (capabilities.hosted_web_search ||
          capabilities.hosted_web_fetch ||
          capabilities.hosted_image_search) ? (
          <p className="rounded-lg border border-primary/25 bg-primary/5 px-3 py-2 text-xs leading-5">
            {translateUi("千问的原生工具调用可能单独计费，实际费用以当前账号账单为准。", "Qwen hosted tools may incur separate charges. Refer to your account bill.")}
          </p>
        ) : null}
        <div className="space-y-2">
          <Label>{translateUi("默认联网路由", "Default search route")}</Label>
          <Select
            onValueChange={(value) =>
              value && setCapabilities((current) => ({
                ...current,
                default_search_route: value as SearchRoute,
              }))
            }
            value={capabilities.default_search_route}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {searchRoutes.map((route) => (
                <SelectItem
                  disabled={
                    route === "model_native" && !capabilities.hosted_web_search
                  }
                  key={route}
                  value={route}
                >
                  {searchRouteLabel(route)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </section>
      <section className="space-y-3 rounded-xl border p-4">
        <div>
          <p className="text-sm font-semibold">{translateUi("多模态输入", "Multimodal input")}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {translateUi("开启「支持图片输入」后，图片会从受授权对象存储直接传给本次模型调用。 未开启时默认走工作区「识图 / 视觉」Provider（外挂描述后再由本模型回答）。 图片不会写入消息正文。", "With image input enabled, authorized images are passed directly to the model. Otherwise, the workspace vision provider describes them first. Images are not written into message text.")}
          </p>
        </div>
        <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
          <Label htmlFor={`${idPrefix}-supports-image-input`}>{translateUi("支持图片输入", "Supports image input")}</Label>
          <Switch
            checked={capabilities.supports_image_input}
            id={`${idPrefix}-supports-image-input`}
            onCheckedChange={(checked) =>
              setCapabilities((current) => ({
                ...current,
                supports_image_input: checked,
                // Native mode is only valid when image input is confirmed.
                image_input_mode:
                  checked
                    ? current.image_input_mode === "external_vision"
                      ? "external_vision"
                      : current.image_input_mode ?? "auto"
                    : current.image_input_mode === "native"
                      ? "auto"
                      : current.image_input_mode ?? "auto",
              }))
            }
          />
        </div>
        <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
          <Label htmlFor={`${idPrefix}-supports-audio-input`}>{translateUi("支持原生音频输入", "Supports native audio input")}</Label>
          <Switch
            checked={capabilities.supports_audio_input === true}
            id={`${idPrefix}-supports-audio-input`}
            onCheckedChange={(checked) => setCapabilities((current) => ({ ...current, supports_audio_input: checked }))}
          />
        </div>
        <div className="flex items-center justify-between gap-4 rounded-lg border p-3">
          <Label htmlFor={`${idPrefix}-supports-video-input`}>{translateUi("支持视频理解", "Supports video understanding")}</Label>
          <Switch
            checked={capabilities.supports_video_input === true}
            id={`${idPrefix}-supports-video-input`}
            onCheckedChange={(checked) =>
              setCapabilities((current) => ({
                ...current,
                supports_video_input: checked,
              }))
            }
          />
        </div>
        {(capabilities.supports_audio_input || capabilities.supports_video_input) && (
          <p className="text-xs text-muted-foreground">
            {translateUi("音视频能力为模型声明，实际可用性取决于当前接口和账号。", "Declared media support depends on endpoint and account availability.")}
          </p>
        )}
        {providerType === "qwen" &&
        (capabilities.supports_image_input ||
          capabilities.supports_video_input) ? (
          <p className="rounded-lg border border-primary/25 bg-primary/5 px-3 py-2 text-xs leading-5">
            {translateUi("可将此模型作为其他文本模型的视觉伴随模型。视频理解会按采样帧计入输入 Token； 使用前请确认文件大小、时长与当前快照限制。", "Use this as a vision companion for text models. Sampled video frames count as input tokens. Check file size, duration and snapshot limits first.")}
          </p>
        ) : null}
        <div className="space-y-2">
          <Label>{translateUi("图片输入路径", "Image input route")}</Label>
          <Select
            onValueChange={(value) =>
              value && setCapabilities((current) => ({
                ...current,
                image_input_mode: value as
                  | "native"
                  | "external_vision"
                  | "auto",
                supports_image_input:
                  value === "native"
                    ? true
                    : current.supports_image_input,
              }))
            }
            value={capabilities.image_input_mode ?? "auto"}
          >
            <SelectTrigger>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">
                {translateUi("自动（有原生用原生，否则外挂视觉）", "Auto (native if available, otherwise external vision)")}
              </SelectItem>
              <SelectItem
                disabled={!capabilities.supports_image_input}
                value="native"
              >
                {translateUi("原生多模态", "Native multimodal")}
              </SelectItem>
              <SelectItem value="external_vision">
                {translateUi("外挂识图 Provider", "External vision provider")}
              </SelectItem>
            </SelectContent>
          </Select>
        </div>
      </section>
    </>
  );
}
