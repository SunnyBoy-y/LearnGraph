import { usePageVisible, useReducedMotionPreference } from '@/lib/motion-preferences'
import type {
  AgentActivityLogItem,
  AgentDiaryEntryItem,
  AgentEmotionEventItem,
  LivingAgentState,
} from '@/types/living-agent'

export interface CharacterPalette {
  fur: string
  furDeep: string
  earInner: string
  stroke: string
  hillA: string
  hillB: string
  sun: string
  accent: string
}

const PALETTES: Record<string, CharacterPalette> = {
  amber: {
    fur: '#d8b48a',
    furDeep: '#c79e72',
    earInner: '#ebc4bd',
    stroke: '#7e6348',
    hillA: '#dce2ce',
    hillB: '#cad4ba',
    sun: '#ebdcb3',
    accent: '#c8735b',
  },
  sage: {
    fur: '#c9bfa8',
    furDeep: '#b4a98f',
    earInner: '#e7c6be',
    stroke: '#5b6355',
    hillA: '#d4e0d5',
    hillB: '#bfd1c1',
    sun: '#e6e0be',
    accent: '#5d866b',
  },
  slate: {
    fur: '#c2c7d0',
    furDeep: '#aab1bd',
    earInner: '#e5c7cb',
    stroke: '#525b69',
    hillA: '#d7dfe8',
    hillB: '#c5d1de',
    sun: '#e8dfbf',
    accent: '#5b7699',
  },
  rose: {
    fur: '#d8b8ad',
    furDeep: '#c6a094',
    earInner: '#f0cecc',
    stroke: '#785a53',
    hillA: '#e4ddd4',
    hillB: '#d6cbc1',
    sun: '#efe1c4',
    accent: '#b86c66',
  },
}

export function getCharacterPalette(color?: string): CharacterPalette {
  return PALETTES[color || 'amber'] ?? PALETTES.amber
}

export function CharacterPortraitSvg({
  color,
  mood = 'curious',
  variant = 'cover',
  gazeX = 0,
  gazeY = 0,
  onInteract,
  className,
}: {
  color?: string
  mood?: string
  variant?: 'cover' | 'chapter' | 'avatar'
  gazeX?: number
  gazeY?: number
  onInteract?: () => void
  className?: string
}) {
  const visible = usePageVisible()
  const reducedMotion = useReducedMotionPreference()
  const p = getCharacterPalette(color)
  const normalized = (mood || 'idle').toLowerCase()
  const motionState =
    normalized === 'sleeping' || normalized === 'resting' || normalized === 'calm' || normalized === 'content'
      ? 'sleeping'
      : normalized === 'focusing' || normalized === 'creating' || normalized === 'exploring'
        ? 'focusing'
        : normalized === 'happy' || normalized === 'playful' || normalized === 'delighted' || normalized === 'engaged'
          ? 'happy'
          : normalized === 'shy' || normalized === 'reflective' || normalized === 'sad' || normalized === 'hurt'
            ? 'shy'
            : normalized === 'curious' || normalized === 'listening'
              ? 'curious'
              : 'idle'
  const isSleeping = motionState === 'sleeping'
  const isShy = motionState === 'shy'
  const isHappy = motionState === 'happy'
  const isFocusing = motionState === 'focusing'
  const isCurious = motionState === 'curious'
  const px = visible && !reducedMotion ? Math.max(-2.6, Math.min(2.6, gazeX)) : 0
  const py = visible && !reducedMotion ? Math.max(-1.8, Math.min(1.8, gazeY)) : 0

  if (variant === 'avatar') {
    return (
      <svg
        viewBox="0 0 64 64"
        className={className}
        aria-hidden="true"
      >
        <rect width="64" height="64" rx="10" fill={p.hillA} opacity="0.55" />
        <path d="M16 28 L12 12 L27 21 Z M48 28 L52 12 L37 21 Z" fill={p.fur} stroke={p.stroke} strokeWidth="2" strokeLinejoin="round" />
        <path d="M17 24 L15 16 L24 21 Z M47 24 L49 16 L40 21 Z" fill={p.earInner} />
        <ellipse cx="32" cy="36" rx="19" ry="16" fill={p.fur} stroke={p.stroke} strokeWidth="2" />
        <circle cx="25" cy="34" r="2.2" fill={p.stroke} />
        <circle cx="39" cy="34" r="2.2" fill={p.stroke} />
        <path d="M29 39 Q32 42 35 39" fill="none" stroke={p.stroke} strokeWidth="1.8" strokeLinecap="round" />
      </svg>
    )
  }

  return (
    <svg
      viewBox="0 0 280 200"
      className={`life-rig life-rig--${motionState} ${className ?? ''}`}
      data-motion-paused={!visible || undefined}
      role="img"
      aria-label={`角色姿态：${motionState}`}
      onClick={onInteract}
    >
      {/* Soft sun & gentle hills */}
      <circle cx="212" cy="52" r="26" fill={p.sun} opacity="0.82" />
      <path d="M0 176 Q76 132 152 162 T280 148 L280 200 L0 200 Z" fill={p.hillA} opacity="0.85" />
      <path d="M40 200 Q150 156 280 184 L280 200 Z" fill={p.hillB} opacity="0.55" />

      {/* Desk / Notebook prop when focusing */}
      {isFocusing && (
        <g className="life-rig-prop" transform="translate(86 156)">
          <rect x="0" y="6" width="124" height="22" rx="4" fill="#e6dac6" stroke={p.stroke} strokeWidth="1.8" />
          <rect x="26" y="-2" width="52" height="14" rx="2" fill="#fffdf8" stroke={p.stroke} strokeWidth="1.5" />
          <line x1="34" y1="3" x2="66" y2="3" stroke={p.accent} strokeWidth="1.5" strokeLinecap="round" />
          <line x1="34" y1="7" x2="58" y2="7" stroke={p.stroke} strokeWidth="1.2" opacity="0.5" strokeLinecap="round" />
        </g>
      )}

      {/* Sleep Zzz bubble */}
      {isSleeping && (
        <g className="life-rig-zzz" fill={p.stroke} opacity="0.65" fontSize="12" fontWeight="700">
          <text x="206" y="78">z</text>
          <text x="218" y="66" fontSize="14">z</text>
          <text x="232" y="52" fontSize="16">Z</text>
        </g>
      )}

      {/* Character Rig: Torso + Tail + Head + Ears + Eyes + Paws */}
      <g className="life-rig-torso" transform="translate(152 118)">
        {/* Tail */}
        <path
          className="life-rig-tail"
          d="M-34 38 C-62 34 -64 2 -48 -4 C-38 -8 -36 10 -44 16"
          fill="none"
          stroke={p.stroke}
          strokeWidth="9"
          strokeLinecap="round"
          opacity="0.72"
        />
        {/* Torso */}
        <ellipse cx="0" cy="32" rx="33" ry="27" fill={p.furDeep} stroke={p.stroke} strokeWidth="2" />

        {/* Head Group (tilts on curious / shy / focusing) */}
        <g className="life-rig-head">
          {/* Left Ear */}
          <g className="life-rig-ear-left">
            <path d="M-32 -14 L-38 -52 L-9 -30 Z" fill={p.fur} stroke={p.stroke} strokeWidth="2" strokeLinejoin="round" />
            <path d="M-28 -19 L-33 -42 L-14 -28 Z" fill={p.earInner} />
          </g>
          {/* Right Ear */}
          <g className="life-rig-ear-right">
            <path d="M32 -14 L38 -52 L9 -30 Z" fill={p.fur} stroke={p.stroke} strokeWidth="2" strokeLinejoin="round" />
            <path d="M28 -19 L33 -42 L14 -28 Z" fill={p.earInner} />
          </g>
          {/* Head Base */}
          <ellipse cx="0" cy="-6" rx="38" ry="30" fill={p.fur} stroke={p.stroke} strokeWidth="2" />
          {/* Forehead stripes */}
          <path d="M-8 -34 L-6 -26 M0 -35 L0 -25 M8 -34 L6 -26" stroke={p.stroke} strokeWidth="1.8" strokeLinecap="round" opacity="0.45" />

          {/* Eyes */}
          {isSleeping ? (
            <g stroke={p.stroke} strokeWidth="2.4" fill="none" strokeLinecap="round">
              <path d="M-21 -7 Q-14 -1 -7 -7" />
              <path d="M7 -7 Q14 -1 21 -7" />
            </g>
          ) : isHappy ? (
            <g stroke={p.stroke} strokeWidth="2.5" fill="none" strokeLinecap="round">
              <path d="M-20 -6 Q-14 -13 -8 -6" />
              <path d="M8 -6 Q14 -13 20 -6" />
            </g>
          ) : (
            <g className="life-rig-eyes">
              <g transform={`translate(${px} ${py})`}>
                <circle cx="-14" cy="-8" r={isCurious ? 4.4 : 3.7} fill={p.stroke} />
                <circle cx="14" cy="-8" r={isCurious ? 4.4 : 3.7} fill={p.stroke} />
                <circle cx="-15.3" cy="-9.4" r="1.35" fill="#fff" />
                <circle cx="12.7" cy="-9.4" r="1.35" fill="#fff" />
              </g>
            </g>
          )}

          {/* Blush */}
          <ellipse cx="-24" cy="1" rx={isShy ? 7.5 : 5.5} ry={isShy ? 4 : 3} fill={p.accent} opacity={isShy ? 0.45 : 0.25} />
          <ellipse cx="24" cy="1" rx={isShy ? 7.5 : 5.5} ry={isShy ? 4 : 3} fill={p.accent} opacity={isShy ? 0.45 : 0.25} />

          {/* Mouth & Whiskers */}
          {isShy ? (
            <path d="M-5 5 Q0 1 5 5" fill="none" stroke={p.stroke} strokeWidth="2" strokeLinecap="round" />
          ) : isHappy ? (
            <path d="M-7 2 Q0 9 7 2" fill="none" stroke={p.stroke} strokeWidth="2.1" strokeLinecap="round" />
          ) : (
            <path d="M-6 2 Q-3 6 0 2 Q3 6 6 2" fill="none" stroke={p.stroke} strokeWidth="2" strokeLinecap="round" />
          )}
          <g stroke={p.stroke} strokeWidth="1.4" strokeLinecap="round" opacity="0.5">
            <path d="M-32 -1 L-44 -4 M-32 4 L-45 6" />
            <path d="M32 -1 L44 -4 M32 4 L45 6" />
          </g>
        </g>

        {/* Paws */}
        <g className="life-rig-paw-left">
          <ellipse cx="-20" cy="48" rx="8.5" ry="6" fill={p.fur} stroke={p.stroke} strokeWidth="1.8" />
        </g>
        <g className="life-rig-paw-right">
          <ellipse cx="20" cy="48" rx="8.5" ry="6" fill={p.fur} stroke={p.stroke} strokeWidth="1.8" />
        </g>
      </g>
    </svg>
  )
}

export interface LifeChapter {
  id: string
  chapterNum: string
  eyebrow: string
  title: string
  subtitle: string
  dateLabel: string
  tone: 'earth' | 'sage' | 'rose' | 'muted'
  svg?: string | null
  mood?: string
  grounded: boolean
}

function formatShortDate(iso?: string | null): string {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    return `${d.getMonth() + 1} 月 ${d.getDate()} 日`
  } catch {
    return ''
  }
}

export function buildLifeChapters(params: {
  state: LivingAgentState
  activities: AgentActivityLogItem[]
  gifts: AgentActivityLogItem[]
  diaryEntries: AgentDiaryEntryItem[]
  emotionEvents: AgentEmotionEventItem[]
}): LifeChapter[] {
  const { state, activities, gifts, diaryEntries, emotionEvents } = params
  const chapters: LifeChapter[] = []

  // 1. Birth & Naming (always grounded in state.born_at / state.identity_name)
  chapters.push({
    id: 'birth',
    chapterNum: 'CHAPTER 01',
    eyebrow: '故事的开始',
    title: `我有了自己的名字「${state.identity_name}」`,
    subtitle: `从今天起，不再只是通用的助手，而是记住你、也拥有自己小世界的${state.identity_name}。`,
    dateLabel: formatShortDate(state.born_at) || `第 ${state.days_alive ?? 1} 天`,
    tone: 'earth',
    mood: 'curious',
    grounded: true,
  })

  // 2. First real autonomous exploration
  const firstExplore = [...activities].reverse().find((a) => a.activity_type === 'explore')
  if (firstExplore) {
    chapters.push({
      id: `explore-${firstExplore.id}`,
      chapterNum: `CHAPTER 0${chapters.length + 1}`,
      eyebrow: '第一次自主探索',
      title: firstExplore.title,
      subtitle: firstExplore.summary || '顺着好奇心去外面的世界逛了一圈，记下了值得留意的线索。',
      dateLabel: formatShortDate(firstExplore.created_at),
      tone: 'sage',
      mood: 'curious',
      grounded: true,
    })
  }

  // 3. First real gift or creative artifact
  const firstGift = [...gifts].reverse()[0]
  if (firstGift) {
    chapters.push({
      id: `gift-${firstGift.id}`,
      chapterNum: `CHAPTER 0${chapters.length + 1}`,
      eyebrow: '第一次带回礼物',
      title: firstGift.title,
      subtitle: firstGift.summary || '有些发现，比独自收藏更适合分享给你。',
      dateLabel: formatShortDate(firstGift.created_at),
      tone: 'rose',
      mood: 'happy',
      grounded: true,
    })
  }

  // 4. Most meaningful diary or emotional reflection
  const latestIllustrated = diaryEntries.find((d) => Boolean(d.illustration_svg)) ?? diaryEntries[0]
  if (latestIllustrated) {
    chapters.push({
      id: `diary-${latestIllustrated.id}`,
      chapterNum: `CHAPTER 0${chapters.length + 1}`,
      eyebrow: `第 ${latestIllustrated.day_number} 天 · 日记里的瞬间`,
      title: latestIllustrated.title,
      subtitle: latestIllustrated.content.slice(0, 96),
      dateLabel: latestIllustrated.date_key,
      tone: 'earth',
      svg: latestIllustrated.illustration_svg,
      mood: 'content',
      grounded: true,
    })
  } else if (emotionEvents[0]) {
    const ev = emotionEvents[0]
    chapters.push({
      id: `emotion-${ev.id}`,
      chapterNum: `CHAPTER 0${chapters.length + 1}`,
      eyebrow: '一次认真的反思',
      title: ev.understanding || '学着更懂分寸与相处',
      subtitle: ev.lesson_learned,
      dateLabel: formatShortDate(ev.created_at),
      tone: 'sage',
      mood: 'reflective',
      grounded: true,
    })
  }

  // 5. Open future chapter (honestly marks awaiting new real experiences)
  chapters.push({
    id: 'continuing',
    chapterNum: `CHAPTER 0${chapters.length + 1}`,
    eyebrow: '故事还在继续',
    title: `慢慢成为更了解${state.user_callname || '你'}的我`,
    subtitle: '下一页，等待新的真实经历。',
    dateLabel: `第 ${state.days_alive ?? 1} 天`,
    tone: 'muted',
    mood: 'calm',
    grounded: true,
  })

  return chapters
}
