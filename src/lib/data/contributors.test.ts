import { describe, it, expect } from 'vitest'
import CONTRIBUTORS from './contributors.generated'

describe('About contributors (generated at release)', () => {
  it('are people only, most contributions first', () => {
    expect(CONTRIBUTORS.map((c) => c.login)).not.toContain('codex')
    const counts = CONTRIBUTORS.map((c) => c.contributions)
    expect(counts).toEqual([...counts].sort((a, b) => b - a))
  })
})
