import { tx as translateUi, getLocale as uiLocale } from '@/lib/i18n'
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import * as providersApi from "@/api/providers";
import * as sessionsApi from "@/api/sessions";
import * as settingsApi from "@/api/settings";
import {
  dictationOrchestratorSupported,
  startDictationOrchestrator,
  type DictationOrchestratorHandle,
} from "@/lib/dictation-orchestrator";
import {
  isRealtimeTranscriptionModel,
  providerAsrModelId,
  providerCapabilityString,
} from "@/lib/model-choices";
import { toast } from "@/lib/notifications";
import { workspaceQueryKey } from "@/lib/query-keys";
import {
  isAsrVadAdaptive,
  readAsrHotwords,
  readAsrLanguage,
  readAsrVadMode,
} from "@/lib/workspace-settings";
import { isDashscopeProvider } from "@/types/providers";

type BrowserSpeechRecognitionEvent = {
  resultIndex: number;
  results: ArrayLike<
    ArrayLike<{ transcript: string }> & { isFinal?: boolean }
  >;
};

type BrowserSpeechRecognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  onresult: ((event: BrowserSpeechRecognitionEvent) => void) | null;
  onerror: ((event: { error?: string }) => void) | null;
  onend: (() => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
};

type BrowserSpeechRecognitionConstructor = new () => BrowserSpeechRecognition;

const DICTATION_FINAL_DEDUP_WINDOW_MS = 2_500;

export interface UseComposerDictationOptions {
  workspaceId: string;
  draft: string;
  onDraftChange: (value: string) => void;
  onSendRequest?: (finalText: string) => void;
  disabled?: boolean;
  scopeKey?: string;
}

export function useComposerDictation({
  workspaceId,
  draft,
  onDraftChange,
  onSendRequest,
  disabled = false,
  scopeKey,
}: UseComposerDictationOptions) {
  const navigate = useNavigate();
  const [isListening, setIsListening] = useState(false);
  const [finalizing, setFinalizing] = useState(false);
  const [level, setLevel] = useState(0);

  const draftRef = useRef(draft);
  draftRef.current = draft;
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const onSendRequestRef = useRef(onSendRequest);
  onSendRequestRef.current = onSendRequest;

  const orchestratorRef = useRef<DictationOrchestratorHandle | null>(null);
  const speechRef = useRef<BrowserSpeechRecognition | null>(null);
  const stopRequestedRef = useRef(false);
  const sendRequestedRef = useRef(false);
  const sessionTokenRef = useRef(0);
  const prefixRef = useRef("");
  const finalTextRef = useRef("");
  const interimTextRef = useRef("");
  const lastFinalRef = useRef<{ text: string; at: number }>({ text: "", at: 0 });

  const providers = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "providers"),
    queryFn: () =>
      typeof providersApi.listProviders === "function"
        ? providersApi.listProviders()
        : Promise.resolve([]),
    enabled: Boolean(workspaceId),
    staleTime: 30_000,
  });
  const settings = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "settings"),
    queryFn: () =>
      typeof settingsApi.listSettings === "function"
        ? settingsApi.listSettings()
        : Promise.resolve([]),
    enabled: Boolean(workspaceId),
    staleTime: 30_000,
  });

  const transcriptionProviders = useMemo(
    () =>
      (Array.isArray(providers.data) ? providers.data : []).filter((provider) => {
        if (!provider.enabled || !provider.remote_capability) return false;
        const role = providerCapabilityString(provider, "provider_role");
        if (
          role === "transcription" ||
          provider.provider_type === "openai_compatible_transcription"
        ) {
          return true;
        }
        return (
          (provider.provider_type === "qwen" ||
            provider.provider_type === "dashscope_native" ||
            provider.provider_type === "openai_responses" ||
            provider.provider_type === "qwen_image_search" ||
            provider.provider_type === "openai_compatible_chat") &&
          isDashscopeProvider(provider)
        );
      }),
    [providers.data],
  );

  const asrAvailable = transcriptionProviders.some((provider) => {
    const storedModel = providerAsrModelId(provider, "stored");
    const realtimeModel = providerAsrModelId(provider, "realtime");
    return Boolean(storedModel || realtimeModel);
  });

  const storedProvider = transcriptionProviders.find((provider) => {
    const modelId = providerAsrModelId(provider, "stored");
    return Boolean(modelId && !isRealtimeTranscriptionModel(modelId));
  });

  const realtimeProvider = transcriptionProviders.find((provider) => {
    const configuredRealtime = providerAsrModelId(provider, "realtime");
    if (isRealtimeTranscriptionModel(configuredRealtime)) return true;
    return isRealtimeTranscriptionModel(providerAsrModelId(provider, "stored"));
  });

  const realtimeModel = realtimeProvider
    ? providerAsrModelId(realtimeProvider, "realtime") ||
      providerAsrModelId(realtimeProvider, "stored")
    : "";
  const asrRealtimeConfigured = Boolean(realtimeProvider && realtimeModel);

  const settingsList = Array.isArray(settings.data) ? settings.data : undefined;
  const asrLanguage = readAsrLanguage(settingsList);
  const asrHotwords = readAsrHotwords(settingsList);
  const asrVadMode = readAsrVadMode(settingsList);
  const asrVadAdaptive = isAsrVadAdaptive(settingsList);

  const composeCombinedText = useCallback(() => {
    const spoken = (finalTextRef.current + interimTextRef.current).trim();
    return [prefixRef.current, spoken]
      .filter(Boolean)
      .join(prefixRef.current ? " " : "");
  }, []);

  const applyToDraft = useCallback(() => {
    onDraftChangeRef.current(composeCombinedText());
  }, [composeCombinedText]);

  const dedupeFinal = useCallback((text: string): string | null => {
    const clean = String(text ?? "").trim();
    if (!clean) return null;
    const now = Date.now();
    if (
      clean === lastFinalRef.current.text &&
      now - lastFinalRef.current.at < DICTATION_FINAL_DEDUP_WINDOW_MS
    ) {
      return null;
    }
    lastFinalRef.current = { text: clean, at: now };
    return clean;
  }, []);

  const appendFinal = useCallback(
    (text: string) => {
      const clean = dedupeFinal(text);
      if (!clean) return;
      const joiner =
        finalTextRef.current &&
        /[A-Za-z0-9]$/.test(finalTextRef.current) &&
        /^[A-Za-z0-9]/.test(clean)
          ? " "
          : "";
      finalTextRef.current += joiner + clean;
    },
    [dedupeFinal],
  );

  const abortCurrent = useCallback((restorePrefix: boolean) => {
    sessionTokenRef.current += 1;
    stopRequestedRef.current = true;
    sendRequestedRef.current = false;
    speechRef.current?.abort();
    speechRef.current = null;
    orchestratorRef.current?.abort();
    orchestratorRef.current = null;
    setIsListening(false);
    setFinalizing(false);
    setLevel(0);
    if (restorePrefix) {
      onDraftChangeRef.current(prefixRef.current);
    }
  }, []);

  useEffect(() => {
    return () => {
      sessionTokenRef.current += 1;
      stopRequestedRef.current = true;
      sendRequestedRef.current = false;
      speechRef.current?.abort();
      speechRef.current = null;
      orchestratorRef.current?.abort();
      orchestratorRef.current = null;
    };
  }, [scopeKey]);

  const finishSession = useCallback(
    (token: number) => {
      if (sessionTokenRef.current !== token) return;
      if (interimTextRef.current) {
        finalTextRef.current += interimTextRef.current;
        interimTextRef.current = "";
      }
      const nextText = composeCombinedText();
      onDraftChangeRef.current(nextText);
      setIsListening(false);
      setFinalizing(false);
      setLevel(0);
      const shouldSend = sendRequestedRef.current;
      sendRequestedRef.current = false;
      if (shouldSend && nextText.trim()) {
        onSendRequestRef.current?.(nextText);
      }
    },
    [composeCombinedText],
  );

  const stopDictation = useCallback(() => {
    if (!isListening) return;
    stopRequestedRef.current = true;
    const token = sessionTokenRef.current;
    const orchestrator = orchestratorRef.current;
    if (orchestrator) {
      setIsListening(false);
      setFinalizing(true);
      void orchestrator.stop().then(() => {
        if (orchestratorRef.current === orchestrator) {
          orchestratorRef.current = null;
        }
        finishSession(token);
      });
      return;
    }
    if (speechRef.current) {
      speechRef.current.stop();
      return;
    }
    setIsListening(false);
    setFinalizing(false);
  }, [finishSession, isListening]);

  const startDictation = useCallback(() => {
    if (disabled || isListening || finalizing) return;
    const token = (sessionTokenRef.current += 1);
    stopRequestedRef.current = false;
    sendRequestedRef.current = false;
    prefixRef.current = draftRef.current.trimEnd();
    finalTextRef.current = "";
    interimTextRef.current = "";
    lastFinalRef.current = { text: "", at: 0 };
    setLevel(0);

    if (asrAvailable && dictationOrchestratorSupported()) {
      if (!asrRealtimeConfigured && !storedProvider) {
        toast.error(translateUi("尚未配置文件/分段转写模型", "No file or segment transcription model configured"));
        return;
      }
      const asrLanguageValue =
        asrLanguage && asrLanguage !== "auto" ? asrLanguage : undefined;
      setIsListening(true);
      startDictationOrchestrator({
        realtime:
          asrRealtimeConfigured && asrVadMode !== "local_only"
            ? {
                providerId: realtimeProvider!.id,
                modelId: realtimeModel,
                language: asrLanguageValue,
                hotwords: asrHotwords.map((item) => item.text),
              }
            : undefined,
        adaptiveVad: asrVadAdaptive,
        onLevel: (nextLevel) => {
          if (sessionTokenRef.current === token) setLevel(nextLevel);
        },
        transcribeSegment: async (segment) => {
          if (!storedProvider) throw new Error(translateUi("尚未配置文件/分段转写模型", "No file or segment transcription model configured"));
          return (
            await sessionsApi.transcribeDictationSegment(segment, {
              provider_id: storedProvider.id,
              model_id: providerAsrModelId(storedProvider, "stored"),
              language: asrLanguageValue,
            })
          ).text;
        },
        onPartial: (text) => {
          if (sessionTokenRef.current !== token) return;
          interimTextRef.current = text;
          applyToDraft();
        },
        onFinal: (text) => {
          if (sessionTokenRef.current !== token) return;
          interimTextRef.current = "";
          appendFinal(text);
          applyToDraft();
        },
        onDegrade: (message) => {
          if (sessionTokenRef.current !== token) return;
          toast.message(message, {
            description: translateUi("已定稿文本会保留，可直接继续说话。", "Finalized text will be kept. You can continue speaking."),
          });
          interimTextRef.current = "";
          applyToDraft();
        },
        onFatal: (message) => {
          if (sessionTokenRef.current !== token) return;
          sendRequestedRef.current = false;
          toast.error(message);
          orchestratorRef.current = null;
          finishSession(token);
        },
      })
        .then((handle) => {
          if (sessionTokenRef.current !== token) {
            handle.abort();
            return;
          }
          orchestratorRef.current = handle;
          if (stopRequestedRef.current) {
            void handle.stop().then(() => {
              if (orchestratorRef.current === handle) {
                orchestratorRef.current = null;
              }
              finishSession(token);
            });
          }
        })
        .catch((error: unknown) => {
          if (sessionTokenRef.current !== token) return;
          setIsListening(false);
          setFinalizing(false);
          sendRequestedRef.current = false;
          toast.error(
            error instanceof Error && error.message
              ? error.message
              : translateUi("无法启动语音转写", "Unable to start transcription"),
          );
        });
      return;
    }

    const speechWindow = window as Window & {
      SpeechRecognition?: BrowserSpeechRecognitionConstructor;
      webkitSpeechRecognition?: BrowserSpeechRecognitionConstructor;
    };
    const SpeechRecognition =
      speechWindow.SpeechRecognition ?? speechWindow.webkitSpeechRecognition;
    if (!SpeechRecognition) {
      toast.message(translateUi("当前浏览器不支持语音转写", "This browser does not support transcription"), {
        description:
          translateUi("语音输入需要 Chrome 或 Edge。也可以在工作区设置中配置转写模型，改由云端 ASR 提供语音输入。", "Voice input requires Chrome or Edge. You can also configure a transcription model in workspace settings to use cloud ASR."),
        duration: 8000,
        action: workspaceId
          ? {
              label: translateUi("前往设置", "Open settings"),
              onClick: () => void navigate(`/w/${workspaceId}/settings/providers`),
            }
          : undefined,
      });
      return;
    }

    const recognition = new SpeechRecognition();
    recognition.lang = navigator.language.startsWith("zh")
      ? "zh-CN"
      : navigator.language || "zh-CN";
    recognition.continuous = true;
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      if (sessionTokenRef.current !== token) return;
      let finalChunk = "";
      let interimChunk = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const result = event.results[i];
        const transcript = result[0]?.transcript ?? "";
        if (result.isFinal) finalChunk += transcript;
        else interimChunk += transcript;
      }
      interimTextRef.current = interimChunk;
      if (finalChunk) finalTextRef.current += finalChunk;
      applyToDraft();
    };
    recognition.onerror = (event) => {
      if (
        event.error === "not-allowed" ||
        event.error === "service-not-allowed"
      ) {
        stopRequestedRef.current = true;
        toast.error(translateUi("未获得麦克风权限", "Microphone access denied"));
      } else if (event.error === "aborted") {
        stopRequestedRef.current = true;
      }
    };
    recognition.onend = () => {
      if (sessionTokenRef.current !== token) return;
      if (stopRequestedRef.current) {
        speechRef.current = null;
        finishSession(token);
        return;
      }
      try {
        recognition.start();
      } catch {
        speechRef.current = null;
        finishSession(token);
        toast.message(translateUi("语音转写已停止", "Transcription stopped"), { description: translateUi("请稍后再试。", "Please try again later.") });
      }
    };

    speechRef.current = recognition;
    try {
      recognition.start();
      setIsListening(true);
    } catch {
      speechRef.current = null;
      toast.error(translateUi("无法启动语音转写", "Unable to start transcription"));
    }
  }, [
    appendFinal,
    applyToDraft,
    asrAvailable,
    asrHotwords,
    asrLanguage,
    asrRealtimeConfigured,
    asrVadAdaptive,
    asrVadMode,
    disabled,
    finalizing,
    finishSession,
    isListening,
    navigate,
    realtimeModel,
    realtimeProvider,
    storedProvider,
    workspaceId, uiLocale()]);

  const toggleDictation = useCallback(() => {
    if (isListening) {
      stopDictation();
    } else {
      startDictation();
    }
  }, [isListening, startDictation, stopDictation]);

  const cancelDictation = useCallback(() => {
    abortCurrent(true);
  }, [abortCurrent]);

  const sendDictation = useCallback(() => {
    sendRequestedRef.current = true;
    stopDictation();
  }, [stopDictation]);

  return {
    isListening,
    finalizing,
    level,
    active: isListening || finalizing,
    toggleDictation,
    stopDictation,
    cancelDictation,
    sendDictation,
  };
}
