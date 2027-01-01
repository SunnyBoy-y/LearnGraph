import type { MemoryPolicy } from '@/types/memory'

export function effectiveDream(policy?: MemoryPolicy): boolean {
  return Boolean(workspaceLearningEnabled(policy) && (policy?.dream_enabled ?? true) && (policy?.effective_dream_enabled ?? true))
}

export function newerPolicy(previous: MemoryPolicy | undefined, next: MemoryPolicy): MemoryPolicy {
  return previous && previous.workspace_id === next.workspace_id && (previous.policy_version ?? 0) > (next.policy_version ?? 0) ? previous : next
}

export function workspaceRecallEnabled(policy?: MemoryPolicy): boolean | null {
  if (!policy) return null
  return policy.workspace_enabled && (policy.workspace_recall_enabled ?? true)
}

export function workspaceLearningEnabled(policy?: MemoryPolicy): boolean | null {
  if (!policy) return null
  return policy.workspace_enabled && (policy.workspace_learning_enabled ?? true)
}
