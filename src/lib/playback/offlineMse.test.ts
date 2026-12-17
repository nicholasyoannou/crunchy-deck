import { describe, expect, it } from 'vitest'
import { findFragmentIndex, selectBatchEnd } from './offlineMse'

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

describe('selectBatchEnd', () => {
  const frags = Array.from({ length: 10 }, (_, i) => ({
    t: i * 1.0,
    s: 1000 + i * 400_000,
    e: 1000 + (i + 1) * 400_000 - 1
  }))

  it('batches initial startup fragments up to aheadSecs and maxBytes', () => {
    expect(selectBatchEnd(frags, 0, 0, 3, 2 * 1024 * 1024)).toBe(2) // 0, 1, 2 -> 3 frags (1.2 MB)
    expect(selectBatchEnd(frags, 0, 0, 4, 900_000)).toBe(1) // capped by maxBytes (800 KB)
  })

  it('always covers from keyframe startIdx through minTargetIdx plus ahead buffer', () => {
    // Keyframe at 2, seek target at 5, want 2s ahead -> includes 2..6 (5 frags = 2.0 MB)
    expect(selectBatchEnd(frags, 2, 5, 2, 2 * 1024 * 1024)).toBe(6)
    // Even if GOP exceeds maxBytes, never truncates before minTargetIdx
    expect(selectBatchEnd(frags, 2, 5, 2, 500_000)).toBe(5)
  })
})
