import type { ACPAgent, ACPConfigOptionChoice, ACPSessionBinding } from '@/api/acp'
import type { ModelSelectorGroup, ModelSelectorOption } from '@/lib/generation-config'
import { tx } from '@/lib/i18n'

export const ACP_MODEL_GROUP_PREFIX = 'acp:'
export const ACP_DEFAULT_MODEL_ID = '__acp_default__'

export function flattenConfigOptionChoices(
  options?: readonly ACPConfigOptionChoice[] | null,
): Array<{ value: string; name: string; description?: string }> {
  if (!Array.isArray(options) || options.length === 0) return []
  const flat: Array<{ value: string; name: string; description?: string }> = []
  const stack: ACPConfigOptionChoice[] = [...options]
  while (stack.length > 0) {
    const item = stack.shift()!
    if (Array.isArray(item.options) && item.options.length > 0) {
      stack.unshift(...item.options)
      continue
    }
    if (typeof item.value === 'string' && item.value.trim()) {
      flat.push({
        value: item.value.trim(),
        name: item.name || item.value.trim(),
        ...(item.description ? { description: item.description } : {}),
      })
    }
  }
  return flat
}

function selectorModels(values: readonly { id: unknown; name?: unknown }[]): ModelSelectorOption[] {
  const seen = new Set<string>()
  return values.flatMap((value) => {
    if (typeof value.id !== 'string' || !value.id.trim()) return []
    const id = value.id.trim()
    if (seen.has(id)) return []
    seen.add(id)
    const label = typeof value.name === 'string' ? value.name.trim() : ''
    return [{ id, ...(label ? { label } : {}) }]
  })
}

/** Build selector entries from already known data; this never starts an agent. */
export function buildACPModelGroups(
  agents: readonly ACPAgent[],
  binding: ACPSessionBinding | null,
): ModelSelectorGroup[] {
  return agents.filter((agent) => agent.enabled && agent.launch_status === 'approved').map((agent) => {
    const activeBinding = binding?.acp_agent_id === agent.id && binding.workspace_id === agent.workspace_id
      ? binding
      : null
    const configModels = selectorModels(
      flattenConfigOptionChoices(
        activeBinding?.config_options_json.find((option) => option.id === 'model')?.options,
      ).map((option) => ({ id: option.value, name: option.name })),
    )
    const sessionModels = selectorModels(activeBinding?.models_json.availableModels?.map((model) => ({ id: model.modelId, name: model.name })) ?? [])
    const cachedModels = selectorModels(agent.capabilities_json.session_models?.models ?? [])
    const models = configModels.length ? configModels : sessionModels.length ? sessionModels : cachedModels
    return {
      id: `${ACP_MODEL_GROUP_PREFIX}${agent.id}`,
      label: `ACP · ${agent.display_name}`,
      models: models.length ? models : [{ id: ACP_DEFAULT_MODEL_ID, label: tx('代理默认模型', 'Agent default model') }],
    }
  })
}

/** Only expose a model reported by the binding, otherwise the explicit default entry. */
export function getACPSelectedModelId(binding: ACPSessionBinding | null): string {
  if (!binding) return ''
  return binding.config_options_json.find((option) => option.id === 'model')?.currentValue?.trim()
    || binding.current_model?.trim()
    || binding.models_json.currentModelId?.trim()
    || ACP_DEFAULT_MODEL_ID
}
