import { normalizeTitle } from './trackerMapper.js'

export interface YoutubeVideoCandidate {
  id: string
  title: string
  channel?: string
  durationSec?: number | null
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

// Hard-reject clips, OPs/EDs, games, collabs, recaps, character spotlights, home-video/marketing bumpers,
// non-English regional trailers, and fan uploads.
const REJECT_RE =
  /\b(?:opening|ending|op\s*\d+|ed\s*\d+|op\s+song|episode\s*\d+|full\s+episode|full\s+season|clip|recap|up\s+until\s+now|concept\s+video|behind\s+the\s+scenes|interview|reaction|music\s+video|ost|soundtrack|concert|live\s+action|game\s+vault|mobile\s+game|game\s+trailer|gameplay|collaboration|collab\b|anniversary|fulldive|blu[\s-]?ray|dvd|now\s+streaming|tickets\s+on\s+sale|fan[\s-]?made|amv|commercial|cm\b|reveal\s+trailer|character\s+(?:trailer|teaser|pv)|announcement\s+(?:trailer|teaser|pv)|date\s+reveal|release\s+date|cast\s+reveal|key\s+visual|coming\s+soon|own\s+it|pre[\s-]?order|available\s+now|now\s+available|home\s+video|limited\s+edition|special\s+edition|collector'?s\s+edition|box\s+set|complete\s+series|complete\s+season|broadcast\s+dub|simuldub|watch\s+now|out\s+now|unboxing|bloopers|stage\s+play|musical|tv\s+spot|promo\b|15s\b|30s\b|vostfr|vf\b|bande[\s-]annonce|espa[nñ]ol|latino|deutsch|fran[cç]ais|portugu[eê]s|dublado|legendado|italiano|sub\s+esp|sub\s+ita|omu\b|hindi\s+dub)\b/i

const MOVIE_RE = /\b(?:the\s+movie|movie|in\s+theaters|theatrical)\b/i
const SEQUEL_RE =
  /\b(?:season\s*[2-9]|(?:2nd|3rd|4th|5th|second|third|fourth|fifth)\s+season|s[2-9]\b|part\s*[2-9]|cour\s*[2-9]|final\s+season|final\s+chapters|arc)\b/i
const DUB_RE = /\b(?:dub|dubbed|simuldub)\b/i

const MIN_TRAILER_SEC = 25
const MAX_TRAILER_SEC = 360

// Only tiny glue words and packaging tags that NEVER distinguish two different anime or sequel entries.
// Crucially does NOT contain "re", "new", single-letter sequel suffixes ("s", "r", "t", "f"), or bare ordinals/digits.
const IGNORED_SHOW_WORDS = new Set([
  'the',
  'a',
  'an',
  'of',
  'in',
  'on',
  'to',
  'for',
  'and',
  'anime',
  'tv',
  'series',
  'director',
  'directors',
  'cut',
  'crunchyroll',
  'original',
  'english',
  'sub',
  'subbed',
  'subtitled',
  'dub',
  'dubbed',
  'hd',
  '4k',
  'en',
  'us',
  'ver',
  'version',
  'official',
  'main',
  'launch',
  'teaser',
  'trailer',
  'preview',
  'pv',
  'uncut'
])

// Verified official English-language international anime publishers allowed during the global YouTube search.
// Intentionally excludes generic "Netflix" (live-action collisions like Cowboy Bebop / East of Eden / Rainbow),
// non-English regional CR channels, and "Crunchyroll Dubs" / "Funimation" (home-video & marketing bumpers).
const OFFICIAL_PUBLISHER_CHANNELS = new Set([
  'crunchyroll',
  'crunchyroll collection',
  'crunchyroll store australia',
  'crunchyroll uk',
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

function parseLengthSeconds(text: string): number | null {
  if (!text) return null
  const parts = text.trim().split(':').map(Number)
  if (parts.some((n) => !Number.isFinite(n))) return null
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  return null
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
    const durationSec = parseLengthSeconds(extractText(vr.lengthText))
    if (VIDEO_ID_RE.test(id) && title && !seen.has(id)) {
      seen.add(id)
      out.push({ id, title, ...(channel ? { channel } : {}), durationSec })
    }
  }
  for (const val of Object.values(rec)) {
    if (val && typeof val === 'object') collectVideoRenderers(val, out, seen)
  }
}

/** Extracts videoRenderer candidates (including channel & duration) from a YouTube search page. */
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

/** Strips trailing trailer/language descriptors from the head portion (before the first "|") of a YouTube title,
 *  so "Fate/Zero Trailer 2" -> "Fate/Zero" and "DanMachi II Official Trailer" -> "DanMachi II". */
function stripTrailingTrailerDescriptor(text: string): string {
  let s = text.trim()
  // Strip trailing parenthetical/bracketed language/format tags like "(English subtitled)", "(Uncut)", "[HD]".
  s = s.replace(/\s*(?:\([^)]*(?:subtitled|subbed|english\s+sub|hd|4k|ver|version|dub|trailer|teaser|uncut)[^)]*\)|\[[^\]]*(?:subtitled|subbed|hd|4k|dub|trailer|teaser|uncut)[^\]]*\])\s*$/gi, '').trim()
  // Strip trailing trailer descriptor phrase ("- Official Anime Trailer 2", "Official Uncut Trailer", "Trailer 1", etc.)
  s = s.replace(
    /(?:\s*[-–—:]\s*|\s+)(?:(?:official|main|launch|final|english|anime|tv|teaser|full|new|us|en|uk|uncut)\s+)*(?:trailer|teaser|preview|pv)(?:\s*#?\d+)?(?:\s*\([^)]*\)|\s*\[[^\]]*\])*\s*$/i,
    ''
  )
  // Leading "Official " before the show title (e.g. "Official K English Trailer")
  s = s.replace(/^official\s+(?=\S)/i, '')
  return s.replace(/[\s\-–—:]+$/, '').trim()
}

interface SeasonMarker {
  season: number | null
  part: number | null
  isFinal: boolean
}

const NON_SEASON_PREV_WORD = new Set([
  'part',
  'cour',
  'stage',
  'plate',
  'vol',
  'volume',
  'no',
  'number',
  'level',
  'lv',
  'ver',
  'type',
  'unit',
  'episode',
  'ep',
  'act',
  'phase',
  'round',
  'day',
  'days',
  'seconds',
  'minutes',
  'hours',
  'years',
  'months',
  'weeks',
  'million',
  'thousand',
  'hundred',
  'percent',
  'in',
  'of',
  'at',
  'to',
  'for',
  'by',
  'on',
  'and',
  'with',
  'the'
])

function extractSeasonMarker(text: string): SeasonMarker {
  const headClean = stripTrailingTrailerDescriptor((text.split('|')[0] || text).trim())
  const fullNorm = normalizeTitle(text)
  const headNorm = normalizeTitle(headClean)

  let season: number | null = null
  const sm =
    /\bseason\s*(\d+)\b/.exec(fullNorm) ||
    /\b(\d+)(?:st|nd|rd|th)\s+season\b/.exec(fullNorm) ||
    /\bs(\d+)\b/.exec(headNorm)
  if (sm) {
    season = Number(sm[1])
  } else if (/\bseason\s+one\b|\bfirst\s+season\b/.test(fullNorm)) {
    season = 1
  } else if (/\bseason\s+two\b|\bsecond\s+season\b/.test(fullNorm)) {
    season = 2
  } else if (/\bseason\s+three\b|\bthird\s+season\b/.test(fullNorm)) {
    season = 3
  } else if (/\bseason\s+four\b|\bfourth\s+season\b/.test(fullNorm)) {
    season = 4
  } else if (/\bseason\s+five\b|\bfifth\s+season\b/.test(fullNorm)) {
    season = 5
  } else {
    // Trailing Roman numeral, bare season digit, or trailing ordinal on the cleaned show title
    // (e.g. "Overlord III", "WAGNARIA!! 3", "STRIKE THE BLOOD THIRD", "Classroom of the Elite II").
    const tailRoman = /\b(ii|iii|iv|v)\s*$/.exec(headNorm)
    if (tailRoman) {
      const map: Record<string, number> = { ii: 2, iii: 3, iv: 4, v: 5 }
      season = map[tailRoman[1]] ?? null
    } else {
      const tailOrd = /\b(second|third|fourth|fifth)\s*$/.exec(headNorm)
      if (tailOrd) {
        const map: Record<string, number> = { second: 2, third: 3, fourth: 4, fifth: 5 }
        season = map[tailOrd[1]] ?? null
      } else {
        // Also catches glued trailing season digit like "The Angel Next Door Spoils Me Rotten2" or "Oreimo 2".
        const tailNum = /(?:^|\s)([a-z]+)?\s*([2-6])\s*$/.exec(headNorm)
        if (tailNum) {
          const prevWord = tailNum[1] || headNorm.slice(0, tailNum.index).trim().split(/\s+/).pop() || ''
          // Only treat glued digit ("Rotten2") or standalone digit preceded by a show word (NOT "part 2", "cour 2", "no 8", "level 2").
          if (!NON_SEASON_PREV_WORD.has(prevWord)) {
            season = Number(tailNum[2])
          }
        }
      }
    }
  }

  let part: number | null = null
  const pm = /\b(?:part|cour)\s*(\d+)\b/.exec(fullNorm)
  if (pm) part = Number(pm[1])
  else if (/\b(?:part|cour)\s+one\b|\b(?:first|1st)\s+(?:part|cour)\b/.test(fullNorm)) part = 1
  else if (/\b(?:part|cour)\s+two\b|\b(?:second|2nd)\s+(?:part|cour)\b/.test(fullNorm)) part = 2
  else if (/\b(?:part|cour)\s+three\b|\b(?:third|3rd)\s+(?:part|cour)\b/.test(fullNorm)) part = 3

  const isFinal = /\bfinal\s+(?:season|chapters|act)\b/.test(fullNorm)
  return { season, part, isFinal }
}

/** Strips verified season/part/final suffixes from a cleaned show title so "Classroom of the Elite Season 2"
 *  and "Classroom of the Elite II" compare their base show titles cleanly, WITHOUT touching ordinals/digits
 *  belonging to arc/plate/stage names like "Third Plate" or "1st STAGE". */
function stripVerifiedSeasonPhrase(cleanHead: string, mark: SeasonMarker): string {
  let s = cleanHead
  // Strip explicit season/part/cour/final phrases.
  s = s.replace(/\b(?:the\s+)?final\s+(?:season|chapters|act)\b/gi, ' ')
  s = s.replace(/\bseason\s*(?:\d+|one|two|three|four|five)\b/gi, ' ')
  s = s.replace(/\b(?:\d+(?:st|nd|rd|th)|first|second|third|fourth|fifth)\s+season\b/gi, ' ')
  s = s.replace(/\bs[1-9]\b/gi, ' ')
  s = s.replace(/\b(?:part|cour)\s*(?:\d+|one|two|three)\b/gi, ' ')
  s = s.replace(/\b(?:first|second|third|1st|2nd|3rd)\s+(?:part|cour)\b/gi, ' ')
  // Strip empty parens left behind e.g. "(Season 2)" -> "()".
  s = s.replace(/\(\s*\)/g, ' ').trim()
  if (mark.season !== null && mark.season >= 2) {
    s = s.replace(/\s+(?:ii|iii|iv|v|second|third|fourth|fifth)\s*$/i, '')
    s = s.replace(new RegExp(`(?:\\s+|(?<=[a-z]))${mark.season}\\s*$`, 'i'), '')
  }
  return s.trim()
}

/** Tokenizes a show title preserving single-letter sequel markers ("S", "R", "T", "F", "X", "Ω")
 *  while stripping possessive "'s" cleanly so "Dragon Maid's" != "Dragon Maid S". */
function coreShowWords(cleanHead: string, mark: SeasonMarker): string[] {
  const withoutSeason = stripVerifiedSeasonPhrase(cleanHead, mark)
  // Remove possessive 's / ’s attached to a word (e.g. "Frieren's", "Kobayashi's") before splitting.
  const noPossessive = withoutSeason.replace(/(?<=\p{L})['’]s\b/gu, '')
  return normalizeTitle(noPossessive)
    .split(' ')
    .filter((w) => w.length >= 1 && !IGNORED_SHOW_WORDS.has(w))
}

function spaceless(norm: string): string {
  return norm.replace(/\s+/g, '')
}

function isOfficialPublisher(channel?: string): boolean {
  if (!channel) return false
  return OFFICIAL_PUBLISHER_CHANNELS.has(normalizeTitle(channel))
}

/** Checks that matched words appear in the same relative order (prevents "Eden of the East" <-> "East of Eden"). */
function preservesWordOrder(qWords: string[], candWords: string[]): boolean {
  let qi = 0
  for (const cw of candWords) {
    let found = -1
    for (let j = qi; j < qWords.length; j++) {
      if (qWords[j] === cw) {
        found = j
        break
      }
    }
    if (found !== -1) {
      qi = found + 1
    } else {
      // Allow compound split/merge (e.g. "bluelock" vs ["blue", "lock"] or "fairytail" vs ["fairy", "tail"]).
      let merged = ''
      let matchedSpan = -1
      for (let j = qi; j < qWords.length && merged.length < cw.length; j++) {
        merged += qWords[j]
        if (merged === cw) {
          matchedSpan = j
          break
        }
      }
      if (matchedSpan !== -1) {
        qi = matchedSpan + 1
      } else if (cw.length >= 4 && qWords.slice(qi).some((qw) => qw.includes(cw))) {
        // Split token inside a compound query token (e.g. "blue", "lock" inside "bluelock")
        continue
      } else {
        return false
      }
    }
  }
  return true
}

/** Picks the best international official trailer from YouTube search results, enforcing strict
 *  two-way ordered title precision, exact season/part parity, duration bounds, and anti-bumper filtering. */
export function pickBestCrunchyrollTrailer(
  seriesTitle: string,
  candidates: YoutubeVideoCandidate[],
  opts: { requireOfficialPublisher?: boolean; allowDub?: boolean } = {}
): YoutubeVideoCandidate | null {
  const qClean = stripTrailingTrailerDescriptor(seriesTitle)
  const qMark = extractSeasonMarker(seriesTitle)
  const qNorm = normalizeTitle(qClean)
  const qBaseNorm = normalizeTitle(stripVerifiedSeasonPhrase(qClean, qMark))
  const qBaseNoSpace = spaceless(qBaseNorm)
  const qCore = coreShowWords(qClean, qMark)
  if (!qNorm) return null

  const queryHasMovie = MOVIE_RE.test(seriesTitle)
  const queryHasArc = /\barc\b/i.test(seriesTitle)
  const queryHasDub = DUB_RE.test(seriesTitle)
  const qCoreSet = new Set(qCore)
  const allowDub = opts.allowDub ?? false

  let best: YoutubeVideoCandidate | null = null
  let bestScore = 0

  for (let idx = 0; idx < candidates.length; idx++) {
    const c = candidates[idx]
    if (!VIDEO_ID_RE.test(c.id)) continue
    if (opts.requireOfficialPublisher && !isOfficialPublisher(c.channel)) continue

    // Duration sanity: reject < 25s TV spots / home-video ads and > 6m full episodes / recaps.
    if (typeof c.durationSec === 'number' && (c.durationSec < MIN_TRAILER_SEC || c.durationSec > MAX_TRAILER_SEC)) {
      continue
    }

    if (!TRAILER_WORD_RE.test(c.title)) continue
    if (REJECT_RE.test(c.title)) continue

    // Reject dub-only trailers unless explicitly requested or allowed in fallback pass.
    const isDub = !queryHasDub && DUB_RE.test(c.title)
    if (isDub && !allowDub) continue

    // Hard-reject movies / theatrical releases / arc-only trailers unless asked for.
    if (!queryHasMovie && MOVIE_RE.test(c.title)) continue
    if (!queryHasArc && /\barc\b/i.test(c.title)) continue

    // Strict season / final-season / part parity!
    const cMark = extractSeasonMarker(c.title)
    if (qMark.isFinal) {
      if (!cMark.isFinal) continue
    } else if (cMark.isFinal) {
      continue
    }

    if (qMark.season !== null) {
      if (qMark.season === 1) {
        if (cMark.season !== null && cMark.season !== 1) continue
      } else {
        // Asking for Season 2/3/4+: candidate MUST explicitly match that exact season number!
        if (cMark.season !== qMark.season) continue
      }
    } else {
      // Base series (Season 1): reject Season 2/3/4+ candidates!
      if (cMark.season !== null && cMark.season > 1) continue
    }

    if (qMark.part !== null) {
      if (qMark.part === 1) {
        if (cMark.part !== null && cMark.part !== 1) continue
      } else {
        // Asking for Part 2 / Cour 2+: candidate MUST explicitly match that exact part/cour!
        if (cMark.part !== qMark.part) continue
      }
    } else if (cMark.part !== null && cMark.part > 1) {
      continue
    }

    // Two-way ordered title precision on the cleaned show portion (before the first "|").
    const rawHead = (c.title.split('|')[0] || c.title).trim()
    const headClean = stripTrailingTrailerDescriptor(rawHead)
    const headBaseNorm = normalizeTitle(stripVerifiedSeasonPhrase(headClean, cMark))
    const headBaseNoSpace = spaceless(headBaseNorm)

    // Guard against crossover titles ("Show A x Show B") when "x" isn't in the query.
    if (!/\bx\b/i.test(seriesTitle) && /\bx\b/i.test(headClean)) continue

    // Guard against punctuation-only sequel suffixes like "Cells at Work!" (S1) vs "Cells at Work!!" (S2).
    const qBang = /!+$/.exec(qClean.trim())?.[0] ?? ''
    const cBang = /!+$/.exec(headClean.trim())?.[0] ?? ''
    if (qBang && cBang && qBang.length !== cBang.length) continue

    const candCore = coreShowWords(headClean, cMark)
    let matchScore = 0

    if (headBaseNorm === qBaseNorm || headBaseNoSpace === qBaseNoSpace) {
      matchScore = 1.3
    } else {
      // Every core word in candidate must belong to the query (blocks spin-offs like "Vigilantes",
      // "HEROINES", sequel suffixes like "Dragon Maid S", "Railgun T", "Demon Lord Ω", "Re:Monster", "THE NEW GATE").
      const extraInCand = candCore.filter((w) => {
        if (qCoreSet.has(w)) return false
        if (w.length >= 4 && qBaseNoSpace.includes(w)) return false
        return true
      })
      if (extraInCand.length > 0) continue

      const missingFromCand = qCore.filter((w) => {
        if (candCore.includes(w)) return false
        if (w.length >= 4 && headBaseNoSpace.includes(w)) return false
        return true
      })
      // Never allow dropping a single-character sequel suffix (e.g. "Umaru-chan R", "Familiar of Zero F", "Railgun S")
      // or an ordinal/number token (e.g. "Third Plate", "1st STAGE").
      if (missingFromCand.some((w) => w.length === 1 || /^\d/.test(w))) continue

      if (qCore.length > 0) {
        const recall = (qCore.length - missingFromCand.length) / qCore.length
        // Require 100% recall on short titles (<= 4 words), >= 85% on longer titles.
        const minRecall = qCore.length <= 4 ? 1 : 0.85
        if (recall < minRecall) continue
        if (!preservesWordOrder(qCore, candCore)) continue
        matchScore = recall === 1 ? 1.18 : 0.95 * recall
      } else {
        if (headBaseNoSpace !== qBaseNoSpace) continue
        matchScore = 1.0
      }
    }

    let score = matchScore
    // Strongly prefer official/main/launch subbed trailers (Trailer / Trailer 1 over 2/3), then official previews, then teasers.
    if (/\bofficial\s+trailer(?:\s*#?1)?(?!\s*#?[2-9])\b/i.test(c.title)) score += 0.36
    else if (/\bofficial\s+trailer\b/i.test(c.title)) score += 0.30
    else if (/\bmain\s+trailer\b|\blaunch\s+trailer\b|\bfinal\s+trailer\b/i.test(c.title)) score += 0.28
    else if (/\bofficial\s+preview\b/i.test(c.title)) score += 0.25
    else if (/\btrailer\b/i.test(c.title)) score += 0.18
    else if (/\bofficial\s+teaser\b/i.test(c.title)) score += 0.14
    else if (/\bteaser\b|\bpreview\b/i.test(c.title)) score += 0.08

    // Prefer typical full-length trailers (60s–210s) over short 30s–45s teasers.
    if (typeof c.durationSec === 'number') {
      if (c.durationSec >= 60 && c.durationSec <= 210) score += 0.10
      else if (c.durationSec < 45) score -= 0.10
    }

    if (isDub) score -= 0.55
    if (c.channel && normalizeTitle(c.channel) === 'crunchyroll') score += 0.12
    score -= idx * 0.005

    if (score > bestScore) {
      bestScore = score
      best = c
    }
  }

  return bestScore >= 0.9 ? best : null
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

/** Looks up the official international (English-subbed preferred) trailer for a series or season:
 *  1) Crunchyroll's YouTube channel ("OFFICIAL TRAILER", non-dub, >= 50s)
 *  2) Best non-dub trailer across Crunchyroll ("OFFICIAL PREVIEW") + official international publishers
 *     (Aniplex USA, VIZ, Sentai, HIDIVE, All the Anime, Muse Asia, Ani-One Asia, Netflix Anime, etc.)
 *  3) Short CR teaser fallback, then official dub trailer fallback (never marketing bumpers). */
export async function fetchCrunchyrollYoutubeTrailer(seriesTitle: string): Promise<ResolvedYoutubeTrailer | null> {
  const trimmed = seriesTitle.trim()
  if (!trimmed) return null

  const trailerCands = await fetchYoutubeSearch(
    `https://www.youtube.com/@crunchyroll/search?query=${encodeURIComponent(`${trimmed} OFFICIAL TRAILER`)}`
  )
  const direct = pickBestCrunchyrollTrailer(trimmed, trailerCands, { allowDub: false })
  if (direct && (!direct.durationSec || direct.durationSec >= 50)) {
    return toResolved(direct, 'Crunchyroll')
  }

  const isSeasonQuery = SEQUEL_RE.test(trimmed) || MOVIE_RE.test(trimmed)
  const pubQuery = isSeasonQuery ? `${trimmed} official trailer` : `${trimmed} Season 1 official trailer`
  const [previewCands, pubCands] = await Promise.all([
    fetchYoutubeSearch(
      `https://www.youtube.com/@crunchyroll/search?query=${encodeURIComponent(`${trimmed} OFFICIAL PREVIEW`)}`
    ),
    fetchYoutubeSearch(`https://www.youtube.com/results?search_query=${encodeURIComponent(pubQuery)}`)
  ])

  // Pool Crunchyroll preview candidates + verified official publisher candidates so a full-length
  // Aniplex USA / Sentai / VIZ trailer beats a short 40s Crunchyroll teaser.
  const pooled: YoutubeVideoCandidate[] = [
    ...previewCands.map((c) => ({ ...c, channel: c.channel || 'Crunchyroll' })),
    ...pubCands.filter((c) => isOfficialPublisher(c.channel))
  ]
  const pooledPick = pickBestCrunchyrollTrailer(trimmed, pooled, { allowDub: false })
  if (pooledPick) return toResolved(pooledPick, pooledPick.channel || 'YouTube')

  if (direct) return toResolved(direct, 'Crunchyroll')

  // Last resort before AniList fallback: allow an official dub trailer (still rejecting marketing bumpers / wrong seasons).
  const dubCr = pickBestCrunchyrollTrailer(trimmed, trailerCands, { allowDub: true })
  if (dubCr) return toResolved(dubCr, 'Crunchyroll')

  const dubPub = pickBestCrunchyrollTrailer(trimmed, pubCands, { requireOfficialPublisher: true, allowDub: true })
  if (dubPub) return toResolved(dubPub, dubPub.channel || 'YouTube')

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
