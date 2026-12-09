// Openings and endings for the Series info page, from AnimeThemes.moe (MIT-licensed public
// API). Looked up by the series' AniList id; AnimeThemes groups a franchise's seasons, so one lookup covers them all.
// The videos are plain WebM files on v.animethemes.moe, played in our own <video> (no YouTube, ads or cookies).
// Each song also gets its kara.moe karaoke version when there is one (electron/cr/karaoke.ts).

import { fetchKaras, matchKaraoke } from './karaoke.js'

export interface ThemeSong {
  slug: string // "OP1", "ED2", "ED1-TV"…
  type: 'OP' | 'ED'
  sequence: number
  title: string
  artists: string[]
  episodes: string | null // "1-16", "2-18, 20-25"
  spoiler: boolean // only spoiler versions exist (we always prefer a non-spoiler one)
  video: string
  karaoke: string | null // kara.moe's MP4 with the lyrics on screen
}

export interface ThemeGroup {
  title: string // the season's English (or romaji) title
  year: number | null
  anilistId: number | null // that season's own AniList entry
  themes: ThemeSong[]
}

const VIDEO_RE = /^https:\/\/v\.animethemes\.moe\/[\w.-]+\.webm$/
const SEASON_ORDER: Record<string, number> = { WINTER: 0, SPRING: 1, SUMMER: 2, FALL: 3 }

function themesOf(anime: any): ThemeSong[] {
  const out: ThemeSong[] = []
  for (const t of anime?.animethemes ?? []) {
    if (t?.type !== 'OP' && t?.type !== 'ED') continue // insert songs aren't openings or endings
    const entries = (t.animethemeentries ?? []).filter(
      (e: any) => !e?.nsfw && (e?.videos?.nodes ?? []).some((v: any) => VIDEO_RE.test(v?.link ?? ''))
    )
    // One card per song: its first version that gives nothing away, else the first there is.
    const entry = entries.find((e: any) => !e.spoiler) ?? entries[0]
    if (!entry) continue
    out.push({
      slug: String(t.slug ?? t.type),
      type: t.type,
      sequence: Number(t.sequence) || 1,
      title: String(t.song?.title?.romaji ?? ''),
      artists: (t.song?.performances ?? []).map((p: any) => p?.artist?.name?.main).filter(Boolean),
      episodes: entry.episodes ? String(entry.episodes) : null,
      spoiler: !!entry.spoiler,
      video: entry.videos.nodes.find((v: any) => VIDEO_RE.test(v?.link ?? '')).link,
      karaoke: null
    })
  }
  return out.sort((a, b) => (a.type === b.type ? a.sequence - b.sequence : a.type === 'OP' ? -1 : 1))
}

/** Season groups (oldest first) from an AnimeThemes `findAnimeByExternalSite` response. */
export function parseThemes(raw: any): ThemeGroup[] {
  const self = raw?.data?.findAnimeByExternalSite?.[0]
  if (!self) return []
  const family: any[] = (self.series?.nodes ?? []).flatMap((s: any) => s?.anime?.nodes ?? [])
  const seen = new Set<string>()
  const list = (family.length ? family : [self])
    .filter((a) => a.slug === self.slug || a.format !== 'MOVIE') // the series on Crunchyroll is the TV run, not its films
    .filter((a) => !seen.has(a.slug) && seen.add(a.slug))
    .sort((a, b) => (a.year ?? 0) - (b.year ?? 0) || (SEASON_ORDER[a.season] ?? 0) - (SEASON_ORDER[b.season] ?? 0))
  const titleOf = (a: any) => String(a.title?.english || a.title?.romaji || a.slug)
  return list
    .map((a) => ({
      // Entries can share a title (Mushoku Tensei's Season 2 and its OVA): the extra one is told apart by its format.
      title:
        a.format && a.format !== 'TV' && list.some((b) => b !== a && titleOf(b) === titleOf(a)) ? `${titleOf(a)} (${a.format})` : titleOf(a),
      year: a.year ?? null,
      anilistId: Number((a.resources?.nodes ?? []).find((r: any) => r?.site === 'ANILIST')?.externalId) || null,
      themes: themesOf(a)
    }))
    .filter((g) => g.themes.length > 0)
}

const QUERY = (anilistId: number) =>
  `{ findAnimeByExternalSite(site: ANILIST, id: [${anilistId}]) { slug format year season title { english romaji } resources { nodes { site externalId } } animethemes { ...T } ` +
  `series { nodes { anime { nodes { slug format year season title { english romaji } resources { nodes { site externalId } } animethemes { ...T } } } } } } } ` +
  `fragment T on AnimeTheme { type sequence slug song { title { romaji } performances { artist { ... on Artist { name { main } } } } } ` +
  `animethemeentries { episodes spoiler nsfw videos { nodes { link } } } }`

const cache = new Map<number, ThemeGroup[]>()

/** Every season's openings and endings for a series, by its AniList id; [] when AnimeThemes has none or is down. */
export async function fetchSeriesThemes(anilistId: number): Promise<ThemeGroup[]> {
  const id = Math.trunc(Number(anilistId))
  if (!(id > 0)) return []
  const hit = cache.get(id)
  if (hit) return hit
  try {
    const res = await fetch('https://graphql.animethemes.moe/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'User-Agent': 'crunchy-deck' },
      body: JSON.stringify({ query: QUERY(id) }),
      signal: AbortSignal.timeout(10_000)
    })
    if (!res.ok) return []
    const groups = parseThemes(await res.json())
    // kara.moe is optional: a season it can't answer for just has no karaoke (and isn't cached, so it's asked again).
    const found = await Promise.all(
      groups.map(async (g) => {
        const karas = g.anilistId ? await fetchKaras(g.anilistId) : []
        if (karas) for (const t of g.themes) t.karaoke = matchKaraoke(t, karas)
        return !!karas
      })
    )
    if (found.every(Boolean)) cache.set(id, groups)
    return groups
  } catch {
    return []
  }
}
