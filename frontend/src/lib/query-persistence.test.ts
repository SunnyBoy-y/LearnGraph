import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { authStore } from "@/api/auth-store";

import {
  clearPersistedQueryCache,
  hydratePersistedQueryCache,
  startPersistedQueryCache,
} from "./query-persistence";

describe("query persistence", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    sessionStorage.clear();
    authStore.setSession({
      accessToken: "cache-token",
      userId: "user-cache",
      workspaceId: "workspace-cache",
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    authStore.clear();
    localStorage.clear();
    sessionStorage.clear();
  });

  it("hydrates successful workspace data after a refresh", () => {
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    source.setQueryData(["workspace", "workspace-cache", "messages", "s1"], [
      { id: "m1", content: "完整的长文本" },
    ]);
    vi.advanceTimersByTime(700);
    stop();

    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(
      restored.getQueryData(["workspace", "workspace-cache", "messages", "s1"]),
    ).toEqual([{ id: "m1", content: "完整的长文本" }]);
  });

  it("does not persist credential-shaped query keys", () => {
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    source.setQueryData(["workspace", "workspace-cache", "provider-settings"], {
      secret: "must-not-be-cached",
    });
    vi.advanceTimersByTime(700);
    stop();

    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(
      restored.getQueryData(["workspace", "workspace-cache", "provider-settings"]),
    ).toBeUndefined();
  });

  it("keeps paper search drafts and response snapshots out of browser storage", () => {
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    const key = ["workspace", "workspace-cache", "paper-search-ui", "user-cache"];
    source.setQueryData(key, { query: "private research draft", cards: {}, response: { results: [] } });
    source.setQueryData(["workspace", "workspace-cache", "files"], []);
    vi.advanceTimersByTime(700);
    stop();
    expect(Object.values(localStorage).join(" ")).not.toContain("private research draft");
    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(restored.getQueryData(key)).toBeUndefined();
    expect(restored.getQueryData(["workspace", "workspace-cache", "files"])).toEqual([]);
  });

  it("does not schedule browser-storage writes for private paper search typing", () => {
    const source = new QueryClient();
    const write = vi.spyOn(Storage.prototype, "setItem");
    const stop = startPersistedQueryCache(source);
    const key = ["workspace", "workspace-cache", "paper-search-ui", "user-cache"];
    source.setQueryData(key, { query: "first draft" });
    vi.advanceTimersByTime(700);
    source.setQueryData(key, { query: "revised draft" });
    vi.advanceTimersByTime(700);
    stop();
    expect(write).not.toHaveBeenCalled();
  });

  it("rejects an injected old paper-search snapshot during hydration", () => {
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    source.setQueryData(["workspace", "workspace-cache", "files"], []);
    vi.advanceTimersByTime(700);
    stop();
    const storageKey = Object.keys(localStorage).find(key => key.startsWith("learngraph:query-cache:v1:"))!;
    const saved = JSON.parse(localStorage.getItem(storageKey)!);
    const key = ["workspace", "workspace-cache", "paper-search-ui", "user-cache"];
    saved.state.queries.push({ ...saved.state.queries[0], queryKey: key, queryHash: JSON.stringify(key), state: { ...saved.state.queries[0].state, data: { query: "must not return" } } });
    localStorage.setItem(storageKey, JSON.stringify(saved));
    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(restored.getQueryData(key)).toBeUndefined();
    expect(restored.getQueryData(["workspace", "workspace-cache", "files"])).toEqual([]);
  });

  it("persists durable history without reviving live stream overlays", () => {
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    const liveKey = ["workspace", "workspace-cache", "live-chat-messages"];
    const durableKey = ["workspace", "workspace-cache", "messages", "s1"];
    source.setQueryData(liveKey, [{ id: "temp-assistant", content: "partial" }]);
    source.setQueryData(durableKey, [{ id: "m1", content: "saved" }]);
    vi.advanceTimersByTime(700);
    stop();
    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(restored.getQueryData(liveKey)).toBeUndefined();
    expect(restored.getQueryData(durableKey)).toEqual([{ id: "m1", content: "saved" }]);
  });

  it("clears the workspace snapshot without touching unrelated localStorage", () => {
    const source = new QueryClient();
    const stop = startPersistedQueryCache(source);
    source.setQueryData(["workspace", "workspace-cache", "messages", "s1"], [1]);
    vi.advanceTimersByTime(700);
    stop();
    localStorage.setItem("learngraph:test-setting", "keep");

    clearPersistedQueryCache({ workspaceId: "workspace-cache" });
    expect(localStorage.getItem("learngraph:test-setting")).toBe("keep");

    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(
      restored.getQueryData(["workspace", "workspace-cache", "messages", "s1"]),
    ).toBeUndefined();
  });

  it("does not stringify oversized query payloads just to discard them", () => {
    const client = new QueryClient();
    const stop = startPersistedQueryCache(client);
    const large = { content: 'x'.repeat(2_000_000) };
    for (let i = 0; i < 30; i++) client.setQueryData(['workspace', 'workspace-cache', 'large', i], large);
    client.setQueryData(['workspace', 'workspace-cache', 'small'], ['retained']);
    const stringify = vi.spyOn(JSON, 'stringify');
    vi.advanceTimersByTime(700);
    expect(stringify.mock.calls.some(([value]) => value?.state?.data === large)).toBe(false);
    stringify.mockRestore();
    stop();
    const restored = new QueryClient();
    hydratePersistedQueryCache(restored);
    expect(restored.getQueryData(['workspace', 'workspace-cache', 'small'])).toEqual(['retained']);
    expect(restored.getQueryData(['workspace', 'workspace-cache', 'large', 0])).toBeUndefined();
  });

  it("does not let live tokens schedule or postpone durable cache writes", () => {
    const client = new QueryClient();
    const stop = startPersistedQueryCache(client);
    const write = vi.spyOn(Storage.prototype, 'setItem');
    client.setQueryData(['workspace', 'workspace-cache', 'files'], ['saved']);
    for (let i = 0; i < 8; i++) {
      client.setQueryData(['workspace', 'workspace-cache', 'live-chat-messages'], [i]);
      vi.advanceTimersByTime(100);
    }
    expect(write).toHaveBeenCalledTimes(1);
    client.setQueryData(['workspace', 'workspace-cache', 'live-chat-messages'], ['later']);
    vi.advanceTimersByTime(700);
    expect(write).toHaveBeenCalledTimes(1);
    stop();
    write.mockRestore();
  });
});
