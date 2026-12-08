import { normalizeTitle, titleWords } from './trackerMapper.js'

export interface YoutubeVideoCandidate {
  id: string
  title: string
  channel?: string
}

export interface ResolvedYoutubeTrailer {
  id: string
  site: 'youtube'
  url: string
  thumbnail: string
  title: string
  channel: string
}

const DESKTOP_UA =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36'

const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/
const TRAILER_WORD_RE = /\b(?:trailer|teaser|preview|pv)\b/i

// Hard-reject clips, OPs/EDs, games, collabs, recaps, merch, fan uploads, and announcements.
const REJECT_RE =
  /\b(?:opening|ending|op\s*\d+|ed\s*\d+|op\s+song|episode\s*\d+|full\s+episode|full\s+season|clip|recap|up\s+until\s+now|concept\s+video|behind\s+the\s+scenes|interview|reaction|music\s+video|ost|soundtrack|concert|live\s+action|game\s+vault|mobile\s+game|game\s+trailer|gameplay|collaboration|collab\b|anniversary|fulldive|blu[\s-]?ray|dvd|now\s+streaming|tickets\s+on\s+sale|fan[\s-]?made|amv|commercial|cm\b)\b/i

const MOVIE_RE = /\b(?:the\s+movie|movie|in\s+theaters|theatrical)\b/i
const SEQUEL_RE =
  /\b(?:season\s*[2-9]|(?:2nd|3rd|4th|5th|second|third|fourth|fifth)\s+season|s[2-9]\b|part\s*[2-9]|cour\s*[2-9]|final\s+season|final\s+chapters|arc)\b/i
const ROMAN_OR_NUM_SEQUEL_RE = /^(?:ii|iii|iv|v|[2-9]|season\s*[2-9]|(?:2nd|3rd|4th|5th|second|third|fourth|fifth)\s+season)\b/i
const DUB_RE = /\b(?:dub\s+trailer|english\s+dub|dubbed\s+trailer|broadcast\s+dub|simuldub)\b/i

// Words allowed after the base series name in a Season 1 trailer title without indicating a spin-off/arc/sequel.
const ALLOWED_BASE_QUALIFIER_WORDS = new Set([
  'season',
  '1',
  'one',
  'part',
  'cour',
  'first',
  '1st',
  'director',
  'directors',
  's',
  'cut',
  'complete',
  'series',
  'anime',
  'tv',
  'official',
  'main',
  'launch',
  'reveal',
  'teaser',
  'trailer',
  'preview',
  'pv',
  'coming',
  'soon',
  'crunchyroll',
  'original',
  'english',
  'sub',
  'subbed',
  'dub',
  'dubbed',
  'broadcast',
  'simuldub',
  'new',
  'just',
  'getting',
  'started',
  'we',
  're',
  'a',
  'the',
  'hd',
  '4k',
  'en'
])

// Verified official international anime publishers allowed during the YouTube fallback search.
const OFFICIAL_PUBLISHER_CHANNELS = new Set([
  'crunchyroll',
  'crunchyroll dubs',
  'crunchyroll collection',
  'crunchyroll store australia',
  'crunchyroll uk',
  'crunchyroll deutschland',
  'crunchyroll france',
  'crunchyroll en espanol',
  'funimation',
  'aniplex usa',
  'aniplex of america',
  'viz media',
  'vizmedia',
  'sentai',
  'sentai filmworks',
  'hidive',
  'all the anime',
  'muse asia',
  'ani-one asia',
  'netflix anime',
  'gkids films',
  'gkids',
  'kodansha',
  'animaxasia'
])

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
    const channel = extractText(vr.ownerText || vr.longBylineText).trim()
    if (VIDEO_ID_RE.test(id) && title && !seen.has(id)) {
      seen.add(id)
      out.push({ id, title, ...(channel ? { channel } : {}) })
    }
  }
  for (const val of Object.values(rec)) {
    if (val && typeof val === 'object') collectVideoRenderers(val, out, seen)
  }
}

/** Extracts videoRenderer candidates from a YouTube channel or global search HTML page. */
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

function spaceless(norm: string): string {
  return norm.replace(/\s+/g, '')
}

function stripLeadingQuery(headNorm: string, qNorm: string): string | null {
  if (headNorm === qNorm) return ''
  if (headNorm.startsWith(`${qNorm} `)) return headNorm.slice(qNorm.length).trim()
  // Handle spacing differences like "BLUELOCK" vs "BLUE LOCK" or "Kaiju No. 8" vs "Kaiju No.8".
  const hNoSpace = spaceless(headNorm)
  const qNoSpace = spaceless(qNorm)
  if (hNoSpace === qNoSpace) return ''
  if (hNoSpace.startsWith(qNoSpace)) {
    // Reconstruct remaining tokens past the prefix length.
    let acc = ''
    const tokens = headNorm.split(' ')
    for (let i = 0; i < tokens.length; i++) {
      acc += tokens[i]
      if (acc === qNoSpace) return tokens.slice(i + 1).join(' ').trim()
      if (acc.length > qNoSpace.length) return null
    }
  }
  return null
}

function isOfficialPublisher(channel?: string): boolean {
  if (!channel) return false
  return OFFICIAL_PUBLISHER_CHANNELS.has(normalizeTitle(channel))
}

/** Picks the best international/subbed official trailer from YouTube search results, rejecting
 *  movies, spin-offs, later seasons, games, and unrelated clips when matching a base series. */
export function pickBestCrunchyrollTrailer(
  seriesTitle: string,
  candidates: YoutubeVideoCandidate[],
  opts: { requireOfficialPublisher?: boolean } = {}
): YoutubeVideoCandidate | null {
  const qNorm = normalizeTitle(seriesTitle)
  const qWords = titleWords(seriesTitle)
  if (!qNorm) return null

  const queryHasMovie = MOVIE_RE.test(seriesTitle)
  const queryHasSequel = SEQUEL_RE.test(seriesTitle)

  let best: YoutubeVideoCandidate | null = null
  let bestScore = 0

  for (let idx = 0; idx < candidates.length; idx++) {
    const c = candidates[idx]
    if (!VIDEO_ID_RE.test(c.id)) continue
    if (opts.requireOfficialPublisher && !isOfficialPublisher(c.channel)) continue

    // Must look like a trailer/preview/teaser, or a Funimation/Crunchyroll Dubs "Coming Soon" promo.
    const isComingSoonPromo = /\bcoming\s+soon\b/i.test(c.title) && isOfficialPublisher(c.channel)
    if (!TRAILER_WORD_RE.test(c.title) && !isComingSoonPromo) continue
    if (REJECT_RE.test(c.title)) continue

    // Hard-reject theatrical movies and later seasons unless explicitly asked for in the query.
    if (!queryHasMovie && MOVIE_RE.test(c.title)) continue
    if (!queryHasSequel && SEQUEL_RE.test(c.title)) continue

    // Strip the "| OFFICIAL TRAILER | Crunchyroll" suffix to inspect the actual show title cleanly.
    const segments = c.title.split('|').map((s) => s.trim()).filter(Boolean)
    const headTitle = segments[0] || c.title
    const headNorm = normalizeTitle(headTitle)

    // Check tight prefix / exact match first (including spaceless matches like BLUELOCK <-> BLUE LOCK).
    const remainder = stripLeadingQuery(headNorm, qNorm)
    let matchScore = 0

    if (remainder !== null) {
      if (!remainder) {
        // Exact title match before "|" (e.g. "Frieren: Beyond Journey's End | OFFICIAL TRAILER").
        matchScore = 1.25
      } else {
        // Reject trailing sequel numerals/numbers (e.g. "Mob Psycho 100 III", "KONOSUBA 3", "Classroom of the Elite II").
        if (!queryHasSequel && ROMAN_OR_NUM_SEQUEL_RE.test(remainder)) continue

        // Check if the extra words in headTitle are harmless S1 qualifiers ("Season 1", "Director's Cut",
        // "Reveal Trailer", "Coming Soon") or a spin-off / named arc / movie subtitle ("Vigilantes",
        // "HEROINES", "Tears of the Azure Sea", "The Sacred Kingdom", "SCIENCE FUTURE", "Workshop Battle").
        const extraWords = remainder.split(' ').filter(Boolean)
        const unknownExtra = extraWords.filter((w) => !ALLOWED_BASE_QUALIFIER_WORDS.has(w))
        if (unknownExtra.length > 0) {
          // When querying for a specific season/arc, allow 1 extra connecting word; for a base series, reject spin-offs/arcs!
          if (!queryHasSequel || unknownExtra.length > 2) continue
          matchScore = 0.85
        } else {
          matchScore = 1.12
        }
      }
    } else if (queryHasSequel && qWords.length > 0) {
      // Season-specific queries ("Demon Slayer Swordsmith Village Arc" vs "Demon Slayer: Kimetsu no Yaiba Swordsmith Village Arc")
      // can have extra middle words between series name and arc name; require strong word coverage.
      const candWords = new Set(titleWords(headTitle))
      let hits = 0
      for (const w of qWords) if (candWords.has(w)) hits++
      const ratio = hits / qWords.length
      if (ratio < 0.8) continue
      matchScore = ratio * 0.95
    } else {
      continue
    }

    // Also guard against crossover titles in the first segment ("Show A x Show B") when "x" isn't in the query.
    if (!/\bx\b/i.test(seriesTitle) && /\bx\b/i.test(headTitle)) continue

    let score = matchScore
    // Strongly prefer official/main/launch subbed trailers (preferring Trailer / Trailer 1 over 2/3), then official previews, then teasers.
    if (/\bofficial\s+trailer(?:\s*1)?(?!\s*[2-9])\b/i.test(c.title)) score += 0.35
    else if (/\bofficial\s+trailer\b/i.test(c.title)) score += 0.30
    else if (/\bmain\s+trailer\b|\blaunch\s+trailer\b/i.test(c.title)) score += 0.28
    else if (/\bofficial\s+preview\b/i.test(c.title)) score += 0.26
    else if (/\btrailer\b/i.test(c.title)) score += 0.18
    else if (/\bofficial\s+teaser\b/i.test(c.title)) score += 0.14
    else if (/\bteaser\b|\bpreview\b|\bcoming\s+soon\b/i.test(c.title)) score += 0.08

    if (DUB_RE.test(c.title)) score -= 0.4
    if (c.channel && normalizeTitle(c.channel) === 'crunchyroll') score += 0.15
    // Slight preference for higher-ranked search hits on ties.
    score -= idx * 0.005

    if (score > bestScore) {
      bestScore = score
      best = c
    }
  }

  return bestScore >= 0.8 ? best : null
}

async function fetchYoutubeSearch(url: string): Promise<YoutubeVideoCandidate[]> {
  try {
    const res = await fetch(url, {
      headers: {
        'User-Agent': DESKTOP_UA,
        'Accept-Language': 'en-US,en;q=0.9'
      },
      signal: AbortSignal.timeout(8_000)
    })
    if (!res.ok) return []
    return parseYoutubeChannelSearch(await res.text())
  } catch {
    return []
  }
}

function toResolved(best: YoutubeVideoCandidate, fallbackChannel: string): ResolvedYoutubeTrailer {
  return {
    id: best.id,
    site: 'youtube',
    url: `https://www.youtube-nocookie.com/embed/${best.id}`,
    thumbnail: `https://i.ytimg.com/vi/${best.id}/hqdefault.jpg`,
    title: best.title,
    channel: best.channel?.trim() || fallbackChannel
  }
}

/** Looks up the official international trailer for a series/season:
 *  1) Crunchyroll's YouTube channel ("OFFICIAL TRAILER")
 *  2) Crunchyroll's YouTube channel ("OFFICIAL PREVIEW", used for 2017–2019 S1 uploads)
 *  3) Global YouTube search restricted to verified official anime publishers (covers Funimation-era S1s). */
export async function fetchCrunchyrollYoutubeTrailer(seriesTitle: string): Promise<ResolvedYoutubeTrailer | null> {
  const trimmed = seriesTitle.trim()
  if (!trimmed) return null

  const trailerCands = await fetchYoutubeSearch(
    `https://www.youtube.com/@crunchyroll/search?query=${encodeURIComponent(`${trimmed} OFFICIAL TRAILER`)}`
  )
  const direct = pickBestCrunchyrollTrailer(trimmed, trailerCands)
  if (direct) return toResolved(direct, 'Crunchyroll')

  const previewCands = await fetchYoutubeSearch(
    `https://www.youtube.com/@crunchyroll/search?query=${encodeURIComponent(`${trimmed} OFFICIAL PREVIEW`)}`
  )
  const preview = pickBestCrunchyrollTrailer(trimmed, previewCands)
  if (preview) return toResolved(preview, 'Crunchyroll')

  const isSeasonQuery = SEQUEL_RE.test(trimmed) || MOVIE_RE.test(trimmed)
  const pubQuery = isSeasonQuery ? `${trimmed} official trailer` : `${trimmed} Season 1 official trailer`
  const pubCands = await fetchYoutubeSearch(
    `https://www.youtube.com/results?search_query=${encodeURIComponent(pubQuery)}`
  )
  const pub = pickBestCrunchyrollTrailer(trimmed, pubCands, { requireOfficialPublisher: true })
  if (pub) return toResolved(pub, pub.channel || 'YouTube')

  return null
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

/** The trailer for one season of a series, or null when no official trailer matches. */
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
