import { describe, expect, it } from 'vitest'
import { activeRatingCode, getRatingOption, RATING_SYSTEMS, resolveRatingSystem } from './contentRatings'

describe('Crunchyroll content ratings & restrictions', () => {
  it('resolves regional rating systems for BR, IN, AU and defaults to UN (Universal)', () => {
    expect(resolveRatingSystem('GB')).toBe('UN')
    expect(resolveRatingSystem('US')).toBe('UN')
    expect(resolveRatingSystem(undefined)).toBe('UN')
    expect(resolveRatingSystem('br')).toBe('BR')
    expect(resolveRatingSystem('IN')).toBe('IN')
    expect(resolveRatingSystem('AU')).toBe('AU')
  })

  it('extracts the active rating code from extended_maturity_rating and handles badge aliases', () => {
    expect(activeRatingCode('UN', { UN: '14' })).toBe('14')
    expect(activeRatingCode('UN', { UN: '14+' })).toBe('14')
    expect(activeRatingCode('UN', { UN: 'ALL' })).toBe('ALL')
    expect(activeRatingCode('BR', { BR: 'L', UN: '18' })).toBe('L')
    expect(activeRatingCode('IN', { IN: 'U/A 13+' })).toBe('U/A 13+')
    expect(activeRatingCode('AU', { AU: 'MA 15+' })).toBe('MA 15+')
  })

  it('falls back cleanly when extended_maturity_rating is absent on legacy profiles', () => {
    expect(activeRatingCode('UN', undefined, true)).toBe('18')
    expect(activeRatingCode('UN', undefined, false)).toBe('16')
    expect(getRatingOption('UN', '14').badge).toBe('14+')
    expect(RATING_SYSTEMS.UN.options.map((o) => o.code)).toEqual(['ALL', 'PG', '12', '14', '16', '18'])
  })
})
