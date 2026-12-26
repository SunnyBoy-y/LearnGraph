import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useMemo, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { Check, ChevronDown } from "lucide-react";
import * as providersApi from "@/api/providers";
import { ModelSelector } from "@/components/chat/generation-config";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { buildModelSelectorGroups } from "@/lib/generation-config";
import { workspaceQueryKey } from "@/lib/query-keys";
import { cn } from "@/lib/utils";
import { isModelProvider, type ProviderModel } from "@/types/providers";

function isTextChatModel(
  model: { capabilities?: ProviderModel["capabilities"] } | undefined,
): boolean {
  return model?.capabilities?.supports_text_output !== false;
}

export function useWorkspaceTextModels(workspaceId: string) {
  const queryClient = useQueryClient();
  const providers = useQuery({
    queryKey: workspaceQueryKey(workspaceId, "providers"),
    queryFn: () =>
      typeof providersApi.listProviders === "function"
        ? providersApi.listProviders()
        : Promise.resolve([]),
    enabled: Boolean(workspaceId),
    staleTime: 30_000,
  });
  const modelProviders = useMemo(
    () =>
      (Array.isArray(providers.data) ? providers.data : []).filter(
        (provider) =>
          provider.enabled &&
          provider.remote_capability &&
          isModelProvider(provider),
      ),
    [providers.data],
  );
  const providerModelQueries = useQueries({
    queries: modelProviders.map((provider) => ({
      queryKey: workspaceQueryKey(workspaceId, "provider-models", provider.id),
      queryFn: () =>
        typeof providersApi.discoverProviderModels === "function"
          ? providersApi.discoverProviderModels(provider.id, { cachedOnly: true })
          : Promise.resolve({ provider_id: provider.id, status: "ok", models: [] }),
      enabled: Boolean(workspaceId),
      retry: false,
    })),
  });
  const groups = useMemo(
    () =>
      buildModelSelectorGroups(modelProviders, providerModelQueries, {
        filterModel: isTextChatModel,
      }),
    [modelProviders, providerModelQueries],
  );
  const hasAnyError = providerModelQueries.some((q) => q.isError);
  const refetchAll = () => {
    for (const provider of modelProviders) {
      void queryClient.fetchQuery({
        queryKey: workspaceQueryKey(workspaceId, "provider-models", provider.id),
        queryFn: () => providersApi.discoverProviderModels(provider.id),
        staleTime: 0,
        retry: false,
      }).catch(() => { /* The query exposes the refresh error in the picker. */ });
    }
  };
  return {
    groups,
    providersPending: providers.isPending,
    hasProviders: modelProviders.length > 0,
    modelError: hasAnyError,
    refetchModels: refetchAll,
  };
}

export interface CompactModelPickerProps {
  workspaceId: string;
  providerId: string;
  modelId: string;
  onChange: (selection: { providerId: string; modelId: string }) => void;
  disabled?: boolean;
  allowDefault?: boolean;
  defaultLabel?: string;
  ariaLabel?: string;
  align?: "start" | "end";
  side?: "top" | "bottom";
  className?: string;
}

export function CompactModelPicker({
  workspaceId,
  providerId,
  modelId,
  onChange,
  disabled = false,
  allowDefault = true,
  defaultLabel = translateUi("默认模型", "Default model"),
  ariaLabel = translateUi("选择模型", "Select model"),
  align = "end",
  side = "top",
  className,
}: CompactModelPickerProps) {
  useUiLocale();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [search, setSearch] = useState("");
  const { groups, hasProviders, modelError, refetchModels } =
    useWorkspaceTextModels(workspaceId);

  const displayLabel = modelId || defaultLabel;
  const selectedTitle =
    providerId && modelId ? `${modelId}` : `${defaultLabel}（跟随工作区设置）`;

  return (
    <DropdownMenu
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (!next) setSearch("");
      }}
    >
      <DropdownMenuTrigger asChild>
        <button
          aria-label={ariaLabel}
          className={cn("chat-composer__mode", className)}
          disabled={disabled || (!hasProviders && !modelId)}
          title={selectedTitle}
          type="button"
        >
          <span className="max-w-32 truncate">{displayLabel}</span>
          <ChevronDown aria-hidden="true" className="size-3.5 shrink-0" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align={align}
        className="chat-model-menu flex max-h-[min(65vh,28rem)] w-72 flex-col overflow-hidden"
        collisionPadding={12}
        side={side}
      >
        <DropdownMenuLabel className="px-2.5 py-1.5 text-xs font-medium">
          {translateUi("选择对话模型", "Select chat model")}
        </DropdownMenuLabel>
        {allowDefault ? (
          <>
            <DropdownMenuItem
              className="text-xs"
              onSelect={() => {
                onChange({ providerId: "", modelId: "" });
                setOpen(false);
              }}
            >
              <span className="min-w-0 flex-1">{defaultLabel}</span>
              {!modelId ? <Check className="size-3.5 shrink-0" /> : null}
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </>
        ) : null}
        <ModelSelector
          groups={groups}
          providerId={providerId}
          modelId={modelId}
          search={search}
          onSearchChange={setSearch}
          modelError={modelError}
          onRefreshModels={refetchModels}
          onManageModels={() => {
            setOpen(false);
            navigate(`/w/${workspaceId}/settings/providers`);
          }}
          onSelect={(nextProviderId, nextModelId) => {
            onChange({ providerId: nextProviderId, modelId: nextModelId });
            setOpen(false);
          }}
          listClassName="max-h-60"
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
