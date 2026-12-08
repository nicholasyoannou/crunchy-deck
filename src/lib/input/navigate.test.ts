import { describe, it, expect, beforeEach } from 'vitest'
import { focusables, moveFocus, ensureFocus } from './navigate'

function el(id: string, x: number, y: number) {
  const d = document.createElement('button')
  d.id = id
  d.setAttribute('data-focusable', '')
  d.tabIndex = 0
  const rect = { x, y, width: 100, height: 100, top: y, left: x, right: x + 100, bottom: y + 100, toJSON() {} }
  // jsdom has no layout: stub geometry so focusables() includes it and math works
  d.getBoundingClientRect = () => rect as DOMRect
  d.getClientRects = () => [rect] as unknown as DOMRectList
  document.body.appendChild(d)
  return d
}

describe('navigate (dom)', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
  })

  it('collects elements marked data-focusable', () => {
    el('A', 0, 0)
    el('B', 200, 0)
    expect(focusables().map((f) => f.id).sort()).toEqual(['A', 'B'])
  })

  it('moveFocus moves focus to the right neighbor', () => {
    const a = el('A', 0, 0)
    el('B', 200, 0)
    a.focus()
    moveFocus('right')
    expect(document.activeElement?.id).toBe('B')
  })

  it('moveFocus honors a data-override', () => {
    const a = el('A', 0, 0)
    el('B', 200, 0)
    el('Z', 0, 400)
    a.setAttribute('data-down', '#Z')
    a.focus()
    moveFocus('down')
    expect(document.activeElement?.id).toBe('Z')
  })

  it('ensureFocus does not re-focus text inputs (prevents Steam OSK double-open on Search)', () => {
    const input = document.createElement('input')
    input.id = 'search-input'
    input.setAttribute('data-focusable', '')
    document.body.appendChild(input)
    input.blur()

    ensureFocus()
    expect(document.activeElement).not.toBe(input)

    // When a non-input focusable exists (e.g. a search result card), ensureFocus picks it instead.
    const card = el('search-0', 0, 120)
    ensureFocus()
    expect(document.activeElement).toBe(card)
  })

  it('scrolls a scrollable container to the very top or bottom when reaching extreme focusables', () => {
    const scroller = document.createElement('div')
    scroller.style.overflowY = 'auto'
    Object.defineProperty(scroller, 'scrollHeight', { value: 1200, configurable: true })
    Object.defineProperty(scroller, 'clientHeight', { value: 500, configurable: true })
    const scrolled: number[] = []
    scroller.scrollTo = ((opts: any) => scrolled.push(opts.top)) as any
    document.body.appendChild(scroller)

    const mk = (id: string, y: number) => {
      const b = document.createElement('button')
      b.id = id
      b.setAttribute('data-focusable', '')
      b.getBoundingClientRect = () => ({ x: 0, y, width: 200, height: 50, top: y, left: 0, right: 200, bottom: y + 50, toJSON() {} })
      b.getClientRects = () => [{}] as any
      scroller.appendChild(b)
      return b
    }

    const first = mk('top-item', 160)
    const last = mk('bottom-item', 400)

    first.focus()
    moveFocus('down')
    expect(document.activeElement).toBe(last)
    expect(scrolled[scrolled.length - 1]).toBe(1200)

    moveFocus('up')
    expect(document.activeElement).toBe(first)
    expect(scrolled[scrolled.length - 1]).toBe(0)
  })
})
