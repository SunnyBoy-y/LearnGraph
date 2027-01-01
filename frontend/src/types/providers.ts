import type { IsoDateTime, UnknownRecord } from "./common";

export type ProviderRole =
  | "model"
  | "image_generation"
  | "vision"
  | "search"
  | "image_search"
  | "fetch"
  | "memory"
  | "transcription"
  | "tts"
  | "embedding";

export interface ProviderTypeCatalogItem {
  provider_type: string;
  model_protocols?: string[];
  role: ProviderRole;
  label: string;
  description: string;
  requires_base_url: boolean;
  requires_secret: boolean;
  supports_model_discovery: boolean;
  supports_probe: boolean;
  create_allowed: boolean;
  default_base_url: string | null;
  probe_notice: string | null;
  brand_id: string | null;
  brand_icon_url: string | null;
  documentation_url: string | null;
  key_management_url: string | null;
  supports_account_balance: boolean;
  /** image_search 角色能力 tag：text=文搜图，image=图搜图；空数组表示非图搜角色。 */
  image_search_modes?: Array<"text" | "image">;
  /** 免费供应商标记；无需 Key/Base URL 的免费源创建实例时默认启用。 */
  is_free: boolean;
  supported_model_ids?: string[];
  speech_models?: SpeechModelPreset[];
}

export interface SpeechModelPreset {
  id: string;
  label: string;
  purpose: "realtime" | "stored" | "stored_async" | "tts";
  provider_type: string;
  default_base_url: string;
  default_capabilities: Record<string, unknown>;
  description: string;
}

export interface ProviderCreateRequest {
  display_name: string;
  provider_type: string;
  base_url?: string | null;
  api_key?: string | null;
  capabilities?: UnknownRecord;
}

/** 便捷导入：复用已配置供应商凭据的目标能力候选。 */
export interface ProviderImportTarget {
  provider_type: string;
  role: ProviderRole;
  label: string;
  base_url: string | null;
  already_imported: boolean;
}

export interface ProviderImportCandidate {
  source_provider_id: string;
  display_name: string;
  provider_type: string;
  brand_id: string | null;
  targets: ProviderImportTarget[];
}

export interface DiscoveredRoleOption {
  role: ProviderRole;
  label: string;
  provider_type: string;
}

export interface DiscoveredProviderItem {
  id: string;
  display_name: string;
  provider_type: string;
  brand_id: string | null;
  base_url: string;
  role: ProviderRole;
  requires_secret: boolean;
  status: "online" | "ready" | "offline";
  status_text: string;
  detected_models: string[];
  env_key_name?: string;
  already_imported: boolean;
  suggested_roles: DiscoveredRoleOption[];
}

export interface ProviderImportRequest {
  source_provider_id: string;
  target_provider_type: string;
  display_name?: string;
  base_url?: string;
}

export interface DiscoveredProviderImportRequest {
  source_id: string;
  target_provider_type: string;
  display_name?: string;
  base_url?: string;
}

export interface ProviderImportBatchTarget {
  target_provider_type: string;
  display_name?: string;
}

export interface ProviderImportBatchRequest {
  source_provider_id: string;
  targets: ProviderImportBatchTarget[];
}

export interface ProviderImportBatchResult {
  created: Array<{
    provider_id: string;
    display_name: string;
    provider_type: string;
    enabled: boolean;
  }>;
  skipped: Array<{ target_provider_type: string; reason: string }>;
}

/** 从 cc-switch 配置批量导入供应商。 */
export interface CcSwitchImportRequest {
  config_json: string;
  provider_type?: string;
}

export interface CcSwitchImportResult {
  created: Array<{ name: string; provider_id: string; enabled: boolean }>;
  skipped: Array<{ name: string; reason: string; provider_id?: string }>;
}

export interface ProviderUpdateRequest {
  model_protocol?: string;
  api_key?: string;
  model_states?: Record<string, boolean>;
  billing_currency?: "USD" | "CNY" | null;
  enabled?: boolean;
  /** Catalog provider type, which determines the connection protocol. */
  provider_type?: string;
  base_url?: string | null;
  default_model?: string | null;
  default_image_generation_model_id?: string | null;
  default_transcription_model_id?: string | null;
  default_realtime_transcription_model_id?: string | null;
  /** Realtime（全双工）ASR 的 WebSocket 端点，与 base_url 分开保存。 */
  realtime_ws_url?: string | null;
  /** ASR/转写通道「已测试支持」标注：tested = 已实测验证，untested = 代码已实现未实测。
   *  模式枚举：realtime_ws / http_segments / async_file / openai_multipart。 */
  tested_modes?: string[] | null;
  untested_modes?: string[] | null;
  default_vision_model_id?: string | null;
  /** Custom HTTP headers for proxy / relay stations. Credentials are never accepted here. */
  extra_headers?: Record<string, string> | null;
  /** Group defaults apply below explicit per-model settings; disabled means catalogue/model defaults only. */
  model_defaults_enabled?: boolean;
  /** Higher values are preferred when multiple enabled providers can serve the role. */
  provider_priority?: number;
  embedding_dimensions?: number | null;
  embedding_query_instruction?: string | null;
  embedding_document_instruction?: string | null;
}

export interface Provider {
  /** Backend catalogue role; optional for compatibility with older servers. */
  role?: ProviderRole | null;
  id: string;
  workspace_id: string;
  display_name: string;
  provider_type: string;
  base_url: string | null;
  api_key_masked: string | null;
  enabled: boolean;
  remote_capability: boolean;
  capabilities: UnknownRecord;
  status: string;
  secret_status: "active" | "revoked" | "missing";
  secret_version: number | null;
  secret_key_provider: "environment" | "keyring" | null;
  secret_key_version: number | null;
  created_at: IsoDateTime;
}

/**
 * Provider types whose role is "model" in the backend catalog
 * (`MODEL_PROVIDER_TYPES` in backend/app/providers/catalog.py).
 *
 * Compatibility fallback for old servers without Provider.role. Model role
 * does NOT imply Agent/structured-output support; those are model capabilities.
 */
export const MODEL_PROVIDER_TYPES = [
  "openai_responses",
  "openai_compatible_chat",
  "qwen",
  "dashscope_native",
  "codex_chatgpt",
  "deepseek_chat",
  "anthropic_messages",
  "gemini_native",
  "github_copilot",
  "ollama",
  "ollama_cloud",
] as const;

export function isModelProviderType(providerType: string): boolean {
  return (MODEL_PROVIDER_TYPES as readonly string[]).includes(providerType);
}

/** Prefer the server's role; the literal list is only an older-server fallback. */
export function isModelProvider(provider: Pick<Provider, "provider_type" | "role">): boolean {
  return provider.role != null ? provider.role === "model" : isModelProviderType(provider.provider_type);
}

/**
 * Official DeepSeek channel, used for identity display (brand mark, "DeepSeek"
 * badge, protocol column). Mirrors the backend's narrow trust boundary
 * (`is_deepseek_chat_configuration` in backend/app/providers/remote/deepseek.py):
 * only the documented official origin or a legacy native catalog row counts.
 * Custom gateways and relay stations that merely serve DeepSeek models must
 * never be upgraded to official identity implicitly.
 */
export function isOfficialDeepSeekProvider(
  provider: Pick<Provider, "provider_type" | "base_url">,
): boolean {
  // Legacy native catalog row: the official DeepSeek integration.
  if (provider.provider_type === "deepseek_chat") return true;
  if (
    provider.provider_type !== "openai_compatible_chat" ||
    !provider.base_url
  ) {
    return false;
  }
  try {
    const url = new URL(provider.base_url);
    return (
      url.protocol === "https:" &&
      url.hostname.toLowerCase() === "api.deepseek.com" &&
      !url.port &&
      !url.username &&
      !url.password &&
      (url.pathname === "/" || url.pathname === "") &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

/**
 * DashScope 网关识别（转写/听写兜底用）。镜像后端
 * `is_dashscope_api_base_url`：公共 `dashscope*.aliyuncs.com` 网关与私有
 * `*.maas.aliyuncs.com` 租户都共用一把 DashScope key 提供 ASR。
 */
export function isDashscopeProvider(
  provider: Pick<Provider, "base_url">,
): boolean {
  const baseUrl = provider.base_url;
  if (!baseUrl) return false;
  try {
    const url = new URL(baseUrl);
    if (url.protocol !== "https:" || url.username || url.password) return false;
    const host = url.hostname.toLowerCase();
    if (host.endsWith(".maas.aliyuncs.com")) return true;
    if (!host.endsWith(".aliyuncs.com")) return false;
    const label = host.split(".")[0];
    return label === "dashscope" || label.startsWith("dashscope-");
  } catch {
    return false;
  }
}

/**
 * DeepSeek is OpenAI-compatible at the wire level. This is the behavioral
 * "DeepSeek family" check (thinking-mode fallbacks, balance routing); it also
 * matches relay stations that host DeepSeek models. It must not be used for
 * identity display — use `isOfficialDeepSeekProvider` for the brand mark and
 * badge so custom channels are never labelled DeepSeek.
 */
export function isDeepSeekProvider(
  provider: Pick<Provider, "provider_type" | "base_url" | "capabilities">,
  modelId?: string | null,
): boolean {
  if (provider.provider_type === "deepseek_chat") return true;
  // DeepSeek models hosted by Qwen still use Qwen request parameters,
  // billing, cache rules, and balance semantics.
  if (provider.provider_type === "qwen" || provider.provider_type === "dashscope_native" || isDashscopeProvider(provider)) return false;
  const capabilities = provider.capabilities ?? {};
  if (
    capabilities.model_family === "deepseek" ||
    capabilities.brand_id === "deepseek"
  ) {
    return true;
  }
  const candidate = (modelId ?? capabilities.default_model ?? "").toString();
  if (candidate) {
    const lowered = candidate.toLowerCase();
    if (lowered.startsWith("deepseek") || lowered.includes("deepseek")) {
      return true;
    }
  }
  return isOfficialDeepSeekProvider(provider);
}

export function isAnthropicProvider(
  provider: Pick<Provider, "provider_type">,
): boolean {
  return provider.provider_type === "anthropic_messages";
}

/** Official origins with a verified API-key balance endpoint (2026-07). */
const BALANCE_OFFICIAL_HOSTS = new Set([
  "api.moonshot.cn",
  "api.moonshot.ai",
  "api.siliconflow.cn",
  "api.siliconflow.com",
  "openrouter.ai",
]);

/** Official origins verified to NOT expose any key-based balance endpoint. */
const BALANCE_UNSUPPORTED_HOSTS = new Set([
  "api.openai.com",
  "api.minimaxi.com",
  "api.minimax.io",
  "api.xiaomimimo.com",
  "generativelanguage.googleapis.com",
  "api.anthropic.com",
]);

/** Types whose relay stations may implement the one-api billing convention. */
const GATEWAY_BILLING_PROVIDER_TYPES = new Set([
  "openai_compatible_chat",
  "openai_responses",
  "gemini_native",
  "qwen",
  "dashscope_native",
  "deepseek_chat",
  "anthropic_messages",
  "openai_images",
  "openai_compatible_vision",
  "openai_responses_vision",
  "openai_compatible_transcription",
]);

/** cc-switch style custom balance query configuration (per provider). */
export interface ProviderBalanceQueryConfig {
  enabled: boolean;
  template_id: string | null;
  script: string;
  timeout_seconds: number;
  auto_query_interval_minutes: number;
  variables: Record<string, string>;
}

/** The HTTP request part evaluated out of the config script. */
export interface ProviderBalanceQueryHttpRequest {
  url: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  headers: Record<string, string>;
  body?: string | null;
}

export interface ProviderBalanceQueryExecuteResponse {
  query_token: string;
  provider_id: string;
  status_code: number;
  ok: boolean;
  payload: unknown;
  text: string | null;
  queried_at: IsoDateTime;
}

/** Extractor return value (cc-switch fields; single object or array). */
export interface BalanceExtractorResult {
  isValid?: boolean;
  invalidMessage?: string;
  remaining?: number;
  unit?: string;
  planName?: string;
  total?: number;
  used?: number;
  extra?: string;
}

export interface ProviderBalanceQueryLastResult {
  is_valid: boolean | null;
  invalid_message: string | null;
  remaining: number | null;
  unit: string | null;
  plan_name: string | null;
  total: number | null;
  used: number | null;
  extra: string | null;
  queried_at: IsoDateTime;
}

export function providerBalanceQueryConfig(
  provider: Pick<Provider, "capabilities">,
): ProviderBalanceQueryConfig | null {
  const bucket = provider.capabilities?.balance_query;
  if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) return null;
  const raw = (bucket as UnknownRecord).config;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const config = raw as UnknownRecord;
  if (typeof config.script !== "string" || !config.script.trim()) return null;
  return {
    enabled: Boolean(config.enabled),
    template_id:
      typeof config.template_id === "string" ? config.template_id : null,
    script: config.script,
    timeout_seconds:
      typeof config.timeout_seconds === "number" ? config.timeout_seconds : 10,
    auto_query_interval_minutes: 0,
    variables:
      config.variables &&
      typeof config.variables === "object" &&
      !Array.isArray(config.variables)
        ? Object.fromEntries(
            Object.entries(config.variables as UnknownRecord).map(
              ([key, value]) => [key, String(value ?? "")],
            ),
          )
        : {},
  };
}

export function providerBalanceQueryLastResult(
  provider: Pick<Provider, "capabilities">,
): ProviderBalanceQueryLastResult | null {
  const bucket = provider.capabilities?.balance_query;
  if (!bucket || typeof bucket !== "object" || Array.isArray(bucket)) return null;
  const raw = (bucket as UnknownRecord).last_result;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const result = raw as UnknownRecord;
  if (typeof result.queried_at !== "string") return null;
  const numeric = (value: unknown): number | null =>
    typeof value === "number" && Number.isFinite(value) ? value : null;
  const text = (value: unknown): string | null =>
    typeof value === "string" && value ? value : null;
  return {
    is_valid: typeof result.is_valid === "boolean" ? result.is_valid : null,
    invalid_message: text(result.invalid_message),
    remaining: numeric(result.remaining),
    unit: text(result.unit),
    plan_name: text(result.plan_name),
    total: numeric(result.total),
    used: numeric(result.used),
    extra: text(result.extra),
    queried_at: result.queried_at,
  };
}

/** Mirrors the backend dispatch in ManagementService.balance(). */
export function providerSupportsBalance(
  provider: Pick<Provider, "provider_type" | "base_url" | "capabilities">,
): boolean {
  // A custom balance query replaces the built-in official dispatch entirely.
  if (providerBalanceQueryConfig(provider)?.enabled) return true;
  // Codex reports rolling 5h / weekly plan usage instead of a credit balance.
  if (provider.provider_type === "codex_chatgpt") return true;
  let url: URL;
  try {
    url = new URL(provider.base_url ?? "");
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) return false;
  const host = url.hostname.toLowerCase();
  if (host === "api.deepseek.com") {
    return !url.port && ["", "/v1", "/anthropic", "/anthropic/v1"].includes(url.pathname.replace(/\/+$/, ""));
  }
  if (/^dashscope(?:-[\w-]+)?\.aliyuncs\.com$/.test(host) || host.endsWith(".maas.aliyuncs.com")) {
    const reference = provider.capabilities?.balance_access_key_reference;
    return typeof reference === "string" && Boolean(reference.trim());
  }
  if (BALANCE_OFFICIAL_HOSTS.has(host)) return true;
  if (BALANCE_UNSUPPORTED_HOSTS.has(host)) return false;
  return GATEWAY_BILLING_PROVIDER_TYPES.has(provider.provider_type);
}

/** Read sanitized custom request headers from Provider capabilities. */
export function providerExtraHeaders(
  provider: Pick<Provider, "capabilities">,
): Record<string, string> {
  const raw = provider.capabilities?.extra_headers;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const name = key.trim();
    const text = typeof value === "string" ? value.trim() : String(value ?? "").trim();
    if (!name || !text) continue;
    headers[name] = text;
  }
  return headers;
}

export interface ProviderSecretLifecycle {
  provider_id: string;
  api_key_masked: string | null;
  status: string;
  secret_version: number;
  key_version: number;
  rotated_at: IsoDateTime | null;
  revoked_at: IsoDateTime | null;
}

export interface ProviderBalanceInfo {
  currency: "CNY" | "USD" | "JPY";
  total_balance: string;
  granted_balance: string | null;
  topped_up_balance: string | null;
}

export interface ProviderUsageWindow {
  label: string;
  used_percent: number;
  window_minutes: number | null;
  resets_at: IsoDateTime | null;
}

export interface ProviderBalance {
  provider_id: string;
  vendor: string;
  vendor_label: string;
  is_available: boolean;
  balance_infos: ProviderBalanceInfo[];
  usage_windows: ProviderUsageWindow[] | null;
  notice: string | null;
  queried_at: IsoDateTime;
}

export interface CopilotDeviceLoginStart {
  device_auth_id: string;
  user_code: string;
  verification_url: string;
  interval_seconds: number;
}

export interface CopilotDeviceLoginPoll {
  status: "pending" | "authorized";
  /** The GitHub OAuth token, returned once for the Provider Secret Store. */
  api_key: string | null;
}

export interface CodexDeviceLoginStart {
  device_auth_id: string;
  user_code: string;
  verification_url: string;
  interval_seconds: number;
}

export interface CodexDeviceLoginPoll {
  status: "pending" | "authorized";
  /** The Codex token set, returned once so it can be saved as the secret. */
  api_key: string | null;
  account_id: string | null;
  plan_type: string | null;
}

export interface SecretStoreStatus {
  provider: "environment" | "keyring";
  available: boolean;
  secure_backend: boolean;
  backend_name: string;
  active_key_version: number | null;
}

export interface HostBridgeStatus {
  deployment_profile: string;
  /** 宿主访问策略："bridge"（安全桥接）| "direct"（可信桌面直连）| "off" */
  host_access_mode: "bridge" | "direct" | "off" | string;
  host_bridge_url: string | null;
  auto_derived: boolean;
  bridge_reachable: boolean | null;
  /** direct 模式：容器内能否解析 host.docker.internal */
  host_gateway_reachable: boolean | null;
  bridge_token_ready: boolean;
  has_local_loopback_providers: boolean;
  guidance: string;
}

export interface MasterKeyRotation {
  provider: string;
  previous_key_version: number;
  active_key_version: number;
  reencrypted_secrets: number;
}

export interface ProviderModel {
  id: string;
  roles: string[];
  streaming: boolean;
  remote: boolean;
  enabled?: boolean;
  is_new?: boolean;
  capabilities?: ProviderModelCapabilities;
  [key: string]: unknown;
}

export interface ProviderDiscoveryWarning {
  model_id: string;
  field: string;
  message: string;
  fallback_value?: number;
  source?: string;
}

export interface ProviderModelsResponse {
  provider_id: string;
  status: string;
  models: ProviderModel[];
  notice?: string;
  warnings?: ProviderDiscoveryWarning[];
}

export type ThinkingMode = "off" | "low" | "medium" | "high" | "xhigh" | "max";
export type ReasoningParameter =
  | "reasoning_effort"
  | "reasoning.effort"
  | "enable_thinking"
  | "thinking_budget"
  | "thinking";
export type SearchRoute =
  | "disabled"
  | "model_native"
  | "external"
  | "local"
  | "auto";
export type ImageInputMode = "native" | "external_vision" | "auto";
export type ModelCapabilitySource =
  | "user_declared"
  | "provider_probe"
  | "official_catalog"
  | "runtime_observation";

export interface ProviderModelCapabilities {
  override_fields?: string[];
  thinking_mapping_version?: number;
  legacy_thinking_mapping?: Partial<Record<ThinkingMode, string | number | boolean | null>>;
  reasoning_controls?: Array<{ type: string; values?: string[]; min?: number; max?: number }>;
  reasoning_efforts: Exclude<ThinkingMode, "off">[];
  thinking_mapping: Partial<Record<ThinkingMode, string | number | boolean | null>>;
  default_thinking_mode: ThinkingMode;
  reasoning_parameter: ReasoningParameter;
  thinking_required?: boolean;
  hosted_web_search: boolean;
  hosted_web_fetch?: boolean;
  hosted_image_search?: boolean;
  supports_image_input: boolean;
  supports_video_input?: boolean;
  supports_audio_input?: boolean;
  supports_structured_output?: boolean;
  supports_agent_tools?: boolean;
  /** True for image generation/editing models (gpt-image-2, qwen-image-edit-*). */
  supports_image_edit?: boolean;
  /** False for image-only output models that cannot be used as text chat models. */
  supports_text_output?: boolean;
  /** How image attachments should reach this model. Default auto. */
  image_input_mode?: ImageInputMode;
  default_search_route: SearchRoute;
  capability_source: ModelCapabilitySource;
  /** Where the context value came from. */
  context_window_source?: "provider" | "official_catalog" | "user_declared" | "conservative_default";
  context_window_confidence?: "confirmed" | "inferred" | "unknown";
  /** Maximum input context accepted by the model. */
  context_window_tokens: number;
  /** Legacy alias retained for persisted capability snapshots. */
  context_limit_tokens: number;
  /** Maximum tokens the model may generate. */
  max_output_tokens: number;
  /** Chat/thinking history compaction threshold as a 0-1 ratio. */
  chat_compaction_ratio: number;
  /** Agentic history compaction threshold as a 0-1 ratio. */
  agent_compaction_ratio: number;
}

export type ProviderModelCapabilityUpdateRequest = ProviderModelCapabilities;

export interface ProviderModelCapabilityView {
  provider_id: string;
  model_id: string;
  capabilities: ProviderModelCapabilities;
}

export interface ProviderModelDefaultsView {
  model_id: string;
  provider_type: string | null;
  capabilities: ProviderModelCapabilities & UnknownRecord;
}

export interface ProviderModelCatalogSyncItem extends ProviderModelCapabilityView {
  enabled?: boolean;
}

export interface ProviderModelCatalogSyncView {
  provider_id: string;
  models: ProviderModelCatalogSyncItem[];
}

export interface ProviderModelStateView {
  provider_id: string;
  model_id: string;
  enabled: boolean;
  is_default: boolean;
}

export interface ProviderModelDeleteView {
  provider_id: string;
  model_id: string;
  default_model: string | null;
}

export interface ProviderModelStatesView {
  provider_id: string;
  states: Record<string, boolean>;
  default_model: string | null;
}
