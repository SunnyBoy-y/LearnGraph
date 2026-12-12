import { tx as translateUi, useI18n as useUiLocale } from '@/lib/i18n'
import { useMemo, useSyncExternalStore } from "react";
import { AudioLines, ChevronRight, Ellipsis, Gauge, Info, Mic, Volume2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { VOICE_LATENCY_SOURCE_LABELS, VOICE_LATENCY_STAGES, shortTurnId, voiceLatencyHeldCount, voiceLatencySpeechMs, type VoiceLatencyState, type VoiceLatencyTurn } from "./voice-latency";
import { voiceLatencyDashboard } from "./voice-latency-dashboard";
import { resetVoiceLatency, useVoiceLatency } from "./voice-latency-store";
import { useVoiceNoiseStatus } from "./voice-noise-store";
import { voiceSessionController, type VoiceSessionSnapshot } from "./voice-session-controller";

const metricHelp = "按本机记录事件的时刻计算。端到端延迟为用户说完至收到播放开始信号，不等同于扬声器实际出声。ASR 收尾只计说完到识别落定；各阶段可能重叠，不能相加。";
type NoiseStatus = ReturnType<typeof useVoiceNoiseStatus>;
type Dashboard = ReturnType<typeof voiceLatencyDashboard>;

function noiseLabel(noise: NoiseStatus) {
  if (noise.mode === "rnnoise") return "RNNoise";
  if (noise.mode === "browser") return noise.browserNsEnabled === false ? "原始输入" : "浏览器降噪";
  return noise.mode === "calibrating" ? "检测中" : "未启动";
}

function deliveryTimeLabel(value: string | null) {
  if (!value) return null;
  const time = new Date(value);
  return Number.isNaN(time.getTime()) ? null : time.toLocaleTimeString();
}

function Waterfall({ stages }: { stages: NonNullable<Dashboard["focus"]>["stages"] }) {
  const origin = Math.min(...stages.map(({ start }) => start));
  const duration = Math.max(...stages.map(({ end }) => end)) - origin;
  const scale = duration || 1;

  return (
    <section aria-label="阶段瀑布图" className="grid gap-2.5">
      <h3 className="font-medium">阶段耗时</h3>
      <ul className="grid gap-2.5">
        {stages.map(({ id, label, start, end, ms, color }) => (
          <li className="min-w-0" data-stage={id} key={id}>
            <div className="mb-1 flex flex-wrap items-baseline justify-between gap-x-2">
              <span>{label}</span>
              <span className="shrink-0 font-medium tabular-nums">{ms} ms</span>
            </div>
            <div aria-hidden="true" className="relative h-1.5 overflow-hidden rounded-full bg-muted">
              <span className="absolute inset-y-0 block min-w-[2px] rounded-full" style={{
                backgroundColor: color,
                left: `min(${((start - origin) / scale) * 100}%, calc(100% - 2px))`,
                width: `${((end - start) / scale) * 100}%`,
              }} />
            </div>
          </li>
        ))}
      </ul>
      {duration > 0 && <div className="flex flex-wrap justify-between text-[11px] tabular-nums text-muted-foreground"><span>0 ms</span><span>{Math.round(duration)} ms</span></div>}
    </section>
  );
}

function LatencyTrend({ trend }: { trend: Dashboard["trend"] }) {
  useUiLocale();
  const max = Math.max(...trend.map(({ ms }) => ms));
  const points = trend.map(({ id, ms }, index) => ({ id, ms, x: trend.length === 1 ? 120 : 5 + (index * 230) / (trend.length - 1), y: 64 - 56 * ms / (max || 1) }));
  const latest = points[points.length - 1];

  return (
    <section aria-label="延迟趋势" className="grid gap-1.5 border-t border-border/60 pt-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-2">
        <h3 className="font-medium">延迟趋势</h3>
        <span className="text-[11px] text-muted-foreground">{translateUi("最近", "Recent")} {trend.length} 个有效语音回合</span>
      </div>
      <svg aria-label={points.map(({ id, ms }) => `第 ${id} 轮：${ms} ms`).join("；")} className="block h-20 w-full min-w-0 overflow-hidden" preserveAspectRatio="none" role="img" viewBox="0 0 240 70">
        <path d="M0 8H240 M0 36H240 M0 64H240" fill="none" stroke="var(--border)" strokeDasharray="3 3" vectorEffect="non-scaling-stroke" />
        <polyline fill="none" points={points.map(({ x, y }) => `${x},${y}`).join(" ")} stroke="var(--chart-1)" strokeLinejoin="round" strokeWidth="2" vectorEffect="non-scaling-stroke" />
        {points.map(({ id, ms, x, y }) => <circle cx={x} cy={y} fill="var(--chart-1)" key={id} r={id === latest.id ? 3.5 : 2.5}><title>{translateUi("第", "No. ")} {id} 轮：{ms} ms</title></circle>)}
      </svg>
      <div className="flex flex-wrap justify-between gap-x-2 text-[11px] tabular-nums text-muted-foreground">
        <span>峰值 {max} ms</span><span>{translateUi("最近", "Recent")} {latest.ms} ms</span>
      </div>
    </section>
  );
}

function Diagnostics({ latency, turn, noise, voice }: { latency: VoiceLatencyState; turn: VoiceLatencyTurn | null; noise: NoiseStatus; voice: VoiceSessionSnapshot }) {
  useUiLocale();
  const { realtimeDelivery: delivery } = voice;
  const held = voiceLatencyHeldCount(latency);
  const speechMs = voiceLatencySpeechMs(turn);
  const origin = turn ? Math.min(...Object.values(turn.marks)) : 0;

  return (
    <details className="group min-w-0">
      <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-sm py-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 transition-transform group-open:rotate-90" />{translateUi("高级诊断", "Diagnostics")}
      </summary>
      <div className="grid min-w-0 gap-3 pt-2 pl-5 leading-relaxed break-words text-muted-foreground">
        {['connected', 'connecting', 'reconnecting'].includes(voice.transport) ? <div aria-label="语音运行状态" className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-[11px]">
          <span className="flex items-center gap-1"><Mic aria-hidden="true" className="size-3.5 shrink-0" />麦克风降噪：{noiseLabel(noise)}</span>
          <span className="flex items-center gap-1"><Volume2 aria-hidden="true" className="size-3.5 shrink-0" />{voice.playbackBlocked ? "播放受阻" : voice.audioSource === "assistant" || voice.state === "speaking" ? "正在播放" : "未播放"}</span>
        </div> : null}
        <p>{metricHelp} 带服务端回合身份的事件按该身份归位；不带身份的实时事件仅关联当前活跃轮次。</p>
        <section aria-label="降噪诊断">
          <h3 className="font-medium text-foreground">降噪线程</h3>
          <p>{noise.cores === null ? "核心数未知" : `浏览器报告 ${noise.cores} 个逻辑核心`} · {noise.execution === "worker" ? "音频线程 + DSP Worker" : "单路音频独立线程"}</p>
          {noise.calibration && <p>预检 P95 {noise.calibration.p95Ms.toFixed(2)} ms / 帧 · 10 ms 音频帧</p>}
          {noise.mode === "rnnoise" && noise.calibration?.model === "lightweight" && <p>轻量 RNNoise · {noise.calibration.simd ? "SIMD 已启用" : "标量运算"}</p>}
          {noise.mode === "rnnoise" && <p>{translateUi("已处理", "Processed ")} {noise.processedFrames} 帧 · 重分帧缓冲 {noise.bufferMs} ms（另有模型延迟）</p>}
          {noise.mode === "rnnoise" && noise.browserNsEnabled === true && <p>叠加使用浏览器内置降噪</p>}
          {noise.reason && <p>{noise.mode === "rnnoise" ? "处理备注" : "回退原因"}：{noise.reason}</p>}
        </section>
        <section aria-label="已播字幕实时投递" data-role="realtime-sentence-delivery">
          <h3 className="font-medium text-foreground">已播字幕实时投递</h3>
          <p>queued {delivery.queued} · ended {delivery.ended} · 实时接受 {delivery.accepted}</p>
          <p>收到 {delivery.received} · 去重 {delivery.duplicates} · 补投 {delivery.replayed}</p>
          {delivery.lastAcceptedType && <p>最近接受：{[delivery.lastAcceptedType, deliveryTimeLabel(delivery.lastAcceptedAt)].filter(Boolean).join(" · ")}</p>}
          {delivery.lastDropReason && <p>最近丢弃：{[delivery.lastDropReason, deliveryTimeLabel(delivery.lastDropAt)].filter(Boolean).join(" · ")}</p>}
        </section>
        {(held > 0 || latency.dropped > 0) && <p>事件队列：待归位 {held} · 丢弃无主事件 {latency.dropped}</p>}
        {turn && (
          <section aria-label="回合诊断" className="min-w-0">
            <h3 className="font-medium text-foreground">{translateUi("第", "No. ")} {turn.id} 轮 · {turn.kind === "text" ? "打字" : "语音"}</h3>
            <p>服务端回合：{shortTurnId(turn.turnId) ?? "未知"}{speechMs !== null && ` · 说话 ${speechMs} ms`}</p>
            <ul>
              {VOICE_LATENCY_STAGES.map(({ stage, label }) => {
                const at = turn.marks[stage];
                const source = turn.sources[stage];
                return at === undefined ? null : <li key={stage}>{label}：+{Math.round(at - origin)} ms{source && ` · ${VOICE_LATENCY_SOURCE_LABELS[source]}`}</li>;
              })}
            </ul>
            {turn.transcript && <p>识别：{turn.transcript}</p>}
            {turn.reply && <p>已播：{turn.reply}</p>}
          </section>
        )}
      </div>
    </details>
  );
}

export function VoiceLatencyRail({ workspaceId, sessionId }: { workspaceId: string; sessionId?: string }) {
  useUiLocale();
  const latency = useVoiceLatency();
  const noise = useVoiceNoiseStatus();
  const voice = useSyncExternalStore(voiceSessionController.subscribe, voiceSessionController.getSnapshot, voiceSessionController.getSnapshot);
  const ownsCall = Boolean(sessionId) && voice.workspaceId === workspaceId && voice.sessionId === sessionId;
  const dashboard = useMemo(() => ownsCall ? voiceLatencyDashboard(latency) : null, [latency, ownsCall]);
  const { focus, trend = [], latestTurn = null } = dashboard ?? {};
  const transport = ownsCall ? voice.transport : "idle";
  const ended = ownsCall && Boolean(voice.latencyCallEnded);
  const connected = transport === "connected";
  const active = connected || transport === "connecting" || transport === "reconnecting";
  const status = connected ? "通话中" : transport === "connecting" ? "接通中" : transport === "reconnecting" ? translateUi("重连中", "Reconnecting") : transport === "error" ? translateUi("连接异常", "Connection error") : ended ? "通话结束" : translateUi("未连接", "Disconnected");
  const canClear = ownsCall && Boolean(latestTurn || latency.dropped || voiceLatencyHeldCount(latency));
  const primary = focus?.total ?? focus?.fallback;
  const primaryLabel = focus?.total ? focus.turn.kind === "voice" ? "端到端延迟" : "文字发送 → 播放开始信号" : "识别落定 → 播放开始信号";

  return (
    <div aria-label="语音延迟监控" className="flex h-full min-h-0 min-w-0 flex-col gap-4 overflow-x-hidden overflow-y-auto px-3 py-2 text-xs sm:px-4">
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <h2 className="flex min-w-0 items-center gap-2 text-sm font-semibold"><Gauge aria-hidden="true" className="size-4 shrink-0" />{translateUi("语音延迟", "Voice latency")}</h2>
        <div className="flex min-w-0 items-center gap-1">
          <span className="flex items-center gap-1.5 text-muted-foreground" role="status">
            <span aria-hidden="true" className={`size-1.5 shrink-0 rounded-full ${connected ? "bg-emerald-500" : transport === "error" ? "bg-destructive" : "bg-muted-foreground/70"}`} />{status}
          </span>
          <DropdownMenu modal={false}>
            <DropdownMenuTrigger asChild><Button aria-label="语音延迟更多操作" size="icon-xs" type="button" variant="ghost"><Ellipsis aria-hidden="true" /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-max max-w-[calc(100vw-1rem)]">
              <DropdownMenuItem disabled={!canClear} onSelect={resetVoiceLatency}>清空记录</DropdownMenuItem>
              <DropdownMenuLabel className="font-normal text-muted-foreground">刷新页面会清空记录</DropdownMenuLabel>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      {focus ? (
        <div className="grid min-w-0 gap-4">
          <section aria-label="本轮延迟" className="grid min-w-0 gap-1 rounded-xl bg-muted/45 p-3">
            <div className="flex flex-wrap items-center justify-between gap-x-2 text-muted-foreground">
              <div className="flex items-center gap-1">
                <span>{primary ? primaryLabel : "端到端延迟未测得"}</span>
                <TooltipProvider><Tooltip>
                  <TooltipTrigger asChild><Button aria-label="指标说明" size="icon-xs" type="button" variant="ghost"><Info aria-hidden="true" /></Button></TooltipTrigger>
                  <TooltipContent className="max-w-[min(18rem,calc(100vw-1rem))]" sideOffset={4}>{metricHelp}</TooltipContent>
                </Tooltip></TooltipProvider>
              </div>
              <span>{translateUi("第", "No. ")} {focus.turn.id} 轮 · {focus.turn.kind === "text" ? "打字" : "语音"}</span>
            </div>
            {primary && <p aria-label={primaryLabel} className="text-3xl leading-tight font-semibold tabular-nums break-words">{primary.ms} <span className="text-xs font-medium text-muted-foreground">ms</span></p>}
            {focus.total && focus.turn.kind === "voice" && <p className="text-[11px] text-muted-foreground">说完 → 播放开始信号</p>}
            {active && latestTurn && latestTurn.id !== focus.turn.id && latency.current?.id === latestTurn.id && <p className="text-[11px] text-muted-foreground">{translateUi("第", "No. ")} {latestTurn.id} 轮正在采集</p>}
          </section>
          {focus.stages.length > 0 && <Waterfall stages={focus.stages} />}
          {trend.length > 0 && <LatencyTrend trend={trend} />}
        </div>
      ) : (
        <div className="grid justify-items-center gap-1.5 px-2 py-7 text-center">
          <AudioLines aria-hidden="true" className="mb-1 size-7 text-muted-foreground/65" />
          <p className="text-sm font-medium">{active ? "等待延迟数据" : ended ? "本次通话没有可用的延迟数据" : "等待语音通话"}</p>
          {active ? <p className="text-muted-foreground">采集到有效事件后会自动显示</p> : !ended && <p className="text-muted-foreground">通话开始后自动监测延迟</p>}
        </div>
      )}

      {ownsCall ? <Diagnostics latency={latency} noise={noise} turn={latestTurn} voice={voice} /> : (
        <details className="group">
          <summary className="flex w-fit cursor-pointer list-none items-center gap-1.5 rounded-sm py-1 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden"><ChevronRight aria-hidden="true" className="size-3.5 shrink-0 transition-transform group-open:rotate-90" />{translateUi("高级诊断", "Diagnostics")}</summary>
          <p className="pt-2 pl-5 leading-relaxed text-muted-foreground">{metricHelp}</p>
        </details>
      )}
    </div>
  );
}
