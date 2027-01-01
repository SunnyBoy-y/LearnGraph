import { tx as translateUi } from "@/lib/i18n";

export type LearningNodeContext = {
  graphId: string;
  nodeId?: string;
  nodeIds?: string[];
  nodeLabel?: string;
  sessionId?: string;
  learningPackage?: boolean;
  openKey?: string;
};

const STORAGE_KEY = "learngraph:active-learning-node";

export function readLearningNodeContext(sessionId?: string): LearningNodeContext | undefined {
  try {
    const raw = window.sessionStorage.getItem(STORAGE_KEY);
    const value = raw ? (JSON.parse(raw) as LearningNodeContext) : undefined;
    if (!value || typeof value.graphId !== "string") return undefined;
    if (sessionId && value.sessionId && value.sessionId !== sessionId) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

// The selection event consumer also persists its binding. Only the publisher
// may dispatch the event; a storage write must never re-enter that consumer.
export function storeLearningNodeContext(context: LearningNodeContext) {
  try {
    window.sessionStorage.setItem(STORAGE_KEY, JSON.stringify(context));
  } catch {
    // In-memory selection still works when storage is unavailable.
  }
}

export function clearLearningNodeContext() {
  try {
    window.sessionStorage.removeItem(STORAGE_KEY);
  } catch {
    // A new session can still clear its in-memory context.
  }
}

export function learningNodeComposerDraft(nodeLabel: string): string {
  return translateUi("什么是 {v0}？", "What is {v0}?", { v0: String(nodeLabel) });
}

export function isLearningNodeComposerDraft(text: string, previousNodeLabel?: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return true;
  if (previousNodeLabel && trimmed === learningNodeComposerDraft(previousNodeLabel)) return true;
  // Older selections can lack a previous label but still have the single-line fill.
  return /^什么是\s+.+？$/.test(trimmed) && !trimmed.includes("\n");
}
