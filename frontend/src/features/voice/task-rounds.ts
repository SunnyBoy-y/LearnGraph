import type { Message } from "@/types/sessions";
import { emptyVoiceTaskState, mergeVoiceTaskSnapshots, type VoiceTask } from "./voice-tasks";

export type ConversationTaskRow =
  | { kind: "message"; key: string; message: Message; tasks: VoiceTask[] }
  | { kind: "task-round"; key: string; tasks: VoiceTask[]; sourceText?: string };

const strings = (...values: unknown[]): string[] => values.flatMap(value => Array.isArray(value) ? strings(...value) : typeof value === "string" && value ? [value] : []);
const time = (value?: string) => {
  const utc = value && /^\d{4}-\d\d-\d\dT/.test(value) && !/(Z|[+-]\d\d:\d\d)$/i.test(value) ? `${value}Z` : value;
  const parsed = Date.parse(utc ?? ""); return Number.isFinite(parsed) ? parsed : null;
};

export function mergeConversationTasks(durable: VoiceTask[], live: VoiceTask[]): VoiceTask[] {
  return mergeVoiceTaskSnapshots({ ...emptyVoiceTaskState(), tasks: durable }, live.map(task => ({...task}))).tasks;
}

/** Placement uses creation identity, never completion, focus or playback order. */
export function conversationTaskRows(messages: Message[], tasks: VoiceTask[]): ConversationTaskRow[] {
  const rows: ConversationTaskRow[] = messages.map(message => ({kind:"message", key:message.id, message, tasks:[]}));
  if (!tasks.length) return rows;
  const messageIds = new Map<string, number>(), turnIds = new Map<string, number>();
  const dated: Array<{at:number; index:number}> = [], users: Array<{at:number; index:number}> = [];
  const roundEnd: number[] = [];
  for (let i=messages.length-1; i>=0; i--) {
    roundEnd[i] = i+1 < messages.length && messages[i+1].role !== "user" ? roundEnd[i+1] : i;
  }
  messages.forEach((message, index) => {
    for (const id of strings(message.id, message.provider_trace?.optimistic_persisted_message_id, message.provider_trace?.voice_merged_message_ids)) {
      if (!messageIds.has(id)) messageIds.set(id, index);
    }
    for (const id of strings(message.provider_trace?.turn_id, message.provider_trace?.voice_turn_id, message.provider_trace?.voice_merged_turn_ids)) {
      if (!turnIds.has(id)) turnIds.set(id, index);
    }
    const at = time(message.created_at);
    // Unknown dates compare as Infinity in the legacy insertion contract.
    dated.push({at:at ?? Infinity, index});
    if (message.role === "user" && at !== null) users.push({at, index});
  });
  dated.sort((a,b)=>a.at-b.at); users.sort((a,b)=>a.at-b.at);
  const firstAfter: number[] = [], lastBefore: number[] = [];
  for (let i=dated.length-1; i>=0; i--) firstAfter[i] = Math.min(dated[i].index, firstAfter[i+1] ?? Infinity);
  for (let i=0; i<users.length; i++) lastBefore[i] = Math.max(users[i].index, lastBefore[i-1] ?? -1);
  const upperBound = (items: Array<{at:number}>, at:number) => {
    let low=0, high=items.length;
    while (low<high) { const middle=(low+high)>>>1; if (items[middle].at<=at) low=middle+1; else high=middle; }
    return low;
  };
  const detached = new Map<string, {tasks:VoiceTask[]; sourceText?:string; at:number|null}>();
  const seen = new Set<string>();
  for (const task of tasks) {
    if (seen.has(task.taskId)) continue;
    seen.add(task.taskId);
    let index = task.parentMessageId ? messageIds.get(task.parentMessageId) ?? -1 : -1;
    if (index<0 && task.triggerTurnId) index=turnIds.get(task.triggerTurnId) ?? -1;
    const created=time(task.triggerCreatedAt ?? task.createdAt);
    if (index<0 && !task.triggerTurnId && !task.parentMessageId && created!==null) {
      index=lastBefore[upperBound(users,created)-1] ?? -1;
    }
    if (index>=0) {
      const row=rows[roundEnd[index]];
      if (row.kind === "message") row.tasks.push(task);
    } else {
      const key=task.triggerTurnId ?? task.parentMessageId ?? task.taskId;
      const group=detached.get(key) ?? {tasks:[],sourceText:task.triggerUserText,at:created};
      group.tasks.push(task);detached.set(key,group);
    }
  }
  const insertions=new Map<number, ConversationTaskRow[]>();
  for (const [key,group] of [...detached].sort((a,b)=>(a[1].at ?? -Infinity)-(b[1].at ?? -Infinity))) {
    const index=group.at===null ? 0 : firstAfter[upperBound(dated,group.at)] ?? rows.length;
    const bucket=insertions.get(index) ?? [];
    bucket.push({kind:"task-round",key:`task-round:${key}`,tasks:group.tasks,sourceText:group.sourceText});
    insertions.set(index,bucket);
  }
  return rows.flatMap((row,index)=>[...(insertions.get(index) ?? []),row]).concat(insertions.get(rows.length) ?? []);
}
