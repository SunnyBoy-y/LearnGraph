// 流统计纯函数补测（git 旁路：*.test.* 被忽略）
import { describe, it, expect } from 'vitest'
import {
  beginStreamStats,
  recordStreamDelta,
  lookupStreamStats,
  linkStreamStats,
  streamStatsKey,
  estimateStreamTokens,
  formatMilliseconds,
  formatTokensPerSecond,
  deltaTextOf,
} from './stream-stats'

describe('stream-stats', () => {
  it('begin/record/lookup 生命周期', () => {
    beginStreamStats('m1', 1000)
    recordStreamDelta('m1', 'hello')
    const stats = lookupStreamStats('m1')
    expect(stats).toBeDefined()
    expect(stats!.asciiChars).toBe(5)
    expect(stats!.cjkChars).toBe(0)
  })

  it('未注册消息 lookup 返回 undefined，record 静默忽略', () => {
    expect(lookupStreamStats('nope')).toBeUndefined()
    recordStreamDelta('nope', 'x') // 不抛异常
  })

  it('正式消息继承提交时间，不同重试版本的计时互不覆盖', () => {
    beginStreamStats('temp-first', 100)
    linkStreamStats('temp-first', 'saved', 1)
    recordStreamDelta('temp-first', 'first')
    expect(lookupStreamStats(streamStatsKey('saved', 1))?.firstDeltaAt).toBeTruthy()
    beginStreamStats('temp-retry', 200)
    linkStreamStats('temp-retry', 'saved', 2)
    expect(lookupStreamStats(streamStatsKey('saved', 2))?.firstDeltaAt).toBeNull()
    expect(lookupStreamStats(streamStatsKey('saved', 1))?.startedAt).toBe(100)
    expect(lookupStreamStats(streamStatsKey('saved', 3))).toBeUndefined()
  })

  it('estimateStreamTokens：CJK≈0.8 token/字符，ASCII≈4 字符/token', () => {
    const base = { startedAt: 0, firstDeltaAt: 0, lastDeltaAt: 0 } as const
    expect(estimateStreamTokens({ ...base, cjkChars: 100, asciiChars: 0 })).toBe(80)
    expect(estimateStreamTokens({ ...base, cjkChars: 0, asciiChars: 80 })).toBe(20)
    expect(estimateStreamTokens({ ...base, cjkChars: 0, asciiChars: 0 })).toBe(0)
  })

  it('formatMilliseconds 格式化', () => {
    expect(formatMilliseconds(1500)).toBe('1.5s')
    expect(formatMilliseconds(500)).toBe('500ms')
    expect(formatMilliseconds(-1)).toBe('–')
  })

  it('formatTokensPerSecond 格式化', () => {
    expect(formatTokensPerSecond(10.4)).toBe('10.4 tok/s')
    expect(formatTokensPerSecond(150)).toBe('150 tok/s')
    expect(formatTokensPerSecond(0)).toBe('–')
  })

  it('deltaTextOf 提取 SSE 事件的 content_delta', () => {
    beginStreamStats('no-text', 1000)
    for (const part of [{}, { type: 'reasoning', content_delta: 'thinking' }, { type: 'text', content_delta: '' }]) {
      recordStreamDelta('no-text', deltaTextOf({ part }))
    }
    expect(lookupStreamStats('no-text')?.firstDeltaAt).toBeNull()
    expect(deltaTextOf({ part: { content_delta: 'abc' } })).toBe('abc')
    expect(deltaTextOf({ part: {} })).toBe('')
    expect(deltaTextOf({})).toBe('')
  })

  it('只把首个有正文的分片计入等待时间，保留后续分隔空格', () => {
    const timing = { traceId: 'body-only', start: performance.now(), marks: {} }
    beginStreamStats('body-only', Date.now(), timing)
    for (const [kind, content_delta] of [['progress', '正在准备'], ['plan_narration', '先查资料'],
      ['commentary', '正在检索'], ['final_answer', ' \n\u200b\ufeff']]) {
      recordStreamDelta('body-only', deltaTextOf({ part: { type: 'text', data: { kind }, content_delta } }))
    }
    expect(lookupStreamStats('body-only')?.firstDeltaAt).toBeNull()
    expect(timing.marks).not.toHaveProperty('text')
    recordStreamDelta('body-only', deltaTextOf({ part: { type: 'text', content_delta: '答案' } }))
    expect(timing.marks).toHaveProperty('text')
    recordStreamDelta('body-only', ' ')
    expect(lookupStreamStats('body-only')).toMatchObject({ cjkChars: 2, asciiChars: 1 })
  })
})
