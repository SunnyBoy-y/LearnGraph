import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useEffect, useRef, useState, type FormEvent } from "react";
import { AlertTriangle, Check, ChevronRight, Plus } from "lucide-react";
import { toast } from '@/lib/notifications';
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import type {
  Provider,
  ProviderCreateRequest,
  ProviderRole,
  ProviderTypeCatalogItem,
  SpeechModelPreset,
} from "@/types/providers";
import {
  buildSpeechProviderPayload,
  speechDraftForModel,
  speechModelsForRole,
  type SpeechProviderDraft,
} from "./speech-provider-config";
import { Textarea } from "@/components/ui/textarea";
import { deviceLogin, providerRoleLabel } from "./provider-options";
import { modelProtocolError, modelProtocolNotice, modelProtocolOptions, modelProtocolUrl, ollamaProtocol, pastedModelEndpoint, suggestedModelType } from "./model-protocols";
import {
  isValidWsUrl,
  isValidHttpUrl,
  invalidBaseUrlMessage,
  missingApiPathHint,
  parseExtraHeadersInput,
  roleQuickProviders,
  type QuickProtocol,
  isKnownQuickEndpoint,
  quickProtocol,
} from "./provider-presets";
import { QuickBrandIcon, CodexDeviceLoginPanel, CopilotDeviceLoginPanel } from "./provider-device-login";

export function ProviderDialog({
  busy,
  catalog,
  catalogError,
  catalogPending,
  existingNames = [],
  initialRole,
  onCreate,
  secretStoreAvailable,
}: {
  busy: boolean;
  catalog: ProviderTypeCatalogItem[];
  catalogError?: string;
  catalogPending: boolean;
  existingNames?: string[];
  initialRole?: ProviderRole;
  onCreate: (payload: ProviderCreateRequest) => Promise<Provider>;
  secretStoreAvailable: boolean;
}) {
  useUiLocale();
  const [open, setOpen] = useState(false);
  const submitting = useRef(false);
  async function completeCreate(payload: ProviderCreateRequest) {
    if (busy || submitting.current) return;
    submitting.current = true;
    try {
      await onCreate(payload);
      setKey("");
      setOpen(false);
    } catch { /* keep input on failure; parent mutation displays the error */ }
    finally { submitting.current = false; }
  }
  const creatable = catalog.filter((item) => item.create_allowed);
  const ROLE_ORDER: ProviderRole[] = [
    "model",
    "vision",
    "image_generation",
    "search",
    "image_search",
    "fetch",
    "transcription",
    "tts",
    "embedding",
    "memory",
  ];
  const roles = (
    [...new Set(creatable.map((item) => item.role))] as ProviderRole[]
  ).sort(
    (a, b) =>
      (ROLE_ORDER.indexOf(a) === -1 ? 99 : ROLE_ORDER.indexOf(a)) -
      (ROLE_ORDER.indexOf(b) === -1 ? 99 : ROLE_ORDER.indexOf(b)),
  );
  const compatiblePreset = catalog.find(
    (item) =>
      item.create_allowed && item.provider_type === "openai_compatible_chat",
  );
  const openAiPreset = catalog.find(
    (item) => item.create_allowed && item.provider_type === "openai_responses",
  );
  const [name, setName] = useState("DeepSeek");
  const [role, setRole] = useState<ProviderRole>("model");
  const [type, setType] = useState("openai_compatible_chat");
  const [baseUrl, setBaseUrl] = useState("https://api.deepseek.com");
  const [key, setKey] = useState("");
  const [headersText, setHeadersText] = useState("");
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [speechDraft, setSpeechDraft] = useState<SpeechProviderDraft>(() =>
    speechDraftForModel(),
  );
  // DeepSeek is no longer a separate protocol — it is an OpenAI-compatible preset.
  const [deepSeekPresetActive, setDeepSeekPresetActive] = useState(true);
  const [quickPreset, setQuickPreset] = useState<string>("deepseek");
  const manualProtocol = useRef(false);

  function suggestedName(base: string) {
    const taken = new Set(existingNames);
    if (!taken.has(base)) return base;
    let index = 2;
    while (taken.has(`${base} ${index}`)) index++;
    return `${base} ${index}`;
  }

  const roleTypes = creatable.filter((item) => item.role === role);
  const quickProviders = roleQuickProviders(role, catalog);
  const activeQuickProvider = quickProviders.find((item) => item.id === quickPreset);
  const preferredType = activeQuickProvider?.providerType ?? (role === "model" ? suggestedModelType(baseUrl, catalog) : "");
  const protocolOptions = role === "model"
    ? modelProtocolOptions(catalog, type, preferredType, baseUrl)
    : roleTypes;
  const ollamaFormat = ollamaProtocol(catalog, preferredType, type);
  const selected = catalog.find((item) => item.provider_type === (ollamaFormat ? preferredType : type));
  const customPreset = role === "vision"
    ? roleTypes.find((item) => item.provider_type === "openai_compatible_vision")
    : role === "model" ? compatiblePreset : roleTypes[0];
  const customCard = { id: "compatible", name: translateUi("自定义连接", "Custom connection"), description: translateUi("手动配置", "Manual configuration"), iconUrl: undefined };
  const vendorCards = [...quickProviders.slice(0, 8), customCard, ...quickProviders.slice(8)];
  const isSpeechRole = role === "transcription" || role === "tts";
  const speechModels = speechModelsForRole(catalog, role);
  const selectedSpeechModel = speechModels.find(
    (model) => model.id === speechDraft.modelId,
  );

  function selectSpeechModel(model: SpeechModelPreset) {
    const current = speechDraft;
    const next = speechDraftForModel(model);
    setSpeechDraft({
      ...next,
      name: current.name.trim() && current.modelId === model.id ? current.name : next.name,
      apiKey: current.apiKey,
    });
    setType(model.provider_type);
    setBaseUrl(model.default_base_url);
    setName(next.name);
    setKey(current.apiKey);
  }

  useEffect(() => {
    if (!catalog.length) return;
    if (!catalog.some((item) => item.provider_type === type && item.create_allowed)) {
      const preferred =
        compatiblePreset ??
        openAiPreset ??
        catalog.find((item) => item.create_allowed);
      if (preferred) {
        setType(preferred.provider_type);
        setRole(preferred.role);
        if (preferred.provider_type === "openai_compatible_chat") {
          setBaseUrl("https://api.deepseek.com");
          setName("DeepSeek");
          setDeepSeekPresetActive(true);
        } else {
          setBaseUrl(preferred.default_base_url ?? "");
          setName(preferred.label);
          setDeepSeekPresetActive(false);
        }
      }
    }
  }, [catalog, type, compatiblePreset, openAiPreset]);

  function applyCatalogItem(next: ProviderTypeCatalogItem) {
    setType(next.provider_type);
    setRole(next.role);
    setDeepSeekPresetActive(false);
    // A stale quick preset would keep stamping its brand_id and key link onto
    // a protocol the user picked manually. Non-model roles list the same
    // provider types as quick cards, so keep those in sync instead.
    setQuickPreset(
      roleQuickProviders(next.role, catalog).some(
        (item) => item.id === next.provider_type,
      )
        ? next.provider_type
        : "",
    );
    setBaseUrl(next.default_base_url ?? "");
    const nextSpeechModel = (next.speech_models ?? [])[0];
    if (nextSpeechModel) {
      setSpeechDraft(speechDraftForModel(nextSpeechModel));
      setKey("");
    }
    if (next.provider_type === "openai_responses") {
      setName("OpenAI");
      return;
    }
    if (next.provider_type === "openai_images") {
      setName("OpenAI Images");
      return;
    }
    if (next.provider_type === "anthropic_messages") {
      setName("Anthropic");
      return;
    }
    if (next.provider_type === "openai_compatible_chat") {
      setName(suggestedName(translateUi("自定义兼容服务", "Custom compatible service")));
      return;
    }
    setName(next.label);
  }

  function selectRole(nextRole: ProviderRole) {
    manualProtocol.current = false;
    setKey("");
    setHeadersText("");
    setRole(nextRole);
    if (nextRole === "model" && compatiblePreset) {
      applyCatalogItem(compatiblePreset);
      setQuickPreset("compatible");
      return;
    }
    const nextSpeechModels = speechModelsForRole(catalog, nextRole);
    if (nextSpeechModels.length) {
      selectSpeechModel(nextSpeechModels[0]);
      return;
    }
    const first = creatable.find((item) => item.role === nextRole);
    if (first) {
      applyCatalogItem(first);
    }
  }

  function selectType(nextType: string) {
    const next = catalog.find((item) => item.provider_type === nextType);
    if (!next) return;
    const switchingContext = nextType !== type && (type === "context_dev" || nextType === "context_dev");
    if (deviceLogin(nextType) || deviceLogin(type) || switchingContext) {
      setKey("");
      setHeadersText("");
      applyCatalogItem(next);
      return;
    }
    if (role === "model" && next.role === "model") {
      manualProtocol.current = true;
      setBaseUrl(modelProtocolUrl(baseUrl, nextType, catalog));
      setType(next.provider_type);
      return;
    }
    applyCatalogItem(next);
  }

  function selectQuickProvider(kind: string) {
    manualProtocol.current = false;
    if (kind !== quickPreset) {
      setKey("");
      setHeadersText("");
    }
    if (kind === "compatible") {
      if (!customPreset) return;
      applyCatalogItem(customPreset);
      setQuickPreset(kind);
      return;
    }
    const preset = quickProviders.find((item) => item.id === kind);
    if (!preset) return;
    const next = catalog.find(
      (item) =>
        item.create_allowed && item.provider_type === preset.providerType,
    );
    if (!next) return;
    if (role === "model" && preset.id === "deepseek") {
      setQuickPreset(preset.id);
      setType(next.provider_type);
      setRole(next.role);
      setBaseUrl(preset.baseUrl);
      setName(suggestedName(preset.name));
      setDeepSeekPresetActive(true);
      return;
    }
    setType(next.provider_type);
    setRole(next.role);
    setDeepSeekPresetActive(false);
    setBaseUrl(preset.baseUrl);
    setName(role === "model" ? suggestedName(preset.name) : preset.name);
    setQuickPreset(preset.id);
  }

  // For vendor-neutral "compatible" types the key console only matches while
  // the Base URL still points at the prefilled official endpoint.
  const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, "");
  const activeProtocol: QuickProtocol = quickProtocol(type);
  const endpointPreset = activeQuickProvider && isKnownQuickEndpoint(activeQuickProvider, baseUrl)
    && (role !== "model" || activeQuickProvider.protocol === activeProtocol || activeQuickProvider.endpoints?.[activeProtocol])
    ? activeQuickProvider : undefined;
  const quickKeyUrl = endpointPreset?.keyUrl;
  const specKeyUrl =
    selected?.key_management_url &&
    (normalizedBaseUrl ===
        (selected.default_base_url ?? "").replace(/\/+$/, ""))
      ? selected.key_management_url
      : undefined;
  const apiKeyUrl = quickKeyUrl ?? specKeyUrl;
  const isCodex = type === "codex_chatgpt";
  const isCopilot = type === "github_copilot";

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!selected) return;
    if (isSpeechRole) {
      try {
        void completeCreate(buildSpeechProviderPayload(speechDraft, selectedSpeechModel));
      } catch (error) {
        toast.error(error instanceof Error ? error : translateUi("语音 Provider 配置不完整", "Speech provider configuration is incomplete"));
      }
      return;
    }
    // Intercept unusable endpoints before the request reaches the backend
    // probe: a URL without an http(s) protocol can never be issued.
    if (selected.requires_base_url && !trimmedBaseUrl) {
      toast.error(translateUi("该 Provider 需要填写 Base URL 才能创建", "This provider requires a base URL"));
      return;
    }
    if (trimmedBaseUrl && !baseUrlValid) {
      toast.error(protocolError ?? invalidBaseUrlMessage(trimmedBaseUrl));
      return;
    }
    let extraHeaders: Record<string, string> = {};
    try {
      extraHeaders = parseExtraHeadersInput(headersText);
    } catch (error) {
      setShowAdvanced(true);
      toast.error(error instanceof Error ? error : translateUi("请求头格式不正确", "Invalid header format"));
      return;
    }
    const capabilities: Record<string, unknown> = {};
    if (ollamaFormat && type !== selected.provider_type) capabilities.model_protocol = ollamaFormat;
    if (Object.keys(extraHeaders).length) {
      capabilities.extra_headers = extraHeaders;
    }
    if (isDeepSeekQuick) {
      capabilities.model_family = "deepseek";
    }
    if (endpointPreset?.brandId) {
      capabilities.brand_id = endpointPreset.brandId;
    }
    if (role === "model" && endpointPreset?.defaultModel && !selected.supports_model_discovery) {
      capabilities.default_model = endpointPreset.models?.[activeProtocol] ?? endpointPreset.defaultModel;
    }
    if (role === "embedding" && endpointPreset?.brandId === "qwen") {
      capabilities.default_model = "text-embedding-v4";
      capabilities.default_embedding_model_id = "text-embedding-v4";
    }
    if (role === "embedding" && endpointPreset?.brandId === "openai") {
      capabilities.default_model = "text-embedding-3-small";
      capabilities.default_embedding_model_id = "text-embedding-3-small";
    }
    if (role === "embedding" && endpointPreset?.brandId === "ollama") {
      capabilities.default_model = "nomic-embed-text";
      capabilities.default_embedding_model_id = "nomic-embed-text";
    }
    void completeCreate({
      display_name: name.trim(),
      provider_type: selected.provider_type,
      base_url: trimmedBaseUrl || undefined,
      api_key: key.trim() || undefined,
      capabilities: Object.keys(capabilities).length ? capabilities : undefined,
    });
  }

  const isDeepSeekQuick = deepSeekPresetActive && endpointPreset?.id === "deepseek" && activeProtocol === "openai";
  const trimmedBaseUrl = baseUrl.trim();
  const protocolError = role === "model" && isValidHttpUrl(trimmedBaseUrl)
    ? modelProtocolError(trimmedBaseUrl, type, catalog) : null;
  // The backend probe can never issue an endpoint without an http(s) protocol;
  // intercept such URLs before submission instead of surfacing a 500.
  const baseUrlValid =
    !trimmedBaseUrl || (!protocolError && (role === "tts" ? isValidWsUrl(trimmedBaseUrl) : isValidHttpUrl(trimmedBaseUrl)));
  const baseUrlPathHint = type === "gemini_native" ? null : (role === "model" ? modelProtocolNotice(trimmedBaseUrl, type) : null) ?? missingApiPathHint(trimmedBaseUrl);

  return (
    <Dialog
      open={open}
      onOpenChange={(open) => {
        if (busy || submitting.current) return;
        setOpen(open);
        if (
          open &&
          creatable.some((item) => item.role === (initialRole ?? "model"))
        ) {
          selectRole(initialRole ?? "model");
        }
      }}
    >
      <DialogTrigger asChild>
        <Button disabled={catalogPending || Boolean(catalogError)} size="sm">
          <Plus className="size-4" />
          {translateUi("添加连接", "Add connection")}
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-hidden rounded-[16px] border-[color-mix(in_srgb,var(--foreground)_15%,transparent)] p-0 sm:max-w-2xl">
        <form
          className="flex min-h-0 max-h-[calc(100dvh-2rem)] flex-col"
          onSubmit={submit}
        >
          <DialogHeader className="shrink-0 px-4 pt-4 pr-12 sm:px-5">
            <DialogTitle>{translateUi("添加连接", "Add connection")}</DialogTitle>
            <DialogDescription className="sr-only">{translateUi("选择服务能力并配置连接。", "Choose a service capability and configure its connection.")}</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3 sm:px-5">
            {catalogError ? (
              <p className="text-sm text-destructive" role="alert">
                {catalogError}
              </p>
            ) : null}
            <div className="space-y-2">
              <Label>{translateUi("服务能力", "Service capability")}</Label>
              <div
                className="flex flex-wrap gap-1"
                role="tablist"
                aria-label={translateUi("Provider 服务能力", "Provider capability")}
              >
                {roles.map((item) => (
                  <button
                    aria-selected={role === item}
                    className={`rounded-full border px-2.5 py-0.5 text-xs leading-5 font-medium transition-colors ${
                      role === item
                        ? "border-primary bg-primary text-primary-foreground"
                        : "border-border bg-background text-muted-foreground hover:border-primary/40 hover:text-foreground"
                    }`}
                    key={item}
                    onClick={() => selectRole(item)}
                    role="tab"
                    type="button"
                  >
                    {providerRoleLabel(item)}
                  </button>
                ))}
              </div>
            </div>
            {isSpeechRole ? (
              <div className="space-y-4 rounded-2xl border border-primary/20 bg-primary/[0.035] p-4">
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <p className="text-sm font-semibold">{translateUi("选择已适配模型", "Select a supported model")}</p>
                    <p className="mt-1 text-xs leading-5 text-muted-foreground">
                      {translateUi("语音配置按模型能力生成，避免先选厂商再猜协议和参数。", "Speech settings follow model capabilities, including the required protocol and parameters.")}
                    </p>
                  </div>
                  <span className="rounded-full bg-primary/10 px-2 py-1 text-[10px] font-medium text-primary">
                    {role === "tts" ? "TTS" : "ASR"}
                  </span>
                </div>
                <div className="grid gap-2 sm:grid-cols-2">
                  {speechModels.map((model) => (
                    <button
                      aria-pressed={selectedSpeechModel?.id === model.id}
                      className={`rounded-xl border p-3 text-left transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring ${selectedSpeechModel?.id === model.id ? "border-primary bg-primary/10" : "border-border bg-background hover:border-primary/45"}`}
                      key={model.id}
                      onClick={() => selectSpeechModel(model)}
                      type="button"
                    >
                      <span className="block text-sm font-medium">{model.label}</span>
                      <span className="mt-1 block font-mono text-[11px] text-muted-foreground">{model.id}</span>
                      <span className="mt-1 line-clamp-2 block text-xs leading-5 text-muted-foreground">{model.description}</span>
                    </button>
                  ))}
                </div>
                {!speechModels.length ? (
                  <p className="rounded-lg border border-dashed p-3 text-xs text-muted-foreground">{translateUi("当前服务端尚未返回已适配的语音模型。", "The server has not returned any supported speech models.")}</p>
                ) : null}
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="space-y-2 sm:col-span-2">
                    <Label htmlFor="speech-name">{translateUi("显示名称", "Display name")}</Label>
                    <Input id="speech-name" value={speechDraft.name} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, name: event.target.value }))} />
                  </div>
                  <div className="space-y-2 sm:col-span-2">
                    <Label htmlFor="speech-base-url">{translateUi("服务地址", "Service URL")}</Label>
                    <Input id="speech-base-url" value={speechDraft.baseUrl} onChange={(event) => { const value = event.target.value; setSpeechDraft((draft) => ({ ...draft, baseUrl: value })); setBaseUrl(value); }} placeholder={selectedSpeechModel?.default_base_url ?? "https://provider.example/v1"} />
                  </div>
                  {selectedSpeechModel?.purpose === "realtime" ? (
                    <div className="space-y-2 sm:col-span-2">
                      <Label htmlFor="speech-ws-url">{translateUi("实时 WebSocket 地址", "Realtime WebSocket URL")}</Label>
                      <Input id="speech-ws-url" value={speechDraft.websocketUrl} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, websocketUrl: event.target.value }))} placeholder="wss://..." />
                    </div>
                  ) : null}
                  <div className="space-y-2 sm:col-span-2">
                    <Label htmlFor="speech-key">API Key{selected?.requires_secret ? translateUi("（必填）", "(Required)") : translateUi("（可选）", "(Optional)")}</Label>
                    <Input autoComplete="off" id="speech-key" type="password" value={speechDraft.apiKey} onChange={(event) => { const value = event.target.value; setSpeechDraft((draft) => ({ ...draft, apiKey: value })); setKey(value); }} placeholder={translateUi("仅提交一次", "Sent once only")} />
                  </div>
                  {selectedSpeechModel?.purpose === "tts" ? (
                    <>
                      <div className="space-y-2"><Label htmlFor="speech-voice">{translateUi("音色 ID", "Voice ID")}</Label><Input id="speech-voice" value={speechDraft.voice} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, voice: event.target.value }))} /></div>
                      <div className="space-y-2"><Label htmlFor="speech-resource">{translateUi("资源 ID", "Resource ID")}</Label><Input id="speech-resource" value={speechDraft.resourceId} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, resourceId: event.target.value }))} /></div>
                      <div className="space-y-2"><Label htmlFor="speech-rate">{translateUi("采样率", "Sample rate")}</Label><Input id="speech-rate" inputMode="numeric" value={speechDraft.sampleRate} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, sampleRate: event.target.value }))} /></div>
                      <div className="space-y-2"><Label htmlFor="speech-speed">{translateUi("语速（-50 至 100）", "Speech rate (-50 to 100)")}</Label><Input id="speech-speed" inputMode="numeric" value={speechDraft.speechRate} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, speechRate: event.target.value }))} /></div>
                    </>
                  ) : null}
                  {selectedSpeechModel?.purpose === "realtime" ? (
                    <>
                      <div className="space-y-2"><Label htmlFor="speech-sample-rate">{translateUi("采样率", "Sample rate")}</Label><Input id="speech-sample-rate" inputMode="numeric" value={speechDraft.sampleRate} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, sampleRate: event.target.value }))} /></div>
                      <div className="space-y-2"><Label htmlFor="speech-silence">{translateUi("断句等待（毫秒）", "Endpoint delay (ms)")}</Label><Input id="speech-silence" inputMode="numeric" value={speechDraft.silenceMs} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, silenceMs: event.target.value }))} /></div>
                      <div className="space-y-2"><Label htmlFor="speech-language">{translateUi("语言", "Language")}</Label><Input id="speech-language" value={speechDraft.language} onChange={(event) => setSpeechDraft((draft) => ({ ...draft, language: event.target.value }))} /></div>
                    </>
                  ) : null}
                </div>
              </div>
            ) : null}
            {!isSpeechRole ? <>
            <div className="space-y-2">
              <Label id="provider-create-vendors-label">{translateUi("快捷接入", "Quick setup")}</Label>
              {/* Three rows of h-14 cards plus two gap-1.5 spaces. */}
              <div
                key={role}
                role="group"
                aria-labelledby="provider-create-vendors-label"
                className="grid max-h-45 grid-cols-2 gap-1.5 overflow-y-auto overscroll-y-contain pr-1 [scrollbar-width:thin] sm:grid-cols-3"
              >
                {vendorCards.map((preset) => {
                  const custom = preset.id === "compatible";
                  const active = quickPreset === preset.id;
                  return (
                    <button
                      aria-pressed={active}
                      className={`flex h-14 min-w-0 items-center gap-1.5 rounded-lg border px-2 text-left transition-colors focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring ${active ? "border-primary bg-primary/10" : "border-border bg-background hover:border-primary/45 hover:bg-muted/35"}`}
                      disabled={catalogPending || (custom && !customPreset)}
                      key={preset.id}
                      onClick={() => selectQuickProvider(preset.id)}
                      title={`${preset.name} · ${preset.description}`}
                      type="button"
                    >
                      <span aria-hidden="true" className={`grid size-7 shrink-0 place-items-center rounded-md p-1 ${custom ? "bg-muted" : "bg-white ring-1 ring-black/5"}`}>
                        {custom ? <Plus className="size-4" /> : <QuickBrandIcon iconUrl={preset.iconUrl} name={preset.name} />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs font-medium">{preset.name}</span>
                        <span className="block truncate text-[10px] text-muted-foreground">{preset.description}</span>
                      </span>
                      {active ? <Check aria-hidden="true" className="size-3 shrink-0 text-primary" /> : null}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="flex items-center justify-between gap-2 border-t pt-3">
              <h3 className="text-sm font-semibold">{translateUi("连接配置", "Connection settings")}</h3>
              {endpointPreset ? (
                <span className="min-w-0 truncate text-xs text-muted-foreground">{endpointPreset.name} {translateUi("预设", "Preset")}</span>
              ) : null}
            </div>
            <div className="grid gap-3 sm:grid-cols-2">
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor="provider-name">{translateUi("显示名称", "Display name")}</Label>
                <Input id="provider-name" onChange={(event) => setName(event.target.value)} value={name} />
              </div>
              <div className="min-w-0 space-y-1.5">
                <Label htmlFor="provider-create-protocol">{deviceLogin(type) ? translateUi("接入方式", "Connection method") : translateUi("协议类型", "Protocol")}</Label>
                <Select disabled={!protocolOptions.length || deviceLogin(type)} onValueChange={selectType} value={protocolOptions.some((item) => item.provider_type === type) ? type : ""}>
                  <SelectTrigger id="provider-create-protocol" className="w-full">
                    <SelectValue placeholder={translateUi("当前能力下无可用协议", "No protocols available for this capability")}>
                      <span className="min-w-0 truncate">{protocolOptions.find((item) => item.provider_type === type)?.label}</span>
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent position="popper" align="start" className="max-w-[calc(100vw-3rem)] sm:max-w-sm">
                    {protocolOptions.map((item) => (
                      <SelectItem key={item.provider_type} value={item.provider_type} textValue={item.label} className="py-1.5 whitespace-normal">
                        <span className="block min-w-0">
                          <span className="block font-medium">{item.label}</span>
                          {item.description ? <span className="block text-xs leading-snug opacity-75">{item.description}</span> : null}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            </div>
            <div className="space-y-2">
              <Label htmlFor="provider-url">
                Base URL{selected?.requires_base_url ? translateUi("（启用必填）", "(Required to enable)") : translateUi("（可选）", "(Optional)")}
              </Label>
              <Input
                id="provider-url"
                disabled={deviceLogin(type) || type === "context_dev"}
                onChange={(event) => {
                  const value = event.target.value;
                  setBaseUrl(value);
                  if (role === "model" && quickPreset === "compatible" && !manualProtocol.current) {
                    setType(suggestedModelType(value, catalog));
                  }
                }}
                onPaste={(event) => {
                  const input = event.currentTarget;
                  if (role !== "model" || input.selectionStart !== 0 || input.selectionEnd !== input.value.length) return;
                  const endpoint = pastedModelEndpoint(event.clipboardData.getData("text"), protocolOptions, catalog);
                  if (!endpoint) return;
                  event.preventDefault();
                  manualProtocol.current = true;
                  setBaseUrl(endpoint.baseUrl);
                  setType(endpoint.type);
                }}
                placeholder={
                  isDeepSeekQuick
                    ? "https://api.deepseek.com"
                    : (selected?.default_base_url ?? "https://provider.example/v1")
                }
                value={baseUrl}
              />
              {trimmedBaseUrl && !baseUrlValid ? (
                <p className="text-xs text-destructive" role="alert">
                  {protocolError ?? invalidBaseUrlMessage(trimmedBaseUrl)}
                </p>
              ) : null}
              {trimmedBaseUrl && baseUrlValid && baseUrlPathHint ? (
                <p className="text-xs text-amber-600 dark:text-amber-400" role="note">
                  {baseUrlPathHint}
                </p>
              ) : null}
            </div>
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <Label htmlFor="provider-key">
                  {isCodex
                    ? translateUi("Codex 凭据", "Codex credentials")
                    : isCopilot
                      ? translateUi("GitHub OAuth 凭据", "GitHub OAuth credentials")
                      : "API Key"}
                  {selected?.requires_secret ? translateUi("（启用必填）", "(Required to enable)") : translateUi("（可选）", "(Optional)")}
                </Label>
                {apiKeyUrl && !isCodex && !isCopilot ? (
                  <a
                    className="text-xs text-primary underline-offset-4 hover:underline"
                    href={apiKeyUrl}
                    rel="noreferrer"
                    target="_blank"
                  >
                    {translateUi("获取 API Key ↗", "Get API key ↗")}
                  </a>
                ) : null}
              </div>
              {isCodex ? (
                <CodexDeviceLoginPanel
                  hasCredential={Boolean(key)}
                  onAuthorized={(secret, planType) => {
                    setKey(secret);
                    setName(
                      planType ? `Codex（${planType}）` : translateUi("Codex 官方直登", "Official Codex sign-in"),
                    );
                  }}
                />
              ) : null}
              {isCopilot ? (
                <CopilotDeviceLoginPanel
                  hasCredential={Boolean(key)}
                  onAuthorized={(secret) => {
                    setKey(secret);
                    setName("GitHub Copilot");
                  }}
                />
              ) : null}
              <Input
                autoComplete="off"
                id="provider-key"
                onChange={(event) => setKey(event.target.value)}
                placeholder={
                  isCodex
                    ? translateUi("直登后自动填入，也可粘贴 ~/.codex/auth.json 内容", "Filled automatically after sign-in, or paste ~/.codex/auth.json")
                    : isCopilot
                      ? translateUi("授权后自动填入 GitHub OAuth token", "GitHub OAuth token is filled in after authorization")
                      : translateUi("仅提交一次", "Sent once only")
                }
                type="password"
                value={key}
              />
              {isCodex ? (
                <p className="text-xs leading-5 text-muted-foreground">
                  {translateUi("凭据为 ChatGPT OAuth 令牌，按订阅计划计费而非 API 额度。令牌会自动续期， 续期后的新令牌将加密保存。", "Uses ChatGPT OAuth tokens and your subscription, not API credits. Tokens refresh automatically and are stored encrypted.")}
                </p>
              ) : null}
              {isCopilot ? (
                <p className="text-xs leading-5 text-muted-foreground">
                  {translateUi("长期 GitHub OAuth token 会进入 Secret Store；调用时后端仅在内存中换取短期 Copilot token。", "The long-lived GitHub OAuth token is stored in the secret store. Short-lived Copilot tokens are exchanged in server memory only.")}
                </p>
              ) : null}
            </div>
            <Collapsible open={showAdvanced} onOpenChange={setShowAdvanced}>
              <CollapsibleTrigger asChild>
                <Button className="group -ml-2 gap-1 text-muted-foreground" size="sm" type="button" variant="ghost">
                  <ChevronRight aria-hidden="true" className="size-4 transition-transform group-data-[state=open]:rotate-90" />
                  {translateUi("高级配置", "Advanced configuration")}
                </Button>
              </CollapsibleTrigger>
              <CollapsibleContent className="space-y-2 pt-2">
                <Label htmlFor="provider-create-headers">{translateUi("自定义请求头（可选，中转站用）", "Custom headers (optional, for gateways)")}</Label>
                <Textarea
                  className="min-h-24 font-mono text-xs"
                  id="provider-create-headers"
                  onChange={(event) => setHeadersText(event.target.value)}
                  placeholder='{"X-Station-Token":"…"}'
                  value={headersText}
                />
                <p className="text-xs text-muted-foreground">
                  {translateUi("请输入 JSON 对象。Authorization / API Key 请使用上方凭据字段。", "Enter a JSON object. Use the credentials field above for Authorization or API keys.")}
                </p>
                {selected?.probe_notice ? (
                  <p className="text-xs text-muted-foreground">{translateUi("探测说明：", "Probe notes: ")}{selected.probe_notice}</p>
                ) : null}
                {selected?.documentation_url || isDeepSeekQuick ? (
                  <div className="flex flex-wrap gap-3 text-xs">
                    {selected?.documentation_url ? (
                      <a className="text-primary underline-offset-4 hover:underline" href={selected.documentation_url} rel="noreferrer" target="_blank">
                        {translateUi("官方文档 ↗", "Official documentation ↗")}
                      </a>
                    ) : null}
                    {isDeepSeekQuick ? (
                      <a className="text-primary underline-offset-4 hover:underline" href="https://api-docs.deepseek.com/" rel="noreferrer" target="_blank">
                        {translateUi("DeepSeek 文档 ↗", "DeepSeek documentation ↗")}
                      </a>
                    ) : null}
                  </div>
                ) : null}
              </CollapsibleContent>
            </Collapsible>
            {!secretStoreAvailable ? (
              <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/25 dark:text-amber-200">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" />
                {translateUi("当前系统安全凭据库不可用。可先不填 API Key 保存配置，恢复安全凭据库后再录入。", "The system credential store is unavailable. Save without an API key and add it when the store is restored.")}
              </div>
            ) : null}
            </> : null}
          </div>
          <DialogFooter className="mx-0 mb-0 shrink-0 flex-row justify-end rounded-none px-4 py-3 sm:px-5">
            <Button disabled={busy} onClick={() => { if (!submitting.current) setOpen(false); }} type="button" variant="outline">
              {translateUi("取消", "Cancel")}
            </Button>
            <Button
              disabled={
                busy || catalogPending || Boolean(catalogError) || !selected || !baseUrlValid ||
                (isSpeechRole ? !speechDraft.name.trim() || !selectedSpeechModel : !name.trim())
              }
              type="submit"
            >
              {busy ? translateUi("创建中…", "Creating…") : selected?.requires_secret && !(isSpeechRole ? speechDraft.apiKey : key).trim()
                ? translateUi("仅保存配置", "Save without connecting")
                : translateUi("保存并连接", "Save and connect")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
