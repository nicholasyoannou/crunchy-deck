import { describe, it, expect } from 'vitest'
import { parseThemes } from './animeThemes.js'

// Trimmed from a real AnimeThemes response for Demon Slayer (AniList 101922).
const video = (name: string) => ({ videos: { nodes: [{ link: `https://v.animethemes.moe/${name}.webm` }] } })
const song = (title: string, artist: string) => ({ title: { romaji: title }, performances: [{ artist: { name: { main: artist } } }] })
const s1 = {
  slug: 'kimetsu_no_yaiba',
  format: 'TV',
  year: 2019,
  season: 'SPRING',
  title: { english: 'Demon Slayer: Kimetsu no Yaiba', romaji: 'Kimetsu no Yaiba' },
  resources: { nodes: [{ site: 'MAL', externalId: 38000 }, { site: 'ANILIST', externalId: 101922 }] },
  animethemes: [
    { type: 'ED', sequence: 2, slug: 'ED2', song: song('from the edge', 'FictionJunction feat. LiSA'), animethemeentries: [{ episodes: '19', spoiler: true, nsfw: false, ...video('KimetsuNoYaiba-ED2') }] },
    {
      type: 'OP',
      sequence: null,
      slug: 'OP1',
      song: song('Gurenge', 'LiSA'),
      animethemeentries: [
        { episodes: '1-15', spoiler: false, nsfw: false, ...video('KimetsuNoYaiba-OP1') },
        { episodes: '16-21', spoiler: false, nsfw: false, ...video('KimetsuNoYaiba-OP1v2') }
      ]
    },
    { type: 'ED', sequence: 1, slug: 'ED1', song: song('from the edge', 'FictionJunction feat. LiSA'), animethemeentries: [{ episodes: '2-18, 20-25', spoiler: false, nsfw: false, ...video('KimetsuNoYaiba-ED1') }] },
    { type: 'IN', sequence: 1, slug: 'IN1', song: song('Kamado Tanjirou no Uta', 'Go Shiina'), animethemeentries: [{ episodes: '19', spoiler: false, nsfw: false, ...video('KimetsuNoYaiba-IN1') }] }
  ]
}
const movie = { ...s1, slug: 'kimetsu_no_yaiba_movie_mugen_ressha_hen', format: 'MOVIE', year: 2020, season: 'FALL', title: { english: 'The Movie: Mugen Train', romaji: '' } }
const s3 = {
  slug: 'kimetsu_no_yaiba_yuukaku_hen',
  format: 'TV',
  year: 2022,
  season: 'WINTER',
  title: { english: '', romaji: 'Kimetsu no Yaiba: Yuukaku-hen' },
  animethemes: [
    { type: 'OP', sequence: 1, slug: 'OP1', song: song('Zankyosanka', 'Aimer'), animethemeentries: [{ episodes: '1-10', spoiler: false, nsfw: false, videos: { nodes: [{ link: 'http://evil.example/x.webm' }] } }] }
  ]
}
const raw = { data: { findAnimeByExternalSite: [{ ...s1, series: { nodes: [{ anime: { nodes: [s3, movie, s1] } }] } }] } }
// Like Mushoku Tensei's Season 2 and its episode-0 OVA: two entries, one English title.
const ova = { ...s1, slug: 'kimetsu_no_yaiba_ova', format: 'OVA' }
const twins = { data: { findAnimeByExternalSite: [{ ...s1, series: { nodes: [{ anime: { nodes: [ova, s1] } }] } }] } }

describe('parseThemes', () => {
  it('groups the TV seasons oldest first and leaves out films', () => {
    const groups = parseThemes(raw)
    expect(groups.map((g) => g.title)).toEqual(['Demon Slayer: Kimetsu no Yaiba']) // season 3 has no playable video
    expect(groups[0].anilistId).toBe(101922) // each season's own entry, for its karaoke lookup
  })

  it('tells apart two entries that share a title', () => {
    expect(parseThemes(twins).map((g) => g.title).sort()).toEqual(['Demon Slayer: Kimetsu no Yaiba', 'Demon Slayer: Kimetsu no Yaiba (OVA)'])
  })

  it('makes one card per song: openings first, the first version that gives nothing away', () => {
    const [s] = parseThemes(raw)
    expect(s.themes.map((t) => t.slug)).toEqual(['OP1', 'ED1', 'ED2'])
    expect(s.themes[0]).toMatchObject({ title: 'Gurenge', artists: ['LiSA'], episodes: '1-15', spoiler: false, video: 'https://v.animethemes.moe/KimetsuNoYaiba-OP1.webm' })
    expect(s.themes[2]).toMatchObject({ slug: 'ED2', spoiler: true }) // only a spoiler version exists
  })

  it('only plays videos hosted by AnimeThemes, and copes with nothing found', () => {
    expect(parseThemes(raw).flatMap((g) => g.themes).every((t) => t.video.startsWith('https://v.animethemes.moe/'))).toBe(true)
    expect(parseThemes({ data: { findAnimeByExternalSite: [] } })).toEqual([])
    expect(parseThemes(null)).toEqual([])
  })
})
