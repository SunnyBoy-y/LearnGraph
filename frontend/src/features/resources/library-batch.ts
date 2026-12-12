import { tx as translateUi } from '@/lib/i18n'
import { toast } from "@/lib/notifications";

export type LibraryBatchItem = {
  id: string;
  name: string;
  phase: "queued" | "running" | "done" | "failed";
  detail: string;
};

type LibraryBatchResult = { completed: number; items: LibraryBatchItem[] };

export async function runLibraryBatch<T extends { id: string; name: string }>(
  items: T[],
  concurrency: number,
  perform: (item: T, report: (detail: string) => void) => Promise<void>,
  publish: (items: LibraryBatchItem[]) => void,
  success: string,
): Promise<LibraryBatchResult> {
  const states: LibraryBatchItem[] = items.map(({ id, name }) => ({ id, name, phase: "queued", detail: translateUi("排队中", "Queued") }));
  publish([...states]);
  let cursor = 0;
  const update = (index: number, phase: LibraryBatchItem["phase"], detail: string) => {
    if (states[index].phase === phase && states[index].detail === detail) return;
    states[index] = { ...states[index], phase, detail };
    publish([...states]);
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor++;
      update(index, "running", translateUi("处理中", "Processing"));
      try {
        await perform(items[index], (detail) => update(index, "running", detail));
        update(index, "done", success);
      } catch (error) {
        update(index, "failed", error instanceof Error ? error.message : translateUi("操作失败", "Operation failed"));
      }
    }
  }));
  return { completed: states.filter(({ phase }) => phase === "done").length, items: states };
}

export function notifyLibraryBatch(result: LibraryBatchResult, success: string, failure: string) {
  const failed = result.items.length - result.completed;
  if (!failed) toast.success(`${success} ${result.completed} 项`);
  else if (result.completed) toast.warning(`${success} ${result.completed} 项，${failure} ${failed} 项`);
  else toast.error(`${failure} ${failed} 项`);
}
