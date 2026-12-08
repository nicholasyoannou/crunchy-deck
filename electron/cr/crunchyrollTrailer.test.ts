import { describe, it, expect } from 'vitest'
import { pickBestCrunchyrollTrailer, seasonTrailerQuery } from './crunchyrollTrailer.js'

describe('pickBestCrunchyrollTrailer', () => {
  it('prefers the official subbed trailer over dub trailers and sequel trailers', () => {
    const best = pickBestCrunchyrollTrailer('DAN DA DAN', [
      { id: '6Kj1hc54nu0', title: 'DAN DA DAN | DUB TRAILER' },
      { id: 'uXr9Ha9qRHE', title: 'DAN DA DAN Season 2 | Official Trailer 2 | Crunchyroll' },
      { id: '0XJxfbN36Uw', title: 'DAN DA DAN | OFFICIAL TRAILER 1' }
    ])
    expect(best?.id).toBe('0XJxfbN36Uw')
  })

  it('picks the main official trailer and ignores clips, openings, and recaps', () => {
    const best = pickBestCrunchyrollTrailer("Frieren: Beyond Journey's End", [
      { id: 'wDYV0XlPVWg', title: "Frieren: Beyond Journey's End Up Until Now in Less than 5 Minutes" },
      { id: 'n6HZo_33YaQ', title: "Frieren: Beyond Journey's End Season 2 | Official Trailer | Crunchyroll" },
      { id: 'Iwr1aLEDpe4', title: "Frieren: Beyond Journey's End | OFFICIAL TRAILER" },
      { id: 'qgQunxD0qCk', title: "Frieren: Beyond Journey's End | LAUNCH TRAILER" }
    ])
    expect(best?.id).toBe('Iwr1aLEDpe4')
  })

  it('rejects unrelated shows on the channel', () => {
    const best = pickBestCrunchyrollTrailer('Cowboy Bebop', [
      { id: 'YvGSK8mIlt8', title: 'Solo Leveling | OFFICIAL TRAILER' },
      { id: 'pkKu9hLT-t8', title: 'JUJUTSU KAISEN | OFFICIAL TRAILER' }
    ])
    expect(best).toBeNull()
  })
})

describe('seasonTrailerQuery', () => {
  it('names the season the way Crunchyroll titles its trailers', () => {
    const series = 'Demon Slayer: Kimetsu no Yaiba'
    expect(seasonTrailerQuery(series, 'Demon Slayer: Kimetsu no Yaiba Swordsmith Village Arc', 4)).toBe(
      'Demon Slayer: Kimetsu no Yaiba Swordsmith Village Arc'
    )
    expect(seasonTrailerQuery(series, 'Entertainment District Arc', 3)).toBe('Demon Slayer: Kimetsu no Yaiba Entertainment District Arc')
    expect(seasonTrailerQuery(series, 'Demon Slayer: Kimetsu no Yaiba (English Dub)', 2)).toBe('Demon Slayer: Kimetsu no Yaiba Season 2')
    expect(seasonTrailerQuery(series, '', 2)).toBe('Demon Slayer: Kimetsu no Yaiba Season 2')
  })

  it("finds that season's trailer, not the first season's", () => {
    const q = seasonTrailerQuery("Frieren: Beyond Journey's End", "Frieren: Beyond Journey's End Season 2", 2)
    const best = pickBestCrunchyrollTrailer(q, [
      { id: 'Iwr1aLEDpe4', title: "Frieren: Beyond Journey's End | OFFICIAL TRAILER" },
      { id: 'n6HZo_33YaQ', title: "Frieren: Beyond Journey's End Season 2 | Official Trailer | Crunchyroll" }
    ])
    expect(best?.id).toBe('n6HZo_33YaQ')
  })
})
