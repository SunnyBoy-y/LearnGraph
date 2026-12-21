import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ListFilter, Plus, Radar, ShieldCheck, ShieldOff, Trash2, PlugZap } from 'lucide-react'
import {
  approveACPAgent,
  createACPAgent,
  deleteACPAgent,
  detectLocalACPAgents,
  discoverACPAgentModels,
  listACPAgents,
  probeACPAgent,
  revokeACPAgent,
  updateACPAgent,
  type ACPAgent,
  type ACPAgentModels,
  type ACPDetectedAgent,
} from '@/api/acp'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Switch } from '@/components/ui/switch'
import { useAuth } from '@/features/auth/auth-context-value'
import { useI18n } from '@/lib/i18n'
import { workspaceQueryKey } from '@/lib/query-keys'
import { SettingsSection } from './settings-primitives'

function cachedModelCatalog(agent: ACPAgent): Omit<ACPAgentModels, 'agent_id'> | null {
  const cached = agent.capabilities_json?.session_models
  if (!cached || typeof cached !== 'object' || !('models' in cached) || !Array.isArray(cached.models)) return null
  return {
    current_model: 'current_model' in cached && typeof cached.current_model === 'string' ? cached.current_model : null,
    models: cached.models.filter((model): model is { id: string; name: string } =>
      Boolean(model && typeof model === 'object' && typeof model.id === 'string' && typeof model.name === 'string'),
    ),
  }
}

export function ACPAgentsSettings({ embedded = false }: { embedded?: boolean } = {}) {
  const { tx } = useI18n()
  const { workspaceId } = useAuth()
  const queryClient = useQueryClient()
  const queryKey = workspaceQueryKey(workspaceId, 'acp-agents')

  const [detected, setDetected] = useState<ACPDetectedAgent[]>([])
  const [showForm, setShowForm] = useState(false)
  const [agentKey, setAgentKey] = useState('')
  const [displayName, setDisplayName] = useState('')
  const [command, setCommand] = useState('')
  const [argsText, setArgsText] = useState('')
  const [defaultCwd, setDefaultCwd] = useState('')
  const [statusMessage, setStatusMessage] = useState<string | null>(null)
  const [errorMessage, setErrorMessage] = useState<string | null>(null)

  const agentsQuery = useQuery({
    queryKey,
    queryFn: () => listACPAgents(),
    enabled: Boolean(workspaceId),
  })

  const refresh = () => queryClient.invalidateQueries({ queryKey })

  const detectMutation = useMutation({
    mutationFn: () => detectLocalACPAgents(),
    onSuccess: (items) => {
      setDetected(items)
      setErrorMessage(null)
      setStatusMessage(
        items.length > 0
          ? tx(`检测到${items.length}个本机代理`, `Detected ${items.length} local agent(s)`)
          : tx('未检测到本机ACP代理', 'No local ACP agents found'),
      )
    },
    onError: (err: Error) => setErrorMessage(err.message),
  })

  const createMutation = useMutation({
    mutationFn: (payload: Parameters<typeof createACPAgent>[0]) => createACPAgent(payload),
    onSuccess: () => {
      setErrorMessage(null)
      setShowForm(false)
      setAgentKey('')
      setDisplayName('')
      setCommand('')
      setArgsText('')
      setDefaultCwd('')
      void refresh()
    },
    onError: (err: Error) => setErrorMessage(err.message),
  })

  const approveMutation = useMutation({
    mutationFn: (id: string) => approveACPAgent(id),
    onSuccess: () => void refresh(),
    onError: (err: Error) => setErrorMessage(err.message),
  })

  const revokeMutation = useMutation({
    mutationFn: (id: string) => revokeACPAgent(id),
    onSuccess: () => void refresh(),
    onError: (err: Error) => setErrorMessage(err.message),
  })

  const probeMutation = useMutation({
    mutationFn: (id: string) => probeACPAgent(id),
    onSuccess: (result) => {
      setErrorMessage(null)
      const name = result.agent_info?.name ?? 'ACP'
      const version = result.agent_info?.version ?? ''
      setStatusMessage(`${name} ${version}`.trim())
      void refresh()
    },
    onError: (err: Error) => {
      setErrorMessage(err.message)
      void refresh()
    },
  })

  const updateMutation = useMutation({
    mutationFn: ({ id, patch }: { id: string; patch: Parameters<typeof updateACPAgent>[1] }) =>
      updateACPAgent(id, patch),
    onSuccess: () => void refresh(),
    onError: (err: Error) => setErrorMessage(err.message),
  })

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteACPAgent(id),
    onSuccess: () => void refresh(),
    onError: (err: Error) => setErrorMessage(err.message),
  })

  const agents = agentsQuery.data ?? []
  const existingKeys = new Set(agents.map((a) => a.agent_key))

  const handleManualCreate = (event: React.FormEvent) => {
    event.preventDefault()
    const cmdParts = command.trim().split(/\s+/).filter(Boolean)
    const argParts = argsText.trim().split(/\s+/).filter(Boolean)
    if (!agentKey.trim() || !displayName.trim() || cmdParts.length === 0) return
    createMutation.mutate({
      agent_key: agentKey.trim(),
      display_name: displayName.trim(),
      command: cmdParts,
      args: argParts,
      default_cwd: defaultCwd.trim() || null,
    })
  }

  return (
    <SettingsSection
      title={embedded ? undefined : tx('ACP 接入', 'ACP connections')}
      description={tx('审批并获取模型后，在对话模型选择器中选择该代理提供的模型。', 'Approve the agent and fetch its models, then select them in the conversation model picker.')}
    >
      <div className="space-y-4">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={detectMutation.isPending}
            onClick={() => detectMutation.mutate()}
          >
            <Radar className="mr-1.5 size-4" />
            {tx('探测本机CLI', 'Detect local CLI')}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => setShowForm((v) => !v)}
          >
            <Plus className="mr-1.5 size-4" />
            {tx('新增代理', 'Add agent')}
          </Button>
          {statusMessage ? (
            <span className="text-xs text-muted-foreground">{statusMessage}</span>
          ) : null}
        </div>

        {errorMessage ? (
          <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
            {errorMessage}
          </div>
        ) : null}

        {detected.length > 0 ? (
          <div className="space-y-2 rounded-lg border border-border bg-muted/20 p-3">
            {detected.map((item) => {
              const added = existingKeys.has(item.agent_key)
              return (
                <div key={item.agent_key} className="flex items-center justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-sm font-medium">{item.display_name}</div>
                    <div className="truncate font-mono text-xs text-muted-foreground">
                      {[...item.command, ...item.args].join(' ')}
                    </div>
                  </div>
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={added || createMutation.isPending}
                    onClick={() =>
                      createMutation.mutate({
                        agent_key: item.agent_key,
                        display_name: item.display_name,
                        command: item.command,
                        args: item.args,
                      })
                    }
                  >
                    {added ? tx('已添加', 'Added') : tx('添加', 'Add')}
                  </Button>
                </div>
              )
            })}
          </div>
        ) : null}

        {showForm ? (
          <form onSubmit={handleManualCreate} className="grid gap-3 rounded-lg border border-border bg-card p-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="acp-agent-key">{tx('标识', 'Key')}</Label>
              <Input id="acp-agent-key" value={agentKey} onChange={(e) => setAgentKey(e.target.value)} required />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="acp-display-name">{tx('名称', 'Display name')}</Label>
              <Input id="acp-display-name" value={displayName} onChange={(e) => setDisplayName(e.target.value)} required />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="acp-command">{tx('命令', 'Command')}</Label>
              <Input id="acp-command" value={command} onChange={(e) => setCommand(e.target.value)} required />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="acp-args">{tx('参数', 'Args')}</Label>
              <Input id="acp-args" value={argsText} onChange={(e) => setArgsText(e.target.value)} />
            </div>
            <div className="space-y-1.5 sm:col-span-2">
              <Label htmlFor="acp-cwd">{tx('默认目录', 'Default directory')}</Label>
              <Input id="acp-cwd" value={defaultCwd} onChange={(e) => setDefaultCwd(e.target.value)} />
            </div>
            <div className="flex justify-end gap-2 sm:col-span-2">
              <Button type="button" variant="ghost" size="sm" onClick={() => setShowForm(false)}>
                {tx('取消', 'Cancel')}
              </Button>
              <Button type="submit" size="sm" disabled={createMutation.isPending}>
                {tx('保存', 'Save')}
              </Button>
            </div>
          </form>
        ) : null}

        <div className="space-y-3">
          {agentsQuery.isPending ? (
            <p role="status" className="text-xs text-muted-foreground">{tx('正在加载 ACP 接入…', 'Loading ACP connections…')}</p>
          ) : agentsQuery.isError ? (
            <p role="alert" className="text-xs text-destructive">{agentsQuery.error.message}</p>
          ) : agents.length === 0 ? (
            <p className="text-xs text-muted-foreground">{tx('尚未配置 ACP 接入，请探测本机 CLI 或手动新增代理。', 'No ACP connections configured. Detect a local CLI or add an agent manually.')}</p>
          ) : null}
          {agents.map((agent) => (
            <ACPAgentCard
              key={agent.id}
              agent={agent}
              onApprove={() => approveMutation.mutate(agent.id)}
              onRevoke={() => revokeMutation.mutate(agent.id)}
              onProbe={() => probeMutation.mutate(agent.id)}
              onDelete={() => deleteMutation.mutate(agent.id)}
              onToggle={(patch) => updateMutation.mutate({ id: agent.id, patch })}
              probing={probeMutation.isPending && probeMutation.variables === agent.id}
            />
          ))}
        </div>
      </div>
    </SettingsSection>
  )
}

function ACPAgentCard({
  agent,
  probing,
  onApprove,
  onRevoke,
  onProbe,
  onDelete,
  onToggle,
}: {
  agent: ACPAgent
  probing: boolean
  onApprove: () => void
  onRevoke: () => void
  onProbe: () => void
  onDelete: () => void
  onToggle: (patch: Parameters<typeof updateACPAgent>[1]) => void
}) {
  const { tx } = useI18n()
  const { workspaceId } = useAuth()
  const queryClient = useQueryClient()
  const approved = agent.launch_status === 'approved'
  const modelCatalog = cachedModelCatalog(agent)
  const discoverModels = useMutation({
    mutationFn: () => discoverACPAgentModels(agent.id, { noRetry: true }),
    onSuccess: (result) => {
      const queryKey = workspaceQueryKey(workspaceId, 'acp-agents')
      queryClient.setQueryData<ACPAgent[]>(queryKey, (current) => current?.map((item) => item.id === agent.id ? {
        ...item,
        capabilities_json: { ...item.capabilities_json, session_models: { models: result.models, current_model: result.current_model } },
      } : item))
      void queryClient.invalidateQueries({ queryKey })
    },
  })
  const caps = agent.capabilities_json?.agent_capabilities
  const supportsHttpMcp = Boolean(caps?.mcpCapabilities?.http ?? caps?.mcp_capabilities?.http)
  const serverInfo = agent.capabilities_json?.agent_info
  const statusLabel =
    agent.launch_status === 'approved'
      ? tx('已审批', 'Approved')
      : agent.launch_status === 'revoked'
        ? tx('已撤回', 'Revoked')
        : tx('未审批', 'Unapproved')

  return (
    <div className="space-y-3 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-medium">{agent.display_name}</span>
            <Badge variant={approved ? 'default' : 'secondary'}>{statusLabel}</Badge>
            {supportsHttpMcp ? <Badge variant="outline">HTTP MCP</Badge> : null}
            {serverInfo?.version ? (
              <span className="text-xs text-muted-foreground">{serverInfo.version}</span>
            ) : null}
          </div>
          <div className="truncate font-mono text-xs text-muted-foreground">
            {[...agent.command, ...agent.args].join(' ')}
          </div>
          {agent.last_error ? (
            <div className="text-xs text-destructive">{agent.last_error}</div>
          ) : null}
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {approved ? (
            <Button type="button" variant="outline" size="sm" onClick={onRevoke}>
              <ShieldOff className="mr-1 size-3.5" />
              {tx('撤回', 'Revoke')}
            </Button>
          ) : (
            <Button type="button" variant="default" size="sm" onClick={onApprove}>
              <ShieldCheck className="mr-1 size-3.5" />
              {tx('审批', 'Approve')}
            </Button>
          )}
          <Button type="button" variant="outline" size="sm" disabled={!approved || probing} onClick={onProbe}>
            <PlugZap className="mr-1 size-3.5" />
            {tx('探测连接', 'Probe')}
          </Button>
          <Button type="button" variant="ghost" size="icon-sm" aria-label={tx('删除', 'Delete')} onClick={onDelete}>
            <Trash2 className="size-4 text-muted-foreground" />
          </Button>
        </div>
      </div>

      <div className="space-y-2 border-t border-border/60 pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-medium">{tx('可用模型', 'Available models')}</span>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={!approved || !agent.enabled || discoverModels.isPending}
            onClick={() => discoverModels.mutate()}
          >
            <ListFilter className="mr-1 size-3.5" />
            {discoverModels.isPending ? tx('正在获取…', 'Fetching…') : tx('获取模型', 'Fetch models')}
          </Button>
        </div>
        {discoverModels.isError ? (
          <p role="alert" className="text-xs text-destructive">
            {tx('获取模型失败：', 'Failed to fetch models: ')}{discoverModels.error.message}
          </p>
        ) : null}
        {modelCatalog && modelCatalog.models.length > 0 ? (
          <>
            {discoverModels.isError ? <p className="text-xs text-muted-foreground">{tx('以下为上次获取的模型。', 'Showing previously fetched models.')}</p> : null}
            <ul aria-label={tx('可用模型', 'Available models')} className="divide-y divide-border/60 rounded-md border border-border/60 px-3">
              {modelCatalog.models.map((model) => (
                <li key={model.id} className="flex flex-wrap items-center justify-between gap-2 py-2 text-xs">
                  <div className="min-w-0">
                    <div className="break-words font-medium">{model.name}</div>
                    {model.name !== model.id ? <div className="break-all font-mono text-muted-foreground">{model.id}</div> : null}
                  </div>
                  {modelCatalog.current_model === model.id ? <Badge variant="secondary">{tx('代理当前模型', 'Agent current model')}</Badge> : null}
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p className="text-xs text-muted-foreground">
            {!approved || !agent.enabled
              ? tx('请先审批并启用代理，再获取模型列表。', 'Approve and enable the agent before fetching its models.')
              : modelCatalog
                ? tx('代理未返回可选择的模型，请检查代理配置后重试。', 'The agent returned no selectable models. Check its configuration and try again.')
                : tx('尚未获取模型，点击“获取模型”读取代理实际提供的模型。', 'No models fetched yet. Fetch the models offered by this agent.')}
          </p>
        )}
      </div>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 border-t border-border/60 pt-3">
        <label className="flex items-center gap-2 text-xs">
          <Switch
            checked={agent.inject_learngraph_mcp}
            onCheckedChange={(checked) => onToggle({ inject_learngraph_mcp: checked })}
          />
          <span>{tx('注入LearnGraph内置MCP', 'Inject LearnGraph MCP')}</span>
        </label>
        <label className="flex items-center gap-2 text-xs">
          <Switch
            checked={agent.passthrough_external_mcp}
            onCheckedChange={(checked) => onToggle({ passthrough_external_mcp: checked })}
          />
          <span>{tx('透传已授权外部MCP', 'Passthrough external MCP')}</span>
        </label>
        <label className="flex items-center gap-2 text-xs">
          <Switch
            checked={agent.enabled}
            onCheckedChange={(checked) => onToggle({ enabled: checked })}
          />
          <span>{tx('启用', 'Enabled')}</span>
        </label>
      </div>
    </div>
  )
}
