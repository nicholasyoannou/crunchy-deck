import { describe, expect, it } from 'vitest'
import { computeOskLift } from './oskAvoidance'

describe('computeOskLift', () => {
  const DECK_H = 533 // 800px Steam Deck height at 1.5x UI zoom

  it('does not lift inputs already in the safe top 40% (e.g. Search bar)', () => {
    expect(computeOskLift(24, 68, DECK_H, 0)).toBe(0)
    expect(computeOskLift(160, 213, DECK_H, 0)).toBe(0)
  })

  it('lifts lower-half inputs (profile name / account password) above the Steam OSK', () => {
    // Input sitting at y=270..310 on a 533px viewport (safeBottom = 213)
    const lift = computeOskLift(270, 310, DECK_H, 0)
    expect(lift).toBe(97)
    expect(310 - lift).toBe(213)
    expect(270 - lift).toBeGreaterThanOrEqual(44)
  })

  it('caps lift so the input and its label are never pushed past the top edge', () => {
    // Tall or high-placed element whose bottom exceeds safeBottom but top is near the top edge
    const lift = computeOskLift(60, 260, DECK_H, 0)
    expect(lift).toBe(16) // 60 - 44 = 16
  })

  it('accounts for an existing shift when switching directly between two inputs without double-lifting', () => {
    // Original unshifted coords are y=300..340; currently lifted by 97px so DOM rect reads y=203..243
    const nextLift = computeOskLift(203, 243, DECK_H, 97)
    expect(nextLift).toBe(127) // 340 - 213 = 127
  })
})
