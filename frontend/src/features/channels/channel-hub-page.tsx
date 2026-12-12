import { getLocale as uiLocale } from '@/lib/i18n'
import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent, type MouseEvent, type TouchEvent } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertCircle,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  ArrowUpRight,
  Bot,
  Check,
  CheckCheck,
  ChevronDown,
  Clock,
  Copy,
  FileText,
  Info,
  LoaderCircle,
  Menu,
  MessageCircle,
  Mic,
  MoreHorizontal,
  Paperclip,
  Plus,
  Quote,
  RefreshCw,
  Search,
  Send,
  Settings2,
  SquareCheck,
  Trash2,
  X,
} from 'lucide-react'
import {
  deleteChannelHubConversation,
  listChannelHubConversations,
  listChannelHubMessages,
  retryChannelHubMessage,
  sendChannelHubMessage,
  type ChannelConversationSummary,
  type ChannelMessageItem,
  type ChannelHubMessagesResponse,
} from '@/api/channels'
import { listAgentIdentities } from '@/api/living-agent'
import { uploadFile } from '@/api/files'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Input } from '@/components/ui/input'
import { Textarea } from '@/components/ui/textarea'
import { DictationBar } from '@/components/chat/dictation-bar'
import { CompactModelPicker } from '@/components/shared/compact-model-picker'
import { useAuth } from '@/features/auth/auth-context-value'
import { useExperimentalFeatures } from '@/features/settings/use-experimental-features'
import { IMChannelsSettings } from '@/features/settings/im-channels-settings'
import { useComposerDictation } from '@/hooks/use-composer-dictation'
import { useListSelection } from '@/lib/list-selection'
import { toast } from '@/lib/notifications'
import { workspaceQueryKey } from '@/lib/query-keys'
import { cn } from '@/lib/utils'
import { ChannelTasksDialog } from './channel-tasks-dialog'
import { ChannelAttachmentPart } from './channel-attachment-part'
import { channelAnswerParts, channelAttachmentParts, ChannelMessageContent } from './channel-message-content'
import {
  ChannelAgentSelector,
  CreateAgentIdentityDialog,
  MyAgentsSidebarSection,
} from './channel-agent-manager'
import {
  extractReplyPreview,
  formatCompactListTime,
  formatExactTime,
  groupChannelMessages,
  isAbnormalDeliveryStatus,
  splitMentions,
  type GroupedChannelMessage,
} from './channel-hub-model'

interface PendingAttachment {
  file_id: string
  filename: string
  mime_type?: string | null
}

interface ContextMenuState {
  message: ChannelMessageItem
  sourceHref: string | null
  x: number
  y: number
}

interface QuotedDraft {
  messageId: string
  senderLabel: string
  text: string
}

function PlatformAvatar({ platform }: { platform: string }) {
  const isWeChat = platform === 'wechat'
  return (
    <div
      className={cn(
        'flex size-8 shrink-0 items-center justify-center rounded-lg border',
        isWeChat
          ? 'border-emerald-500/25 bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
          : 'border-sky-500/25 bg-sky-500/12 text-sky-700 dark:text-sky-300',
      )}
    >
      {isWeChat ? <MessageCircle className="size-4" /> : <Send className="size-4" />}
    </div>
  )
}

function ConnectionDot({ conv }: { conv: ChannelConversationSummary }) {
  const tone = conv.session_expired
    ? 'bg-rose-500'
    : conv.connected
      ? 'bg-emerald-500'
      : conv.connection_status === 'retrying'
        ? 'bg-amber-500'
        : 'bg-muted-foreground/40'
  return <span className={cn('inline-block size-2 shrink-0 rounded-full', tone)} />
}

function connectionStatusText(conv: ChannelConversationSummary): string {
  if (conv.session_expired) return '登录已失效 · 请重新扫码'
  if (conv.connected) return '已连接 · 实时同步'
  if (conv.connection_status === 'retrying') return '重连中…'
  if (!conv.bound) return '未绑定 · 仅查看历史记录'
  return translateUi("未连接", "Disconnected")
}

function deliveryStatusLabel(status: string): string {
  if (status === 'pending') return translateUi("排队中", "Queued")
  if (status === 'sending') return '发送中'
  if (status === 'delivered') return '已送达'
  if (status === 'partial_failed') return '部分失败'
  if (status === 'failed') return '发送失败'
  return '平台已接受'
}

function DeliveryStatusBadge({
  message,
  onRetry,
  retrying,
  showRetryButton = true,
  suffix,
}: {
  message: ChannelMessageItem
  onRetry: (messageId: string) => void
  retrying: boolean
  showRetryButton?: boolean
  suffix?: string
}) {
  useUiLocale();
  if (message.direction !== 'outbound') return null
  const status = message.delivery_status
  let icon = <Check className="size-3" />
  const label = deliveryStatusLabel(status)
  let tone = 'text-emerald-700 dark:text-emerald-400'

  if (status === 'pending') {
    icon = <Clock className="size-3" />
    tone = 'text-muted-foreground'
  } else if (status === 'sending') {
    icon = <LoaderCircle className="size-3 animate-spin" />
    tone = 'text-sky-700 dark:text-sky-400'
  } else if (status === 'delivered') {
    icon = <CheckCheck className="size-3" />
  } else if (status === 'partial_failed') {
    icon = <AlertCircle className="size-3" />
    tone = 'text-amber-700 dark:text-amber-400'
  } else if (status === 'failed') {
    icon = <AlertCircle className="size-3" />
    tone = 'text-rose-600 dark:text-rose-400'
  }

  return (
    <span className={cn('inline-flex items-center gap-1 text-[11px]', tone)} title={message.error_message || undefined}>
      {icon}
      <span>{label}</span>
      {suffix ? <span className="text-muted-foreground">· {suffix}</span> : null}
      {message.retry_count > 0 ? <span className="text-muted-foreground">· 已重试 {message.retry_count} 次</span> : null}
      {showRetryButton && message.can_retry ? (
        <button
          className="ml-1 inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px] font-medium text-foreground hover:bg-muted disabled:opacity-50"
          disabled={retrying}
          onClick={() => onRetry(message.id)}
          type="button"
        >
          <RefreshCw className={cn('size-2.5', retrying && 'animate-spin')} />
          {translateUi("重试", "Retry")}
        </button>
      ) : null}
    </span>
  )
}

function RichMessageText({ text }: { text: string }) {
  const segments = useMemo(() => splitMentions(text), [text])
  return (
    <>
      {segments.map((seg, idx) =>
        seg.type === 'mention' ? (
          <span
            className="rounded bg-foreground/[0.07] px-1 py-0.5 font-medium text-foreground"
            key={idx}
          >
            {seg.value}
          </span>
        ) : (
          <span key={idx}>{seg.value}</span>
        ),
      )}
    </>
  )
}

function MessageSourceHeader({
  item,
}: {
  item: GroupedChannelMessage
}) {
  const { source } = item
  if (!source.showHeader) return null

  const icon =
    source.kind === 'scheduled_task' ? (
      <Clock className="size-3 shrink-0" />
    ) : (
      <MessageCircle className="size-3 shrink-0" />
    )

  if (source.href) {
    return (
      <Link
        className="mb-1 inline-flex items-center gap-1 px-0.5 text-[11px] text-muted-foreground transition-colors hover:text-foreground"
        data-testid="channel-source-link"
        to={source.href}
      >
        {icon}
        <span className="truncate">{source.label}</span>
        <ArrowUpRight className="size-3 shrink-0" />
      </Link>
    )
  }

  return (
    <span className="mb-1 inline-flex items-center gap-1 px-0.5 text-[11px] text-muted-foreground">
      {icon}
      <span className="truncate">{source.label}</span>
      {source.archived ? <span>（原会话已归档或删除）</span> : null}
    </span>
  )
}

export function ChannelHubPage() {
  useUiLocale();
  const { workspaceId = '' } = useAuth()
  const { conversationId: routeConversationId } = useParams<{ conversationId?: string }>()
  const navigate = useNavigate()
  const queryClient = useQueryClient()

  const [searchQuery, setSearchQuery] = useState('')
  const [debouncedQuery, setDebouncedQuery] = useState('')
  const [selectedId, setSelectedId] = useState<string | null>(routeConversationId ?? null)
  const [mobileShowDetail, setMobileShowDetail] = useState(Boolean(routeConversationId))
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [createAgentOpen, setCreateAgentOpen] = useState(false)
  const [batchDeleteIds, setBatchDeleteIds] = useState<string[]>([])
  const [conversationToDelete, setConversationToDelete] = useState<ChannelConversationSummary | null>(null)
  const [sendMode, setSendMode] = useState<'agent' | 'direct'>('agent')
  const [selectedModel, setSelectedModel] = useState<{ providerId: string; modelId: string }>({
    providerId: '',
    modelId: '',
  })
  const [draftText, setDraftText] = useState('')
  const [quotedDraft, setQuotedDraft] = useState<QuotedDraft | null>(null)
  const [pendingFiles, setPendingFiles] = useState<PendingAttachment[]>([])
  const [localMessages, setLocalMessages] = useState<ChannelMessageItem[]>([])
  const [uploadingFile, setUploadingFile] = useState(false)
  const [retryingId, setRetryingId] = useState<string | null>(null)
  const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null)
  const [detailMessage, setDetailMessage] = useState<ChannelMessageItem | null>(null)
  const [hasUnreadBelow, setHasUnreadBelow] = useState(false)

  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const textareaRef = useRef<HTMLTextAreaElement | null>(null)
  const timelineRef = useRef<HTMLDivElement | null>(null)
  const bottomRef = useRef<HTMLDivElement | null>(null)
  const isNearBottomRef = useRef(true)
  const lastConversationIdRef = useRef<string | null>(null)
  const lastMessageTailIdRef = useRef<string | null>(null)
  const longPressTimerRef = useRef<number | null>(null)
  const deleteTriggerRef = useRef<HTMLButtonElement | null>(null)

  useEffect(() => {
    const timer = window.setTimeout(() => setDebouncedQuery(searchQuery.trim()), 250)
    return () => window.clearTimeout(timer)
  }, [searchQuery])

  useEffect(() => {
    if (routeConversationId) {
      setSelectedId(routeConversationId)
      setMobileShowDetail(true)
    }
  }, [routeConversationId])

  useEffect(() => {
    if (!contextMenu) return
    const close = () => setContextMenu(null)
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    window.addEventListener('click', close)
    window.addEventListener('keydown', onKeyDown)
    window.addEventListener('scroll', close, true)
    return () => {
      window.removeEventListener('click', close)
      window.removeEventListener('keydown', onKeyDown)
      window.removeEventListener('scroll', close, true)
    }
  }, [contextMenu])

  const conversationsKey = workspaceQueryKey(workspaceId, 'channel-hub', 'conversations')
  const conversationsQuery = useQuery({
    queryKey: conversationsKey,
    queryFn: () => listChannelHubConversations(),
    enabled: Boolean(workspaceId),
    refetchInterval: 15_000,
    placeholderData: keepPreviousData,
  })

  const { livingAgentEnabled } = useExperimentalFeatures()
  const identitiesQuery = useQuery({
    queryKey: workspaceQueryKey(workspaceId, 'living-agent-identities'),
    queryFn: () => listAgentIdentities(),
    enabled: Boolean(workspaceId) && livingAgentEnabled,
  })

  const identities = identitiesQuery.data ?? []

  const conversations = conversationsQuery.data?.conversations ?? []
  const conversationSelection = useListSelection(
    useMemo(() => conversations.map((conv) => conv.id), [conversations]),
  )
  const activeConversation = useMemo(() => {
    if (!conversations.length) return null
    if (selectedId) {
      const found = conversations.find((c) => c.id === selectedId)
      if (found) return found
    }
    return conversations[0]
  }, [conversations, selectedId])

  useEffect(() => {
    if (activeConversation && activeConversation.id !== selectedId) {
      setSelectedId(activeConversation.id)
    }
  }, [activeConversation, selectedId])

  useEffect(() => {
    setSelectedModel({
      providerId: activeConversation?.preferred_provider_id ?? '',
      modelId: activeConversation?.preferred_model_id ?? '',
    })
  }, [activeConversation?.id, activeConversation?.preferred_provider_id, activeConversation?.preferred_model_id])

  const messagesQuery = useQuery({
    queryKey: workspaceQueryKey(
      workspaceId,
      'channel-hub',
      'messages',
      activeConversation?.id ?? 'none',
      debouncedQuery,
    ),
    queryFn: async () => {
      const result = await listChannelHubMessages(activeConversation!.id, {
        q: debouncedQuery || undefined,
        limit: 100,
      })
      const storedIds = new Set(result.messages.map((message) => message.id))
      if (storedIds.size) setLocalMessages((previous) => previous.filter((message) => !storedIds.has(message.id)))
      return result
    },
    enabled: Boolean(workspaceId && activeConversation?.id),
    refetchInterval: (query) => activeConversation?.active_reply_in_progress ||
      query.state.data?.messages.some((message) => ['pending', 'sending'].includes(message.delivery_status))
      ? 1_000 : 3_000,
    placeholderData: (previous) =>
      previous?.conversation_id === activeConversation?.id ? previous : undefined,
  })

  const messages = useMemo(() => [
    ...(messagesQuery.data?.messages ?? []),
    ...localMessages.filter((message) => message.conversation_id === activeConversation?.id &&
      !messagesQuery.data?.messages.some((stored) => stored.id === message.id)),
  ], [messagesQuery.data?.messages, localMessages, activeConversation?.id])
  const groupedMessages = useMemo(
    () => groupChannelMessages(messages, workspaceId, activeConversation?.default_session_id ?? null),
    [messages, workspaceId, activeConversation?.default_session_id],
  )

  const scrollToBottom = useCallback((behavior: ScrollBehavior = 'auto') => {
    const el = timelineRef.current
    if (el) {
      if (behavior === 'smooth') {
        bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
      } else {
        el.scrollTop = el.scrollHeight
      }
    } else {
      bottomRef.current?.scrollIntoView({ behavior, block: 'end' })
    }
    isNearBottomRef.current = true
    setHasUnreadBelow(false)
  }, [])

  const handleTimelineScroll = useCallback(() => {
    const el = timelineRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distance < 120
    isNearBottomRef.current = nearBottom
    if (nearBottom) {
      setHasUnreadBelow(false)
    }
  }, [])

  useEffect(() => {
    const convId = activeConversation?.id ?? null
    const tailId = messages.length > 0 ? messages[messages.length - 1].id : null

    if (convId !== lastConversationIdRef.current) {
      lastConversationIdRef.current = convId
      lastMessageTailIdRef.current = tailId
      isNearBottomRef.current = true
      setHasUnreadBelow(false)
      requestAnimationFrame(() => scrollToBottom('auto'))
      return
    }

    if (tailId && tailId !== lastMessageTailIdRef.current) {
      lastMessageTailIdRef.current = tailId
      if (isNearBottomRef.current) {
        requestAnimationFrame(() => scrollToBottom('smooth'))
      } else {
        setHasUnreadBelow(true)
      }
    }
  }, [activeConversation?.id, messages, scrollToBottom])

  const removeDeletedConversations = async (ids: string[]) => {
    if (!ids.length) return
    const deleted = new Set(ids)
    conversationSelection.removeIds(ids)
    await queryClient.cancelQueries({ queryKey: conversationsKey })
    queryClient.setQueryData<typeof conversationsQuery.data>(conversationsKey, (previous) =>
      previous && {
        ...previous,
        conversations: previous.conversations.filter((conv) => !deleted.has(conv.id)),
      },
    )
    for (const id of ids) {
      queryClient.removeQueries({ queryKey: workspaceQueryKey(workspaceId, 'channel-hub', 'messages', id) })
    }
    if (activeConversation && deleted.has(activeConversation.id)) {
      setSelectedId(null)
      setMobileShowDetail(false)
      setDraftText('')
      setQuotedDraft(null)
      setPendingFiles([])
    }
    if (routeConversationId && deleted.has(routeConversationId)) {
      navigate(`/w/${workspaceId}/channels`, { replace: true })
    }
    void queryClient.invalidateQueries({ queryKey: conversationsKey })
  }

  const deleteMutation = useMutation({
    mutationFn: (conversationId: string) => deleteChannelHubConversation(conversationId),
    onSuccess: async (_result, conversationId) => {
      await removeDeletedConversations([conversationId])
      setConversationToDelete(null)
      toast.success('已删除渠道会话')
    },
    onError: (error) => toast.error(error.message || '删除渠道会话失败'),
  })

  const batchDeleteMutation = useMutation({
    mutationFn: async (ids: string[]) => {
      const results = await Promise.allSettled(ids.map((id) => deleteChannelHubConversation(id)))
      const deleted = ids.filter((_id, index) => results[index]?.status === 'fulfilled')
      return { deleted, failed: ids.length - deleted.length }
    },
    onSuccess: async ({ deleted, failed }) => {
      await removeDeletedConversations(deleted)
      setBatchDeleteIds([])
      if (failed === 0) toast.success(`已删除 ${deleted.length} 个渠道会话`)
      else if (deleted.length > 0) toast.warning(`已删除 ${deleted.length} 个渠道会话，${failed} 个失败`)
      else toast.error('批量删除渠道会话失败')
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : '批量删除渠道会话失败')
    },
  })

  const cacheDeliveryResult = async (message: ChannelMessageItem) => {
    const key = workspaceQueryKey(workspaceId, 'channel-hub', 'messages', message.conversation_id)
    await queryClient.cancelQueries({ queryKey: key })
    queryClient.setQueriesData<ChannelHubMessagesResponse>({ queryKey: key }, (previous) => previous && {
      ...previous, messages: previous.messages.some((item) => item.id === message.id)
        ? previous.messages.map((item) => item.id === message.id ? message : item)
        : [...previous.messages, message],
    })
  }

  const sendMutation = useMutation({
    onMutate: (textOverride?: string) => {
      if (!activeConversation || sendMode !== 'direct') return
      const id = `local-${crypto.randomUUID()}`
      const text = (textOverride ?? draftText).trim()
      setLocalMessages((previous) => [...previous, {
        id, conversation_id: activeConversation.id, direction: 'outbound', sender_role: 'operator',
        source_kind: 'direct_send', text: quotedDraft ? `> ${quotedDraft.text.replace(/\s+/g, ' ').slice(0, 120)}\n\n${text}`.trim() : text,
        external_message_id: null, source_session_id: null, source_session_exists: false,
        source_message_id: null, source_title: null, reply_to_message_id: null, reply_to_preview: null,
        delivery_status: 'pending', error_code: null, error_message: null, retry_count: 0,
        platform_receipt: null, can_retry: false, created_at: new Date().toISOString(), updated_at: null,
        parts: pendingFiles.map((file, ordinal) => ({
          id: `${id}-${ordinal}`, ordinal, part_type: 'file', file_id: file.file_id,
          filename: file.filename, mime_type: file.mime_type ?? null, payload: null,
          delivery_status: 'pending', external_item_id: null, error_message: null,
        })),
      }])
      return { id }
    },
    mutationFn: async (textOverride?: string) => {
      if (!activeConversation) throw new Error('请先选择一个渠道')
      const trimmedDraft = (textOverride ?? draftText).trim()
      const composedText = quotedDraft
        ? `> ${quotedDraft.text.replace(/\s+/g, ' ').slice(0, 120)}\n\n${trimmedDraft}`.trim()
        : trimmedDraft
      return sendChannelHubMessage(activeConversation.id, {
        mode: sendMode,
        text: composedText || undefined,
        attachments: pendingFiles.map((f) => ({
          file_id: f.file_id,
          kind: 'auto',
          filename: f.filename,
        })),
        provider_id: sendMode === 'agent' && selectedModel.providerId ? selectedModel.providerId : undefined,
        model_id: sendMode === 'agent' && selectedModel.modelId ? selectedModel.modelId : undefined,
        idempotency_key: `hub-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      })
    },
    onSuccess: async (res, _variables, context) => {
      if (res.message) {
        await cacheDeliveryResult(res.message)
      }
      setLocalMessages((previous) => [
        ...previous.filter((message) => message.id !== context?.id && message.id !== res.message?.id),
        ...(res.message ? [res.message] : []),
      ])
      setDraftText('')
      setQuotedDraft(null)
      setPendingFiles([])
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, 'channel-hub'),
      })
      requestAnimationFrame(() => scrollToBottom('smooth'))
      if (res.partial) {
        toast.warning('部分内容发送失败，可在消息下方点击重试')
      } else if (res.ok) {
        toast.success(sendMode === 'agent' ? 'Agent 已生成并投递到渠道' : '消息已发送到渠道')
      } else {
        toast.error('消息发送失败，请检查渠道状态后重试')
      }
    },
    onError: (err: unknown, _variables, context) => {
      const msg = err instanceof Error ? err.message : '发送失败，请检查渠道连接状态'
      if (context) setLocalMessages((previous) => previous.map((message) => message.id === context.id
        ? { ...message, delivery_status: 'failed', error_message: msg } : message))
      toast.error(msg)
    },
  })

  const retryMutation = useMutation({
    mutationFn: async (messageId: string) => {
      setRetryingId(messageId)
      return retryChannelHubMessage(messageId)
    },
    onSuccess: async (res) => {
      if (res.message) await cacheDeliveryResult(res.message)
      void queryClient.invalidateQueries({
        queryKey: workspaceQueryKey(workspaceId, 'channel-hub'),
      })
      if (res.ok) {
        toast.success('重发成功')
      } else {
        toast.warning('仍有部分内容发送失败')
      }
    },
    onError: (err: unknown) => {
      const msg = err instanceof Error ? err.message : translateUi("重试失败", "Retry failed")
      toast.error(msg)
    },
    onSettled: () => {
      setRetryingId(null)
    },
  })

  async function handleFileSelect(files: FileList | null) {
    if (!files || !files.length) return
    await uploadSelectedFiles(Array.from(files))
    if (fileInputRef.current) fileInputRef.current.value = ''
  }

  async function uploadSelectedFiles(files: File[]) {
    if (!files.length) return
    const remaining = Math.max(0, 10 - pendingFiles.length)
    if (remaining === 0) {
      toast.warning('单次最多添加 10 个附件')
      return
    }
    setUploadingFile(true)
    try {
      const uploaded: PendingAttachment[] = []
      for (const file of files.slice(0, remaining)) {
        const rec = await uploadFile(file, { source: 'chat_attachment' })
        uploaded.push({
          file_id: rec.id,
          filename: rec.original_name || file.name,
          mime_type: rec.mime_type,
        })
      }
      setPendingFiles((prev) => [...prev, ...uploaded])
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '附件上传失败')
    } finally {
      setUploadingFile(false)
    }
  }

  function handleComposerPaste(event: ClipboardEvent<HTMLTextAreaElement>) {
    const items = event.clipboardData?.files
    if (items && items.length > 0) {
      event.preventDefault()
      void uploadSelectedFiles(Array.from(items))
    }
  }

  function handleSelectConversation(conv: ChannelConversationSummary) {
    setSelectedId(conv.id)
    setMobileShowDetail(true)
    navigate(`/w/${workspaceId}/channels/${encodeURIComponent(conv.id)}`, { replace: true })
  }

  function handleSubmit(textOverride?: string) {
    if (sendMutation.isPending) return
    const nextText = textOverride ?? draftText
    if (!nextText.trim() && pendingFiles.length === 0) return
    sendMutation.mutate(textOverride)
  }

  const dictation = useComposerDictation({
    workspaceId,
    draft: draftText,
    onDraftChange: setDraftText,
    onSendRequest: (finalText) => {
      if (activeConversation?.can_send && !sendMutation.isPending && finalText.trim()) {
        handleSubmit(finalText)
      }
    },
    disabled: !activeConversation?.can_send || sendMutation.isPending,
    scopeKey: `channel-hub:${activeConversation?.id ?? 'none'}`,
  })

  function openMessageContextMenu(
    message: ChannelMessageItem,
    sourceHref: string | null,
    x: number,
    y: number,
  ) {
    const menuW = 176
    const menuH = 196
    const clampedX = Math.min(x, Math.max(12, window.innerWidth - menuW - 12))
    const clampedY = Math.min(y, Math.max(12, window.innerHeight - menuH - 12))
    setContextMenu({ message, sourceHref, x: clampedX, y: clampedY })
  }

  function handleMessageContextMenu(
    event: MouseEvent<HTMLElement>,
    item: GroupedChannelMessage,
  ) {
    event.preventDefault()
    openMessageContextMenu(item.message, item.source.href, event.clientX, event.clientY)
  }

  function handleMessageTouchStart(
    event: TouchEvent<HTMLElement>,
    item: GroupedChannelMessage,
  ) {
    if (longPressTimerRef.current) {
      window.clearTimeout(longPressTimerRef.current)
    }
    const touch = event.touches[0]
    if (!touch) return
    const { clientX, clientY } = touch
    longPressTimerRef.current = window.setTimeout(() => {
      openMessageContextMenu(item.message, item.source.href, clientX, clientY)
    }, 450)
  }

  function cancelLongPress() {
    if (longPressTimerRef.current) {
      window.clearTimeout(longPressTimerRef.current)
      longPressTimerRef.current = null
    }
  }

  async function handleCopyMessage(msg: ChannelMessageItem) {
    const content =
      msg.text ||
      msg.parts
        .map((p) => p.filename)
        .filter(Boolean)
        .join('\n')
    if (!content) return
    try {
      await navigator.clipboard.writeText(content)
      toast.success('已复制消息内容')
    } catch {
      toast.error(translateUi("复制失败", "Copy failed"))
    }
  }

  function handleQuoteMessage(msg: ChannelMessageItem) {
    const preview =
      msg.text?.trim() ||
      (msg.parts[0]?.filename ? `[附件] ${msg.parts[0].filename}` : '引用消息')
    setQuotedDraft({
      messageId: msg.id,
      senderLabel: msg.direction === 'inbound' ? '渠道消息' : msg.source_title || '助手回复',
      text: preview,
    })
    textareaRef.current?.focus()
  }

  const isPersonal = conversationsQuery.data?.personal_workspace ?? true
  const connectedCount = conversations.filter((c) => c.bound).length
  const canSubmit = Boolean(
    activeConversation &&
      activeConversation.can_send &&
      !sendMutation.isPending &&
      (draftText.trim().length > 0 || pendingFiles.length > 0),
  )
  const platformLabel = activeConversation?.platform === 'wechat' ? translateUi("微信", "WeChat") : translateUi("飞书", "Feishu")

  return (
    <div className="flex h-full min-h-0 w-full flex-col overflow-hidden bg-background" data-testid="channel-hub-page">
      {!isPersonal ? (
        <div className="flex flex-1 items-center justify-center p-6">
          <div className="max-w-md rounded-lg border border-border bg-muted/30 p-6 text-center">
            <h1 className="text-base font-semibold text-foreground">渠道中心仅支持个人工作区</h1>
            <p className="mt-2 text-sm text-muted-foreground">
              请切换到你的个人工作区，再管理微信与飞书渠道以及查看通信记录。
            </p>
          </div>
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 overflow-hidden">
          {/* Middle column: channel list */}
          <aside
            className={cn(
              'flex w-full shrink-0 flex-col border-r border-border bg-background md:w-[252px] lg:w-[264px]',
              mobileShowDetail && activeConversation ? 'hidden md:flex' : 'flex',
            )}
            data-testid="channel-list-pane"
          >
            <div className="flex h-14 shrink-0 items-center justify-between border-b border-border px-3.5">
              <div className="flex min-w-0 items-center gap-2">
                <Button
                  aria-label="打开导航菜单"
                  className="lg:hidden"
                  onClick={() => window.dispatchEvent(new CustomEvent('learngraph:open-mobile-nav'))}
                  size="icon-sm"
                  type="button"
                  variant="ghost"
                >
                  <Menu className="size-4" />
                </Button>
                <h1 className="truncate text-[15px] font-semibold text-foreground">渠道中心</h1>
              </div>
              <Button
                aria-label="添加或配置渠道"
                onClick={() => setSettingsOpen(true)}
                size="icon-sm"
                title="添加或配置渠道"
                type="button"
                variant="ghost"
              >
                <Plus className="size-4" />
              </Button>
            </div>

            <div className="shrink-0 px-3 pt-2.5 pb-2">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
                <Input
                  className="h-8 border-border/80 bg-background pl-8 text-xs shadow-none"
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="搜索渠道消息"
                  value={searchQuery}
                />
                {searchQuery ? (
                  <button
                    aria-label={translateUi("清空搜索", "Clear search")}
                    className="absolute top-1/2 right-2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                    onClick={() => setSearchQuery('')}
                    type="button"
                  >
                    <X className="size-3.5" />
                  </button>
                ) : null}
              </div>
            </div>

            <div className="flex shrink-0 items-center justify-between gap-2 px-3.5 pb-1.5 text-[11px] font-medium text-muted-foreground">
              <span>已连接 · {connectedCount}</span>
              {conversations.length > 0 ? (
                <Button
                  aria-pressed={conversationSelection.multiSelect}
                  className="h-6 px-1.5 text-[11px]"
                  onClick={conversationSelection.toggleMultiSelect}
                  size="xs"
                  type="button"
                  variant={conversationSelection.multiSelect ? 'secondary' : 'ghost'}
                >
                  <SquareCheck className="size-3" />
                  {conversationSelection.multiSelect ? translateUi("退出多选", "Exit selection") : translateUi("多选", "Select multiple")}
                </Button>
              ) : null}
            </div>

            {conversationSelection.multiSelect && conversations.length > 0 ? (
              <div
                aria-label="渠道会话批量操作"
                className="mx-2 mb-2 flex flex-wrap items-center gap-2 rounded-lg border bg-muted/30 px-2.5 py-1.5 text-xs"
                role="region"
              >
                <label className="flex cursor-pointer items-center gap-1.5">
                  <Checkbox
                    aria-label="全选渠道会话"
                    checked={conversationSelection.visibleCheckboxState}
                    disabled={batchDeleteMutation.isPending}
                    onCheckedChange={(checked) => conversationSelection.toggleVisible(checked === true)}
                  />
                  {translateUi("全选", "Select all")}
                </label>
                <span className="tabular-nums text-muted-foreground">
                  {translateUi("已选", "Selected ")} {conversationSelection.selectedCount}
                </span>
                <div className="ml-auto flex items-center gap-1">
                  <Button
                    disabled={batchDeleteMutation.isPending || !conversationSelection.selectedCount}
                    onClick={(event) => {
                      deleteTriggerRef.current = event.currentTarget
                      setBatchDeleteIds(conversationSelection.selectedList)
                    }}
                    size="xs"
                    type="button"
                    variant="destructive"
                  >
                    <Trash2 className="size-3" />
                    {translateUi("删除", "Delete")}
                  </Button>
                  <Button
                    disabled={batchDeleteMutation.isPending || !conversationSelection.selectedCount}
                    onClick={conversationSelection.clear}
                    size="xs"
                    type="button"
                    variant="ghost"
                  >
                    {translateUi("清空", "Clear")}
                  </Button>
                </div>
              </div>
            ) : null}

            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3" data-testid="channel-list-scroll">
              {conversationsQuery.isPending ? (
                <div className="flex items-center gap-2 px-3 py-6 text-xs text-muted-foreground">
                  <LoaderCircle className="size-4 animate-spin" />
                  正在加载渠道…
                </div>
              ) : conversations.length === 0 ? (
                <div className="rounded-lg border border-dashed border-border p-4 text-center">
                  <p className="text-xs text-muted-foreground">暂未接入微信或飞书渠道</p>
                  <Button
                    className="mt-3"
                    onClick={() => setSettingsOpen(true)}
                    size="sm"
                    type="button"
                    variant="outline"
                  >
                    <Plus className="size-3.5" />
                    接入渠道
                  </Button>
                </div>
              ) : (
                <ul className="space-y-1">
                  {conversations.map((conv) => {
                    const selected = activeConversation?.id === conv.id
                    return (
                      <li
                        className={cn(
                          'flex items-center rounded-lg pr-1.5 transition-colors',
                          conversationSelection.multiSelect && conversationSelection.selectedIds.has(conv.id)
                            ? 'bg-primary/5'
                            : selected
                              ? 'bg-muted/85'
                              : 'hover:bg-muted/45 focus-within:bg-muted/45',
                        )}
                        key={conv.id}
                      >
                        {conversationSelection.multiSelect ? (
                          <Checkbox
                            aria-label={`选择渠道会话 ${conv.title}`}
                            className="ml-2 shrink-0"
                            disabled={batchDeleteMutation.isPending}
                            {...conversationSelection.checkboxProps(conv.id)}
                          />
                        ) : null}
                        <button
                          className="flex min-h-[60px] min-w-0 flex-1 items-center gap-2.5 rounded-lg py-2 pr-1.5 pl-2.5 text-left text-foreground"
                          data-testid={`channel-item-${conv.platform}`}
                          onClick={() => {
                            if (conversationSelection.multiSelect) {
                              conversationSelection.toggleItem(conv.id)
                              return
                            }
                            handleSelectConversation(conv)
                          }}
                          type="button"
                        >
                          <PlatformAvatar platform={conv.platform} />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center justify-between gap-2">
                              <span className="flex min-w-0 items-center gap-1.5 truncate text-[13px] font-medium">
                                <span className="truncate">{conv.title}</span>
                                <ConnectionDot conv={conv} />
                              </span>
                              <span className="shrink-0 text-[11px] text-muted-foreground">
                                {formatCompactListTime(conv.last_message_at)}
                              </span>
                            </div>
                            <div className="mt-0.5 flex items-center justify-between gap-1.5">
                              <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                                {conv.last_message_preview || '暂无通信记录'}
                              </p>
                              <span className="shrink-0 rounded bg-muted/70 px-1.5 py-0.5 text-[10px] text-muted-foreground">
                                {(livingAgentEnabled && conv.agent_identity?.identity_name) || '专业助手'}
                              </span>
                            </div>
                          </div>
                        </button>
                        <Button
                          aria-label={`删除会话 ${conv.title}`}
                          className="shrink-0 text-muted-foreground hover:bg-destructive/10 hover:text-destructive"
                          onClick={(event) => {
                            deleteTriggerRef.current = event.currentTarget
                            setConversationToDelete(conv)
                          }}
                          size="icon-sm"
                          title={translateUi("删除会话", "Delete conversation")}
                          type="button"
                          variant="ghost"
                        >
                          <Trash2 className="size-3.5" />
                        </Button>
                      </li>
                    )
                  })}
                </ul>
              )}
            </div>

            {livingAgentEnabled && <MyAgentsSidebarSection
              identities={identities}
              onOpenCreate={() => setCreateAgentOpen(true)}
            />}
          </aside>

          {/* Right column: real communication ledger */}
          <section
            className={cn(
              'relative flex min-h-0 min-w-0 flex-1 flex-col bg-background',
              !mobileShowDetail && activeConversation ? 'hidden md:flex' : 'flex',
            )}
            data-testid="channel-detail-pane"
          >
            {!activeConversation ? (
              <div className="flex flex-1 flex-col items-center justify-center p-6 text-center">
                <div className="flex size-12 items-center justify-center rounded-xl border border-border bg-muted/40 text-muted-foreground">
                  <MessageCircle className="size-5" />
                </div>
                <h2 className="mt-4 text-base font-semibold text-foreground">统一管理微信与飞书渠道</h2>
                <p className="mt-1.5 max-w-sm text-xs text-muted-foreground">
                  接入后即可在此查看所有真实通信记录与来源会话，并支持直接发送或由 Agent 生成后投递。
                </p>
                <Button className="mt-4" onClick={() => setSettingsOpen(true)} size="sm" type="button">
                  <Plus className="size-4" />
                  连接微信或飞书
                </Button>
              </div>
            ) : (
              <>
                {/* Conversation header */}
                <header
                  className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-border bg-background px-4"
                  data-testid="channel-detail-header"
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <Button
                      aria-label="返回渠道列表"
                      className="md:hidden"
                      onClick={() => setMobileShowDetail(false)}
                      size="icon-sm"
                      type="button"
                      variant="ghost"
                    >
                      <ArrowLeft className="size-4" />
                    </Button>
                    <PlatformAvatar platform={activeConversation.platform} />
                    <div className="min-w-0">
                      <h2 className="truncate text-sm font-semibold text-foreground">
                        {activeConversation.title}
                      </h2>
                      <div className="flex items-center gap-1.5 text-[11px] text-muted-foreground">
                        <ConnectionDot conv={activeConversation} />
                        <span className="truncate">{connectionStatusText(activeConversation)}</span>
                      </div>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-1.5">
                    <ChannelTasksDialog key={activeConversation.id} workspaceId={workspaceId} conversationId={activeConversation.id} title={activeConversation.title} />
                    {livingAgentEnabled && <ChannelAgentSelector
                      conversation={activeConversation}
                      identities={identities}
                      onOpenCreate={() => setCreateAgentOpen(true)}
                      workspaceId={workspaceId}
                    />}
                    {activeConversation.default_session_id ? (
                      <Button asChild size="sm" variant="ghost">
                        <Link to={`/w/${workspaceId}/chat/${activeConversation.default_session_id}`}>
                          <span className="hidden sm:inline">查看来源会话</span>
                          <ArrowUpRight className="size-3.5" />
                        </Link>
                      </Button>
                    ) : null}
                    <Button
                      aria-label={translateUi("渠道设置", "Channel settings")}
                      onClick={() => setSettingsOpen(true)}
                      size="icon-sm"
                      title={translateUi("渠道设置", "Channel settings")}
                      type="button"
                      variant="ghost"
                    >
                      <Settings2 className="size-4" />
                    </Button>
                  </div>
                </header>

                {/* Timeline */}
                <div
                  className="min-h-0 flex-1 overflow-y-auto bg-background px-4 py-4 sm:px-6"
                  data-testid="channel-ledger-timeline"
                  onScroll={handleTimelineScroll}
                  ref={timelineRef}
                >
                  <div className="mx-auto flex w-full max-w-[920px] flex-col">
                    {messagesQuery.isPending && messages.length === 0 ? (
                      <div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
                        <LoaderCircle className="size-4 animate-spin" />
                        正在加载通信记录…
                      </div>
                    ) : groupedMessages.length === 0 ? (
                      <div className="py-16 text-center text-xs text-muted-foreground">
                        {debouncedQuery
                          ? `未找到包含「${debouncedQuery}」的渠道消息`
                          : '暂无通信记录。你可以直接在下方发送消息，或在手机端给机器人发消息。'}
                      </div>
                    ) : (
                      groupedMessages.map((item, idx) => {
                        const msg = item.message
                        const isInbound = msg.direction === 'inbound'
                        const richAnswer = channelAnswerParts(msg)
                        const attachmentParts = channelAttachmentParts(msg, richAnswer)
                        const replyPreview = extractReplyPreview(msg)
                        const abnormal = !isInbound && isAbnormalDeliveryStatus(msg.delivery_status)
                        const hasFailedPart = msg.parts.some((p) => p.delivery_status === 'failed')
                        const showAlwaysFooter =
                          !isInbound && (abnormal || item.source.isDirectSend)
                        const spacingClass =
                          idx === 0
                            ? ''
                            : item.showTimeDivider
                              ? 'mt-4'
                              : item.isGroupStart
                                ? 'mt-4'
                                : 'mt-1.5'

                        return (
                          <div className={spacingClass} key={msg.id}>
                            {item.showTimeDivider && item.timeDividerLabel ? (
                              <div className="mb-3 text-center text-[11px] text-muted-foreground/80">
                                {item.timeDividerLabel}
                              </div>
                            ) : null}

                            <div
                              className={cn(
                                'group/msg flex flex-col',
                                isInbound ? 'items-end' : 'items-start',
                              )}
                              data-testid={`channel-msg-${msg.direction}`}
                              onContextMenu={(e) => handleMessageContextMenu(e, item)}
                              onTouchCancel={cancelLongPress}
                              onTouchEnd={cancelLongPress}
                              onTouchMove={cancelLongPress}
                              onTouchStart={(e) => handleMessageTouchStart(e, item)}
                            >
                              <div
                                className={cn(
                                  'flex min-w-0 max-w-[min(85%,760px)] flex-col gap-1.5 sm:max-w-[min(75%,760px)]',
                                  richAnswer.length > 0 && 'w-full max-w-full sm:max-w-full',
                                  isInbound ? 'items-end' : 'items-start',
                                )}
                              >
                                {!isInbound ? <MessageSourceHeader item={item} /> : null}

                                <div
                                  className={cn(
                                    'flex min-w-0 max-w-full items-center gap-1.5',
                                    richAnswer.length > 0 && 'w-full',
                                    isInbound ? 'flex-row-reverse' : 'flex-row',
                                  )}
                                >
                                  <div
                                    className={cn(
                                      'flex min-w-0 max-w-full flex-col gap-1.5',
                                      richAnswer.length > 0 && 'flex-1',
                                      isInbound ? 'items-end' : 'items-start',
                                    )}
                                  >
                                    {msg.text || replyPreview || richAnswer.length > 0 ? (
                                      <div
                                        className={cn(
                                          'whitespace-pre-wrap break-words rounded-[11px] px-3.5 py-2 text-[13.5px] leading-relaxed',
                                          richAnswer.length > 0 && 'w-full min-w-0 whitespace-normal',
                                          isInbound
                                            ? 'border border-emerald-500/20 bg-emerald-500/12 text-foreground'
                                            : 'border border-border/55 bg-muted/55 text-foreground',
                                        )}
                                      >
                                        {replyPreview ? (
                                          <div className="mb-1.5 border-l-2 border-foreground/25 pl-2 text-xs text-muted-foreground">
                                            {replyPreview.sender ? (
                                              <span className="font-medium text-foreground/80">
                                                {replyPreview.sender}：
                                              </span>
                                            ) : null}
                                            <span className="line-clamp-2">{replyPreview.text}</span>
                                          </div>
                                        ) : null}
                                        {!isInbound && msg.sender_role === 'assistant'
                                          ? <ChannelMessageContent answerParts={richAnswer} message={msg} />
                                          : msg.text ? <RichMessageText text={msg.text} /> : null}
                                      </div>
                                    ) : null}

                                    {attachmentParts.length > 0 ? (
                                      <div className="flex flex-col gap-1.5">
                                        {attachmentParts.map((part) => (
                                          <ChannelAttachmentPart
                                            canRetry={msg.can_retry}
                                            conversation={activeConversation}
                                            hideAcceptedBadge={item.source.isDirectSend && !abnormal}
                                            key={part.id}
                                            messageRetryCount={msg.retry_count}
                                            onRetry={() => retryMutation.mutate(msg.id)}
                                            part={part}
                                            retrying={retryingId === msg.id}
                                          />
                                        ))}
                                      </div>
                                    ) : null}
                                  </div>

                                  {/* Subtle hover action trigger */}
                                  <button
                                    aria-label="更多消息操作"
                                    className="shrink-0 rounded-md p-1 text-muted-foreground opacity-0 transition-opacity hover:bg-muted hover:text-foreground focus-visible:opacity-100 group-hover/msg:opacity-100"
                                    onClick={(e) => {
                                      e.stopPropagation()
                                      const rect = e.currentTarget.getBoundingClientRect()
                                      openMessageContextMenu(
                                        msg,
                                        item.source.href,
                                        rect.left,
                                        rect.bottom + 4,
                                      )
                                    }}
                                    title="消息操作"
                                    type="button"
                                  >
                                    <MoreHorizontal className="size-3.5" />
                                  </button>
                                </div>

                                {/* Explicit abnormal / direct-send footer, or hover-only subtle metadata */}
                                {showAlwaysFooter ? (
                                  <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 px-0.5">
                                    <DeliveryStatusBadge
                                      message={msg}
                                      onRetry={(id) => retryMutation.mutate(id)}
                                      retrying={retryingId === msg.id}
                                      showRetryButton={!hasFailedPart}
                                      suffix={item.source.isDirectSend && !abnormal ? '直接发送' : undefined}
                                    />
                                    <span className="text-[11px] text-muted-foreground/75 opacity-0 transition-opacity group-hover/msg:opacity-100">
                                      {formatExactTime(msg.created_at)}
                                    </span>
                                  </div>
                                ) : (
                                  <div
                                    className={cn(
                                      'flex items-center gap-2 px-0.5 text-[11px] text-muted-foreground/80 opacity-0 transition-opacity group-hover/msg:opacity-100',
                                      isInbound ? 'justify-end' : 'justify-start',
                                    )}
                                  >
                                    <span>{formatExactTime(msg.created_at)}</span>
                                    {!isInbound ? (
                                      <span className="inline-flex items-center gap-0.5 text-emerald-700/85 dark:text-emerald-400/85">
                                        <Check className="size-3" />
                                        {deliveryStatusLabel(msg.delivery_status)}
                                      </span>
                                    ) : null}
                                  </div>
                                )}
                              </div>
                            </div>
                          </div>
                        )
                      })
                    )}
                    <div ref={bottomRef} />
                  </div>
                </div>

                {hasUnreadBelow ? (
                  <div className="pointer-events-none absolute right-6 bottom-28 z-10 flex justify-end">
                    <button
                      className="pointer-events-auto inline-flex items-center gap-1 rounded-full border border-border bg-background px-3 py-1 text-xs font-medium text-foreground shadow-sm transition-colors hover:bg-muted"
                      onClick={() => scrollToBottom('smooth')}
                      type="button"
                    >
                      <ArrowDown className="size-3.5" />
                      有新消息
                    </button>
                  </div>
                ) : null}

                {/* Compact unified composer */}
                <div
                  className="shrink-0 border-t border-border bg-background px-4 py-2.5 sm:px-6"
                  data-testid="channel-composer"
                >
                  <div className="mx-auto w-full max-w-[920px]">
                    {!activeConversation.can_send ? (
                      <div className="mb-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs text-amber-800 dark:text-amber-200">
                        <span>
                          {activeConversation.can_send_reason === 'wechat_context_missing'
                            ? '尚未获取微信会话上下文，请先在手机微信里给机器人发任意一条消息。'
                            : activeConversation.session_expired
                              ? '微信登录态已失效，请重新扫码登录。'
                              : '当前渠道尚未连接或未绑定，暂不可发送消息。'}
                        </span>
                        <Button
                          onClick={() => setSettingsOpen(true)}
                          size="xs"
                          type="button"
                          variant="outline"
                        >
                          打开渠道设置
                        </Button>
                      </div>
                    ) : null}

                    <div
                      className={cn(
                        'chat-composer-anchor rounded-xl border border-border bg-background px-3 py-2 transition-colors focus-within:border-foreground/30',
                        dictation.active && 'is-dictating',
                      )}
                    >
                      {dictation.active ? (
                        <DictationBar
                          finalizing={dictation.finalizing}
                          level={dictation.level}
                          onCancel={dictation.cancelDictation}
                          onSend={dictation.sendDictation}
                          onStop={dictation.stopDictation}
                        />
                      ) : null}
                      {quotedDraft ? (
                        <div className="mb-1.5 flex items-center justify-between gap-2 rounded-md bg-muted/60 px-2.5 py-1 text-xs text-muted-foreground">
                          <span className="min-w-0 flex-1 truncate">
                            {translateUi("引用", "Quote")} {quotedDraft.senderLabel}：{quotedDraft.text}
                          </span>
                          <button
                            aria-label="取消引用"
                            className="shrink-0 text-muted-foreground hover:text-foreground"
                            onClick={() => setQuotedDraft(null)}
                            type="button"
                          >
                            <X className="size-3.5" />
                          </button>
                        </div>
                      ) : null}

                      {pendingFiles.length > 0 ? (
                        <div className="mb-1.5 flex flex-wrap gap-1.5">
                          {pendingFiles.map((file) => (
                            <span
                              className="inline-flex items-center gap-1 rounded-md border border-border bg-muted/40 px-2 py-0.5 text-xs"
                              key={file.file_id}
                            >
                              <FileText className="size-3 text-muted-foreground" />
                              <span className="max-w-[10rem] truncate">{file.filename}</span>
                              <button
                                aria-label={`移除 ${file.filename}`}
                                className="text-muted-foreground hover:text-foreground"
                                onClick={() =>
                                  setPendingFiles((prev) => prev.filter((item) => item.file_id !== file.file_id))
                                }
                                type="button"
                              >
                                <X className="size-3" />
                              </button>
                            </span>
                          ))}
                        </div>
                      ) : null}

                      <Textarea
                        className={cn(
                          'min-h-[38px] max-h-[140px] resize-none border-0 bg-transparent px-0.5 py-0.5 text-[13.5px] leading-snug shadow-none focus-visible:ring-0',
                          dictation.active && 'pb-12',
                        )}
                        disabled={!activeConversation.can_send || sendMutation.isPending}
                        onChange={(e) => setDraftText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                            e.preventDefault()
                            handleSubmit()
                          }
                        }}
                        onPaste={handleComposerPaste}
                        placeholder={
                          sendMode === 'agent'
                            ? `输入任务，让 AI 处理并发送到${platformLabel}…`
                            : `直接发送消息到${platformLabel}…`
                        }
                        ref={textareaRef}
                        rows={1}
                        value={draftText}
                      />

                      <div aria-hidden={dictation.active || undefined} className={cn('mt-1.5 flex items-center justify-between gap-2', dictation.active && 'invisible')}>
                        <div className="flex items-center gap-1.5">
                          <input
                            className="hidden"
                            multiple
                            onChange={(e) => void handleFileSelect(e.target.files)}
                            ref={fileInputRef}
                            type="file"
                          />
                          <Button
                            aria-label="添加附件"
                            disabled={!activeConversation.can_send || uploadingFile}
                            onClick={() => fileInputRef.current?.click()}
                            size="icon-sm"
                            title="添加附件（支持粘贴图片或文件）"
                            type="button"
                            variant="ghost"
                          >
                            {uploadingFile ? (
                              <LoaderCircle className="size-4 animate-spin" />
                            ) : (
                              <Paperclip className="size-4" />
                            )}
                          </Button>

                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <button
                                className="inline-flex h-7 items-center gap-1.5 rounded-md bg-muted/70 px-2.5 text-xs font-medium text-foreground transition-colors hover:bg-muted"
                                data-testid="channel-mode-trigger"
                                type="button"
                              >
                                {sendMode === 'agent' ? (
                                  <Bot className="size-3.5 text-muted-foreground" />
                                ) : (
                                  <Send className="size-3.5 text-muted-foreground" />
                                )}
                                <span>{sendMode === 'agent' ? 'AI 处理后发送' : '直接发送'}</span>
                                <ChevronDown className="size-3 text-muted-foreground" />
                              </button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="start" className="w-56">
                              <DropdownMenuRadioGroup
                                onValueChange={(v) => setSendMode(v === 'direct' ? 'direct' : 'agent')}
                                value={sendMode}
                              >
                                <DropdownMenuRadioItem data-testid="channel-mode-agent" value="agent">
                                  <div className="flex flex-col">
                                    <span className="text-xs font-medium">AI 处理后发送</span>
                                    <span className="text-[11px] text-muted-foreground">
                                      交由 Agent 生成并投递到{platformLabel}
                                    </span>
                                  </div>
                                </DropdownMenuRadioItem>
                                <DropdownMenuRadioItem data-testid="channel-mode-direct" value="direct">
                                  <div className="flex flex-col">
                                    <span className="text-xs font-medium">直接发送</span>
                                    <span className="text-[11px] text-muted-foreground">
                                      不触发 AI，直接投递到{platformLabel}
                                    </span>
                                  </div>
                                </DropdownMenuRadioItem>
                              </DropdownMenuRadioGroup>
                            </DropdownMenuContent>
                          </DropdownMenu>

                          {sendMode === 'agent' ? (
                            <CompactModelPicker
                              workspaceId={workspaceId}
                              providerId={selectedModel.providerId}
                              modelId={selectedModel.modelId}
                              onChange={setSelectedModel}
                              disabled={!activeConversation.can_send || sendMutation.isPending}
                              ariaLabel="选择渠道对话模型"
                            />
                          ) : null}
                        </div>
                        <div className="flex items-center gap-1">
                          <Button
                            aria-label={dictation.isListening ? translateUi("停止语音输入", "Stop dictation") : translateUi("开始语音输入", "Start dictation")}
                            aria-pressed={dictation.isListening}
                            className="chat-composer__microphone"
                            disabled={!activeConversation.can_send || sendMutation.isPending}
                            onClick={dictation.toggleDictation}
                            size="icon-sm"
                            title={dictation.isListening ? translateUi("停止语音输入", "Stop dictation") : translateUi("语音输入", "Voice input")}
                            type="button"
                            variant="ghost"
                          >
                            <Mic className="size-4" />
                          </Button>
                          <Button
                            aria-label="发送"
                            className="rounded-full"
                            disabled={!canSubmit}
                            onClick={() => handleSubmit()}
                            size="icon-sm"
                            title={sendMode === 'agent' ? 'AI 处理后发送' : '直接发送'}
                            type="button"
                          >
                            {sendMutation.isPending ? (
                              <LoaderCircle className="size-4 animate-spin" />
                            ) : (
                              <ArrowUp className="size-4" />
                            )}
                          </Button>
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </>
            )}
          </section>
        </div>
      )}

      {/* Floating context menu (desktop right-click / mobile long-press / hover trigger) */}
      {contextMenu ? (
        <div
          className="fixed z-50 min-w-[164px] rounded-lg border border-border bg-popover p-1 text-popover-foreground shadow-md"
          data-testid="channel-message-context-menu"
          onClick={(e) => e.stopPropagation()}
          style={{ left: contextMenu.x, top: contextMenu.y }}
        >
          <button
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-muted"
            onClick={() => {
              void handleCopyMessage(contextMenu.message)
              setContextMenu(null)
            }}
            type="button"
          >
            <Copy className="size-3.5 text-muted-foreground" />
            复制内容
          </button>
          <button
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-muted"
            onClick={() => {
              handleQuoteMessage(contextMenu.message)
              setContextMenu(null)
            }}
            type="button"
          >
            <Quote className="size-3.5 text-muted-foreground" />
            引用回复
          </button>
          {contextMenu.sourceHref ? (
            <button
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-muted"
              onClick={() => {
                const target = contextMenu.sourceHref!
                setContextMenu(null)
                navigate(target)
              }}
              type="button"
            >
              <ArrowUpRight className="size-3.5 text-muted-foreground" />
              查看来源消息
            </button>
          ) : null}
          {contextMenu.message.can_retry ? (
            <button
              className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-muted"
              onClick={() => {
                const id = contextMenu.message.id
                setContextMenu(null)
                retryMutation.mutate(id)
              }}
              type="button"
            >
              <RefreshCw className="size-3.5 text-muted-foreground" />
              {translateUi("重试发送", "Retry sending")}
            </button>
          ) : null}
          <div className="my-1 h-px bg-border" />
          <button
            className="flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-xs hover:bg-muted"
            onClick={() => {
              setDetailMessage(contextMenu.message)
              setContextMenu(null)
            }}
            type="button"
          >
            <Info className="size-3.5 text-muted-foreground" />
            消息详情
          </button>
        </div>
      ) : null}

      {/* Message details dialog */}
      <Dialog onOpenChange={(open) => !open && setDetailMessage(null)} open={Boolean(detailMessage)}>
        <DialogContent className="max-w-md">
          <DialogHeader>
            <DialogTitle className="text-sm">消息详情</DialogTitle>
            <DialogDescription className="text-xs">
              渠道同步与投递状态元信息
            </DialogDescription>
          </DialogHeader>
          {detailMessage ? (
            <dl className="grid grid-cols-[88px_1fr] gap-x-3 gap-y-2 text-xs">
              <dt className="text-muted-foreground">方向</dt>
              <dd>{detailMessage.direction === 'inbound' ? '渠道入站' : '平台出站'}</dd>
              <dt className="text-muted-foreground">{translateUi("时间", "Time")}</dt>
              <dd>{detailMessage.created_at ? new Date(detailMessage.created_at).toLocaleString(uiLocale()) : '-'}</dd>
              <dt className="text-muted-foreground">投递状态</dt>
              <dd>{deliveryStatusLabel(detailMessage.delivery_status)}</dd>
              <dt className="text-muted-foreground">来源类型</dt>
              <dd>{detailMessage.source_title || detailMessage.source_kind}</dd>
              {detailMessage.platform_receipt ? (
                <>
                  <dt className="text-muted-foreground">平台回执</dt>
                  <dd className="truncate font-mono text-[11px]">{detailMessage.platform_receipt}</dd>
                </>
              ) : null}
              {detailMessage.retry_count > 0 ? (
                <>
                  <dt className="text-muted-foreground">重试次数</dt>
                  <dd>{detailMessage.retry_count} 次</dd>
                </>
              ) : null}
              {detailMessage.error_message ? (
                <>
                  <dt className="text-muted-foreground">错误信息</dt>
                  <dd className="text-rose-600 dark:text-rose-400">{detailMessage.error_message}</dd>
                </>
              ) : null}
            </dl>
          ) : null}
        </DialogContent>
      </Dialog>

      <AlertDialog
        onOpenChange={(open) => {
          if (!open && !deleteMutation.isPending && !batchDeleteMutation.isPending) {
            setConversationToDelete(null)
            setBatchDeleteIds([])
          }
        }}
        open={Boolean(conversationToDelete) || batchDeleteIds.length > 0}
      >
        <AlertDialogContent onCloseAutoFocus={(event) => {
          if (deleteTriggerRef.current?.isConnected) {
            event.preventDefault()
            deleteTriggerRef.current.focus()
          }
        }}>
          <AlertDialogHeader>
            <AlertDialogTitle>{batchDeleteIds.length ? '批量删除渠道会话？' : '删除渠道会话？'}</AlertDialogTitle>
            <AlertDialogDescription>
              {batchDeleteIds.length
                ? `将删除 ${batchDeleteIds.length} 个渠道会话的通信记录，删除后无法恢复。绑定的渠道有新消息时，会话会重新显示。`
                : `将删除「${conversationToDelete?.title}」在渠道中心的通信记录，删除后无法恢复。${conversationToDelete?.bound ? '渠道仍可接收消息，有新消息时会话会重新显示。' : ''}`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteMutation.isPending || batchDeleteMutation.isPending}>{translateUi("取消", "Cancel")}</AlertDialogCancel>
            <Button
              disabled={deleteMutation.isPending || batchDeleteMutation.isPending}
              onClick={() => {
                if (batchDeleteIds.length) batchDeleteMutation.mutate(batchDeleteIds)
                else if (conversationToDelete) deleteMutation.mutate(conversationToDelete.id)
              }}
              type="button"
              variant="destructive"
            >
              {deleteMutation.isPending || batchDeleteMutation.isPending ? translateUi("正在删除…", "Deleting…") : translateUi("确认删除", "Confirm deletion")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Reuse existing IMChannelsSettings inside a modal dialog */}
      <Dialog
        onOpenChange={(open) => {
          setSettingsOpen(open)
          if (!open) {
            void queryClient.invalidateQueries({
              queryKey: workspaceQueryKey(workspaceId, 'channel-hub'),
            })
          }
        }}
        open={settingsOpen}
      >
        <DialogContent className="max-h-[85vh] max-w-2xl overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{translateUi("渠道设置", "Channel settings")}</DialogTitle>
            <DialogDescription>
              连接或管理微信与飞书账号，支持扫码接入、绑定码与连接状态诊断。
            </DialogDescription>
          </DialogHeader>
          <IMChannelsSettings />
        </DialogContent>
      </Dialog>

      {livingAgentEnabled && <CreateAgentIdentityDialog
        defaultBindConversationId={activeConversation?.id ?? null}
        onOpenChange={setCreateAgentOpen}
        open={createAgentOpen}
        workspaceId={workspaceId}
      />}
    </div>
  )
}
