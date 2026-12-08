import { describe, expect, it } from 'vitest'
import { computeOskLift } from './oskAvoidance'

describe('computeOskLift', () => {
  const DECK_H = 533 // 800px Steam Deck height at 1.5x UI zoom

  it('does not lift inputs already in the uncovered upper half (e.g. Search bar or upper forms)', () => {
    expect(computeOskLift(24, 68, DECK_H, 0)).toBe(0)
    expect(computeOskLift(200, 255, DECK_H, 0)).toBe(0)
  })

  it('lifts lower-half inputs (profile name / account password) above the Steam OSK', () => {
    // Input sitting at y=280..320 on a 533px viewport (safeBottom = 255)
    const lift = computeOskLift(280, 320, DECK_H, 0)
    expect(lift).toBe(65)
    expect(320 - lift).toBe(255)
    expect(280 - lift).toBeGreaterThanOrEqual(44)
  })

  it('uses explicit virtualKeyboard height when reported by the platform', () => {
    // Keyboard covers bottom 200px -> safeBottom = 533 - 200 - 16 = 317; field at 260..300 needs 0 lift
    expect(computeOskLift(260, 300, DECK_H, 0, 200)).toBe(0)
    // Field at 310..350 needs 33px lift
    expect(computeOskLift(310, 350, DECK_H, 0, 200)).toBe(33)
  })

  it('caps lift so the input and its label are never pushed past the top edge', () => {
    const lift = computeOskLift(60, 300, DECK_H, 0)
    expect(lift).toBe(16) // 60 - 44 = 16
  })

  it('accounts for an existing shift when switching directly between two inputs without double-lifting', () => {
    // Original unshifted coords are y=300..340; currently lifted by 65px so DOM rect reads y=235..275
    const nextLift = computeOskLift(235, 275, DECK_H, 65)
    expect(nextLift).toBe(85) // 340 - 255 = 85
  })
})
