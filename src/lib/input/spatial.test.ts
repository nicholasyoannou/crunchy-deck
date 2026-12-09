import { describe, it, expect } from 'vitest'
import { nearestInDirection, resolveOverride, type Focusable } from './spatial'

// 2x2 grid:  A B
//            C D
const grid: Focusable[] = [
  { id: 'A', rect: { x: 0, y: 0, width: 100, height: 100 } },
  { id: 'B', rect: { x: 200, y: 0, width: 100, height: 100 } },
  { id: 'C', rect: { x: 0, y: 200, width: 100, height: 100 } },
  { id: 'D', rect: { x: 200, y: 200, width: 100, height: 100 } }
]

describe('nearestInDirection', () => {
  it('moves right to the immediate neighbor', () => {
    expect(nearestInDirection('A', grid, 'right')).toBe('B')
  })
  it('moves down to the element below, not diagonal', () => {
    expect(nearestInDirection('A', grid, 'down')).toBe('C')
  })
  it('returns null at the edge', () => {
    expect(nearestInDirection('B', grid, 'right')).toBeNull()
  })
  it('prefers the nearer of two candidates in-line', () => {
    const row: Focusable[] = [
      { id: 'A', rect: { x: 0, y: 0, width: 50, height: 50 } },
      { id: 'B', rect: { x: 100, y: 0, width: 50, height: 50 } },
      { id: 'C', rect: { x: 400, y: 0, width: 50, height: 50 } }
    ]
    expect(nearestInDirection('A', row, 'right')).toBe('B')
  })
  it('stays on the same row when moving right across variable-width wrapped chips', () => {
    // Reproduces Simulcast Seasons: narrow chip A next to wide chip B on row 1,
    // with chip C on row 2 whose center is geometrically closer than B's center.
    const chips: Focusable[] = [
      { id: 'r1-0', rect: { x: 40, y: 80, width: 120, height: 40 } },
      { id: 'r1-1', rect: { x: 172, y: 80, width: 200, height: 40 } },
      { id: 'r2-0', rect: { x: 40, y: 132, width: 180, height: 40 } },
      { id: 'r2-1', rect: { x: 232, y: 132, width: 220, height: 40 } }
    ]
    expect(nearestInDirection('r1-0', chips, 'right')).toBe('r1-1')
    // At the right edge of row 1, pressing right stays on edge instead of diving into row 2.
    expect(nearestInDirection('r1-1', chips, 'right')).toBeNull()
    // Pressing down still steps cleanly into row 2.
    expect(nearestInDirection('r1-0', chips, 'down')).toBe('r2-0')
  })
})

describe('resolveOverride', () => {
  it('returns the override target id when present', () => {
    expect(resolveOverride({ right: 'PLAY' }, 'right')).toBe('PLAY')
  })
  it('returns null when no override for that direction', () => {
    expect(resolveOverride({ up: 'X' }, 'down')).toBeNull()
  })
})
