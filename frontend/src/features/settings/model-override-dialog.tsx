import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n';
import { useActionConfirmation } from "@/components/shared/use-action-confirmation";
import { useSettingsDirty } from "@/lib/settings-dirty";
import { currentWorkspaceQueryKey, workspaceQueryKey } from "@/lib/query-keys";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { toast } from '@/lib/notifications';
import {
  getProviderModelCapabilities,
  getProviderModelDefaults,
  updateProviderModelCapabilities,
} from "@/api";
import { ApiError } from "@/api";
import { ErrorState, LoadingState } from "@/components/shared/page-elements";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import type { Provider, ProviderModelCapabilities, ProviderModelCapabilityView } from "@/types/providers";
import {
  emptyModelCapabilities,
  normalizeLoadedCapabilities,
  capabilitiesForSave,
  capabilityContextError,
} from "./model-capabilities";
import { CapabilityFormFields } from "./model-capability-fields";

export function ModelOverrideDialog({
  globalOverrideOn,
  modelId,
  onClose,
  onSaved,
  provider,
}: {
  globalOverrideOn: boolean;
  modelId: string;
  onClose: () => void;
  onSaved: (snapshot: ProviderModelCapabilityView) => void;
  provider: Provider;
}) {
  useUiLocale();
  const { confirm, dialog } = useActionConfirmation();
  const [edited, setEdited] = useState(false);
  const [validationMessage, setValidationMessage] = useState("");
  useSettingsDirty(`model-parameters-${provider.id}-${modelId}`, edited);
  const queryClient = useQueryClient();
  const providerWorkspaceId = String(currentWorkspaceQueryKey()[1]);
  const capabilitiesQuery = useQuery({
    queryKey: workspaceQueryKey(providerWorkspaceId, "provider-model-capabilities", provider.id, modelId),
    queryFn: () => getProviderModelCapabilities(provider.id, modelId),
    retry: false,
  });
  const snapshotMissing =
    capabilitiesQuery.error instanceof ApiError &&
    capabilitiesQuery.error.code === "model_capabilities_not_found";
  const [capabilities, setCapabilities] =
    useState<ProviderModelCapabilities>(emptyModelCapabilities);
  const baseline = useRef<ProviderModelCapabilities>(emptyModelCapabilities());

  useEffect(() => {
    if (edited) return;
    if (capabilitiesQuery.data) {
      const next = capabilitiesQuery.data.capabilities;
      baseline.current = normalizeLoadedCapabilities({
        ...emptyModelCapabilities(),
        ...next,
        image_input_mode: next.image_input_mode ?? "auto",
        override_fields: next.override_fields ?? (next.capability_source === "user_declared" ? undefined : []),
      });
      setCapabilities(baseline.current);
    } else if (snapshotMissing) {
      baseline.current = { ...emptyModelCapabilities(), override_fields: [] };
      setCapabilities(baseline.current);
    }
  }, [capabilitiesQuery.data, snapshotMissing, edited]);

  const loadCatalogDefaults = useMutation({
    mutationFn: () => getProviderModelDefaults(modelId, provider.provider_type),
    onSuccess: (view) => {
      setEdited(true);
      const merged = {
        ...emptyModelCapabilities(),
        ...view.capabilities,
      } as ProviderModelCapabilities;
      baseline.current = normalizeLoadedCapabilities({
        ...merged,
        capability_source: "official_catalog",
        override_fields: [],
      });
      setCapabilities(baseline.current);
      toast.success(translateUi("保存后将恢复自动跟随模型目录", "Save to resume automatic catalog updates"));
    },
    onError: (error) => toast.error(error),
  });
  const save = useMutation({
    mutationFn: () =>
      updateProviderModelCapabilities(
        provider.id,
        modelId,
        capabilitiesForSave(capabilities, baseline.current),
      ),
    onSuccess: (snapshot) => {
      setEdited(false);
      void queryClient.invalidateQueries({ queryKey: workspaceQueryKey(providerWorkspaceId, "provider-models", provider.id) });
      queryClient.setQueryData(
        workspaceQueryKey(providerWorkspaceId, "provider-model-capabilities", provider.id, modelId),
        snapshot,
      );
      void queryClient.invalidateQueries({ predicate: query => query.queryKey[0] === "providers" || (query.queryKey[0] === "workspace" && query.queryKey[1] === providerWorkspaceId && query.queryKey[2] === "providers") });
      onSaved(snapshot);
      toast.success(translateUi("模型配置已保存", "Model settings saved"), { scope: `${providerWorkspaceId}:${provider.id}:${modelId}`, context: modelId });
      onClose();
    },
    // The dialog keeps the failed configuration and its retry button visible.
  });

  const terminalError = capabilitiesQuery.isError && !snapshotMissing;

  function submit(event: FormEvent) {
    event.preventDefault();
    if (save.isPending || loadCatalogDefaults.isPending) return;
    setValidationMessage("");
    if (capabilities.thinking_required && capabilities.default_thinking_mode === "off") {
      setValidationMessage(translateUi("仅支持思考模式时，请选择至少一个推理档位及默认模式", "Select a supported default for reasoning-only models."));
      return;
    }
    if (
      capabilities.default_thinking_mode !== "off" &&
      !capabilities.reasoning_efforts.includes(capabilities.default_thinking_mode)
    ) {
      setValidationMessage(translateUi("默认思考模式必须已列入支持的推理强度", "Default reasoning mode must be included in supported effort levels"));
      return;
    }
    if (
      capabilities.default_search_route === "model_native" &&
      !capabilities.hosted_web_search
    ) {
      setValidationMessage(translateUi("模型原生联网需要先确认托管网页搜索能力", "Confirm hosted web search support before enabling native search"));
      return;
    }
    const contextError = capabilityContextError(capabilities);
    if (contextError) {
      setValidationMessage(contextError);
      return;
    }
    save.mutate();
  }

  const requestClose = () => {
    if (save.isPending) return;
    if (edited) confirm({ title: translateUi("放弃修改？", "Discard changes?"), description: translateUi("模型参数尚未保存。", "Model parameters are not saved yet."), label: translateUi("放弃修改", "Discard changes"), destructive: true, run: onClose });
    else onClose();
  };
  return (
    <>
    <Dialog onOpenChange={(open) => { if (!open) requestClose(); }} open>
      <DialogContent className="h-[min(84dvh,780px)] overflow-hidden p-0 sm:max-w-2xl">
        {/* 与「供应商配置」同因：两层 min-w-0 防止窄屏下内容被撑出弹窗后裁掉。 */}
        <form inert={save.isPending} className="flex min-h-0 min-w-0 flex-1 flex-col" onSubmit={submit}>
          <DialogHeader className="shrink-0 border-b px-5 py-5 pr-14">
            <DialogTitle className="min-w-0 break-all font-mono text-base">{modelId}</DialogTitle>
            <DialogDescription>
              {translateUi("单模型参数配置，保存后仅对该模型生效。", "These settings apply to this model only after saving.")}
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-contain px-5">
            {capabilitiesQuery.isPending ? (
              <div className="py-10">
                <LoadingState label={translateUi("正在读取已保存的能力快照…", "Loading saved capability snapshot…")} />
              </div>
            ) : terminalError ? (
              <div className="py-5">
                <ErrorState message={capabilitiesQuery.error.message} />
              </div>
            ) : (
              <div className="space-y-5 py-5">
                {globalOverrideOn ? (
                  <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:border-amber-900 dark:bg-amber-950/25 dark:text-amber-200">
                    {translateUi("单模型配置会直接保存并用于后续调用。", "Model settings are saved directly and used for subsequent calls.")}
                  </p>
                ) : null}
                {snapshotMissing ? (
                  <p className="rounded-lg bg-muted px-3 py-2 text-xs text-muted-foreground">
                    {translateUi("尚未保存过该模型的单独配置，以下为当前生效的默认参数。", "No custom settings saved for this model. Current defaults are shown below.")}
                  </p>
                ) : null}
                <CapabilityFormFields
                  capabilities={capabilities}
                  idPrefix={`model-${provider.id}-${modelId}`}
                  providerType={provider.provider_type}
                  setCapabilities={(next) => { setValidationMessage(""); save.reset(); setEdited(true); setCapabilities(next); }}
                />
                {validationMessage ? <p role="status" className="text-sm text-muted-foreground">{validationMessage}</p> : null}
                {save.isError ? (
                  <p className="text-sm text-destructive" role="alert">
                    {translateUi("未能保存配置：", "Failed to save settings: ")}{save.error.message}
                  </p>
                ) : null}
              </div>
            )}
          </div>
          <DialogFooter className="mx-0 mb-0 shrink-0 rounded-none rounded-b-2xl px-5 py-4">
            <Button
              className="mr-auto"
              disabled={
                loadCatalogDefaults.isPending || capabilitiesQuery.isPending || save.isPending
              }
              onClick={() => loadCatalogDefaults.mutate()}
              type="button"
              variant="outline"
            >
              {loadCatalogDefaults.isPending ? translateUi("读取中…", "Loading…") : translateUi("恢复自动更新", "Restore automatic updates")}
            </Button>
            <Button
              disabled={save.isPending}
              onClick={requestClose}
              type="button"
              variant="outline"
            >
              {translateUi("取消", "Cancel")}
            </Button>
            <Button
              disabled={
                capabilitiesQuery.isPending || terminalError || save.isPending || loadCatalogDefaults.isPending
              }
              type="submit"
            >
              {save.isPending ? translateUi("保存中…", "Saving…") : save.isError ? translateUi("重试保存", "Retry save") : translateUi("保存该模型配置", "Save model settings")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
    {dialog}
    </>
  );
}
