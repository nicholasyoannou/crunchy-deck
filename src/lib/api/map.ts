import type { CrItem, CrBanner, CrSeason, CrEpisode, CrSeriesInfo, Display } from './types'

// Crunchyroll image arrays are arrays-of-arrays of size variants; access defensively.
export const placeholder = (id = '') =>
  `https://dummyimage.com/600x400/f48321/fff.png&text=${encodeURIComponent('CR ' + id)}`

function safe<T>(fn: () => T, fallback: T): T {
  try {
    const v = fn()
    return v == null ? fallback : v
  } catch {
    return fallback
  }
}

export function mapBanner(panel: any): CrBanner {
  const p = panel.panel ?? panel
  return {
    id: p.id,
    title: p.title,
    description: p.description ?? '',
    background: safe(() => p.images.poster_wide[0][4].source, placeholder(p.id))
  }
}

// A browse/series object -> banner (used for the current-season simulcast hero).
function mapSeriesBanner(s: any): CrBanner | null {
  try {
    return {
      id: s.id,
      title: s.title,
      description: s.description ?? '',
      background: safe(() => {
        const v = s.images.poster_wide[0]
        return v[v.length - 1].source
      }, placeholder(s.title ?? ''))
    }
  } catch {
    return null
  }
}

// A hero_carousel item carries its own title/description plus a full content `panel`.
function mapHeroItem(item: any): CrBanner | null {
  try {
    const p = item.panel ?? item
    return {
      id: p.id ?? String(item.id),
      title: item.title ?? p.title ?? '',
      description: item.description ?? p.description ?? '',
      background: safe(
        () => p.images.poster_wide[0][4].source,
        safe(() => p.images.poster_tall[0][2].source, placeholder(item.title ?? ''))
      )
    }
  } catch {
    return null
  }
}

const CURATION = 'https://imgsrv.crunchyroll.com/cdn-cgi/image/format=auto'
function curationUrl(path?: string, w?: number): string | undefined {
  if (!path) return undefined
  return `${CURATION}${w ? `,width=${w}` : ''}${path}`
}

// A /f/v1/home HeroMediaCard -> banner (live curated hero, WITH transparent logo art).
function mapFragmentCard(c: any): CrBanner | null {
  if (!c) return null
  const bg = curationUrl(c.wideImage, 1920) ?? curationUrl(c.tallImage, 1200)
  if (!bg) return null
  return {
    id: c.contentId ?? c.title ?? '',
    title: c.title ?? '',
    description: c.description ?? '',
    background: bg,
    logo: curationUrl(c.logoImage, 600)
  }
}

/** Preferred hero: live curated /f/v1/home cards (with logos); then current-season simulcasts; then feed carousel/panel. */
export function mapBanners(feed: any, heroCards: any[] = [], heroItems: any[] = []): CrBanner[] {
  let banners: CrBanner[] = Array.isArray(heroCards)
    ? heroCards.map(mapFragmentCard).filter((b: CrBanner | null): b is CrBanner => !!b)
    : []
  if (banners.length === 0) {
    banners = Array.isArray(heroItems)
      ? heroItems.map(mapSeriesBanner).filter((b: CrBanner | null): b is CrBanner => !!b)
      : []
  }
  if (banners.length === 0) {
    const panels: any[] = feed?.data ?? []
    const hero = panels.find((p) => p?.resource_type === 'hero_carousel')
    banners = Array.isArray(hero?.items)
      ? hero.items.map(mapHeroItem).filter((b: CrBanner | null): b is CrBanner => !!b)
      : []
    if (banners.length === 0) {
      const single = panels.find((p) => p?.resource_type === 'panel')
      if (single) banners = [mapBanner(single)]
    }
  }
  return banners
}

function mapItem(raw: any): CrItem | null {
  try {
    const playhead = raw.playhead ? Math.round(raw.playhead / 60) : undefined
    const item = raw.panel ?? raw
    const type = item.type
    let id: string = item.id
    let display: Display = 'serie'
    let title: string = item.title
    let background: string
    let poster: string | undefined
    let duration: number | undefined
    let episodeNumber: number | undefined
    let seasonNumber: number | undefined
    let episodeId: string | undefined
    let resumeAt: number | undefined
    let isPremium = false

    if (type === 'episode') {
      const em = item.episode_metadata
      episodeId = item.id
      resumeAt = raw.fully_watched ? 0 : Math.floor(raw.playhead ?? 0)
      id = em.series_id
      title = em.series_title
      duration = Math.round(em.duration_ms / 60000)
      episodeNumber = em.episode_number ?? undefined
      seasonNumber = em.season_number ?? undefined
      isPremium = !!em.is_premium_only
      display = 'episode'
      background = safe(() => item.images.thumbnail[0][4].source, placeholder(id))
    } else if (type === 'movie') {
      duration = Math.round(item.movie_metadata.duration_ms / 60000)
      isPremium = !!item.movie_metadata?.is_premium_only
      display = 'episode'
      background = safe(() => item.images.thumbnail[0][4].source, placeholder(id))
    } else {
      background = safe(() => item.images.poster_wide[0][4].source, placeholder(id))
      poster = safe(() => item.images.poster_tall[0][2].source, placeholder(id))
    }

    const isNew = !!(raw.new ?? item.new ?? item.episode_metadata?.is_new)

    return {
      id,
      display,
      type,
      title,
      description: item.description ?? '',
      background,
      poster,
      duration,
      playhead,
      episodeId,
      resumeAt,
      episodeNumber,
      seasonNumber,
      isNew,
      isPremium
    }
  } catch {
    return null
  }
}

export function mapItems(items: any[]): CrItem[] {
  if (!Array.isArray(items)) return []
  return items.map(mapItem).filter((x): x is CrItem => x !== null)
}

function stringList(v: unknown): string[] {
  if (!Array.isArray(v)) return []
  return [...new Set(v.map((x) => (typeof x === 'string' ? x.trim() : '')).filter(Boolean))]
}

function fmtMaturityRating(m: any): string | null {
  const r = m?.extended_maturity_rating?.rating ?? (Array.isArray(m?.maturity_ratings) ? m.maturity_ratings[0] : null)
  if (!r) return null
  const s = String(r).replace(/^[A-Za-z]+-/, '').trim()
  if (!s) return null
  return /^\d+$/.test(s) ? `${s}+` : s
}

export function mapSeriesInfo(s: any): CrSeriesInfo | null {
  if (!s) return null
  const meta = s.series_metadata ?? s.movie_metadata ?? {}
  const audioLocales = stringList(meta.audio_locales ?? s.audio_locales)
  const subtitleLocales = stringList(meta.subtitle_locales ?? s.subtitle_locales)
  const genres = stringList(meta.tenant_categories ?? s.tenant_categories)
  const contentDescriptors = stringList(meta.content_descriptors ?? s.content_descriptors)
  const publisherRaw = s.content_provider ?? meta.content_provider
  const publisher = typeof publisherRaw === 'string' && publisherRaw.trim() ? publisherRaw.trim() : null
  const availRaw = meta.availability_notes ?? s.availability_notes
  const availabilityNotes = typeof availRaw === 'string' && availRaw.trim() ? availRaw.trim() : null
  const seasonCount = typeof meta.season_count === 'number' ? meta.season_count : typeof s.season_count === 'number' ? s.season_count : undefined
  const episodeCount = typeof meta.episode_count === 'number' ? meta.episode_count : typeof s.episode_count === 'number' ? s.episode_count : undefined
  return {
    id: s.id,
    title: s.title ?? '',
    description: s.description ?? '',
    background: safe(() => s.images.poster_wide[0][4].source, placeholder(s.id)),
    audioLocales,
    subtitleLocales,
    genres,
    maturityRating: fmtMaturityRating(meta) ?? fmtMaturityRating(s),
    contentDescriptors,
    publisher,
    seasonCount,
    episodeCount,
    availabilityNotes
  }
}

export function mapSeasons(items: any[]): CrSeason[] {
  if (!Array.isArray(items)) return []
  // CR returns one season entry per audio-dub version — dedupe to one per season_number.
  const seen = new Set<number>()
  const out: CrSeason[] = []
  for (const s of items) {
    const number = s.season_number ?? 0
    if (seen.has(number)) continue
    seen.add(number)
    out.push({ id: s.id, title: s.title ?? `Season ${number}`, number })
  }
  return out
}

export function mapEpisodes(items: any[]): CrEpisode[] {
  if (!Array.isArray(items)) return []
  return items.map((e) => {
    const durSec = e.duration_ms ? e.duration_ms / 1000 : 0
    const ph = e.__playhead ?? 0
    const watched = !!e.__fully_watched
    return {
      id: e.id,
      title: e.title ?? '',
      episodeNumber: e.episode_number ?? e.sequence_number ?? 0,
      seasonNumber: e.season_number ?? 0,
      description: e.description ?? '',
      background: safe(() => {
        const v = e.images.thumbnail[0]
        // Episode grid cards are ~280-400px wide; pick the smallest variant >= 600px (~640x360)
        // instead of the full 1920x1080 PNG to cut VRAM ~9x and network traffic ~10x.
        const sized = v.find((img: any) => typeof img?.width === 'number' && img.width >= 600 && img?.source)
        return sized?.source ?? v[v.length - 1].source
      }, placeholder(e.id)),
      duration: e.duration_ms ? Math.round(e.duration_ms / 60000) : undefined,
      premium: !!e.is_premium_only,
      playhead: ph || undefined,
      progress: watched ? 100 : durSec ? Math.min(100, (ph / durSec) * 100) : 0,
      watched
    }
  })
}
