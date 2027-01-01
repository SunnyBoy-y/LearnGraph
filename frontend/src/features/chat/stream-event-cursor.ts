import type { MessageSnapshot } from "@/types/sessions";

/** One cursor per replay or retry. Sequenced events use constant space; only
 * older events without a positive sequence need an ID history. */
export function createStreamEventCursor() {
  let sequence = 0;
  let lastEventId = "";
  const legacyIds = new Set<string>();

  return {
    get lastEventId() { return lastEventId; },
    seed(snapshot: Pick<MessageSnapshot, "last_event_id" | "last_sequence">) {
      lastEventId = snapshot.last_event_id ?? "";
      sequence = snapshot.last_sequence ?? 0;
    },
    accept(data: Record<string, unknown>): boolean {
      const id = typeof data.event_id === "string" ? data.event_id : "";
      const next = typeof data.sequence === "number" ? data.sequence : 0;
      if (next > 0) {
        if (next <= sequence) return false;
        sequence = next;
      } else if (id) {
        if (legacyIds.has(id)) return false;
        legacyIds.add(id);
      }
      if (id) lastEventId = id;
      return true;
    },
  };
}
