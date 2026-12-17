import { describe, expect, it } from 'vitest'
import { findFragmentIndex } from './offlineMse'

describe('findFragmentIndex', () => {
  const frags = [
    { t: 0, s: 1000, e: 1999 },
    { t: 1.0, s: 2000, e: 2999 },
    { t: 2.04, s: 3000, e: 3999 },
    { t: 3.1, s: 4000, e: 4999 }
  ]

  it('finds the fragment at or just before any timestamp', () => {
    expect(findFragmentIndex(frags, 0)).toBe(0)
    expect(findFragmentIndex(frags, -5)).toBe(0)
    expect(findFragmentIndex(frags, 0.5)).toBe(0)
    expect(findFragmentIndex(frags, 1.0)).toBe(1)
    expect(findFragmentIndex(frags, 2.0)).toBe(2) // within 50ms tolerance of 2.04
    expect(findFragmentIndex(frags, 2.9)).toBe(2)
    expect(findFragmentIndex(frags, 3.1)).toBe(3)
    expect(findFragmentIndex(frags, 999)).toBe(3)
    expect(findFragmentIndex(frags, Number.NaN)).toBe(0)
  })
})
