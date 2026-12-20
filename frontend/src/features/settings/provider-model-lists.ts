import type { Provider, ProviderModelCapabilities, ProviderModelsResponse } from "@/types/providers";
import { excludedModelIds } from "@/lib/model-choices";

export function providerDefaultModelId(provider: Provider): string {
  const capabilities = provider.capabilities;
  for (const key of [
    "default_image_generation_model_id",
    "default_transcription_model_id",
    "default_vision_model_id",
    "default_embedding_model_id",
    "default_model",
  ]) {
    const value = capabilities[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return "";
}
export function sortProviderModels<T extends { is_new?: boolean }>(models: T[]): T[] {
  const fresh: T[] = [];
  const existing: T[] = [];
  for (const model of models) {
    if (model.is_new) fresh.push(model);
    else existing.push(model);
  }
  return [...fresh, ...existing];
}

function stringModelIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim()))
    : [];
}

function recordOrEmpty<T>(value: unknown): Record<string, T> {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, T>)
    : {};
}

function savedProviderModelLists(provider: Provider) {
  const { discovered_model_ids, model_states, models, new_model_ids } = provider.capabilities;
  const excluded = excludedModelIds(provider);
  const discovered = stringModelIds(discovered_model_ids).filter((id) => !excluded.has(id));
  const known = new Set(discovered);
  const states = recordOrEmpty<unknown>(model_states);
  const snapshots = recordOrEmpty<ProviderModelCapabilities>(models);
  const newModels = new Set(stringModelIds(new_model_ids));
  const manual = Object.keys(snapshots).filter((id) => !known.has(id) && !excluded.has(id));
  const toModel = (id: string): ProviderModelsResponse["models"][number] => ({
    id,
    roles: ["llm"],
    streaming: true,
    remote: true,
    enabled: states[id] !== false,
    is_new: newModels.has(id),
    capabilities: snapshots[id],
  });
  return { discovered, manual, toModel };
}

export function persistedProviderModels(provider: Provider): ProviderModelsResponse | undefined {
  const { discovered, manual, toModel } = savedProviderModelLists(provider);
  if (!discovered.length && !manual.length) return undefined;
  return {
    provider_id: provider.id,
    status: "persisted_discovery",
    models: sortProviderModels([...discovered, ...manual].map(toModel)),
  };
}

/** Fresh discovery is authoritative for vendor models; retain workspace-pinned models. */
export function mergeProviderModelLists(
  fresh: ProviderModelsResponse | undefined,
  provider: Provider,
): ProviderModelsResponse | undefined {
  if (!fresh) return persistedProviderModels(provider);
  const { manual, toModel } = savedProviderModelLists(provider);
  const known = new Set(fresh.models.map((model) => model.id));
  const additions = manual.filter((id) => !known.has(id)).map(toModel);
  return {
    ...fresh,
    models: sortProviderModels(additions.length ? [...fresh.models, ...additions] : fresh.models),
  };
}
