import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Bot, Cat, Check, ChevronDown, Plus, Sparkles, Unlink } from 'lucide-react'
import { bindChannelConversationAgent, type ChannelConversationSummary } from '@/api/channels'
import { createAgentIdentity } from '@/api/living-agent'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { toast } from '@/lib/notifications'
import { workspaceQueryKey } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import type {
  AgentIdentitySummary,
  CompanionStyle,
  PersonaArchetype,
} from '@/types/living-agent'

const ARCHETYPE_OPTIONS: Array<{ value: PersonaArchetype; label: string; style: CompanionStyle; desc: string }> = [
  { value: 'mischievous', label: '俏皮好奇', style: 'humorous', desc: '主动探索、日常陪伴、幽默毒舌' },
  { value: 'gentle_observer', label: '稳重细腻', style: 'gentle', desc: '稳重、理性、克制且有温度' },
  { value: 'tsundere_cat', label: '傲娇犀利', style: 'sharp', desc: '嘴硬心软、一针见血、重实效' },
  { value: 'explorer', label: '探险家', style: 'humorous', desc: '对新技术与知识可视化充满好奇' },
]

const COLOR_OPTIONS: Array<{ value: string; label: string; badgeClass: string }> = [
  { value: 'amber', label: '暖杏', badgeClass: 'border-amber-500/30 bg-amber-500/15 text-amber-800 dark:text-amber-200' },
  { value: 'violet', label: '雾紫', badgeClass: 'border-violet-500/30 bg-violet-500/15 text-violet-800 dark:text-violet-200' },
  { value: 'emerald', label: '青苔', badgeClass: 'border-emerald-500/30 bg-emerald-500/15 text-emerald-800 dark:text-emerald-200' },
  { value: 'sky', label: '晴空', badgeClass: 'border-sky-500/30 bg-sky-500/15 text-sky-800 dark:text-sky-200' },
]

export function agentBadgeClass(color?: string | null): string {
  const match = COLOR_OPTIONS.find((item) => item.value === color)
  return match?.badgeClass ?? COLOR_OPTIONS[0].badgeClass
}

export function formatBoundChannels(channels: string[]): string {
  if (!channels || channels.length === 0) return '未绑定渠道'
  const labels = channels.map((ch) => (ch === 'wechat' ? translateUi("微信", "WeChat") : ch === 'feishu' ? translateUi("飞书", "Feishu") : ch))
  return labels.join(' · ')
}

interface ChannelAgentSelectorProps {
  workspaceId: string
  conversation: ChannelConversationSummary
  identities: AgentIdentitySummary[]
  onOpenCreate: () => void
}

export function ChannelAgentSelector({
  workspaceId,
  conversation,
  identities,
  onOpenCreate,
}: ChannelAgentSelectorProps) {
  useUiLocale();
  const queryClient = useQueryClient()
  const currentId = conversation.agent_identity_id ?? null
  const currentAgent =
    identities.find((item) => item.id === currentId) ??
    (conversation.agent_identity
      ? {
          id: conversation.agent_identity.id,
          identity_name: conversation.agent_identity.identity_name,
          avatar_color: conversation.agent_identity.avatar_color,
        }
      : null)

  const bindMutation = useMutation({
    mutationFn: (nextAgentId: string | null) =>
      bindChannelConversationAgent(conversation.id, nextAgentId),
    onSuccess: (res) => {
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, 'channel-hub'),
      })
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, 'living-agent-identities'),
      })
      if (res.agent_identity) {
        toast.success(`已将${conversation.platform === 'wechat' ? translateUi("微信", "WeChat") : translateUi("飞书", "Feishu")}绑定到「${res.agent_identity.identity_name}」`)
      } else {
        toast.success(`已解除绑定，${conversation.platform === 'wechat' ? translateUi("微信", "WeChat") : translateUi("飞书", "Feishu")}将使用普通专业助手`)
      }
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : '更新渠道智能体绑定失败')
    },
  })

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button
          className="h-8 gap-1.5 px-2.5 text-xs"
          data-testid="channel-agent-selector"
          disabled={bindMutation.isPending}
          size="sm"
          type="button"
          variant="outline"
        >
          {currentAgent ? (
            <>
              <span
                className={cn(
                  'inline-flex size-4 items-center justify-center rounded border',
                  agentBadgeClass(currentAgent.avatar_color),
                )}
              >
                <Cat className="size-3" />
              </span>
              <span className="max-w-[96px] truncate font-medium">{currentAgent.identity_name}</span>
            </>
          ) : (
            <>
              <Bot className="size-3.5 text-muted-foreground" />
              <span className="text-muted-foreground">普通专业助手</span>
            </>
          )}
          <ChevronDown className="size-3 text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <div className="px-2 py-1.5 text-[11px] font-medium text-muted-foreground">
          选择此渠道绑定的智能体
        </div>
        <DropdownMenuItem
          data-testid="bind-agent-option-none"
          onClick={() => bindMutation.mutate(null)}
        >
          <Bot className="mr-2 size-3.5 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium">普通专业助手（不绑定小猫）</div>
            <div className="text-[11px] text-muted-foreground">与 LearnGraph 普通对话一致的专业风格</div>
          </div>
          {currentId === null ? <Check className="ml-2 size-3.5 text-primary" /> : null}
        </DropdownMenuItem>
        {identities.length > 0 ? <DropdownMenuSeparator /> : null}
        {identities.map((agent) => {
          const selected = currentId === agent.id
          return (
            <DropdownMenuItem
              data-testid={`bind-agent-option-${agent.id}`}
              key={agent.id}
              onClick={() => bindMutation.mutate(agent.id)}
            >
              <span
                className={cn(
                  'mr-2 inline-flex size-5 shrink-0 items-center justify-center rounded border',
                  agentBadgeClass(agent.avatar_color),
                )}
              >
                <Cat className="size-3" />
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-xs font-medium">{agent.identity_name}</div>
                <div className="truncate text-[11px] text-muted-foreground">
                  {formatBoundChannels(agent.bound_channels)}
                </div>
              </div>
              {selected ? <Check className="ml-2 size-3.5 text-primary" /> : null}
            </DropdownMenuItem>
          )
        })}
        <DropdownMenuSeparator />
        <DropdownMenuItem data-testid="create-new-agent-option" onClick={onOpenCreate}>
          <Plus className="mr-2 size-3.5" />
          <span className="text-xs font-medium">新建独立小猫智能体</span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

interface MyAgentsSidebarSectionProps {
  identities: AgentIdentitySummary[]
  onOpenCreate: () => void
}

export function MyAgentsSidebarSection({
  identities,
  onOpenCreate,
}: MyAgentsSidebarSectionProps) {
  useUiLocale();
  return (
    <div className="shrink-0 border-t border-border px-3 py-2.5" data-testid="channel-my-agents-section">
      <div className="mb-1.5 flex items-center justify-between">
        <span className="text-[11px] font-medium text-muted-foreground">
          我的智能体 · {identities.length}
        </span>
        <Button
          aria-label="新建智能体"
          className="h-6 gap-1 px-1.5 text-[11px]"
          data-testid="create-agent-sidebar-btn"
          onClick={onOpenCreate}
          size="sm"
          type="button"
          variant="ghost"
        >
          <Plus className="size-3" />
          {translateUi("新建", "New")}
        </Button>
      </div>
      {identities.length === 0 ? (
        <p className="text-[11px] text-muted-foreground">
          暂未创建陪伴小猫，渠道默认使用普通专业助手。
        </p>
      ) : (
        <ul className="space-y-1">
          {identities.map((agent) => (
            <li
              className="flex items-center justify-between gap-2 rounded-md border border-border/60 bg-muted/20 px-2 py-1.5"
              data-testid={`agent-identity-row-${agent.id}`}
              key={agent.id}
            >
              <div className="flex min-w-0 items-center gap-2">
                <span
                  className={cn(
                    'inline-flex size-6 shrink-0 items-center justify-center rounded-md border',
                    agentBadgeClass(agent.avatar_color),
                  )}
                >
                  <Cat className="size-3.5" />
                </span>
                <div className="min-w-0">
                  <div className="truncate text-xs font-medium text-foreground">
                    {agent.identity_name}
                  </div>
                  <div className="truncate text-[10px] text-muted-foreground">
                    {formatBoundChannels(agent.bound_channels)}
                  </div>
                </div>
              </div>
              {agent.bound_channels.length === 0 ? (
                <Unlink className="size-3 shrink-0 text-muted-foreground/70" />
              ) : (
                <Sparkles className="size-3 shrink-0 text-amber-600 dark:text-amber-400" />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

interface CreateAgentIdentityDialogProps {
  workspaceId: string
  open: boolean
  onOpenChange: (open: boolean) => void
  defaultBindConversationId?: string | null
}

export function CreateAgentIdentityDialog({
  workspaceId,
  open,
  onOpenChange,
  defaultBindConversationId,
}: CreateAgentIdentityDialogProps) {
  useUiLocale();
  const queryClient = useQueryClient()
  const [name, setName] = useState('')
  const [callname, setCallname] = useState('主人')
  const [archetype, setArchetype] = useState<PersonaArchetype>('mischievous')
  const [avatarColor, setAvatarColor] = useState('amber')
  const [bio, setBio] = useState('')

  const createMutation = useMutation({
    mutationFn: async () => {
      const preset = ARCHETYPE_OPTIONS.find((item) => item.value === archetype) ?? ARCHETYPE_OPTIONS[0]
      const created = await createAgentIdentity({
        identity_name: name.trim(),
        user_callname: callname.trim() || '主人',
        persona_archetype: archetype,
        companion_style: preset.style,
        avatar_color: avatarColor,
        bio_text: bio.trim() || undefined,
      })
      if (defaultBindConversationId) {
        await bindChannelConversationAgent(defaultBindConversationId, created.id)
      }
      return created
    },
    onSuccess: (created) => {
      setName('')
      setBio('')
      onOpenChange(false)
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, 'living-agent-identities'),
      })
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, 'channel-hub'),
      })
      toast.success(`已创建独立智能体「${created.identity_name}」`)
    },
    onError: (err: unknown) => {
      toast.error(err instanceof Error ? err.message : '创建智能体失败')
    },
  })

  return (
    <Dialog onOpenChange={onOpenChange} open={open}>
      <DialogContent className="max-w-md" data-testid="create-agent-identity-dialog">
        <DialogHeader>
          <DialogTitle>新建渠道智能体</DialogTitle>
          <DialogDescription>
            独立配置名字、人格与记忆，仅作用于绑定的微信/飞书渠道，不影响普通对话的专业助手体验。
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-3 pt-1">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">智能体名称</label>
              <Input
                data-testid="new-agent-name-input"
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：团子 / 墨墨"
                value={name}
              />
            </div>
            <div className="space-y-1">
              <label className="text-xs font-medium text-foreground">对你的称呼</label>
              <Input
                onChange={(e) => setCallname(e.target.value)}
                placeholder="例如：主人 / 同学"
                value={callname}
              />
            </div>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">人格底色</label>
            <div className="grid grid-cols-2 gap-2">
              {ARCHETYPE_OPTIONS.map((opt) => (
                <button
                  className={cn(
                    'rounded-md border px-2.5 py-2 text-left transition-colors',
                    archetype === opt.value
                      ? 'border-primary bg-primary/8 text-foreground'
                      : 'border-border bg-background text-muted-foreground hover:bg-muted/40',
                  )}
                  key={opt.value}
                  onClick={() => setArchetype(opt.value)}
                  type="button"
                >
                  <div className="text-xs font-medium text-foreground">{opt.label}</div>
                  <div className="mt-0.5 text-[11px] leading-snug">{opt.desc}</div>
                </button>
              ))}
            </div>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">标识色调</label>
            <div className="flex items-center gap-2">
              {COLOR_OPTIONS.map((c) => (
                <button
                  className={cn(
                    'rounded-md border px-2.5 py-1 text-xs font-medium transition-all',
                    c.badgeClass,
                    avatarColor === c.value ? 'ring-2 ring-primary ring-offset-1' : 'opacity-75 hover:opacity-100',
                  )}
                  key={c.value}
                  onClick={() => setAvatarColor(c.value)}
                  type="button"
                >
                  {c.label}
                </button>
              ))}
            </div>
          </div>
          <div className="space-y-1">
            <label className="text-xs font-medium text-foreground">简介（可选）</label>
            <Textarea
              className="min-h-[64px] resize-none text-xs"
              onChange={(e) => setBio(e.target.value)}
              placeholder="描述它的性格、兴趣或表达偏好…"
              value={bio}
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button onClick={() => onOpenChange(false)} size="sm" type="button" variant="outline">
              {translateUi("取消", "Cancel")}
            </Button>
            <Button
              data-testid="confirm-create-agent-btn"
              disabled={!name.trim() || createMutation.isPending}
              onClick={() => createMutation.mutate()}
              size="sm"
              type="button"
            >
              创建智能体
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
