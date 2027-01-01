import { Button } from "@/components/ui/button";
import { tx } from "@/lib/i18n";
import type { useFileOptions } from "./use-file-options";

export function MoreFileOptions({ query }: { query: ReturnType<typeof useFileOptions> }) {
  if (!query.hasNextPage && !query.isError) return null;
  return (
    <Button type="button" variant="ghost" size="sm" disabled={query.isFetching || query.searching}
      onClick={() => void (query.isError && !query.isFetchNextPageError ? query.refetch() : query.fetchNextPage())}>
      {query.isError ? tx("重试", "Retry") : tx("加载更多文件", "Load more files")}
    </Button>
  );
}
