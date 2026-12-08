import { describe, expect, it } from 'vitest'
import {
  buildFranchiseGraph,
  formatAniListDate,
  formatMalDate,
  resolveEpisodeInFranchise,
  type RawAniListNode
} from './trackerMapper'

function node(
  id: number,
  malId: number,
  format: string,
  episodes: number | null,
  startYear: number,
  titles: string[],
  relations: Array<[string, number]> = [],
  duration = format === 'MOVIE' ? 110 : 24
): RawAniListNode {
  return {
    id,
    idMal: malId,
    type: 'ANIME',
    format,
    episodes,
    duration,
    startDate: { year: startYear, month: 4, day: 1 },
    title: { english: titles[0], romaji: titles[1] ?? titles[0], native: null },
    synonyms: titles.slice(2),
    relations: {
      edges: relations.map(([relationType, targetId]) => ({
        relationType,
        node: { id: targetId, type: 'ANIME' }
      }))
    }
  }
}

function makeGraph(seedId: number, list: RawAniListNode[]) {
  const map = new Map<number, RawAniListNode>()
  for (const n of list) map.set(n.id, n)
  return buildFranchiseGraph(seedId, map, 1000)!
}

describe('Crunchyroll -> AniList / MAL franchise mapping', () => {
  it('maps SPY x FAMILY split cours (S1E1..12 -> Part 1, S1E13..25 -> Cour 2, S2E1..12 -> Season 2)', () => {
    const graph = makeGraph(140960, [
      node(140960, 50265, 'TV', 12, 2022, ['SPY x FAMILY'], [['SEQUEL', 142838]]),
      node(142838, 50602, 'TV', 13, 2022, ['SPY x FAMILY Cour 2', 'SPY x FAMILY Part 2'], [
        ['PREQUEL', 140960],
        ['SEQUEL', 158927]
      ]),
      node(158927, 53887, 'TV', 12, 2023, ['SPY x FAMILY Season 2'], [
        ['PREQUEL', 142838],
        ['SIDE_STORY', 158928]
      ]),
      node(158928, 53888, 'MOVIE', 1, 2023, ['SPY x FAMILY CODE: White'], [['PARENT', 158927]])
    ])

    // S1 Ep 12 -> Part 1 completed
    expect(
      resolveEpisodeInFranchise(graph, {
        seriesId: 'G4PH0WXVJ',
        seriesTitle: 'SPY x FAMILY',
        seasonNumber: 1,
        seasonTitle: 'SPY x FAMILY',
        episodeNumber: 12
      })
    ).toMatchObject({ anilistId: 140960, malId: 50265, episode: 12, isCompleted: true })

    // S1 Ep 15 -> overflows into Cour 2 Ep 3!
    expect(
      resolveEpisodeInFranchise(graph, {
        seriesId: 'G4PH0WXVJ',
        seriesTitle: 'SPY x FAMILY',
        seasonNumber: 1,
        seasonTitle: 'SPY x FAMILY',
        episodeNumber: 15
      })
    ).toMatchObject({ anilistId: 142838, malId: 50602, episode: 3, isCompleted: false })

    // S2 Ep 5 -> logical Season 2 (skips Cour 2!)
    expect(
      resolveEpisodeInFranchise(graph, {
        seriesId: 'G4PH0WXVJ',
        seriesTitle: 'SPY x FAMILY',
        seasonNumber: 2,
        seasonTitle: 'SPY x FAMILY Season 2',
        episodeNumber: 5
      })
    ).toMatchObject({ anilistId: 158927, malId: 53887, episode: 5, isCompleted: false })

    // Movie folded into CR series
    expect(
      resolveEpisodeInFranchise(graph, {
        seriesId: 'G4PH0WXVJ',
        seriesTitle: 'SPY x FAMILY',
        seasonNumber: 3,
        seasonTitle: 'SPY x FAMILY CODE: White',
        episodeNumber: 1,
        durationMs: 110 * 60_000,
        isMovie: true
      })
    ).toMatchObject({ anilistId: 158928, malId: 53888, episode: 1, isCompleted: true })
  })

  it('distinguishes Demon Slayer Mugen Train Movie vs TV Arc and normalizes cumulative CR episode numbers', () => {
    const graph = makeGraph(101922, [
      node(101922, 38000, 'TV', 26, 2019, ['Demon Slayer: Kimetsu no Yaiba'], [
        ['SEQUEL', 112151],
        ['SEQUEL', 129874]
      ]),
      node(112151, 40456, 'MOVIE', 1, 2020, ['Demon Slayer -Kimetsu no Yaiba- The Movie: Mugen Train'], [['PREQUEL', 101922]], 117),
      node(129874, 49926, 'TV', 7, 2021, ['Demon Slayer: Kimetsu no Yaiba Mugen Train Arc'], [
        ['PREQUEL', 101922],
        ['SEQUEL', 142329]
      ]),
      node(142329, 47778, 'TV', 11, 2021, ['Demon Slayer: Kimetsu no Yaiba Entertainment District Arc', 'Kimetsu no Yaiba: Yuukaku-hen'], [
        ['PREQUEL', 129874],
        ['SEQUEL', 145139]
      ]),
      node(145139, 51019, 'TV', 11, 2023, ['Demon Slayer: Kimetsu no Yaiba Swordsmith Village Arc'], [['PREQUEL', 142329]])
    ])

    // Mugen Train Movie (117 min) -> MOVIE entry
    expect(
      resolveEpisodeInFranchise(graph, {
        seriesId: 'GY5P48XEY',
        seriesTitle: 'Demon Slayer: Kimetsu no Yaiba',
        seasonTitle: 'Demon Slayer -Kimetsu no Yaiba- The Movie: Mugen Train',
        episodeNumber: 1,
        durationMs: 117 * 60_000
      })
    ).toMatchObject({ anilistId: 112151, malId: 40456, episode: 1, isCompleted: true })

    // Mugen Train TV Arc Ep 3 (24 min) -> TV Arc entry
    expect(
      resolveEpisodeInFranchise(graph, {
        seriesId: 'GY5P48XEY',
        seriesTitle: 'Demon Slayer: Kimetsu no Yaiba',
        seasonTitle: 'Demon Slayer: Kimetsu no Yaiba Mugen Train Arc',
        episodeNumber: 3,
        durationMs: 24 * 60_000
      })
    ).toMatchObject({ anilistId: 129874, malId: 49926, episode: 3 })

    // Cumulative CR episode number 38 inside Entertainment District Arc -> 38 - (26+7) = Ep 5!
    expect(
      resolveEpisodeInFranchise(graph, {
        seriesId: 'GY5P48XEY',
        seriesTitle: 'Demon Slayer: Kimetsu no Yaiba',
        seasonNumber: 20, // bogus CR season number
        seasonTitle: 'Demon Slayer: Kimetsu no Yaiba Entertainment District Arc',
        episodeNumber: 38,
        durationMs: 24 * 60_000
      })
    ).toMatchObject({ anilistId: 142329, malId: 47778, episode: 5 })
  })

  it('handles Mushoku Tensei S2 split cours, Episode 0 Guardian Fitz special, and ignores .5 recaps & clips', () => {
    const graph = makeGraph(108465, [
      node(108465, 39535, 'TV', 11, 2021, ['Mushoku Tensei: Jobless Reincarnation'], [['SEQUEL', 127720]]),
      node(127720, 45576, 'TV', 12, 2021, ['Mushoku Tensei: Jobless Reincarnation Cour 2'], [
        ['PREQUEL', 108465],
        ['SEQUEL', 146065]
      ]),
      node(146065, 51179, 'TV', 12, 2023, ['Mushoku Tensei: Jobless Reincarnation Season 2'], [
        ['PREQUEL', 127720],
        ['SEQUEL', 166873],
        ['SIDE_STORY', 165654]
      ]),
      node(166873, 55888, 'TV', 12, 2024, ['Mushoku Tensei: Jobless Reincarnation Season 2 Part 2'], [['PREQUEL', 146065]]),
      node(165654, 55818, 'SPECIAL', 1, 2023, ['Mushoku Tensei: Jobless Reincarnation Season 2 Episode 0: Guardian Fitz'], [['PARENT', 146065]])
    ])

    // Episode 0 -> matches dedicated Guardian Fitz Special (ep 1)
    expect(
      resolveEpisodeInFranchise(graph, {
        seriesId: 'G24H1N3MP',
        seriesTitle: 'Mushoku Tensei: Jobless Reincarnation',
        seasonNumber: 2,
        seasonTitle: 'Mushoku Tensei: Jobless Reincarnation Season 2',
        episodeNumber: 0,
        episodeRaw: '0',
        episodeTitle: 'Guardian Fitz'
      })
    ).toMatchObject({ anilistId: 165654, malId: 55818, episode: 1, isCompleted: true })

    // S2 Ep 16 -> overflows S2 Part 1 (12) -> S2 Part 2 Ep 4!
    expect(
      resolveEpisodeInFranchise(graph, {
        seriesId: 'G24H1N3MP',
        seriesTitle: 'Mushoku Tensei: Jobless Reincarnation',
        seasonNumber: 2,
        seasonTitle: 'Mushoku Tensei: Jobless Reincarnation Season 2',
        episodeNumber: 16
      })
    ).toMatchObject({ anilistId: 166873, malId: 55888, episode: 4 })

    // Fractional .5 recap -> skipped safely (null)
    expect(
      resolveEpisodeInFranchise(graph, {
        seriesId: 'G24H1N3MP',
        seriesTitle: 'Mushoku Tensei: Jobless Reincarnation',
        seasonNumber: 1,
        episodeNumber: 13,
        episodeRaw: '13.5',
        sequenceNumber: 13.5
      })
    ).toBeNull()

    // Clip -> skipped safely (null)
    expect(
      resolveEpisodeInFranchise(graph, {
        seriesId: 'G24H1N3MP',
        seriesTitle: 'Mushoku Tensei: Jobless Reincarnation',
        episodeNumber: 1,
        isClip: true
      })
    ).toBeNull()

    // When a franchise has an unrelated OVA (Eris the Goblin Slayer) and NO dedicated Ep 0 entry,
    // Episode 0 must skip safely (null) instead of falsely logging the unrelated OVA!
    const withoutEp0 = makeGraph(108465, [
      node(108465, 39535, 'TV', 11, 2021, ['Mushoku Tensei: Jobless Reincarnation'], [['SEQUEL', 127720]]),
      node(127720, 45576, 'TV', 12, 2021, ['Mushoku Tensei: Jobless Reincarnation Cour 2'], [
        ['PREQUEL', 108465],
        ['SIDE_STORY', 141534],
        ['SEQUEL', 146065]
      ]),
      node(141534, 50360, 'OVA', 1, 2022, ['Mushoku Tensei: Jobless Reincarnation Cour 2 - Eris the Goblin Slayer'], [
        ['PARENT', 127720]
      ]),
      node(146065, 51179, 'TV', 13, 2023, ['Mushoku Tensei: Jobless Reincarnation Season 2'], [['PREQUEL', 127720]])
    ])
    expect(
      resolveEpisodeInFranchise(withoutEp0, {
        seriesId: 'G24H1N3MP',
        seriesTitle: 'Mushoku Tensei: Jobless Reincarnation',
        seasonNumber: 2,
        seasonTitle: 'Mushoku Tensei: Jobless Reincarnation Season 2',
        episodeNumber: 0,
        episodeRaw: '0',
        episodeTitle: 'Guardian Fitz'
      })
    ).toBeNull()
  })

  it('handles Jujutsu Kaisen 0 prequel movie and bridges Made in Abyss Movie 3 between S1 and S2', () => {
    const jjk = makeGraph(113415, [
      node(113415, 40748, 'TV', 24, 2020, ['JUJUTSU KAISEN'], [
        ['PREQUEL', 131573],
        ['SEQUEL', 145064]
      ]),
      node(131573, 48561, 'MOVIE', 1, 2021, ['JUJUTSU KAISEN 0'], [['SEQUEL', 113415]], 105),
      node(145064, 51009, 'TV', 23, 2023, ['JUJUTSU KAISEN Season 2'], [['PREQUEL', 113415]])
    ])
    expect(jjk.rootAnilistId).toBe(113415) // Movie prequel does NOT hijack TV Season 1 root
    expect(
      resolveEpisodeInFranchise(jjk, {
        seriesId: 'GRDV0019R',
        seriesTitle: 'JUJUTSU KAISEN',
        seasonTitle: 'JUJUTSU KAISEN 0',
        episodeNumber: 1,
        durationMs: 105 * 60_000
      })
    ).toMatchObject({ anilistId: 131573, malId: 48561, episode: 1, isCompleted: true })

    // Made in Abyss: S1 -> Movie 3 -> S2
    const mia = makeGraph(97986, [
      node(97986, 34599, 'TV', 13, 2017, ['Made in Abyss'], [['SEQUEL', 100643]]),
      node(100643, 36862, 'MOVIE', 1, 2020, ['Made in Abyss: Dawn of the Deep Soul'], [
        ['PREQUEL', 97986],
        ['SEQUEL', 114745]
      ]),
      node(114745, 41084, 'TV', 12, 2022, ['Made in Abyss: The Golden City of the Scorching Sun', 'Made in Abyss Season 2'], [
        ['PREQUEL', 100643]
      ])
    ])
    expect(mia.chain.map((e) => e.anilistId)).toEqual([97986, 114745])
    expect(
      resolveEpisodeInFranchise(mia, {
        seriesId: 'MIA',
        seriesTitle: 'Made in Abyss',
        seasonNumber: 2,
        seasonTitle: 'Made in Abyss: The Golden City of the Scorching Sun',
        episodeNumber: 4
      })
    ).toMatchObject({ anilistId: 114745, malId: 41084, episode: 4 })
  })

  it('handles Attack on Titan Final Season cumulative numbers and long-running One Piece', () => {
    const aot = makeGraph(16498, [
      node(16498, 16498, 'TV', 25, 2013, ['Attack on Titan'], [['SEQUEL', 20958]]),
      node(20958, 25777, 'TV', 12, 2017, ['Attack on Titan Season 2'], [['PREQUEL', 16498], ['SEQUEL', 99147]]),
      node(99147, 35760, 'TV', 12, 2018, ['Attack on Titan Season 3'], [['PREQUEL', 20958], ['SEQUEL', 104578]]),
      node(104578, 38524, 'TV', 10, 2019, ['Attack on Titan Season 3 Part 2'], [['PREQUEL', 99147], ['SEQUEL', 110277]]),
      node(110277, 40028, 'TV', 16, 2020, ['Attack on Titan Final Season'], [['PREQUEL', 104578], ['SEQUEL', 131681]]),
      node(131681, 48583, 'TV', 12, 2022, ['Attack on Titan Final Season Part 2'], [['PREQUEL', 110277]])
    ])
    // CR labels Final Season Part 2 Ep 2 as Ep 77 (25+12+12+10+16 = 75 preceding -> 77 - 59 = 18 -> overflows 16 -> Part 2 Ep 2!)
    expect(
      resolveEpisodeInFranchise(aot, {
        seriesId: 'GR751KNZY',
        seriesTitle: 'Attack on Titan',
        seasonTitle: 'Attack on Titan Final Season',
        episodeNumber: 77
      })
    ).toMatchObject({ anilistId: 131681, malId: 48583, episode: 2 })

    // One Piece (single ongoing entry with episodes = null) + later-produced 2024 prequel ONA ("MONSTERS")
    // must keep One Piece (21) as rootAnilistId and chain[0], leaving MONSTERS in extras.
    const op = makeGraph(21, [
      node(21, 21, 'TV', null, 1999, ['One Piece'], [['PREQUEL', 167404]]),
      node(167404, 56038, 'ONA', 1, 2024, ['MONSTERS: 103 Mercies Dragon Damnation'], [['SEQUEL', 21]])
    ])
    expect(op.rootAnilistId).toBe(21)
    expect(op.chain.map((e) => e.anilistId)).toEqual([21])
    expect(
      resolveEpisodeInFranchise(op, {
        seriesId: 'GRMG8ZQZR',
        seriesTitle: 'One Piece',
        seasonNumber: 15,
        seasonTitle: 'One Piece: Egghead Arc',
        episodeNumber: 1122
      })
    ).toMatchObject({ anilistId: 21, malId: 21, episode: 1122, isCompleted: false })
  })

  it('does not mis-map long TV premieres (50-90m Ep 1) to side-story movies/OVAs', () => {
    const rezero = makeGraph(21355, [
      node(21355, 31240, 'TV', 25, 2016, ['Re:ZERO -Starting Life in Another World-'], [
        ['SIDE_STORY', 100049],
        ['SEQUEL', 108632]
      ]),
      node(100049, 36286, 'OVA', 1, 2018, ['Re:ZERO -Starting Life in Another World- Memory Snow'], [['PARENT', 21355]], 60),
      node(108632, 39587, 'TV', 13, 2020, ['Re:ZERO -Starting Life in Another World- Season 2'], [['PREQUEL', 21355]])
    ])
    // 50-minute Episode 1 of Season 1 must stay on Season 1 (21355), NOT Memory Snow (100049)
    expect(
      resolveEpisodeInFranchise(rezero, {
        seriesId: 'GRGG9798R',
        seriesTitle: 'Re:ZERO -Starting Life in Another World-',
        seasonTitle: 'Re:ZERO -Starting Life in Another World-',
        seasonNumber: 1,
        episodeNumber: 1,
        episodeTitle: 'The End of the Beginning and the Beginning of the End',
        durationMs: 50 * 60_000
      })
    ).toMatchObject({ anilistId: 21355, malId: 31240, episode: 1 })
    // Explicit Memory Snow OVA still matches Memory Snow
    expect(
      resolveEpisodeInFranchise(rezero, {
        seriesId: 'GRGG9798R',
        seriesTitle: 'Re:ZERO -Starting Life in Another World-',
        seasonTitle: 'Re:ZERO -Starting Life in Another World- Memory Snow',
        episodeNumber: 1,
        durationMs: 60 * 60_000
      })
    ).toMatchObject({ anilistId: 100049, malId: 36286, episode: 1, isCompleted: true })
  })

  it('formats watchedAt timestamps into local AniList FuzzyDate and MAL YYYY-MM-DD', () => {
    const ts = new Date(2026, 10, 5, 22, 15, 0).getTime() // Nov 5, 2026 local
    expect(formatAniListDate(ts)).toEqual({ year: 2026, month: 11, day: 5 })
    expect(formatMalDate(ts)).toBe('2026-11-05')
  })
})
