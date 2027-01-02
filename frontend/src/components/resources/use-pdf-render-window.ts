import { useCallback, useState } from "react";
import { useDebouncedValue } from "@/hooks/use-debounced-value";

/** Always mount visible pages. Admit just one unfinished neighbor at a time,
 * so a fast jump doesn't compete with several speculative canvas renders. */
export function usePdfRenderWindow(first: number, last: number, count: number, backwards: boolean, ahead: number) {
  const [ready, setReady] = useState<ReadonlySet<number>>(() => new Set());
  const onReady = useCallback((page: number) => {
    setReady(current => new Set(current).add(page));
    return () => setReady(current => {
      const next = new Set(current);
      next.delete(page);
      return next;
    });
  }, []);

  const pages = Array.from({ length: last - first + 1 }, (_, i) => first + i);
  // Never delay a visible page. On repeated cache hits let the scroll settle
  // before spending a frame on an unseen neighbor that may be cancelled.
  const viewport = `${first}:${last}`;
  const settled = useDebouncedValue(viewport, 120);
  let busy = viewport !== settled || pages.some(page => !ready.has(page));
  const include = (page: number) => {
    if (page < 1 || page > count) return;
    if (!ready.has(page)) {
      if (busy) return;
      busy = true;
    }
    pages.push(page);
  };
  for (let distance = 1; distance <= ahead; distance++) {
    include(backwards ? first - distance : last + distance);
  }
  include(backwards ? last + 1 : first - 1);
  return { pages: pages.sort((a, b) => a - b), onReady };
}
