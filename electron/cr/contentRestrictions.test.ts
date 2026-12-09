import { describe, it, expect } from 'vitest'
import { checkContentRestriction, isUnrestrictedCode, ratingRank } from './contentRestrictions.js'

describe('checkContentRestriction', () => {
  it('blocks 14+ / TV-14 / 16+ / 18+ content when profile is set to PG', () => {
    expect(
      checkContentRestriction({
        contentRating: '14',
        profileExtended: { UN: 'PG' },
        profileMature: false,
        country: 'GB'
      })
    ).toEqual({ restricted: true, contentRating: '14+', profileLimit: 'PG' })

    expect(
      checkContentRestriction({
        contentRatings: ['TV-14'],
        profileExtended: { UN: 'PG' },
        profileMature: false,
        country: 'GB'
      })
    ).toEqual({ restricted: true, contentRating: '14+', profileLimit: 'PG' })

    expect(
      checkContentRestriction({
        contentRating: '16+',
        profileExtended: { UN: 'PG' },
        profileMature: false
      }).restricted
    ).toBe(true)

    expect(
      checkContentRestriction({
        contentRating: 'TV-MA',
        profileExtended: { UN: 'PG' },
        profileMature: false
      }).restricted
    ).toBe(true)
  })

  it('allows ALL and PG content when profile is set to PG', () => {
    expect(
      checkContentRestriction({
        contentRating: 'ALL',
        profileExtended: { UN: 'PG' },
        profileMature: false
      }).restricted
    ).toBe(false)

    expect(
      checkContentRestriction({
        contentRating: 'TV-PG',
        profileExtended: { UN: 'PG' },
        profileMature: false
      }).restricted
    ).toBe(false)
  })

  it('enforces exact tier boundaries across UN, BR, IN, and AU systems', () => {
    expect(checkContentRestriction({ contentRating: '14', profileExtended: { UN: '14' } }).restricted).toBe(false)
    expect(checkContentRestriction({ contentRating: '16', profileExtended: { UN: '14' } }).restricted).toBe(true)
    expect(checkContentRestriction({ contentRating: '18', profileExtended: { UN: '18' }, profileMature: true }).restricted).toBe(false)

    expect(checkContentRestriction({ contentRating: '14', profileExtended: { BR: '12' }, country: 'BR' }).restricted).toBe(true)
    expect(checkContentRestriction({ contentRating: 'U/A 16+', profileExtended: { IN: 'U/A 13+' }, country: 'IN' }).restricted).toBe(true)
    expect(checkContentRestriction({ contentRating: 'MA 15+', profileExtended: { AU: 'PG' }, country: 'AU' }).restricted).toBe(true)
  })

  it('falls back to isMature when explicit rating codes are absent', () => {
    expect(
      checkContentRestriction({
        isMature: true,
        profileExtended: { UN: '16' },
        profileMature: false
      })
    ).toEqual({ restricted: true, contentRating: '18+', profileLimit: '16+' })

    expect(isUnrestrictedCode('UN', '18')).toBe(true)
    expect(isUnrestrictedCode('UN', 'PG')).toBe(false)
    expect(ratingRank('TV-14', 'UN')).toBe(3)
  })
})
