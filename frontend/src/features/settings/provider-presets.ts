import { tx as translateUi } from '@/lib/i18n';
import deepseekBrandMark from "@/assets/brands/si-deepseek.svg";
import anthropicMark from "@/assets/brands/si-anthropic.svg";
import baiduMark from "@/assets/brands/si-baidu.svg";
import bytedanceMark from "@/assets/brands/si-bytedance.svg";
import githubMark from "@/assets/brands/si-github.svg";
import googleGeminiMark from "@/assets/brands/si-googlegemini.svg";
import longcatMark from "@/assets/brands/longcat.svg";
import minimaxMark from "@/assets/brands/si-minimax.svg";
import modelscopeMark from "@/assets/brands/si-modelscope.svg";
import moonshotMark from "@/assets/brands/si-moonshot.svg";
import ollamaMark from "@/assets/brands/si-ollama.svg";
import openrouterMark from "@/assets/brands/si-openrouter.svg";
import qwenMark from "@/assets/brands/si-qwen.svg";
import xiaomiMark from "@/assets/brands/si-xiaomi.svg";
import openAiMark from "@/assets/openai.svg";
import { brandIcon } from "@/lib/brand-icons";
import { isOfficialDeepSeekProvider } from "@/types/providers";
import type { Provider, ProviderRole, ProviderTypeCatalogItem } from "@/types/providers";
import { deviceLogin } from "./provider-options";

export function isOfficialOpenAiProvider(
  provider: Pick<Provider, "provider_type" | "base_url">,
) {
  if (
    !["openai_responses", "openai_images"].includes(provider.provider_type) ||
    !provider.base_url
  )
    return false;
  try {
    const url = new URL(provider.base_url);
    return (
      url.protocol === "https:" &&
      url.hostname.toLowerCase() === "api.openai.com" &&
      !url.port &&
      !url.username &&
      !url.password &&
      ["/", "/v1"].includes(url.pathname.replace(/\/+$/, "") || "/") &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export function stringifyExtraHeaders(headers: Record<string, string>): string {
  if (!Object.keys(headers).length) return "";
  return JSON.stringify(headers, null, 2);
}

export function parseExtraHeadersInput(input: string): Record<string, string> {
  const trimmed = input.trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new Error(translateUi("请求头必须是合法 JSON 对象，例如 {\"X-Foo\":\"bar\"}", "Headers must be a valid JSON object, for example {\"X-Foo\":\"bar\"}"));
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(translateUi("请求头必须是 JSON 对象（不是数组或字符串）", "Headers must be a JSON object, not an array or string"));
  }
  const headers: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(
    parsed as Record<string, unknown>,
  )) {
    const key = String(rawKey).trim();
    const value =
      typeof rawValue === "string"
        ? rawValue.trim()
        : String(rawValue ?? "").trim();
    if (!key || !value) continue;
    headers[key] = value;
  }
  return headers;
}

export type QuickProtocol = "openai" | "responses" | "anthropic" | "gemini" | "ollama" | "dashscope";

export function quickProtocol(type: string): QuickProtocol {
  if (type === "dashscope_native") return "dashscope";
  if (type === "openai_responses") return "responses";
  if (type === "ollama_cloud") return "ollama";
  if (type === "gemini_native") return "gemini";
  return type === "anthropic_messages" ? "anthropic" : "openai";
}

const geminiEndpoints = {
  gemini: "https://generativelanguage.googleapis.com/v1beta",
  openai: "https://generativelanguage.googleapis.com/v1beta/openai/",
};

const openAiBase = "https://api.openai.com/v1";
const qwenBase = "https://dashscope.aliyuncs.com/compatible-mode/v1";
const localOllamaBase = "http://127.0.0.1:11434/v1";
const cloudOllamaBase = "https://ollama.com/v1";

export function switchedGeminiEndpoint(url: string, from: string, to: string) {
  if (from === "gemini_native" && to === "openai_compatible_chat" && normalizedQuickEndpoint(url) === geminiEndpoints.gemini) return geminiEndpoints.openai;
  if (from === "openai_compatible_chat" && to === "gemini_native" && normalizedQuickEndpoint(url) === normalizedQuickEndpoint(geminiEndpoints.openai)) return geminiEndpoints.gemini;
  return null;
}

type QuickProvider = {
  id: string;
  name: string;
  description: string;
  baseUrl: string;
  brandId: string;
  iconUrl: string;
  protocol: QuickProtocol;
  keyUrl?: string;
  defaultModel?: string;
  endpoints?: Partial<Record<QuickProtocol, string>>;
  models?: Partial<Record<QuickProtocol, string>>;
};

const QUICK_PROVIDERS: QuickProvider[] = [
  { id: "openai", name: "OpenAI", get description() { return translateUi("官方 Responses API", "Official Responses API") }, baseUrl: openAiBase, brandId: "openai", iconUrl: openAiMark, protocol: "responses", endpoints: { responses: openAiBase, openai: openAiBase }, keyUrl: "https://platform.openai.com/api-keys" },
  { id: "deepseek", name: "DeepSeek", get description() { return translateUi("OpenAI 兼容接口", "OpenAI-compatible API") }, baseUrl: "https://api.deepseek.com", brandId: "deepseek", iconUrl: deepseekBrandMark, protocol: "openai", endpoints: { openai: "https://api.deepseek.com", anthropic: "https://api.deepseek.com/anthropic" }, keyUrl: "https://platform.deepseek.com/api_keys" },
  { id: "qwen", get name() { return translateUi("通义千问", "Qwen") }, get description() { return translateUi("阿里云 Model Studio", "Alibaba Cloud Model Studio") }, baseUrl: qwenBase, brandId: "qwen", iconUrl: qwenMark, protocol: "openai", endpoints: { openai: qwenBase, responses: qwenBase, dashscope: "https://dashscope.aliyuncs.com/api/v1", anthropic: "https://dashscope.aliyuncs.com/apps/anthropic" }, keyUrl: "https://bailian.console.aliyun.com/?tab=model#/api-key" },
  { id: "gemini", name: "Google Gemini", get description() { return translateUi("OpenAI 兼容接口", "OpenAI-compatible API") }, baseUrl: geminiEndpoints.openai, brandId: "gemini", iconUrl: googleGeminiMark, protocol: "openai", keyUrl: "https://aistudio.google.com/apikey" },
  { id: "mimo", name: "Xiaomi MiMo", get description() { return translateUi("OpenAI / Anthropic 兼容", "OpenAI / Anthropic compatible") }, baseUrl: "https://api.xiaomimimo.com/v1", brandId: "mimo", iconUrl: xiaomiMark, protocol: "openai", keyUrl: "https://platform.xiaomimimo.com/#/console/api-keys", defaultModel: "mimo-v2.5-pro", endpoints: { openai: "https://api.xiaomimimo.com/v1", anthropic: "https://api.xiaomimimo.com/anthropic" }, models: { openai: "mimo-v2.5-pro", anthropic: "mimo-v2.5-pro" } },
  { id: "anthropic", name: "Anthropic", description: "Claude Messages API", baseUrl: "https://api.anthropic.com", brandId: "anthropic", iconUrl: anthropicMark, protocol: "anthropic", keyUrl: "https://platform.claude.com/settings/keys" },
  { id: "qianfan", name: "Baidu Qianfan Coding Plan", get description() { return translateUi("Anthropic 兼容接口", "Anthropic-compatible API") }, baseUrl: "https://qianfan.baidubce.com/anthropic/coding", brandId: "qianfan", iconUrl: baiduMark, protocol: "anthropic", keyUrl: "https://console.bce.baidu.com/qianfan/ais/console/applicationConsole/application", defaultModel: "qianfan-code-latest", models: { anthropic: "qianfan-code-latest" } },
  { id: "volc_agentplan", get name() { return translateUi("火山 Agentplan", "Volcengine Agentplan") }, get description() { return translateUi("Anthropic 兼容接口", "Anthropic-compatible API") }, baseUrl: "https://ark.cn-beijing.volces.com/api/coding", brandId: "volc_agentplan", iconUrl: bytedanceMark, protocol: "anthropic", keyUrl: "https://www.volcengine.com/activity/codingplan", defaultModel: "ark-code-latest", models: { anthropic: "ark-code-latest" } },
  { id: "openrouter", name: "OpenRouter", get description() { return translateUi("Anthropic 兼容接口", "Anthropic-compatible API") }, baseUrl: "https://openrouter.ai/api", brandId: "openrouter", iconUrl: openrouterMark, protocol: "anthropic", keyUrl: "https://openrouter.ai/keys", defaultModel: "anthropic/claude-sonnet-5", models: { anthropic: "anthropic/claude-sonnet-5" } },
  { id: "longcat", name: "Longcat", get description() { return translateUi("Anthropic 兼容接口", "Anthropic-compatible API") }, baseUrl: "https://api.longcat.chat/anthropic", brandId: "longcat", iconUrl: longcatMark, protocol: "anthropic", keyUrl: "https://longcat.chat/platform/api_keys", defaultModel: "LongCat-2.0", models: { anthropic: "LongCat-2.0" } },
  { id: "kimi", name: "Kimi", get description() { return translateUi("Anthropic 兼容接口", "Anthropic-compatible API") }, baseUrl: "https://api.moonshot.cn/anthropic", brandId: "kimi", iconUrl: moonshotMark, protocol: "anthropic", keyUrl: "https://platform.kimi.com/console/api-keys", defaultModel: "kimi-k2.7-code", models: { anthropic: "kimi-k2.7-code" } },
  { id: "kimi_coding", name: "Kimi For Coding", get description() { return translateUi("Anthropic 兼容 Coding Plan", "Anthropic-compatible Coding Plan") }, baseUrl: "https://api.kimi.com/coding/", brandId: "kimi_coding", iconUrl: moonshotMark, protocol: "anthropic", keyUrl: "https://www.kimi.com/code/", defaultModel: "kimi-for-coding", models: { anthropic: "kimi-for-coding" } },
  { id: "modelscope", name: "ModelScope", get description() { return translateUi("Anthropic 兼容接口", "Anthropic-compatible API") }, baseUrl: "https://api-inference.modelscope.cn", brandId: "modelscope", iconUrl: modelscopeMark, protocol: "anthropic", keyUrl: "https://modelscope.cn/my/myaccesstoken", defaultModel: "ZhipuAI/GLM-5.1", models: { anthropic: "ZhipuAI/GLM-5.1" } },
  { id: "minimax", name: "MiniMax", get description() { return translateUi("OpenAI 兼容接口", "OpenAI-compatible API") }, baseUrl: "https://api.minimaxi.com/v1", brandId: "minimax", iconUrl: minimaxMark, protocol: "openai", keyUrl: "https://platform.minimaxi.com/user-center/basic-information/interface-key" },
  { id: "ollama", name: "Ollama", get description() { return translateUi("本地模型（无需 API Key）", "Local model (no API key)") }, baseUrl: localOllamaBase, brandId: "ollama", iconUrl: ollamaMark, protocol: "openai", endpoints: { openai: localOllamaBase, responses: localOllamaBase, anthropic: localOllamaBase } },
];

type RoleQuickProvider = {
  id: string;
  name: string;
  description: string;
  baseUrl: string;
  brandId?: string;
  iconUrl?: string;
  keyUrl?: string;
  providerType: string;
  protocol?: QuickProtocol;
  defaultModel?: string;
  endpoints?: QuickProvider["endpoints"];
  models?: QuickProvider["models"];
  isCustom?: boolean;
};

export function roleQuickProviders(
  role: ProviderRole,
  catalog: ProviderTypeCatalogItem[],
): RoleQuickProvider[] {
  const findType = (providerType: string) =>
    catalog.find(
      (item) => item.create_allowed && item.provider_type === providerType,
    );
  const compatibleChat = findType("openai_compatible_chat");
  const qwenChat = findType("qwen");
  const ollamaChat = findType("ollama");
  const openAi = findType("openai_responses");
  const openAiVision = findType("openai_responses_vision");
  const compatibleVision = findType("openai_compatible_vision");
  const openAiImages = findType("openai_images");
  const compatibleTranscription = findType("openai_compatible_transcription");
  const compatibleEmbedding = findType("openai_compatible_embedding");
  const ollamaEmbedding = findType("ollama_embedding");

  if (role === "model") {
    const providers = QUICK_PROVIDERS.flatMap<RoleQuickProvider>((preset) => {
      if (preset.id === "gemini" && findType("gemini_native")) {
        return [{ ...preset, providerType: "gemini_native", protocol: "gemini" as const,
          description: translateUi("Gemini 原生协议", "Native Gemini API"),
          baseUrl: geminiEndpoints.gemini, endpoints: geminiEndpoints }];
      }
      const providerType =
        preset.id === "openai"
          ? openAi?.provider_type
          : preset.id === "qwen"
            ? (qwenChat ?? compatibleChat)?.provider_type
            : preset.id === "ollama"
              ? ollamaChat?.provider_type
              : preset.protocol === "anthropic"
                ? findType("anthropic_messages")?.provider_type
                : compatibleChat?.provider_type;
      return providerType ? [{ ...preset, providerType }] : [];
    });
    const cloud = findType("ollama_cloud");
    if (cloud) {
      const baseUrl = cloud.default_base_url || cloudOllamaBase;
      providers.push({ id: "ollama_cloud", name: "Ollama Cloud", brandId: "ollama", iconUrl: ollamaMark,
        providerType: cloud.provider_type, description: translateUi("Ollama 原生协议", "Ollama native API"),
        protocol: "ollama", baseUrl, endpoints: { ollama: baseUrl, openai: baseUrl, responses: baseUrl, anthropic: baseUrl },
        keyUrl: cloud.key_management_url ?? undefined });
    }
    const logins = catalog.filter((item) => item.create_allowed && deviceLogin(item.provider_type)).map((item) => ({
      id: item.provider_type,
      providerType: item.provider_type,
      name: item.provider_type === "codex_chatgpt" ? "ChatGPT" : item.label,
      description: translateUi("账号登录", "Sign in"),
      iconUrl: item.provider_type === "codex_chatgpt" ? openAiMark : githubMark,
      baseUrl: item.default_base_url ?? "",
    }));
    providers.splice(1, 0, ...logins);
    return providers;
  }

  if (role === "vision") {
    return QUICK_PROVIDERS.flatMap((preset) => {
      if (
        preset.id === "deepseek" ||
        preset.protocol === "anthropic"
      )
        return [];
      const providerType =
        preset.id === "openai"
          ? openAiVision?.provider_type
          : compatibleVision?.provider_type;
      return providerType ? [{ ...preset, providerType }] : [];
    });
  }

  if (role === "image_generation" && openAiImages) {
    const imageBrands = new Set(["openai", "gemini", "qwen"]);
    return QUICK_PROVIDERS.filter((preset) => imageBrands.has(preset.id)).map(
      (preset) => ({ ...preset, providerType: openAiImages.provider_type }),
    );
  }

  // Embedding / transcription: expose 通义千问 as a first-class quick brand
  // alongside OpenAI, both on the OpenAI-compatible wire protocol.
  if (role === "transcription" && compatibleTranscription) {
    return [
      {
        id: "qwen",
        name: translateUi("通义千问", "Qwen"),
        description: "DashScope ASR（qwen3-asr-flash）",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        brandId: "qwen",
        iconUrl: qwenMark,
        keyUrl:
          "https://bailian.console.aliyun.com/?tab=model#/api-key",
        providerType: compatibleTranscription.provider_type,
      },
      {
        id: "openai",
        name: "OpenAI",
        description: translateUi("官方 Audio Transcriptions", "Official Audio Transcriptions"),
        baseUrl: "https://api.openai.com/v1",
        brandId: "openai",
        iconUrl: openAiMark,
        keyUrl: "https://platform.openai.com/api-keys",
        providerType: compatibleTranscription.provider_type,
      },
    ];
  }

  if (role === "embedding" && compatibleEmbedding) {
    return [
      {
        id: "qwen",
        name: translateUi("通义千问", "Qwen"),
        description: "text-embedding-v4（DashScope）",
        baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
        brandId: "qwen",
        iconUrl: qwenMark,
        keyUrl:
          "https://bailian.console.aliyun.com/?tab=model#/api-key",
        providerType: compatibleEmbedding.provider_type,
      },
      {
        id: "openai",
        name: "OpenAI",
        description: translateUi("官方 Embeddings", "Official Embeddings"),
        baseUrl: "https://api.openai.com/v1",
        brandId: "openai",
        iconUrl: openAiMark,
        keyUrl: "https://platform.openai.com/api-keys",
        providerType: compatibleEmbedding.provider_type,
      },
      ...(ollamaEmbedding
        ? [
            {
              id: "ollama",
              name: "Ollama",
              description: translateUi("本地 Embeddings（nomic-embed-text 等）", "Local embeddings (such as nomic-embed-text)"),
              baseUrl: "http://127.0.0.1:11434/v1",
              brandId: "ollama",
              iconUrl: ollamaMark,
              providerType: ollamaEmbedding.provider_type,
            },
          ]
        : []),
    ];
  }

  return catalog
    .filter((item) => item.create_allowed && item.role === role)
    .map((item) => ({
      id: item.provider_type,
      name: item.label,
      description: item.is_free ? `免费 · ${item.description}` : item.description,
      baseUrl: item.default_base_url ?? "",
      brandId: item.brand_id ?? undefined,
      iconUrl:
        item.brand_id === "openai" || item.brand_id === "openai_compatible"
          ? openAiMark
          : (brandIcon(item.brand_id) ?? item.brand_icon_url ?? undefined),
      keyUrl: item.key_management_url ?? undefined,
      providerType: item.provider_type,
    }));
}

export function normalizedQuickEndpoint(value: string) {
  return value.trim().replace(/\/+$/, "").toLowerCase();
}

/** Client-side interception of Base URLs the backend could never issue. */
export function isValidHttpUrl(value: string): boolean {
  try {
    const parsed = new URL(value.trim());
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      Boolean(parsed.hostname)
    );
  } catch {
    return false;
  }
}

export function isValidWsUrl(value: string): boolean {
  try {
    const parsed = new URL(value.trim());
    return (parsed.protocol === "ws:" || parsed.protocol === "wss:") && Boolean(parsed.hostname);
  } catch {
    return false;
  }
}

export function invalidBaseUrlMessage(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return translateUi("Base URL 不能为空", "Base URL is required");
  if (!/^[a-z][a-z0-9+.-]*:/i.test(trimmed) && !trimmed.startsWith("//")) {
    return `Base URL 缺少协议前缀，请填写以 http:// 或 https:// 开头的完整地址（如 https://${trimmed.split(/\s+/)[0]}）`;
  }
  return translateUi("Base URL 必须以 http:// 或 https:// 开头，且包含有效的主机名", "Base URL must start with http:// or https:// and contain a valid hostname");
}

/** 官方预设端点的主机名集合。这些端点不带 /v1 也是正确地址（如 DeepSeek 官方），不应误报缺路径。 */
const KNOWN_OFFICIAL_ORIGINS = new Set(
  QUICK_PROVIDERS.flatMap((preset) => [
    preset.baseUrl,
    ...Object.values(preset.endpoints ?? {}),
  ])
    .filter((endpoint): endpoint is string => Boolean(endpoint))
    .map((endpoint) => {
      try {
        return new URL(endpoint).host.toLowerCase();
      } catch {
        return "";
      }
    })
    .filter(Boolean),
);

/**
 * 识别"看起来缺少 API 路径前缀"的 Base URL 并给出提示。
 *
 * OpenAI 兼容网关的 API 根地址通常以 /v1 结尾（如 http://localhost:8080/v1）。
 * 若填成不带路径的网页地址（如 http://localhost:8080），请求会打到网站首页，
 * 后端解析不到 SSE 流而报 "Compatible Chat stream ended before completion"。
 * 已包含 /v1、/api、/anthropic 等 API 段的地址或官方厂商端点不提示。
 */
export function missingApiPathHint(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (KNOWN_OFFICIAL_ORIGINS.has(url.host.toLowerCase())) return null;
  const path = url.pathname.replace(/\/+$/, "");
  if (/(^|\/)(v\d+(?:beta|alpha)?|api|anthropic|openai|compatible-mode|responses)(\/|$)/i.test(path)) {
    return null;
  }
  return `该地址看起来是网站首页而不是 API 端点。多数 OpenAI 兼容网关要求以 /v1 结尾（如 ${url.origin}/v1）；漏填会导致聊天报 "Compatible Chat stream ended before completion"。`;
}

export function isKnownQuickEndpoint(preset: RoleQuickProvider, value: string) {
  const normalized = normalizedQuickEndpoint(value);
  return Boolean(normalized) && Object.values(
    preset.endpoints ?? { [preset.protocol ?? "openai"]: preset.baseUrl },
  ).some(
    (endpoint) =>
      Boolean(endpoint) && normalizedQuickEndpoint(endpoint ?? "") === normalized,
  );
}

export function providerQuickBrand(provider: Provider): QuickProvider | undefined {
  // The DeepSeek quick preset is the official-channel identity. Relay
  // stations whose base URL or display name merely mentions DeepSeek must
  // fall back to the generic icon instead of the DeepSeek brand mark.
  const preset = QUICK_PROVIDERS.find((item) => {
    const brandId = String(provider.capabilities.brand_id ?? "").toLowerCase();
    const baseUrl = normalizedQuickEndpoint(provider.base_url ?? "");
    const name = provider.display_name.toLowerCase();
    return (
      item.brandId === brandId ||
      Object.values(item.endpoints ?? { [item.protocol]: item.baseUrl }).some(
        (endpoint) => normalizedQuickEndpoint(endpoint ?? "") === baseUrl,
      ) ||
      name.includes(item.id) ||
      name.includes(item.name.toLowerCase())
    );
  });
  if (!preset) return undefined;
  if (preset.id === "deepseek" && !isOfficialDeepSeekProvider(provider)) {
    return undefined;
  }
  return preset;
}
