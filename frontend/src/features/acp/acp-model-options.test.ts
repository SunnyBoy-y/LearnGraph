import { describe, expect, it } from 'vitest'
import type { ACPAgent, ACPSessionBinding } from '@/api/acp'
import { ACP_DEFAULT_MODEL_ID, buildACPModelGroups, getACPSelectedModelId } from './acp-model-options'

const agent = {
  id: 'agent-1', workspace_id: 'ws-1', display_name: 'Local agent', enabled: true,
  launch_status: 'approved', capabilities_json: { session_models: { models: [{ id: 'cached-model', name: 'Cached' }] } },
} as ACPAgent
const binding = {
  acp_agent_id: agent.id, workspace_id: agent.workspace_id, current_model: 'bound-current',
  config_options_json: [{ id: 'model', currentValue: 'config-current', options: [{ value: 'config-model', name: 'Friendly config name' }] }],
  models_json: { currentModelId: 'session-current', availableModels: [{ modelId: 'session-model', name: 'Session model' }] },
} as ACPSessionBinding

describe('buildACPModelGroups', () => {
  it('uses model config choices first and returns the existing selector shape with real IDs', () => {
    expect(buildACPModelGroups([agent], binding)).toEqual([{
      id: 'acp:agent-1', label: 'ACP · Local agent', models: [{ id: 'config-model', label: 'Friendly config name' }],
    }])
  })

  it('uses binding model choices when the model config has no choices', () => {
    expect(buildACPModelGroups([agent], { ...binding, config_options_json: [] })[0].models)
      .toEqual([{ id: 'session-model', label: 'Session model' }])
  })

  it('uses cached agent models without a binding or live discovery', () => {
    expect(buildACPModelGroups([agent], null)[0].models).toEqual([{ id: 'cached-model', label: 'Cached' }])
    expect(buildACPModelGroups([agent], { ...binding, acp_agent_id: 'another-agent' })[0].models)
      .toEqual([{ id: 'cached-model', label: 'Cached' }])
    expect(buildACPModelGroups([agent], { ...binding, workspace_id: 'another-workspace' })[0].models)
      .toEqual([{ id: 'cached-model', label: 'Cached' }])
  })

  it('provides an explicit default entry when there are no advertised models', () => {
    expect(buildACPModelGroups([{ ...agent, capabilities_json: {} }], null)[0].models)
      .toEqual([{ id: ACP_DEFAULT_MODEL_ID, label: '代理默认模型' }])
  })

  it('excludes disabled, unapproved, and revoked agents', () => {
    expect(buildACPModelGroups([
      agent, { ...agent, id: 'disabled', enabled: false },
      { ...agent, id: 'unapproved', launch_status: 'unapproved' },
      { ...agent, id: 'revoked', launch_status: 'revoked' },
    ], null).map((group) => group.id)).toEqual(['acp:agent-1'])
  })

  it('deduplicates real model IDs and falls through an empty config list', () => {
    const withEmptyConfig = { ...binding, config_options_json: [{ ...binding.config_options_json[0], options: [] }],
      models_json: { availableModels: [{ modelId: ' same ', name: 'First' }, { modelId: 'same', name: 'Second' }, { modelId: ' ', name: 'Blank' }] } }
    expect(buildACPModelGroups([agent], withEmptyConfig)[0].models).toEqual([{ id: 'same', label: 'First' }])
  })

  it('flattens grouped config option choices', () => {
    const groupedBinding = {
      ...binding,
      config_options_json: [{
        id: 'model',
        currentValue: 'model-b',
        options: [
          {
            group: 'group-1',
            name: 'Primary',
            options: [
              { value: 'model-a', name: 'Model A' },
              { value: 'model-b', name: 'Model B' },
            ],
          },
        ],
      }],
    } as ACPSessionBinding
    expect(buildACPModelGroups([agent], groupedBinding)[0].models).toEqual([
      { id: 'model-a', label: 'Model A' },
      { id: 'model-b', label: 'Model B' },
    ])
  })
})

describe('getACPSelectedModelId', () => {
  it('prefers confirmed config, then binding current model, then SDK current model', () => {
    expect(getACPSelectedModelId(binding)).toBe('config-current')
    expect(getACPSelectedModelId({ ...binding, config_options_json: [] })).toBe('bound-current')
    expect(getACPSelectedModelId({ ...binding, config_options_json: [], current_model: null })).toBe('session-current')
  })

  it('returns an explicit default for a bound agent with no reported model, or empty for native', () => {
    expect(getACPSelectedModelId({ ...binding, config_options_json: [], current_model: null, models_json: {} }))
      .toBe(ACP_DEFAULT_MODEL_ID)
    expect(getACPSelectedModelId(null)).toBe('')
  })
})
