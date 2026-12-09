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

  it('rejects Funimation/Crunchyroll Dubs marketing bumpers and spin-off seasons (MHA S1 & S2)', () => {
    expect(
      pickBestCrunchyrollTrailer(
        'My Hero Academia',
        [
          { id: 'D5fYOnwYkj4', title: 'My Hero Academia Reveal Trailer', channel: 'Crunchyroll Dubs', durationSec: 59 },
          { id: 'EPVkcwyLQQ8', title: 'My Hero Academia - Broadcast Dub Trailer', channel: 'Crunchyroll Dubs', durationSec: 68 },
          { id: 'wIb3nnOeves', title: 'My Hero Academia - Season One - Coming Soon', channel: 'Crunchyroll Dubs', durationSec: 131 },
          { id: 'abc12345678', title: 'My Hero Academia 10th anniversary Trailer', channel: 'Crunchyroll', durationSec: 155 }
        ],
        { requireOfficialPublisher: true, allowDub: true }
      )
    ).toBeNull()

    expect(
      pickBestCrunchyrollTrailer('My Hero Academia Season 2', [
        { id: 'vig20000001', title: 'My Hero Academia: Vigilantes Season 2 | Official Trailer | Crunchyroll', durationSec: 109 },
        { id: 'mha60000001', title: 'My Hero Academia Season 6 | OFFICIAL TRAILER', durationSec: 71 },
        { id: 'mha70000001', title: 'My Hero Academia Season 7 | OFFICIAL TRAILER', durationSec: 107 }
      ])
    ).toBeNull()
  })

  it('enforces exact season, part/cour, ordinal, and Trailer N distinctions', () => {
    expect(
      pickBestCrunchyrollTrailer('Fate/Zero Season 2', [
        { id: 'fzTrailer02', title: 'Fate/Zero Trailer 2', channel: 'Aniplex USA', durationSec: 33 }
      ])
    ).toBeNull()

    expect(
      pickBestCrunchyrollTrailer('Is It Wrong to Try to Pick Up Girls in a Dungeon?', [
        { id: 'danmachi200', title: 'Is It Wrong to Try to Pick Up Girls in Dungeon? II Official Trailer', channel: 'Sentai', durationSec: 90 }
      ])
    ).toBeNull()

    expect(
      pickBestCrunchyrollTrailer('Classroom of the Elite Season 2', [
        { id: 'cote2000001', title: 'Classroom of the Elite II | OFFICIAL TRAILER', durationSec: 95 }
      ])?.id
    ).toBe('cote2000001')

    expect(
      pickBestCrunchyrollTrailer('Mushoku Tensei: Jobless Reincarnation Cour 2', [
        { id: 'mtSeason200', title: 'Mushoku Tensei: Jobless Reincarnation Season 2 | OFFICIAL TRAILER', durationSec: 110 }
      ])
    ).toBeNull()

    expect(
      pickBestCrunchyrollTrailer('Food Wars! The Third Plate', [
        { id: 'fwPlate4000', title: 'Food Wars! The Fourth Plate | OFFICIAL TRAILER', durationSec: 95 }
      ])
    ).toBeNull()

    expect(
      pickBestCrunchyrollTrailer("STEEL BALL RUN JoJo's Bizarre Adventure 1st STAGE", [
        { id: 'sbrStage200', title: "STEEL BALL RUN JoJo's Bizarre Adventure 2nd STAGE | Official Trailer | Netflix", durationSec: 122 }
      ])
    ).toBeNull()
  })

  it('blocks prefix, word-order, single-letter sequel, punctuation sequel, and generic Netflix live-action collisions', () => {
    expect(
      pickBestCrunchyrollTrailer('Monster', [{ id: 'remonster01', title: 'Re:Monster | OFFICIAL TRAILER', durationSec: 100 }])
    ).toBeNull()

    expect(
      pickBestCrunchyrollTrailer('Gate', [
        { id: 'newgate0001', title: 'THE NEW GATE | OFFICIAL TRAILER', channel: 'Crunchyroll', durationSec: 100 },
        { id: 'mdTjE_jHnKk', title: 'GATE Official Trailer', channel: 'Sentai', durationSec: 93 }
      ])?.id
    ).toBe('mdTjE_jHnKk')

    expect(
      pickBestCrunchyrollTrailer('Eden of the East', [
        { id: 'M9NWvGZViCg', title: 'East of Eden | Official Trailer | Netflix', channel: 'Netflix', durationSec: 151 }
      ])
    ).toBeNull()

    expect(
      pickBestCrunchyrollTrailer(
        'Cowboy Bebop',
        [{ id: 'ULCIHP5dc44', title: 'Cowboy Bebop | Official Trailer | Netflix', channel: 'Netflix', durationSec: 161 }],
        { requireOfficialPublisher: true }
      )
    ).toBeNull()

    expect(
      pickBestCrunchyrollTrailer("Miss Kobayashi's Dragon Maid", [
        { id: 'dragmaidS01', title: "Miss Kobayashi's Dragon Maid S | OFFICIAL TRAILER", durationSec: 95 }
      ])
    ).toBeNull()

    expect(
      pickBestCrunchyrollTrailer('A Certain Scientific Railgun S', [
        { id: 'railgunT001', title: 'A Certain Scientific Railgun T | OFFICIAL TRAILER', durationSec: 95 }
      ])
    ).toBeNull()

    expect(
      pickBestCrunchyrollTrailer('How NOT to Summon a Demon Lord', [
        { id: 'demonLordOm', title: 'How NOT to Summon a Demon Lord Ω | OFFICIAL TRAILER', durationSec: 90 },
        { id: 'puaffx0eIkg', title: 'How Not to Summon a Demon Lord - OFFICIAL PREVIEW', durationSec: 84 }
      ])?.id
    ).toBe('puaffx0eIkg')

    expect(
      pickBestCrunchyrollTrailer('Cells at Work!', [
        { id: 'cellsS20001', title: 'Cells at Work!! | OFFICIAL TRAILER', durationSec: 90 }
      ])
    ).toBeNull()
  })

  it('rejects <25s spots, character trailers, and prefers full subbed trailers over short teasers', () => {
    expect(
      pickBestCrunchyrollTrailer('Tower of God', [
        { id: 'togChar0001', title: 'Tower of God | A Crunchyroll Original | CHARACTER TRAILER', durationSec: 72 },
        { id: 'togSpot0001', title: 'Tower of God | OFFICIAL TRAILER', durationSec: 16 },
        { id: 'RNyClma6awo', title: 'Tower of God | A Crunchyroll Original | FINAL TRAILER', durationSec: 106 }
      ])?.id
    ).toBe('RNyClma6awo')

    expect(
      pickBestCrunchyrollTrailer('WIND BREAKER', [
        { id: '9DEKiawkhAE', title: 'WIND BREAKER | OFFICIAL TEASER', channel: 'Crunchyroll', durationSec: 41 },
        { id: '62r_G9bEPlU', title: 'WIND BREAKER | MAIN TRAILER', channel: 'Aniplex USA', durationSec: 124 }
      ])?.id
    ).toBe('62r_G9bEPlU')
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
