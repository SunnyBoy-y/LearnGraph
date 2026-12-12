import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { downloadBlobInBrowser } from "@/lib/browser-download"
import { useEffect, useState } from 'react'
import {
  AlertCircle,
  Check,
  Clock,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  Film,
  Image as ImageIcon,
  LoaderCircle,
  RefreshCw,
  Volume2,
} from 'lucide-react'
import type { ChannelConversationSummary, ChannelMessagePartItem } from '@/api/channels'
import { downloadFile } from '@/api/files'
import { downloadViaNative, toAbsoluteApiUrl } from '@/lib/native-download'
import { Dialog, DialogContent, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { toast } from '@/lib/notifications'
import { cn } from '@/lib/utils'
import {
  derivePartStates,
  getPartExtensionTag,
  getPartSubtitle,
  isRasterImagePart,
  isSvgPart,
  type PreviewState,
} from './channel-hub-model'

interface ChannelAttachmentPartProps {
  part: ChannelMessagePartItem
  conversation: ChannelConversationSummary | null
  messageRetryCount: number
  canRetry: boolean
  retrying: boolean
  hideAcceptedBadge?: boolean
  onRetry: () => void
}

export function ChannelAttachmentPart({
  part,
  conversation,
  messageRetryCount,
  canRetry,
  retrying,
  hideAcceptedBadge = false,
  onRetry,
}: ChannelAttachmentPartProps) {
  useUiLocale();
  const isRaster = isRasterImagePart(part)
  const isSvg = isSvgPart(part)
  const label =
    part.filename?.trim() ||
    (isSvg
      ? 'vector.svg'
      : isRaster
        ? translateUi("图片", "Images")
        : part.part_type === 'audio'
          ? '语音消息'
          : part.part_type === 'video'
            ? '视频文件'
            : translateUi("附件", "Attachments"))

  const [objectUrl, setObjectUrl] = useState<string | null>(null)
  const [previewState, setPreviewState] = useState<PreviewState>(() => {
    if (!isRaster) return 'unsupported'
    return part.file_id ? 'loading' : 'failed'
  })
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [downloading, setDownloading] = useState(false)

  useEffect(() => {
    if (!isRaster) {
      setPreviewState('unsupported')
      setObjectUrl(null)
      return
    }
    if (!part.file_id) {
      setPreviewState('failed')
      setObjectUrl(null)
      return
    }

    let cancelled = false
    let createdUrl: string | null = null
    setPreviewState('loading')

    void downloadFile(part.file_id)
      .then((blob) => {
        if (cancelled) return
        if (!blob || blob.size === 0) {
          setPreviewState('failed')
          return
        }
        createdUrl = URL.createObjectURL(blob)
        setObjectUrl(createdUrl)
        setPreviewState('previewable')
      })
      .catch(() => {
        if (!cancelled) {
          setObjectUrl(null)
          setPreviewState('failed')
        }
      })

    return () => {
      cancelled = true
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl)
      }
    }
  }, [isRaster, part.file_id])

  const states = derivePartStates(part, previewState, conversation)
  const isDeliveryFailed = states.delivery === 'failed'
  const isDeliveryPending = states.delivery === 'pending' || states.delivery === 'sending'
  const isDeliveryAccepted = states.delivery === 'accepted' || states.delivery === 'delivered'

  async function handleOpenOrDownload() {
    if (!part.file_id || downloading) return
    setDownloading(true)
    try {
      if (downloadViaNative(toAbsoluteApiUrl(`/api/v1/files/${encodeURIComponent(part.file_id)}/content`), label)) return
      const blob = await downloadFile(part.file_id)
      downloadBlobInBrowser(blob, label, 10_000)
    } catch {
      toast.error('附件资源暂不可用，无法下载')
    } finally {
      setDownloading(false)
    }
  }

  // Successfully loaded raster image preview
  if (isRaster && previewState === 'previewable' && objectUrl) {
    return (
      <>
        <div
          className={cn(
            'max-w-[300px] overflow-hidden rounded-[11px] border bg-background',
            isDeliveryFailed ? 'border-rose-500/40' : 'border-border/75',
          )}
          data-preview-state={states.preview}
          data-delivery-state={states.delivery}
          data-testid="channel-image-preview"
        >
          <button
            className="block w-full bg-muted/20 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            onClick={() => setLightboxOpen(true)}
            title="点击查看大图"
            type="button"
          >
            <img
              alt={label}
              className="max-h-56 w-full object-contain"
              onError={() => {
                setObjectUrl(null)
                setPreviewState('failed')
              }}
              src={objectUrl}
            />
          </button>
          <div className="flex items-center justify-between gap-2 border-t border-border/50 px-2.5 py-1.5 text-[11px] text-muted-foreground">
            <span className="inline-flex min-w-0 items-center gap-1.5 truncate">
              <ImageIcon className="size-3 shrink-0" />
              <span className="truncate">{label}</span>
            </span>
            {isDeliveryFailed ? (
              <span className="inline-flex shrink-0 items-center gap-1 text-rose-600 dark:text-rose-400">
                <span>投递失败</span>
                {canRetry ? (
                  <button
                    className="inline-flex items-center gap-0.5 rounded px-1 py-0.5 font-medium text-foreground hover:bg-muted disabled:opacity-50"
                    disabled={retrying}
                    onClick={onRetry}
                    type="button"
                  >
                    <RefreshCw className={cn('size-2.5', retrying && 'animate-spin')} />
                    {translateUi("重试", "Retry")}
                  </button>
                ) : null}
              </span>
            ) : null}
          </div>
        </div>

        <Dialog onOpenChange={setLightboxOpen} open={lightboxOpen}>
          <DialogContent className="max-w-3xl">
            <DialogHeader>
              <DialogTitle className="truncate text-sm">{label}</DialogTitle>
            </DialogHeader>
            <div className="flex max-h-[75vh] items-center justify-center overflow-auto rounded-lg bg-muted/20 p-2">
              <img alt={label} className="max-h-[70vh] w-auto object-contain" src={objectUrl} />
            </div>
          </DialogContent>
        </Dialog>
      </>
    )
  }

  // Loading skeleton for raster image
  if (isRaster && previewState === 'loading') {
    return (
      <div
        className="flex w-[260px] items-center gap-2.5 rounded-[11px] border border-border/75 bg-background px-3 py-2.5 text-xs text-muted-foreground"
        data-preview-state="loading"
        data-delivery-state={states.delivery}
      >
        <div className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-muted/60">
          <LoaderCircle className="size-4 animate-spin text-muted-foreground" />
        </div>
        <div className="min-w-0 flex-1">
          <p className="truncate font-medium text-foreground">{label}</p>
          <p className="mt-0.5 text-[11px] text-muted-foreground">正在加载图片预览…</p>
        </div>
      </div>
    )
  }

  // Structured fallback / file attachment card (never a broken <img> icon)
  const extTag = getPartExtensionTag(part)
  const subtitle = isRaster && previewState === 'failed' ? '图片 · 本地预览不可用' : getPartSubtitle(part)

  const renderIcon = () => {
    if (isSvg) {
      return <FileCode2 className="size-4 text-muted-foreground" />
    }
    if (isRaster || part.part_type === 'image') {
      return <ImageIcon className="size-4 text-muted-foreground" />
    }
    if (part.part_type === 'audio') {
      return <Volume2 className="size-4 text-muted-foreground" />
    }
    if (part.part_type === 'video') {
      return <Film className="size-4 text-muted-foreground" />
    }
    return <FileText className="size-4 text-muted-foreground" />
  }

  return (
    <div
      className={cn(
        'flex w-[320px] max-w-full items-center gap-2.5 rounded-[11px] border bg-background px-3 py-2.5 transition-colors',
        isDeliveryFailed
          ? 'border-rose-500/35 bg-rose-500/[0.03]'
          : 'border-border/80 hover:border-border',
      )}
      data-delivery-state={states.delivery}
      data-preview-state={states.preview}
      data-resource-state={states.resource}
      data-testid="channel-attachment-card"
    >
      <div
        className={cn(
          'flex size-9 shrink-0 flex-col items-center justify-center rounded-lg border text-[10px] font-semibold',
          isDeliveryFailed
            ? 'border-rose-500/25 bg-rose-500/10 text-rose-700 dark:text-rose-300'
            : 'border-border/60 bg-muted/50 text-muted-foreground',
        )}
      >
        {isSvg ? <span>{extTag}</span> : renderIcon()}
      </div>

      <div className="min-w-0 flex-1">
        <p className="truncate text-xs font-medium text-foreground" title={label}>
          {label}
        </p>

        {/* Independent preview / delivery status line */}
        {isDeliveryFailed ? (
          <p
            className="mt-0.5 flex items-center gap-1 truncate text-[11px] text-rose-600 dark:text-rose-400"
            title={part.error_message || undefined}
          >
            <AlertCircle className="size-3 shrink-0" />
            <span className="truncate">
              附件投递失败
              {messageRetryCount > 0 ? ` · 已重试 ${messageRetryCount} 次` : ''}
            </span>
          </p>
        ) : isDeliveryPending ? (
          <p className="mt-0.5 flex items-center gap-1 text-[11px] text-muted-foreground">
            <Clock className="size-3 shrink-0" />
            <span>{states.delivery === 'sending' ? '正在投递…' : '等待投递'}</span>
          </p>
        ) : (
          <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted-foreground">
            <span className="truncate">{subtitle}</span>
            {!hideAcceptedBadge && isRaster && previewState === 'failed' && isDeliveryAccepted ? (
              <span className="inline-flex shrink-0 items-center gap-0.5 text-emerald-700 dark:text-emerald-400">
                <Check className="size-3" />
                平台已接受
              </span>
            ) : null}
          </div>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1">
        {isDeliveryFailed && canRetry ? (
          <button
            className="inline-flex items-center gap-1 rounded-md border border-border bg-background px-2 py-1 text-[11px] font-medium text-foreground transition-colors hover:bg-muted disabled:opacity-50"
            disabled={retrying}
            onClick={onRetry}
            type="button"
          >
            <RefreshCw className={cn('size-3', retrying && 'animate-spin')} />
            {translateUi("重试", "Retry")}
          </button>
        ) : part.file_id && previewState !== 'failed' ? (
          <button
            aria-label={`下载或查看 ${label}`}
            className="inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] text-muted-foreground transition-colors hover:bg-muted hover:text-foreground disabled:opacity-50"
            disabled={downloading}
            onClick={() => void handleOpenOrDownload()}
            title="下载原文件"
            type="button"
          >
            {downloading ? (
              <LoaderCircle className="size-3.5 animate-spin" />
            ) : isRaster ? (
              <ExternalLink className="size-3.5" />
            ) : (
              <Download className="size-3.5" />
            )}
          </button>
        ) : null}
      </div>
    </div>
  )
}
