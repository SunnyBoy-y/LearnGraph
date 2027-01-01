import { useInfiniteQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import { listFilePage } from "@/api/files";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { workspaceQueryKey } from "@/lib/query-keys";

export function useFileOptions(workspaceId: string, enabled: boolean, search = "", status = "all") {
  const q = useDebouncedValue(search.trim());
  const query = useInfiniteQuery({
    queryKey: workspaceQueryKey(workspaceId, "files", "options", status, q),
    enabled: Boolean(workspaceId) && enabled,
    initialPageParam: 1,
    queryFn: ({ signal, pageParam }) => listFilePage({
      page: pageParam, page_size: 50, status, q, include_stats: false,
    }, { signal }),
    getNextPageParam: last => last.page * last.page_size < last.total_count ? last.page + 1 : undefined,
  });
  const items = useMemo(() => {
    const byId = new Map(query.data?.pages.flatMap(page => page.items.map(file => [file.id, file] as const)));
    return Array.from(byId.values());
  }, [query.data]);
  return { ...query, items, searching: q !== search.trim() };
}
