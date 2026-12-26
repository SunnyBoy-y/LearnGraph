import { useState } from 'react'
import { Folder, Square } from 'lucide-react'
import type { ACPAgent, ACPSessionBinding } from '@/api/acp'
import { Button } from '@/components/ui/button'
import { Progress } from '@/components/ui/progress'
import { Spinner } from '@/components/ui/spinner'
import { useI18n } from '@/lib/i18n'

const NATIVE_ENGINE = '__learngraph__'

function basename(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts[parts.length - 1] ?? path
}

export function ACPSessionBar({
  agents,
  binding,
  isStreaming,
  attaching,
  attachingAgentId,
  error,
  onSelectAgent,
  onDetach,
  onUpdateConfig,
  onChangeCwd,
  onCancel,
  showEngine = true,
  showModel = true,
}: {
  agents: ACPAgent[]
  binding: ACPSessionBinding | null
  isStreaming: boolean
  attaching: boolean
  attachingAgentId?: string | null
  error: string | null
  onSelectAgent: (agentId: string) => void
  onDetach: () => void
  onUpdateConfig: (patch: { mode_id?: string | null; config_id?: string | null; value?: string | null }) => void
  onChangeCwd?: (cwd: string) => void
  onCancel: () => void
  showEngine?: boolean
  showModel?: boolean
}) {
  const { tx } = useI18n()
  const [editingCwd, setEditingCwd] = useState(false)
  const [cwdDraft, setCwdDraft] = useState('')

  if (agents.length === 0 && !binding) {
    return null
  }

  const selectedEngine = (attaching && attachingAgentId) ? attachingAgentId : (binding?.acp_agent_id ?? NATIVE_ENGINE)
  const configOptions = (binding?.config_options_json ?? []).filter(
    (option) => showModel || (option.id !== 'model' && option.category !== 'model'),
  )
  const fallbackModes =
    !configOptions.some((opt) => opt.id === 'mode' || opt.category === 'mode')
      ? (binding?.modes_json?.availableModes ?? [])
      : []

  const used = binding?.usage_json?.used ?? 0
  const size = binding?.usage_json?.size ?? 0
  const usagePct = size > 0 ? Math.min(100, Math.round((used / size) * 100)) : 0

  return (
    <div className="mb-1.5 flex flex-wrap items-center gap-2 rounded-lg border border-border/80 bg-card/90 px-2.5 py-1.5 text-xs">
      {showEngine ? <select
        aria-label={tx('会话引擎', 'Session engine')}
        className="h-6 rounded border border-border bg-background px-2 text-xs font-medium outline-none focus-visible:ring-1 focus-visible:ring-ring"
        value={selectedEngine}
        disabled={attaching || isStreaming}
        onChange={(e) => {
          const val = e.target.value
          if (val === NATIVE_ENGINE) onDetach()
          else onSelectAgent(val)
        }}
      >
        <option value={NATIVE_ENGINE}>LearnGraph</option>
        {agents.map((agent) => (
          <option key={agent.id} value={agent.id}>
            {agent.display_name}
          </option>
        ))}
      </select> : null}

      {attaching ? (
        <span
          role="status"
          aria-live="polite"
          className="inline-flex items-center gap-1 text-[11px] text-muted-foreground"
        >
          <Spinner aria-hidden="true" className="size-3.5 shrink-0" />
          <span>{tx('连接中…', 'Connecting…')}</span>
        </span>
      ) : null}

      {binding ? (
        <>
          {configOptions.map((option) => (
            <select
              key={option.id}
              aria-label={option.name}
              className="h-6 rounded border border-border bg-background px-2 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
              value={option.currentValue}
              disabled={attaching || isStreaming}
              onChange={(e) =>
                onUpdateConfig({ config_id: option.id, value: e.target.value })
              }
            >
              {(option.options ?? []).map((choice, idx) =>
                Array.isArray(choice.options) && choice.options.length > 0 ? (
                  <optgroup key={`${option.id}-group-${idx}-${choice.name}`} label={choice.name}>
                    {choice.options.map((nested) =>
                      nested.value ? (
                        <option key={nested.value} value={nested.value}>
                          {nested.name}
                        </option>
                      ) : null,
                    )}
                  </optgroup>
                ) : choice.value ? (
                  <option key={choice.value} value={choice.value}>
                    {choice.name}
                  </option>
                ) : null,
              )}
            </select>
          ))}

          {fallbackModes.length > 0 ? (
            <select
              aria-label={tx('模式', 'Mode')}
              className="h-6 rounded border border-border bg-background px-2 text-xs outline-none focus-visible:ring-1 focus-visible:ring-ring"
              value={
                fallbackModes.some((mode) => mode.id === binding.current_mode)
                  ? binding.current_mode!
                  : fallbackModes[0].id
              }
              disabled={attaching || isStreaming}
              onChange={(e) => onUpdateConfig({ mode_id: e.target.value })}
            >
              {fallbackModes.map((mode) => (
                <option key={mode.id} value={mode.id}>
                  {mode.name}
                </option>
              ))}
            </select>
          ) : null}

          {editingCwd && onChangeCwd ? (
            <input
              type="text"
              aria-label={tx('工作目录', 'Working directory')}
              className="h-6 w-52 rounded border border-border bg-background px-1.5 font-mono text-[11px] outline-none focus-visible:ring-1 focus-visible:ring-ring"
              autoFocus
              value={cwdDraft}
              onChange={(e) => setCwdDraft(e.target.value)}
              onBlur={() => setEditingCwd(false)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setEditingCwd(false)
                  return
                }
                if (e.key === 'Enter') {
                  e.preventDefault()
                  const next = cwdDraft.trim()
                  setEditingCwd(false)
                  if (next && next !== binding.cwd) {
                    onChangeCwd(next)
                  }
                }
              }}
            />
          ) : onChangeCwd ? (
            <button
              type="button"
              className="inline-flex max-w-[140px] items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 text-[11px] text-muted-foreground hover:bg-muted disabled:opacity-50"
              title={binding.cwd}
              disabled={attaching || isStreaming}
              onClick={() => {
                setCwdDraft(binding.cwd)
                setEditingCwd(true)
              }}
            >
              <Folder className="size-3 shrink-0" />
              <span className="truncate">{basename(binding.cwd)}</span>
            </button>
          ) : (
            <span
              className="inline-flex max-w-[140px] items-center gap-1 rounded bg-muted/60 px-1.5 py-0.5 text-[11px] text-muted-foreground"
              title={binding.cwd}
            >
              <Folder className="size-3 shrink-0" />
              <span className="truncate">{basename(binding.cwd)}</span>
            </span>
          )}

          {size > 0 ? (
            <div className="ml-auto flex items-center gap-1.5" title={`${used} / ${size}`}>
              <Progress value={usagePct} className="h-1.5 w-16" />
              <span className="tabular-nums text-[11px] text-muted-foreground">{usagePct}%</span>
            </div>
          ) : (
            <div className="ml-auto" />
          )}

          {isStreaming ? (
            <Button type="button" variant="outline" size="sm" className="h-6 px-2 text-xs" onClick={onCancel}>
              <Square className="mr-1 size-3" />
              {tx('停止', 'Stop')}
            </Button>
          ) : null}
        </>
      ) : null}

      {error ? <span className="w-full truncate text-[11px] text-destructive">{error}</span> : null}
    </div>
  )
}
