import { expect, it } from 'vitest'
import { sourceExcerpt, sourceRange } from './source-highlight'

it('locates a unique citation across text spans without changing the reader', () => {
  const root = document.createElement('div')
  root.innerHTML = '<button>电荷为零</button><span>当电 荷</span>\n<span>为零时</span>'
  const original = root.innerHTML
  expect(sourceRange(root, '电荷 为零')?.toString()).toBe('电 荷\n为零')
  expect(root.innerHTML).toBe(original)
  expect(sourceRange(root, '没有出现')).toBeUndefined()
  root.append('电荷为零')
  expect(sourceRange(root, '电荷为零')).toBeUndefined()
})

it('interprets Python character offsets and refuses partial or invalid ranges', () => {
  expect(sourceExcerpt('𝑥与位移', 2, 2)).toBe('位移')
  expect(sourceExcerpt('正文', 1, 2)).toBeUndefined()
  expect(sourceExcerpt('正文', -1, 1)).toBeUndefined()
  expect(sourceExcerpt('正文', NaN, 1)).toBeUndefined()
  expect(sourceExcerpt('正文', 1, 0)).toBeUndefined()
})
