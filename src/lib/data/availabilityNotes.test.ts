import { describe, expect, it } from 'vitest'
import { formatAvailabilityNote } from './availabilityNotes'

describe('formatAvailabilityNote', () => {
  it('appends time from now in brackets for an upcoming date across a year boundary', () => {
    const now = new Date(2026, 11, 16, 18, 0) // Dec 16, 2026
    expect(formatAvailabilityNote('Premieres January 11th', now)).toBe('Premieres January 11th (in 26 days)')
    expect(formatAvailabilityNote('Premieres January 11, 2027.', now)).toBe('Premieres January 11, 2027 (in 26 days).')
    expect(formatAvailabilityNote('Coming 11th January', now)).toBe('Coming 11th January (in 26 days)')
  })

  it('omits brackets when the date is today', () => {
    const jan11 = new Date(2027, 0, 11, 9, 30) // Jan 11, 2027
    expect(formatAvailabilityNote('Premieres January 11th', jan11)).toBe('Premieres January 11th')
    expect(formatAvailabilityNote('Premieres January 11, 2027', jan11)).toBe('Premieres January 11, 2027')
  })

  it('handles 1 day, months, and past dates cleanly', () => {
    expect(formatAvailabilityNote('Premieres January 11th', new Date(2027, 0, 10))).toBe(
      'Premieres January 11th (in 1 day)'
    )
    expect(formatAvailabilityNote('Premieres March 11, 2027', new Date(2027, 0, 11))).toBe(
      'Premieres March 11, 2027 (in 2 months)'
    )
    expect(formatAvailabilityNote('Premieres March 15, 2027', new Date(2027, 0, 11))).toBe(
      'Premieres March 15, 2027 (in 2 months, 4 days)'
    )
    // Recently passed without year -> no brackets
    expect(formatAvailabilityNote('Premieres January 11th', new Date(2027, 0, 15))).toBe('Premieres January 11th')
    // Explicitly in the past -> no brackets
    expect(formatAvailabilityNote('Premiered January 11, 2025', new Date(2026, 11, 16))).toBe(
      'Premiered January 11, 2025'
    )
    // Non-date notes stay untouched
    expect(formatAvailabilityNote('Subbed & Dubbed', new Date(2026, 11, 16))).toBe('Subbed & Dubbed')
    expect(formatAvailabilityNote('Season 2 may arrive later', new Date(2026, 11, 16))).toBe(
      'Season 2 may arrive later'
    )
  })
})
