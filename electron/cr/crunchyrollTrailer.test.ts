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

  it('rejects movies, spin-offs, later-season arcs, games, and crossovers for a base series', () => {
    expect(
      pickBestCrunchyrollTrailer('That Time I Got Reincarnated as a Slime', [
        { id: 'qnFfPdaZJO4', title: 'That Time I Got Reincarnated as a Slime The Movie: Tears of the Azure Sea | Official Trailer' },
        { id: '0FwonLrjji8', title: 'That Time I Got Reincarnated as a Slime Tears of the Azure Sea | Dub Trailer' },
        { id: 'uOzwqb74K34', title: 'That Time I Got Reincarnated as a Slime | OFFICIAL PREVIEW' }
      ])?.id
    ).toBe('uOzwqb74K34')

    expect(
      pickBestCrunchyrollTrailer('My Hero Academia', [
        { id: 'tU092KyDmco', title: 'My Hero Academia: Vigilantes | Official Trailer | Crunchyroll' },
        { id: 'ax7LZMzpdF4', title: 'My Hero Academia | DARK HERO ARC TRAILER' },
        { id: 'zz37nGym3OQ', title: 'My Hero Academia FINAL SEASON | Official Trailer | Crunchyroll' }
      ])
    ).toBeNull()

    expect(
      pickBestCrunchyrollTrailer('Classroom of the Elite', [
        { id: '7Kh57Ff2wL0', title: 'Classroom of the Elite | Official Trailer | Crunchyroll Game Vault' },
        { id: 'a84AQbBnZGM', title: 'Classroom of the Elite II | OFFICIAL TRAILER' }
      ])
    ).toBeNull()

    expect(
      pickBestCrunchyrollTrailer('Fire Force', [
        { id: '_AT3Infi0xQ', title: 'Fire Force x The Eminence in Shadow: Master of Garden Collaboration | Official Trailer' },
        { id: 'fzM43HZ6oeg', title: 'Fire Force | OFFICIAL PREVIEW' }
      ])?.id
    ).toBe('fzM43HZ6oeg')

    expect(
      pickBestCrunchyrollTrailer('Attack on Titan', [
        { id: '3xNH23QkNpk', title: 'Attack on Titan: THE LAST ATTACK | OFFICIAL TRAILER | In Theaters February 10' },
        { id: 'MUCN-JwUvbY', title: 'Attack on Titan Final Season | OFFICIAL TRAILER' }
      ])
    ).toBeNull()
  })

  it('matches spaceless titles, Directors Cut S1, and verified official publishers only on fallback', () => {
    expect(
      pickBestCrunchyrollTrailer('BLUELOCK', [
        { id: 'IYeipQNZFxE', title: 'BLUE LOCK | Official Trailer | Crunchyroll' }
      ])?.id
    ).toBe('IYeipQNZFxE')

    expect(
      pickBestCrunchyrollTrailer('Re:ZERO -Starting Life in Another World-', [
        { id: '65BiDF9YdGg', title: "Re:ZERO -Starting Life in Another World- Director's Cut | OFFICIAL TRAILER" }
      ])?.id
    ).toBe('65BiDF9YdGg')

    expect(
      pickBestCrunchyrollTrailer(
        'Overlord',
        [
          { id: 'USPd0vX2sdc', title: 'OVERLORD (2018)- Official Trailer - Paramount Pictures', channel: 'Paramount Pictures' },
          { id: 'uhlBqFj9kDw', title: 'Overlord - Trailer', channel: 'All the Anime' }
        ],
        { requireOfficialPublisher: true }
      )?.id
    ).toBe('uhlBqFj9kDw')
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
