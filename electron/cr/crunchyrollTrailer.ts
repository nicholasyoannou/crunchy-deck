import { normalizeTitle, titleWords } from './trackerMapper.js'

export interface YoutubeVideoCandidate {
  id: string
  title: string
}

const DESKTOP_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/
const TRAILER_WORD_RE = /\b(?:trailer|teaser|pv)\b/i
const REJECT_RE =
  /\b(?:opening|ending|op\s*\d+|ed\s*\d+|episode\s*\d+|full\s+episode|clip|recap|up\s+until\s+now|concept\s+video|behind\s+the\s+scenes|interview|reaction|music\s+video|ost|soundtrack|concert|live\s+action)\b/i
const DUB_RE = /\b(?:dub\s+trailer|english\s+dub|dubbed\s+trailer)\b/i
const SEQUEL_RE = /\b(?:season\s*[2-9]|s[2-9]\b|part\s*[2-9]|cour\s*[2-9]|the\s+movie|movie|arc\b|final\s+season|final\s+chapters)\b/i

function extractText(obj: any): string {
  if (!obj) return ''
  if (typeof obj.simpleText === 'string') return obj.simpleText
  if (Array.isArray(obj.runs)) {
    return obj.runs.map((r: any) => (typeof r?.text === 'string' ? r.text : '')).join('')
  }
  return ''
}

function collectVideoRenderers(node: unknown, out: YoutubeVideoCandidate[], seen: Set<string>): void {
  if (!node || typeof node !== 'object' || out.length >= 25) return
  if (Array.isArray(node)) {
    for (const item of node) collectVideoRenderers(item, out, seen)
    return
  }
  const rec = node as Record<string, unknown>
  if (rec.videoRenderer && typeof rec.videoRenderer === 'object') {
    const vr = rec.videoRenderer as Record<string, any>
    const id = typeof vr.videoId === 'string' ? vr.videoId.trim() : ''
    const title = extractText(vr.title).trim()
    if (VIDEO_ID_RE.test(id) && title && !seen.has(id)) {
      seen.add(id)
      out.push({ id, title })
    }
  }
  for (const val of Object.values(rec)) {
    if (val && typeof val === 'object') collectVideoRenderers(val, out, seen)
  }
}

/** Extracts videoRenderer candidates from a YouTube channel search HTML page. */
export function parseYoutubeChannelSearch(html: string): YoutubeVideoCandidate[] {
  const marker = 'var ytInitialData = '
  const start = html.indexOf(marker)
  if (start === -1) return []
  const jsonStart = start + marker.length
  const end = html.indexOf(';</script>', jsonStart)
  if (end === -1) return []
  try {
    const data = JSON.parse(html.slice(jsonStart, end))
    const out: YoutubeVideoCandidate[] = []
    collectVideoRenderers(data, out, new Set())
    return out
  } catch {
    return []
  }
}

/** Picks the best international/subbed official trailer from Crunchyroll's YouTube search results. */
export function pickBestCrunchyrollTrailer(
  seriesTitle: string,
  candidates: YoutubeVideoCandidate[]
): YoutubeVideoCandidate | null {
  const qNorm = normalizeTitle(seriesTitle)
  const qWords = titleWords(seriesTitle)
  if (!qNorm) return null
  const queryHasSequel = SEQUEL_RE.test(seriesTitle)

  let best: YoutubeVideoCandidate | null = null
  let bestScore = 0

  for (let idx = 0; idx < candidates.length; idx++) {
    const c = candidates[idx]
    if (!VIDEO_ID_RE.test(c.id)) continue
    if (!TRAILER_WORD_RE.test(c.title)) continue
    if (REJECT_RE.test(c.title)) continue

    // Strip the "| OFFICIAL TRAILER | Crunchyroll" suffix to match the show title cleanly.
    const headTitle = c.title.split('|')[0]?.trim() || c.title
    const headNorm = normalizeTitle(headTitle)
    const fullNorm = normalizeTitle(c.title)

    let matchScore = 0
    if (headNorm === qNorm) {
      matchScore = 1.0
    } else if (headNorm.includes(qNorm) || fullNorm.includes(qNorm)) {
      matchScore = 0.88
    } else if (qWords.length > 0) {
      const candWords = new Set(titleWords(headTitle))
      let hits = 0
      for (const w of qWords) if (candWords.has(w)) hits++
      const ratio = hits / qWords.length
      if (ratio < 0.75) continue
      matchScore = ratio * 0.8
    } else {
      continue
    }

    let score = matchScore
    // Strongly prefer official/main/launch subbed trailers over dub trailers or teasers.
    if (/\bofficial\s+trailer(?:\s*1)?\b/i.test(c.title)) score += 0.35
    else if (/\bmain\s+trailer\b|\blaunch\s+trailer\b/i.test(c.title)) score += 0.28
    else if (/\btrailer\b/i.test(c.title)) score += 0.18
    else if (/\bteaser\b/i.test(c.title)) score += 0.08

    if (DUB_RE.test(c.title)) score -= 0.45
    if (!queryHasSequel && SEQUEL_RE.test(c.title)) score -= 0.25
    // Slight preference for higher-ranked search hits on ties.
    score -= idx * 0.005

    if (score > bestScore) {
      bestScore = score
      best = c
    }
  }

  return bestScore >= 0.7 ? best : null
}

/** Looks up the official international (English-subbed) trailer on Crunchyroll's YouTube channel. */
export async function fetchCrunchyrollYoutubeTrailer(seriesTitle: string): Promise<{
  id: string
  site: 'youtube'
  url: string
  thumbnail: string
  title: string
  channel: string
} | null> {
  const trimmed = seriesTitle.trim()
  if (!trimmed) return null
  try {
    const url = `https://www.youtube.com/@crunchyroll/search?query=${encodeURIComponent(`${trimmed} OFFICIAL TRAILER`)}`
    const res = await fetch(url, {
      headers: {
        'User-Agent': DESKTOP_UA,
        'Accept-Language': 'en-US,en;q=0.9'
      },
      signal: AbortSignal.timeout(8_000)
    })
    if (!res.ok) return null
    const html = await res.text()
    const candidates = parseYoutubeChannelSearch(html)
    const best = pickBestCrunchyrollTrailer(trimmed, candidates)
    if (!best) return null
    return {
      id: best.id,
      site: 'youtube',
      url: `https://www.youtube-nocookie.com/embed/${best.id}`,
      thumbnail: `https://i.ytimg.com/vi/${best.id}/hqdefault.jpg`,
      title: best.title,
      channel: 'Crunchyroll'
    }
  } catch {
    return null
  }
}

/** The YouTube search for one season's trailer. Crunchyroll titles those after the season ("… Swordsmith Village
 *  Arc | OFFICIAL TRAILER"), but a season title can be bare ("Season 2"), repeat the series name, or carry a dub tag. */
export function seasonTrailerQuery(seriesTitle: string, seasonTitle: string, seasonNumber: number): string {
  const season = seasonTitle.replace(/\([^)]*\bdub\b[^)]*\)/gi, '').trim()
  const seriesNorm = normalizeTitle(seriesTitle)
  const seasonNorm = normalizeTitle(season)
  if (!seasonNorm || seasonNorm === seriesNorm) return `${seriesTitle} Season ${seasonNumber}`
  return seasonNorm.includes(seriesNorm) ? season : `${seriesTitle} ${season}`
}

// Per app run; a miss isn't kept, so a season looked up while offline is tried again later.
const seasonTrailers = new Map<string, ReturnType<typeof fetchCrunchyrollYoutubeTrailer>>()

/** The trailer for one season of a series, or null when Crunchyroll's channel has none that matches. */
export function fetchSeasonTrailer(seriesTitle: string, seasonTitle: string, seasonNumber: number) {
  const query = seasonTrailerQuery(seriesTitle, seasonTitle, seasonNumber)
  let hit = seasonTrailers.get(query)
  if (!hit) {
    hit = fetchCrunchyrollYoutubeTrailer(query)
    seasonTrailers.set(query, hit)
    void hit.then((t) => {
      if (!t) seasonTrailers.delete(query)
    })
  }
  return hit
}
