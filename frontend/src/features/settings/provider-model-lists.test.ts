import { describe, expect, it } from "vitest";
import type { Provider, ProviderModelsResponse } from "@/types/providers";
import { mergeProviderModelLists, persistedProviderModels } from "./provider-model-lists";

describe("provider model lists", () => {
  const provider = {
    id: "provider",
    capabilities: {
      discovered_model_ids: ["old-vendor", "available", false, " "],
      model_states: { pinned: false },
      new_model_ids: ["pinned"],
      models: { pinned: { context_window: 8_192 }, "old-vendor": {} },
    },
  } as unknown as Provider;

  it("shows saved discovery and pinned models when discovery is unavailable", () => {
    const saved = persistedProviderModels(provider);
    expect(saved?.models.map(({ id }) => id)).toEqual(["pinned", "old-vendor", "available"]);
    expect(saved?.models[0]).toMatchObject({ enabled: false, capabilities: { context_window: 8_192 } });
  });

  it("keeps vendor discovery authoritative and appends only unlisted pinned models", () => {
    const fresh: ProviderModelsResponse = {
      provider_id: provider.id,
      status: "ok",
      models: [{ id: "available", roles: ["llm"], streaming: false, remote: true, enabled: true }],
    };
    const merged = mergeProviderModelLists(fresh, provider);
    expect(merged?.models.map(({ id }) => id)).toEqual(["pinned", "available"]);
    expect(merged?.models[1]).toBe(fresh.models[0]);
    expect(mergeProviderModelLists({ ...fresh, models: [merged!.models[0]] }, provider)?.models).toHaveLength(1);
  });
});
