import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { skipToken, useQuery, useQueryClient } from "@tanstack/react-query";
import { workspaceQueryKey } from "@/lib/query-keys";
import type { Paper, PaperProvider, PaperReadResponse, PaperSearchResponse } from "@/types/papers";
import type { SourceRecord } from "@/types/workflow";

export interface PaperCardState { reading?: PaperReadResponse; saved?: SourceRecord }
interface PaperSearchState {
  query: string;
  provider: PaperProvider;
  author: string;
  yearFrom: string;
  yearTo: string;
  openAccess: boolean;
  sort: "relevance" | "newest";
  filtersOpen: boolean;
  response?: PaperSearchResponse;
  cards: Record<string, PaperCardState>;
}
export const paperResultKey = (paper: Pick<Paper, "provider" | "paper_id">) => `${paper.provider}:${paper.paper_id}`;
function emptyState(): PaperSearchState {
  return { query: "", provider: "openalex", author: "", yearFrom: "", yearTo: "", openAccess: false,
    sort: "relevance", filtersOpen: false, cards: {} };
}

export function usePaperSearchState(workspaceId: string, actor: string) {
  const client = useQueryClient();
  const key = useMemo(() => workspaceQueryKey(workspaceId, "paper-search-ui", actor), [workspaceId, actor]);
  const [state, setState] = useState<PaperSearchState>(() => client.getQueryData<PaperSearchState>(key) ?? emptyState());
  const current = useRef(state);
  const alive = useRef(true);
  const epochRef = useRef(0);
  const [epoch, setEpoch] = useState(0);
  // Disabled, in-memory UI state: auth/workspace cache cleanup owns its lifetime.
  // query-persistence explicitly excludes this namespace from writing AND hydration.
  useQuery({ queryKey: key, queryFn: skipToken, gcTime: Infinity, meta: { persist: false } });
  useEffect(() => {
    alive.current = true;
    const unsubscribe = client.getQueryCache().subscribe(event => {
      if (event.type !== "removed" || event.query.queryKey.length !== key.length || !key.every((part, index) => Object.is(part, event.query.queryKey[index]))) return;
      const next = emptyState();
      epochRef.current += 1;
      setEpoch(epochRef.current);
      current.current = next;
      setState(next);
    });
    return () => { alive.current = false; unsubscribe(); };
  }, [client, key]);
  const update = useCallback((change: (previous: PaperSearchState) => PaperSearchState) => {
    if (!alive.current || epoch !== epochRef.current) return false;
    const next = change(current.current);
    current.current = next;
    setState(next);
    client.setQueryData(key, next);
    return true;
  }, [client, key, epoch]);
  const patch = (value: Partial<Omit<PaperSearchState, "cards" | "response">>) => update(previous => ({ ...previous, ...value }));
  const receive = (response: PaperSearchResponse) => update(previous => {
    const visible = new Set(response.results.map(paperResultKey));
    return { ...previous, response, cards: Object.fromEntries(Object.entries(previous.cards).filter(([id]) => visible.has(id))) };
  });
  const changeCard = (id: string, value: PaperCardState) => {
    if (!current.current.response?.results.some(paper => paperResultKey(paper) === id)) return false;
    return update(previous => ({ ...previous, cards: { ...previous.cards, [id]: { ...previous.cards[id], ...value } } }));
  };
  return { state, patch, receive, changeCard, epoch };
}
