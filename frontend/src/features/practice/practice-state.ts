import { useState } from "react";
import { useAuth } from "@/features/auth/auth-context-value";
import type { Exercise } from "@/types/learning";
import type { PracticeSessionItem, QuestionPresentation } from "@/types/practice";

export type Answer = string | string[];
export interface Question {
  prompt: string;
  options: string[];
  question_type: string;
  presentation?: QuestionPresentation | null;
}
export interface Draft {
  answer?: Answer;
  attempts?: number;
  flagged?: boolean;
  duration?: number;
}
export type Drafts = Record<string, Draft>;
export const hasAnswer = (a?: Answer) => (Array.isArray(a) ? a.length > 0 : Boolean(a?.trim()));
export const points = (q: Question) =>
  q.presentation?.points ?? (q.question_type === "short_answer" ? 10 : 5);
export const wrongCount = (q: Exercise) =>
  (q.attempt_count ?? 0) - (q.correct_count ?? 0) + Number(Boolean(q.presentation?.originally_wrong));
export const origin = (q: Exercise) =>
  q.presentation?.origin || (q.source_refs?.length ? "material" : "bank");
export const pending = (item: PracticeSessionItem, draft?: Draft) =>
  draft?.attempts === item.attempts && hasAnswer(draft.answer);
export const stateOf = (item: PracticeSessionItem, draft?: Draft) =>
  pending(item, draft) ? "pending" : item.state;
export function lastAnswer(item: PracticeSessionItem): Answer {
  if (item.question_type === "multiple_choice") {
    try {
      const choices: unknown = JSON.parse(item.last_answer ?? "[]");
      return Array.isArray(choices) ? choices.map(String) : [];
    } catch {
      return [];
    }
  }
  return item.last_answer ?? "";
}
export function paperScore(items: PracticeSessionItem[]) {
  const total = items.reduce((sum, q) => sum + points(q), 0);
  const earned = items.reduce(
    (sum, q) => sum + points(q) * (q.score_ratio ?? Number(q.state === "correct")),
    0,
  );
  return { total, earned: Math.round(earned * 100) / 100, ratio: total ? earned / total : 0 };
}

// Write on the edit, not on unmount: navigating straight to the tutor must keep the last keystroke.
export function usePracticeStorage<T>(name: string, initial: T) {
  const { workspaceId, userId } = useAuth();
  const key = `practice:v1:${workspaceId}:${userId}:${name}`;
  const [entry, setEntry] = useState(() => read());
  function read() {
    try {
      return { key, value: (JSON.parse(localStorage.getItem(key) ?? "null") as T) ?? initial, saved: true };
    } catch {
      return { key, value: initial, saved: false };
    }
  }
  if (entry.key !== key) setEntry(read());
  function update(value: T) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
      setEntry({ key, value, saved: true });
    } catch {
      setEntry({ key, value, saved: false });
    }
  }
  return [entry.value, update, entry.saved] as const;
}

export const emptyFilters = {
  type: "",
  difficulty: "",
  status: "",
  source: "",
  wrong: "",
  days: "",
  subject: "",
  search: "",
};
export type Filters = typeof emptyFilters;
export function matches(q: Exercise, f: Filters, label: string, graphId: string, now: number) {
  const status = q.attempt_count ? (q.last_is_correct ? "correct" : "incorrect") : "unanswered";
  return (
    (!f.type || q.question_type === f.type) &&
    (!f.difficulty || q.difficulty === f.difficulty) &&
    (!f.subject || f.subject === graphId) &&
    (!f.status || f.status === status) &&
    (!f.source || f.source === origin(q)) &&
    wrongCount(q) >= Number(f.wrong) &&
    (!f.days || now - Date.parse(q.last_attempt_at || q.created_at) <= Number(f.days) * 86400000) &&
    (!f.search ||
      [q.prompt, ...q.options, label, q.presentation?.title]
        .join(" ")
        .toLowerCase()
        .includes(f.search.trim().toLowerCase()))
  );
}
