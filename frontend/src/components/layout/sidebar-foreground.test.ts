import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { parse } from 'postcss'
import { contrastRatio } from '@/lib/appearance'

const sidebarCss = readFileSync('src/components/layout/sidebar-navigation.css', 'utf8')
const indexCss = readFileSync('src/index.css', 'utf8')

function declarations(css: string, selector: string) {
  const result: Record<string, string> = {}
  parse(css).walkRules(rule => {
    if (!rule.selectors.includes(selector)) return
    rule.each(node => { if (node.type === 'decl') result[node.prop] = node.value })
  })
  return result
}

describe('neutral sidebar palette', () => {
  it('uses one neutral icon color instead of per-entry accent colors', () => {
    expect(declarations(sidebarCss, '.sidebar-nav')['--lg-sidebar-nav-icon']).toBe('#737373')
    expect(declarations(sidebarCss, '.dark .sidebar-nav')['--lg-sidebar-nav-icon']).toBe('var(--text-secondary)')
    for (const label of ['新对话', '图谱', '路线', '资料', '产物', '定时任务']) {
      expect(declarations(sidebarCss, `.sidebar-nav [data-nav-label='${label}']`)).not.toHaveProperty('--lg-sidebar-nav-icon')
      expect(declarations(indexCss, `.sidebar-nav [data-nav-label='${label}'] > svg`)).not.toHaveProperty('color')
    }
  })

  it('gives the selected route a persistent marker distinct from hover', () => {
    expect(declarations(indexCss, ".dark .sidebar-nav [data-nav-label][aria-current='page']"))
      .toMatchObject({ background: 'var(--bg-selected)', color: 'var(--primary)', 'box-shadow': 'inset 2px 0 var(--primary)' })
  })

  it('keeps menu hints, form borders, graph edges and primary buttons readable on their actual surfaces', () => {
    const dark = declarations(indexCss, 'html.dark[data-color-mode]')
    const cases = [
      ['--text-muted', '--bg-popover-hover', 4.5],
      ['--border-control', '--bg-input', 3],
      ['--border-control', '--bg-dialog', 3],
      ['--graph-relation', '--bg-surface', 3],
      ['--action-accent', '--bg-selected', 3],
      ['--action-accent', '--bg-main', 4.5],
      ['--primary-hover', '--bg-main', 4.5],
      ['--primary-pressed', '--bg-main', 4.5],
    ] as const
    for (const [foreground, background, minimum] of cases) {
      expect(contrastRatio(dark[foreground], dark[background]), `${foreground} on ${background}`).toBeGreaterThanOrEqual(minimum)
    }
  })

  it('emphasizes section labels and preserves session selection styling', () => {
    expect(declarations(sidebarCss, '.sidebar-nav .sidebar-section__toggle')['font-weight']).toBe('700')
    expect(declarations(sidebarCss, '.sidebar-nav:not(.is-mobile) .sidebar-section__toggle')).not.toHaveProperty('font-weight')
    expect(declarations(sidebarCss, '.sidebar-nav .sidebar-project__session.is-active'))
      .toMatchObject({ background: 'color-mix(in srgb, var(--foreground) 8%, var(--sidebar))', color: 'var(--sidebar-accent-foreground)' })
  })
})
