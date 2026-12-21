import { tx as translateUi } from '@/lib/i18n';
import type { ProviderModelCapabilities, ReasoningParameter, SearchRoute, ThinkingMode } from "@/types/providers";

export const reasoningModes: Exclude<ThinkingMode, "off">[] = [
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];
export const searchRoutes: SearchRoute[] = [
  "auto",
  "model_native",
  "external",
  "disabled",
  "local",
];

function normalizeDefaultSearchRoute(route: SearchRoute | undefined): SearchRoute {
  return route && searchRoutes.includes(route) ? route : "auto";
}

function normalizeReasoningParameter(value: unknown): ReasoningParameter {
  if (
    value === "reasoning_effort" ||
    value === "reasoning.effort" ||
    value === "enable_thinking" ||
    value === "thinking_budget" ||
    value === "thinking"
  ) {
    return value;
  }
  return "reasoning_effort";
}

export function normalizeLoadedCapabilities(
  capabilities: ProviderModelCapabilities,
): ProviderModelCapabilities {
  const chatRatio = Number(capabilities.chat_compaction_ratio);
  const agentRatio = Number(capabilities.agent_compaction_ratio);
  const rawWindow = Number(capabilities.context_window_tokens);
  const contextWindow =
    Number.isFinite(rawWindow) && rawWindow >= 8_000 && rawWindow <= 10_000_000
      ? rawWindow
      : 256_000;
  const rawLimit = Number(capabilities.context_limit_tokens);
  const contextLimit =
    Number.isFinite(rawLimit) && rawLimit >= 8_000
      ? Math.min(rawLimit, contextWindow)
      : Math.min(204_000, contextWindow);
  return {
    ...capabilities,
    context_window_tokens: contextWindow,
    context_limit_tokens: contextLimit,
    context_window_source:
      contextWindow === rawWindow
        ? capabilities.context_window_source
        : "conservative_default",
    context_window_confidence:
      contextWindow === rawWindow
        ? capabilities.context_window_confidence
        : "unknown",
    reasoning_parameter: normalizeReasoningParameter(capabilities.reasoning_parameter),
    default_search_route: normalizeDefaultSearchRoute(capabilities.default_search_route),
    chat_compaction_ratio:
      Number.isFinite(chatRatio) && chatRatio >= 0.1 && chatRatio <= 1
        ? chatRatio
        : 0.9,
    agent_compaction_ratio:
      Number.isFinite(agentRatio) && agentRatio >= 0.1 && agentRatio <= 1
        ? agentRatio
        : 0.9,
  };
}

export function emptyModelCapabilities(): ProviderModelCapabilities {
  return {
    // Unknown capabilities are explicitly opt-in, including the new max tier.
    reasoning_efforts: [],
    thinking_mapping: { off: null },
    default_thinking_mode: "off",
    reasoning_parameter: "reasoning_effort",
    thinking_required: false,
    hosted_web_search: false,
    hosted_web_fetch: false,
    hosted_image_search: false,
    supports_image_input: false,
    supports_video_input: false,
    supports_audio_input: false,
    supports_structured_output: false,
    supports_agent_tools: false,
    image_input_mode: "auto",
    default_search_route: "auto",
    capability_source: "user_declared",
    context_window_tokens: 256_000,
    context_limit_tokens: 204_000,
    context_window_source: "conservative_default",
    context_window_confidence: "unknown",
    max_output_tokens: 4_096,
    chat_compaction_ratio: 0.9,
    agent_compaction_ratio: 0.9,
  };
}

export function parseThinkingMappingValue(
  value: string,
  parameter: ReasoningParameter,
): string | number | boolean | null {
  const normalized = value.trim();
  if (!normalized) return null;
  if (parameter === "enable_thinking") {
    return normalized.toLowerCase() === "true";
  }
  if (parameter === "thinking_budget") {
    const parsed = Number.parseInt(normalized, 10);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  return normalized;
}

export function searchRouteLabel(route: SearchRoute) {
  switch (route) {
    case "model_native":
      return translateUi("仅原生", "Native only");
    case "external":
      return translateUi("仅外挂", "External only");
    case "auto":
      return translateUi("自动（有原生则原生，否则外挂搜索）", "Auto (native if available, otherwise external search)");
    case "disabled":
      return translateUi("关闭", "Off");
    case "local":
      return translateUi("本地搜索", "Local search");
  }
}

export function clampCompactionPercent(value: number): number {
  if (!Number.isFinite(value)) return 10;
  return Math.min(100, Math.max(10, Math.round(value)));
}

// Preview unsaved edits with the same output headroom and safety margin as
// clamp_max_output_tokens and ContextBudgetManager.evaluate in the backend.
export function previewInputBudget(capabilities: ProviderModelCapabilities): number {
  const window = Math.min(capabilities.context_limit_tokens, capabilities.context_window_tokens);
  const headroom = Math.max(Math.min(12_288, Math.floor(window / 2)), Math.floor(window / 4));
  const output = Math.min(capabilities.max_output_tokens, Math.max(1, window - headroom));
  return Math.max(0, window - output - Math.max(512, Math.floor(window * 0.1)));
}

export function capabilityContextError(capabilities: ProviderModelCapabilities): string | null {
  if (
    !Number.isFinite(capabilities.context_window_tokens) ||
    capabilities.context_window_tokens < 8_000 ||
    capabilities.context_window_tokens > 10_000_000
  ) {
    return translateUi("最大输入上下文必须在 8,000 到 10,000,000 tokens 之间", "Maximum input context must be between 8,000 and 10,000,000 tokens");
  }
  if (
    !Number.isFinite(capabilities.max_output_tokens) ||
    capabilities.max_output_tokens < 1 ||
    capabilities.max_output_tokens > 1_000_000
  ) {
    return translateUi("最大输出上下文必须在 1 到 1,000,000 tokens 之间", "Maximum output context must be between 1 and 1,000,000 tokens");
  }
  if (
    capabilities.chat_compaction_ratio < 0.1 ||
    capabilities.chat_compaction_ratio > 1 ||
    capabilities.agent_compaction_ratio < 0.1 ||
    capabilities.agent_compaction_ratio > 1
  ) {
    return translateUi("压缩门槛必须在 10% 到 100% 之间", "Compaction threshold must be between 10% and 100%");
  }
  return null;
}

export function capabilitiesForSave(
  capabilities: ProviderModelCapabilities,
  baseline: ProviderModelCapabilities,
): ProviderModelCapabilities {
  const result = {
    ...capabilities,
    context_limit_tokens: Math.min(
      capabilities.context_limit_tokens,
      capabilities.context_window_tokens,
    ),
  };
  // Pre-field-tracking user snapshots represent full overrides. Keep that
  // contract unless the user explicitly restores automatic defaults.
  if (baseline.capability_source === "user_declared" && baseline.override_fields == null) {
    return result;
  }
  const fields = new Set(baseline.override_fields ?? []);
  for (const key of Object.keys(emptyModelCapabilities()) as (keyof ProviderModelCapabilities)[]) {
    if (key === "capability_source") continue;
    if (JSON.stringify(result[key]) !== JSON.stringify(baseline[key])) fields.add(key);
  }
  return { ...result, override_fields: [...fields] };
}
