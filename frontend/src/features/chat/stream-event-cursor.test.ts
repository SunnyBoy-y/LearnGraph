import { expect, it } from "vitest";
import { createStreamEventCursor } from "./stream-event-cursor";

it("does not move the reconnect cursor for repeated or stale sequence numbers", () => {
  const cursor = createStreamEventCursor();
  cursor.seed({ last_sequence: 7, last_event_id: "seed" });
  expect(cursor.accept({ event_id: "different", sequence: 7 })).toBe(false);
  expect(cursor.accept({ event_id: "old", sequence: 2 })).toBe(false);
  expect(cursor.lastEventId).toBe("seed");
  expect(cursor.accept({ sequence: 8 })).toBe(true);
  expect(cursor.lastEventId).toBe("seed");
  expect(cursor.accept({ event_id: "new", sequence: 9 })).toBe(true);
  expect(cursor.lastEventId).toBe("new");
});

it("isolates versions and retains unsequenced IDs across a snapshot refresh", () => {
  const cursor = createStreamEventCursor();
  expect(cursor.accept({ event_id: "legacy" })).toBe(true);
  expect(cursor.accept({ event_id: "legacy", sequence: 0 })).toBe(false);
  expect(cursor.accept({ event_id: "legacy", sequence: 4 })).toBe(true);
  cursor.seed({ last_sequence: 1, last_event_id: "replacement" });
  expect(cursor.accept({ event_id: "legacy" })).toBe(false);
  expect(cursor.lastEventId).toBe("replacement");
  expect(cursor.accept({ sequence: 2 })).toBe(true);
  expect(cursor.accept({})).toBe(true);
  expect(cursor.accept({})).toBe(true);
  expect(createStreamEventCursor().accept({ event_id: "legacy" })).toBe(true);
});
