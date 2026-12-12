import { useCallback, useMemo, useSyncExternalStore } from "react";
import { authStore } from "@/api/auth-store";
import { createUuid } from "@/lib/uuid";
import { tx } from "@/lib/i18n";
import type { PaperSearchRequest } from "@/types/papers";

export interface PaperChannel {
  id: string;
  name: string;
  request: PaperSearchRequest;
}

export const PAPER_CHANNEL_LIMIT = 20;
const changedEvent = "lg:paper-channels:changed";

export function paperChannelsKey(workspaceId: string) {
  return "lg:paper-channels:v1:" + JSON.stringify([authStore.getSession()?.userId ?? "local", workspaceId]);
}

export function normalizePaperSearch(value: unknown): PaperSearchRequest | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  if (raw.provider !== "arxiv" && raw.provider !== "openalex") return null;
  if (typeof raw.query !== "string" || raw.query.trim().length < 2 || raw.query.length > 500) return null;
  if (raw.author !== undefined && (typeof raw.author !== "string" || raw.author.length > 200)) return null;
  for (const year of [raw.year_from, raw.year_to]) {
    if (year !== undefined && (typeof year !== "number" || !Number.isInteger(year) || year < 1500 || year > 2200)) return null;
  }
  if (typeof raw.year_from === "number" && typeof raw.year_to === "number" && raw.year_from > raw.year_to) return null;
  if (raw.open_access_only !== undefined && typeof raw.open_access_only !== "boolean") return null;
  if (raw.sort !== undefined && raw.sort !== "newest" && raw.sort !== "relevance") return null;
  return {
    query: raw.query.trim(), provider: raw.provider, author: typeof raw.author === "string" ? raw.author.trim() : "",
    year_from: raw.year_from as number | undefined, year_to: raw.year_to as number | undefined,
    open_access_only: raw.open_access_only === true, sort: raw.sort === "newest" ? "newest" : "relevance", max_results: 8,
  };
}

export function paperSearchSignature(request: PaperSearchRequest) {
  return JSON.stringify(normalizePaperSearch(request));
}

export function parsePaperChannels(raw: string | null): PaperChannel[] {
  try {
    if (!raw || raw.length > 100_000) return [];
    const value: unknown = JSON.parse(raw);
    if (!Array.isArray(value)) return [];
    const channels: PaperChannel[] = [];
    for (const item of value) {
      if (!item || typeof item !== "object" || typeof item.id !== "string" || !item.id || item.id.length > 100 ||
          typeof item.name !== "string" || !item.name.trim() || item.name.length > 60) continue;
      const request = normalizePaperSearch(item.request);
      if (!request || channels.some(channel => channel.id === item.id || paperSearchSignature(channel.request) === paperSearchSignature(request))) continue;
      channels.push({ id: item.id, name: item.name.trim(), request });
      if (channels.length === PAPER_CHANNEL_LIMIT) break;
    }
    return channels;
  } catch {
    return [];
  }
}

function readStorage(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}

export function usePaperChannels(workspaceId: string) {
  const key = paperChannelsKey(workspaceId);
  const subscribe = useCallback((notify: () => void) => {
    const storageChanged = (event: StorageEvent) => { if (event.key === key || event.key === null) notify(); };
    window.addEventListener("storage", storageChanged);
    window.addEventListener(changedEvent, notify);
    return () => {
      window.removeEventListener("storage", storageChanged);
      window.removeEventListener(changedEvent, notify);
    };
  }, [key]);
  const raw = useSyncExternalStore(subscribe, () => readStorage(key), () => null);
  const channels = useMemo(() => parsePaperChannels(raw), [raw]);

  function write(next: PaperChannel[]): string | null {
    try {
      localStorage.setItem(key, JSON.stringify(next));
      window.dispatchEvent(new Event(changedEvent));
      return null;
    } catch {
      return tx("无法保存论文渠道，请检查本机存储权限或空间", "Cannot save paper channels. Check local storage permissions or space.");
    }
  }

  function saveChannel(draft: { id?: string; name: string; request: PaperSearchRequest }): string | null {
    const name = draft.name.trim();
    const request = normalizePaperSearch(draft.request);
    if (!name || name.length > 60) return tx("渠道名称需为 1 至 60 个字符", "Channel names must contain 1 to 60 characters.");
    if (!request) return tx("检索条件无效，请检查关键词、来源和年份", "Invalid search criteria. Check the query, provider, and years.");
    // Read the latest value so another mounted panel or browser tab is not overwritten.
    const current = parsePaperChannels(readStorage(key));
    if (draft.id && !current.some(channel => channel.id === draft.id)) return tx("此渠道已被移除，请重新保存", "This channel was removed. Save it again.");
    if (current.some(channel => channel.id !== draft.id && channel.name.toLocaleLowerCase() === name.toLocaleLowerCase())) return tx("已有同名论文渠道", "A paper channel already uses this name.");
    if (current.some(channel => channel.id !== draft.id && paperSearchSignature(channel.request) === paperSearchSignature(request))) return tx("此检索条件已有论文渠道", "These search criteria already have a paper channel.");
    if (!draft.id && current.length >= PAPER_CHANNEL_LIMIT) return tx("最多保存 20 个论文渠道", "You can save up to 20 paper channels.");
    const channel = { id: draft.id ?? createUuid(), name, request };
    return write(draft.id ? current.map(item => item.id === draft.id ? channel : item) : [...current, channel]);
  }

  function removeChannel(id: string) {
    return write(parsePaperChannels(readStorage(key)).filter(channel => channel.id !== id));
  }

  return { channels, saveChannel, removeChannel };
}
