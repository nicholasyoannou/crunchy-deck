// Maps Crunchyroll series/season/episode metadata onto exact AniList and MyAnimeList entries.
//
// Crunchyroll groups entire franchises (seasons, split cours, movies, OVAs, Episode 0s, .5 recaps)
// under a single seriesId with inconsistent season numbers (e.g. S15/S101 for dubs or movies) and
// either per-season or cumulative episode numbers. AniList and MAL instead split every season,
// cour, movie, and special into separate entries starting at episode 1.
//
// This module walks AniList's official franchise relation graph (PREQUEL/SEQUEL/SIDE_STORY/
// ALTERNATIVE/PARENT/SUMMARY) and deterministically maps any Crunchyroll episode — including
// split cours, cumulative episode numbers, movies vs TV arcs, Episode 0 prologues, and .5 recaps —
// to the exact (anilistId, malId, episodeNumber, isCompleted) target.

export type MediaFormat = 'TV' | 'TV_SHORT' | 'MOVIE' | 'SPECIAL' | 'OVA' | 'ONA' | 'MUSIC' | string

export interface FuzzyDate {
  year: number
  month: number
  day: number
}

export interface TrailerInfo {
  id: string
  site: string
  thumbnail?: string | null
}

export interface FranchiseEntry {
  anilistId: number
  malId: number | null
  format: MediaFormat
  episodes: number | null
  duration: number | null // minutes per episode
  startYear: number | null
  startSort: number // YYYYMMDD for chronological sorting
  titles: string[]
  status?: string | null
  trailer?: TrailerInfo | null
}

export interface FranchiseGraph {
  rootAnilistId: number
  /** Chronological main TV/ONA sequel chain (S1 -> S1 Cour 2 -> S2 -> S2 Cour 2 -> ...). */
  chain: FranchiseEntry[]
  /** Movies, Specials, OVAs, Prequels, Side-Stories, Summaries in the same franchise. */
  extras: FranchiseEntry[]
  at: number
}

export interface EpisodeSyncContext {
  seriesId: string
  seriesTitle?: string | null
  seasonId?: string | null
  seasonNumber?: number | null
  seasonTitle?: string | null
  seasonSequenceNumber?: number | null
  episodeNumber?: number | null
  episodeRaw?: string | null
  sequenceNumber?: number | null
  episodeTitle?: string | null
  durationMs?: number | null
  isClip?: boolean
  isMovie?: boolean
  /** Crunchyroll profile ID active when this episode was watched (for per-profile tracker scoping). */
  profileId?: string
  /** Unix ms timestamp when the episode was actually watched (used for AL/MAL dates). */
  watchedAt?: number
}

export interface ResolvedEpisodeTarget {
  anilistId: number
  malId: number | null
  episode: number
  totalEpisodes: number | null
  isCompleted: boolean
  matchedTitle: string
  reason: string
}

export interface RawAniListNode {
  id: number
  idMal?: number | null
  type?: string | null
  format?: string | null
  episodes?: number | null
  duration?: number | null
  status?: string | null
  startDate?: { year?: number | null; month?: number | null; day?: number | null } | null
  title?: { romaji?: string | null; english?: string | null; native?: string | null } | null
  synonyms?: string[] | null
  trailer?: { id?: string | null; site?: string | null; thumbnail?: string | null } | null
  relations?: {
    edges?: Array<{
      relationType?: string | null
      node?: RawAniListNode | null
    }> | null
  } | null
}

const ANIME_FORMATS = new Set(['TV', 'TV_SHORT', 'MOVIE', 'SPECIAL', 'OVA', 'ONA'])
const MAIN_CHAIN_FORMATS = new Set(['TV', 'TV_SHORT', 'ONA'])
const RELEVANT_RELATIONS = new Set(['SEQUEL', 'PREQUEL', 'SIDE_STORY', 'ALTERNATIVE', 'PARENT', 'SUMMARY'])

const NOISE = new Set([
  'a', 'an', 'and', 'at', 'dub', 'dubbed', 'eng', 'english', 'for', 'in', 'jpn', 'japanese',
  'no', 'of', 'on', 'or', 'sub', 'subbed', 'the', 'to', 'tv', 'wa'
])

export function normalizeTitle(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

export function titleWords(value: string): string[] {
  return normalizeTitle(value)
    .split(' ')
    .filter((w) => w && !NOISE.has(w) && w.length > 1)
}

export function titleScore(query: string, candidates: string[]): number {
  const qNorm = normalizeTitle(query)
  if (!qNorm) return 0
  const qWords = new Set(titleWords(query))
  let best = 0
  for (const cand of candidates) {
    const cNorm = normalizeTitle(cand)
    if (!cNorm) continue
    if (cNorm === qNorm) return 1
    // Substring containment boost when an arc subtitle appears verbatim inside the full title.
    if (qNorm.length >= 6 && (cNorm.includes(qNorm) || qNorm.includes(cNorm))) {
      const shorter = Math.min(cNorm.length, qNorm.length)
      const longer = Math.max(cNorm.length, qNorm.length)
      best = Math.max(best, 0.72 + 0.25 * (shorter / longer))
    }
    const cWords = new Set(titleWords(cand))
    if (!qWords.size || !cWords.size) continue
    let overlap = 0
    for (const w of qWords) if (cWords.has(w)) overlap++
    const score = (2 * overlap) / (qWords.size + cWords.size)
    if (score > best) best = score
  }
  return best
}

const ROMAN_MAP: Record<string, number> = { ii: 2, iii: 3, iv: 4, v: 5, vi: 6, vii: 7, viii: 8 }

export function extractSeasonHint(title: string): { season: number | null; isFinal: boolean } {
  const norm = normalizeTitle(title)
  if (!norm) return { season: null, isFinal: false }
  const isFinal = /\bfinal season\b|\bthe final\b/.test(norm)
  const patterns = [
    /\bseason\s+(\d{1,2})\b/,
    /\bs(\d{1,2})\b/,
    /\b(\d{1,2})(?:nd|rd|th)\s+season\b/,
    /\bsecond\s+season\b/,
    /\bthird\s+season\b/,
    /\bfourth\s+season\b/,
    /\bfifth\s+season\b/
  ]
  for (const re of patterns) {
    const m = re.exec(norm)
    if (!m) continue
    if (m[1]) return { season: parseInt(m[1], 10), isFinal }
    if (m[0].includes('second')) return { season: 2, isFinal }
    if (m[0].includes('third')) return { season: 3, isFinal }
    if (m[0].includes('fourth')) return { season: 4, isFinal }
    if (m[0].includes('fifth')) return { season: 5, isFinal }
  }
  // Trailing Roman numeral (e.g. "Overlord II", "Mob Psycho 100 III")
  const roman = /\b(ii|iii|iv|v|vi|vii|viii)\b$/.exec(norm)
  if (roman && ROMAN_MAP[roman[1]]) {
    return { season: ROMAN_MAP[roman[1]], isFinal }
  }
  return { season: null, isFinal }
}

export function extractCourHint(title: string): number | null {
  const norm = normalizeTitle(title)
  if (!norm) return null
  const m = /\b(?:part|cour)\s*(\d{1,2})\b/.exec(norm)
  if (m) return parseInt(m[1], 10)
  if (/\b(?:2nd|second)\s+(?:part|cour)\b/.test(norm)) return 2
  if (/\b(?:3rd|third)\s+(?:part|cour)\b/.test(norm)) return 3
  if (/\b(?:1st|first)\s+(?:part|cour)\b/.test(norm)) return 1
  return null
}

/** True when an entry is a Part 2 / Cour 2+ continuation of the previous logical TV season. */
export function isSplitCourContinuation(entry: FranchiseEntry): boolean {
  for (const t of entry.titles) {
    const cour = extractCourHint(t)
    if (cour !== null && cour >= 2) return true
  }
  return false
}

function toFranchiseEntry(node: RawAniListNode): FranchiseEntry {
  const y = node.startDate?.year ?? null
  const m = node.startDate?.month ?? 0
  const d = node.startDate?.day ?? 0
  const titles = [node.title?.english, node.title?.romaji, node.title?.native, ...(node.synonyms ?? [])]
    .filter((t): t is string => typeof t === 'string' && t.trim().length > 0)
  const rawTrailer = node.trailer
  const trailer: TrailerInfo | null =
    rawTrailer?.id && rawTrailer?.site
      ? {
          id: String(rawTrailer.id).trim(),
          site: String(rawTrailer.site).trim().toLowerCase(),
          thumbnail: typeof rawTrailer.thumbnail === 'string' ? rawTrailer.thumbnail : null
        }
      : null
  return {
    anilistId: node.id,
    malId: node.idMal ?? null,
    format: node.format ?? 'TV',
    episodes: typeof node.episodes === 'number' && node.episodes > 0 ? node.episodes : null,
    duration: typeof node.duration === 'number' && node.duration > 0 ? node.duration : null,
    startYear: y,
    startSort: y ? y * 10000 + m * 100 + d : 9999_99_99,
    titles: [...new Set(titles)],
    status: node.status ?? null,
    trailer
  }
}

function isAnimeNode(node: RawAniListNode | null | undefined): node is RawAniListNode {
  if (!node || typeof node.id !== 'number') return false
  if (node.type && node.type !== 'ANIME') return false
  return !node.format || ANIME_FORMATS.has(node.format)
}

/** Builds a clean chronological franchise graph (ordered TV/ONA sequel chain + movies/specials)
 *  from a map of AniList nodes and their relation edges. Pure & deterministic. */
export function buildFranchiseGraph(
  seedId: number,
  rawNodes: Map<number, RawAniListNode>,
  now = Date.now()
): FranchiseGraph | null {
  if (!rawNodes.has(seedId)) return null

  const entries = new Map<number, FranchiseEntry>()
  const sequels = new Map<number, number[]>()
  const prequels = new Map<number, number[]>()

  for (const [id, raw] of rawNodes) {
    if (!isAnimeNode(raw)) continue
    entries.set(id, toFranchiseEntry(raw))
    for (const edge of raw.relations?.edges ?? []) {
      const target = edge?.node
      if (!isAnimeNode(target) || !edge.relationType || !RELEVANT_RELATIONS.has(edge.relationType)) continue
      if (!entries.has(target.id)) entries.set(target.id, toFranchiseEntry(target))
      if (edge.relationType === 'SEQUEL') {
        const list = sequels.get(id) ?? []
        if (!list.includes(target.id)) list.push(target.id)
        sequels.set(id, list)
      } else if (edge.relationType === 'PREQUEL') {
        const list = prequels.get(id) ?? []
        if (!list.includes(target.id)) list.push(target.id)
        prequels.set(id, list)
      }
    }
  }

  // Step 1: Walk PREQUEL edges along main TV/ONA formats back to the Season 1 root.
  // Only follow chronological earlier seasons (startSort <= current.startSort) so a later-produced
  // prequel spin-off (e.g. 2024 ONA "MONSTERS" -> 1999 "One Piece") never hijacks Season 1 root.
  let rootId = seedId
  const backSeen = new Set<number>([rootId])
  while (true) {
    const curEntry = entries.get(rootId)
    const curStart = curEntry?.startSort ?? 9999_99_99
    const prevs = (prequels.get(rootId) ?? [])
      .map((id) => entries.get(id))
      .filter(
        (e): e is FranchiseEntry =>
          !!e && MAIN_CHAIN_FORMATS.has(e.format) && e.startSort <= curStart && !backSeen.has(e.anilistId)
      )
      .sort((a, b) => a.startSort - b.startSort)
    if (!prevs.length) break
    rootId = prevs[0].anilistId
    backSeen.add(rootId)
  }

  // Step 2: Walk SEQUEL edges forward along the main TV/ONA chain.
  // If a TV entry's only sequel is a MOVIE whose own sequel is a TV entry (e.g. Made in Abyss),
  // bridge across the movie so Season 2 stays connected while the movie remains in `extras`.
  const chain: FranchiseEntry[] = []
  const inChain = new Set<number>()
  let curId: number | null = rootId
  while (curId !== null && !inChain.has(curId)) {
    const cur = entries.get(curId)
    if (!cur) break
    if (MAIN_CHAIN_FORMATS.has(cur.format) || chain.length === 0) {
      chain.push(cur)
      inChain.add(cur.anilistId)
    }
    const nextAll: FranchiseEntry[] = (sequels.get(curId) ?? [])
      .map((id) => entries.get(id))
      .filter((e): e is FranchiseEntry => !!e && !inChain.has(e.anilistId))
    const nextMain: FranchiseEntry[] = nextAll
      .filter((e) => MAIN_CHAIN_FORMATS.has(e.format))
      .sort((a, b) => a.startSort - b.startSort)
    if (nextMain.length > 0) {
      curId = nextMain[0].anilistId
      continue
    }
    // Bridge through a canonical sequel movie (e.g. Made in Abyss Movie 3 -> Season 2)
    let bridged: number | null = null
    const movies = nextAll.filter((e) => e.format === 'MOVIE').sort((a, b) => a.startSort - b.startSort)
    for (const mov of movies) {
      const afterMov = (sequels.get(mov.anilistId) ?? [])
        .map((id) => entries.get(id))
        .filter((e): e is FranchiseEntry => !!e && MAIN_CHAIN_FORMATS.has(e.format) && !inChain.has(e.anilistId))
        .sort((a, b) => a.startSort - b.startSort)
      if (afterMov.length > 0) {
        bridged = afterMov[0].anilistId
        break
      }
    }
    curId = bridged
  }

  const extras = [...entries.values()]
    .filter((e) => !inChain.has(e.anilistId))
    .sort((a, b) => a.startSort - b.startSort)

  return { rootAnilistId: rootId, chain, extras, at: now }
}

/** Strips the parent series title prefix from a Crunchyroll season title so arc subtitles shine. */
function stripSeriesPrefix(seasonTitle: string, seriesTitle: string): string {
  const sNorm = normalizeTitle(seasonTitle)
  const pNorm = normalizeTitle(seriesTitle)
  if (!sNorm || !pNorm || sNorm === pNorm) return ''
  if (sNorm.startsWith(pNorm)) return sNorm.slice(pNorm.length).trim()
  return sNorm
}

/** Groups the main TV chain into logical seasons by merging Part 2 / Cour 2+ entries with their
 *  parent season (e.g. [S1P1, S1P2], [S2], [S3]). */
function groupLogicalSeasons(chain: FranchiseEntry[]): number[][] {
  const groups: number[][] = []
  for (let i = 0; i < chain.length; i++) {
    if (i > 0 && isSplitCourContinuation(chain[i]) && groups.length > 0) {
      groups[groups.length - 1].push(i)
    } else {
      groups.push([i])
    }
  }
  return groups
}

function parseEpisodeKind(ctx: EpisodeSyncContext): {
  kind: 'regular' | 'zero' | 'special' | 'recap'
  ep: number | null
} {
  const raw = (ctx.episodeRaw ?? '').trim()
  if (raw) {
    if (/^\d+\.\d+$/.test(raw)) {
      const f = parseFloat(raw)
      if (!Number.isInteger(f)) return { kind: 'recap', ep: null }
      if (f === 0) return { kind: 'zero', ep: 0 }
      return { kind: 'regular', ep: Math.floor(f) }
    }
    if (/^(?:sp|ova|oad|special|recap|pv|ex)/i.test(raw)) {
      const m = /(\d+)/.exec(raw)
      return { kind: 'special', ep: m ? parseInt(m[1], 10) : 1 }
    }
    if (/^\d+$/.test(raw)) {
      const n = parseInt(raw, 10)
      return n === 0 ? { kind: 'zero', ep: 0 } : { kind: 'regular', ep: n }
    }
  }
  if (typeof ctx.sequenceNumber === 'number' && Number.isFinite(ctx.sequenceNumber)) {
    if (!Number.isInteger(ctx.sequenceNumber)) return { kind: 'recap', ep: null }
    if (ctx.sequenceNumber === 0) return { kind: 'zero', ep: 0 }
  }
  if (ctx.episodeNumber === 0) return { kind: 'zero', ep: 0 }
  if (typeof ctx.episodeNumber === 'number' && Number.isFinite(ctx.episodeNumber) && ctx.episodeNumber > 0) {
    return { kind: 'regular', ep: Math.floor(ctx.episodeNumber) }
  }
  if (typeof ctx.sequenceNumber === 'number' && Number.isFinite(ctx.sequenceNumber) && ctx.sequenceNumber > 0) {
    return { kind: 'regular', ep: Math.floor(ctx.sequenceNumber) }
  }
  return { kind: ctx.isMovie ? 'regular' : 'special', ep: ctx.isMovie ? 1 : null }
}

const MOVIE_SPECIAL_RE = /\b(movie|film|theatrical|ova|oad|special|specials|prologue|recap|episode\s*0)\b/i

function scoreExtraMatch(
  entry: FranchiseEntry,
  ctx: EpisodeSyncContext,
  strippedSub: string,
  explicitExtraHint: boolean
): number {
  // If seasonTitle equals seriesTitle (strippedSub is empty) and there is no explicit movie/special
  // hint, do not let the bare franchise name match a side-story movie via substring containment
  // (e.g. Re:ZERO S1 Ep 1 is 50 min and must not match "Re:ZERO Memory Snow").
  const queries = [
    strippedSub,
    ctx.episodeTitle,
    explicitExtraHint || strippedSub ? ctx.seasonTitle : null
  ].filter((s): s is string => !!s && s.trim().length > 0)
  let score = 0
  for (const q of queries) {
    score = Math.max(score, titleScore(q, entry.titles))
  }
  const durMin = ctx.durationMs ? ctx.durationMs / 60_000 : null
  // Differentiate Mugen Train Movie (~117m) from Mugen Train TV Arc (~24m) and AoT 60m Specials.
  if (durMin != null) {
    if (
      durMin >= 50 &&
      (explicitExtraHint || score >= 0.72) &&
      (entry.format === 'MOVIE' || entry.format === 'SPECIAL' || entry.format === 'OVA') &&
      (entry.duration == null || entry.duration >= 45)
    ) {
      score += 0.18
    } else if (durMin < 42 && entry.format === 'MOVIE' && (entry.duration ?? 90) >= 60) {
      score -= 0.25
    }
  }
  if (ctx.isMovie && entry.format === 'MOVIE') score += 0.2
  return score
}

/** Deterministically resolves a Crunchyroll episode watch event to its exact AniList/MAL entry
 *  and 1-based episode number within that entry (or `null` for clips, `.5` recaps, unmatched Ep 0). */
export function resolveEpisodeInFranchise(
  graph: FranchiseGraph,
  ctx: EpisodeSyncContext
): ResolvedEpisodeTarget | null {
  if (ctx.isClip) return null
  if (!graph.chain.length && !graph.extras.length) return null

  const { kind, ep } = parseEpisodeKind(ctx)
  const seasonTitle = (ctx.seasonTitle ?? '').trim()
  const seriesTitle = (ctx.seriesTitle ?? '').trim()
  const episodeTitle = (ctx.episodeTitle ?? '').trim()
  const strippedSub = stripSeriesPrefix(seasonTitle, seriesTitle)
  const durMin = ctx.durationMs ? ctx.durationMs / 60_000 : null

  // 1. Fractional recaps (13.5, 7.5): only sync if explicitly matching a dedicated SUMMARY/SPECIAL.
  if (kind === 'recap') {
    const recaps = graph.extras.filter((e) => e.format === 'SPECIAL' || e.format === 'OVA')
    let best: FranchiseEntry | null = null
    let bestScore = 0
    for (const e of recaps) {
      const s = titleScore(episodeTitle || seasonTitle, e.titles)
      if (s > bestScore) {
        bestScore = s
        best = e
      }
    }
    if (best && bestScore >= 0.7) {
      return {
        anilistId: best.anilistId,
        malId: best.malId,
        episode: 1,
        totalEpisodes: best.episodes,
        isCompleted: (best.episodes ?? 1) <= 1,
        matchedTitle: best.titles[0] ?? '',
        reason: 'recap-special'
      }
    }
    return null
  }

  // 2. Episode 0 / Prologue / SP: match dedicated Special/Movie/Prequel in extras, else skip safely.
  if (kind === 'zero' || kind === 'special') {
    let best: FranchiseEntry | null = null
    let bestScore = 0
    for (const extra of graph.extras) {
      // Strip the parent series title from each candidate title so an unrelated OVA sharing the
      // franchise prefix (e.g. "Mushoku Tensei - Eris the Goblin Slayer") never matches S2 Ep 0.
      const subTitles = extra.titles
        .map((t) => stripSeriesPrefix(t, seriesTitle) || t)
        .filter((t) => t.trim().length > 0)
      const hasZeroHint = extra.titles.some((t) => /\b(episode\s*0|prologue|ep\.?\s*0|zero)\b/i.test(t))
      const epScore = episodeTitle ? titleScore(episodeTitle, [...subTitles, ...extra.titles]) : 0
      const subScore = strippedSub && kind === 'special' ? titleScore(strippedSub, subTitles) : 0
      // For Episode 0, require either a real title match on the episode subtitle or an explicit Ep 0 / Prologue entry.
      if (kind === 'zero' && epScore < 0.5 && !hasZeroHint) continue
      let s = Math.max(epScore, subScore)
      if (kind === 'zero' && hasZeroHint) s = Math.max(s + 0.25, 0.72)
      if (extra.format === 'SPECIAL' || extra.format === 'OVA' || extra.format === 'MOVIE') s += 0.05
      if (s > bestScore) {
        bestScore = s
        best = extra
      }
    }
    if (best && bestScore >= 0.65) {
      const mapped = (best.episodes ?? 1) <= 1 ? 1 : Math.min(Math.max(ep ?? 1, 1), best.episodes!)
      return {
        anilistId: best.anilistId,
        malId: best.malId,
        episode: mapped,
        totalEpisodes: best.episodes,
        isCompleted: best.episodes != null ? mapped >= best.episodes : mapped >= 1,
        matchedTitle: best.titles[0] ?? '',
        reason: kind === 'zero' ? 'episode-zero-special' : 'special-extra'
      }
    }
    return null
  }

  const rawEp = ep ?? 1

  // 3. Movie / OVA / Long Special season (e.g. JJK 0, Mugen Train Movie, Spy x Family Code: White, AoT Final Chapters)
  const explicitExtraHint =
    !!ctx.isMovie ||
    MOVIE_SPECIAL_RE.test(seasonTitle) ||
    MOVIE_SPECIAL_RE.test(episodeTitle) ||
    /\b0\b/.test(strippedSub)
  const looksLikeExtra = explicitExtraHint || (durMin != null && durMin >= 50)

  if (graph.extras.length > 0 && (looksLikeExtra || strippedSub)) {
    let bestExtra: FranchiseEntry | null = null
    let bestExtraScore = 0
    for (const extra of graph.extras) {
      // Multi-episode TV seasons (e.g. Re:ZERO Director's Cut 50m Ep 2+) cannot match a 1-ep Movie/OVA
      // unless there's an explicit movie/special title hint (e.g. AoT Ep 88 "Special 1").
      if (rawEp > 1 && (extra.episodes ?? 1) === 1 && !explicitExtraHint) continue
      const s = scoreExtraMatch(extra, ctx, strippedSub, explicitExtraHint)
      if (s > bestExtraScore) {
        bestExtraScore = s
        bestExtra = extra
      }
    }
    let bestChainTitleScore = 0
    for (const c of graph.chain) {
      const fullScore = seasonTitle ? titleScore(seasonTitle, c.titles) : 0
      const subScore = strippedSub ? titleScore(strippedSub, c.titles) : 0
      // When CR has a distinct subtitle (e.g. "Memory Snow"), don't let the bare parent series title
      // inflate chain[0]'s score via substring containment; only count exact full matches or subtitle matches.
      const s = strippedSub ? Math.max(subScore, fullScore >= 0.98 ? fullScore : 0) : fullScore
      if (s > bestChainTitleScore) bestChainTitleScore = s
    }
    const threshold = ctx.isMovie ? 0.45 : explicitExtraHint ? 0.62 : looksLikeExtra ? 0.78 : 0.84
    const margin = explicitExtraHint ? -0.02 : 0.12
    if (bestExtra && bestExtraScore >= threshold && bestExtraScore > bestChainTitleScore + margin) {
      const mapped = (bestExtra.episodes ?? 1) <= 1 ? 1 : Math.min(rawEp, bestExtra.episodes!)
      return {
        anilistId: bestExtra.anilistId,
        malId: bestExtra.malId,
        episode: mapped,
        totalEpisodes: bestExtra.episodes,
        isCompleted: bestExtra.episodes != null ? mapped >= bestExtra.episodes : mapped >= 1,
        matchedTitle: bestExtra.titles[0] ?? '',
        reason: bestExtra.format === 'MOVIE' ? 'movie-extra' : 'special-extra'
      }
    }
  }

  if (!graph.chain.length) return null

  // 4. Single-entry TV/ONA anime (including long-running shows like One Piece with episodes === null)
  if (graph.chain.length === 1) {
    const only = graph.chain[0]
    const mapped = only.episodes != null ? Math.min(rawEp, only.episodes) : rawEp
    return {
      anilistId: only.anilistId,
      malId: only.malId,
      episode: mapped,
      totalEpisodes: only.episodes,
      isCompleted: only.episodes != null && mapped >= only.episodes,
      matchedTitle: only.titles[0] ?? '',
      reason: 'single-entry'
    }
  }

  // 5. Multi-season / split-cour TV chain: find the starting chain entry for this Crunchyroll season.
  const seasonHint = extractSeasonHint(seasonTitle)
  const courHint = extractCourHint(seasonTitle)
  const logicalSeasons = groupLogicalSeasons(graph.chain)

  let startIdx = -1
  let bestSeasonScore = 0

  if (seasonTitle && strippedSub) {
    for (let i = 0; i < graph.chain.length; i++) {
      const entry = graph.chain[i]
      let score = Math.max(titleScore(strippedSub, entry.titles), titleScore(seasonTitle, entry.titles) * 0.92)
      const eSeason = extractSeasonHint(entry.titles.join(' | '))
      const eCour = extractCourHint(entry.titles.join(' | '))

      if (seasonHint.isFinal && eSeason.isFinal) score += 0.25
      if (seasonHint.season !== null) {
        if (eSeason.season === seasonHint.season) score += 0.35
        else if (eSeason.season !== null && eSeason.season !== seasonHint.season) score -= 0.4
      }
      if (courHint !== null) {
        if (eCour === courHint) score += 0.3
        else if (eCour !== null && eCour !== courHint) score -= 0.35
        else if (courHint === 1 && !isSplitCourContinuation(entry)) score += 0.12
      } else if (isSplitCourContinuation(entry) && !/\b(?:part|cour)\s*[23]\b/i.test(seasonTitle)) {
        // When CR names a whole season without "Part 2" / "Cour 2", anchor at Part 1 so overflow walks into Part 2.
        score -= 0.12
      }

      if (score > bestSeasonScore) {
        bestSeasonScore = score
        startIdx = i
      }
    }
  }

  // Fallback to logical season index if seasonTitle had no strong arc/season match.
  if (startIdx < 0 || bestSeasonScore < 0.62) {
    const requestedSeason =
      seasonHint.season ??
      (ctx.seasonNumber && ctx.seasonNumber >= 1 && ctx.seasonNumber <= logicalSeasons.length ? ctx.seasonNumber : null) ??
      (ctx.seasonSequenceNumber && ctx.seasonSequenceNumber >= 1 && ctx.seasonSequenceNumber <= logicalSeasons.length
        ? ctx.seasonSequenceNumber
        : null)
    if (requestedSeason !== null && logicalSeasons[requestedSeason - 1]) {
      startIdx = logicalSeasons[requestedSeason - 1][0]
    } else {
      startIdx = 0
    }
  }

  // 6. Episode offset normalization (cumulative numbering inside named sequel + split-cour overflow).
  let idx = startIdx
  let mappedEp = rawEp

  // 6A. Cumulative numbering inside a named sequel season (e.g. Demon Slayer Ep 38 inside Entertainment District Arc,
  //     or Attack on Titan Ep 60 inside Final Season).
  if (idx > 0) {
    let precedingEps = 0
    let allPrecedingKnown = true
    for (let i = 0; i < idx; i++) {
      const count = graph.chain[i].episodes
      if (count == null) {
        allPrecedingKnown = false
        break
      }
      precedingEps += count
    }
    const targetEps = graph.chain[idx].episodes
    if (allPrecedingKnown && targetEps != null && mappedEp > targetEps && mappedEp > precedingEps) {
      mappedEp -= precedingEps
    }
  }

  // 6B. Split-cour / sequel overflow (e.g. SPY x FAMILY S1 Ep 15 -> Cour 2 Ep 3; Mushoku Tensei S2 Ep 16 -> S2 Cour 2 Ep 4).
  while (idx + 1 < graph.chain.length) {
    const curEps = graph.chain[idx].episodes
    if (curEps == null || mappedEp <= curEps) break
    mappedEp -= curEps
    idx++
  }

  const chosen = graph.chain[idx]
  const finalEp = chosen.episodes != null ? Math.min(mappedEp, chosen.episodes) : mappedEp
  return {
    anilistId: chosen.anilistId,
    malId: chosen.malId,
    episode: finalEp,
    totalEpisodes: chosen.episodes,
    isCompleted: chosen.episodes != null && finalEp >= chosen.episodes,
    matchedTitle: chosen.titles[0] ?? '',
    reason: idx !== startIdx ? 'split-cour-overflow' : startIdx > 0 ? 'season-match' : 'root-match'
  }
}

/** Local calendar date for AniList `startedAt` / `completedAt` from the timestamp when watched. */
export function formatAniListDate(watchedAtMs: number): FuzzyDate {
  const d = new Date(watchedAtMs)
  return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() }
}

/** Local `YYYY-MM-DD` date for MyAnimeList `start_date` / `finish_date` from the timestamp when watched. */
export function formatMalDate(watchedAtMs: number): string {
  const { year, month, day } = formatAniListDate(watchedAtMs)
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`
}

const NODE_FIELDS = `
  id idMal type format episodes duration status
  startDate { year month day }
  title { romaji english native }
  synonyms
  trailer { id site thumbnail }
  relations {
    edges {
      relationType
      node {
        id idMal type format episodes duration status
        startDate { year month day }
        title { romaji english native }
        synonyms
        trailer { id site thumbnail }
      }
    }
  }
`

type GraphQLFn = <T>(query: string, variables: Record<string, unknown>) => Promise<T>

/** Searches AniList for `title` (preferring the earliest TV/ONA root) and walks up to 4 hops of
 *  franchise relations in batched queries to build a complete `FranchiseGraph`. */
export async function fetchFranchiseGraph(anilistQuery: GraphQLFn, title: string): Promise<FranchiseGraph | null> {
  const searchRes = await anilistQuery<{ Page?: { media?: RawAniListNode[] } }>(
    `query ($search: String) {
      Page(perPage: 10) {
        media(search: $search, type: ANIME, sort: [SEARCH_MATCH]) {
          ${NODE_FIELDS}
        }
      }
    }`,
    { search: title }
  )
  const candidates = (searchRes?.Page?.media ?? []).filter(isAnimeNode)
  if (!candidates.length) return null

  let best: RawAniListNode | null = null
  let bestScore = 0
  for (const m of candidates) {
    const entry = toFranchiseEntry(m)
    let score = titleScore(title, entry.titles)
    // Prefer TV/ONA root over a Movie/Special with the same franchise title, and earlier Season 1 over sequels.
    if (MAIN_CHAIN_FORMATS.has(entry.format)) score += 0.08
    if (extractSeasonHint(entry.titles.join(' ')).season === null && !isSplitCourContinuation(entry)) score += 0.04
    if (score >= 0.5 && (score > bestScore || (Math.abs(score - bestScore) < 0.02 && entry.startSort < (best ? toFranchiseEntry(best).startSort : 99999999)))) {
      bestScore = score
      best = m
    }
  }
  if (!best) return null

  const nodes = new Map<number, RawAniListNode>()
  nodes.set(best.id, best)

  // Batch-fetch unexpanded franchise neighbors (up to 4 hops — covers AoT, Demon Slayer, MHA, Monogatari, etc.).
  const collectUnexpanded = (): number[] => {
    const missing = new Set<number>()
    for (const node of nodes.values()) {
      for (const edge of node.relations?.edges ?? []) {
        if (!edge?.relationType || !RELEVANT_RELATIONS.has(edge.relationType)) continue
        const target = edge.node
        if (!isAnimeNode(target)) continue
        if (!nodes.has(target.id)) missing.add(target.id)
      }
    }
    return [...missing].slice(0, 40)
  }

  for (let hop = 0; hop < 4; hop++) {
    const ids = collectUnexpanded()
    if (!ids.length) break
    try {
      const page = await anilistQuery<{ Page?: { media?: RawAniListNode[] } }>(
        `query ($ids: [Int]) {
          Page(perPage: 50) {
            media(id_in: $ids, type: ANIME) {
              ${NODE_FIELDS}
            }
          }
        }`,
        { ids }
      )
      const fetched = page?.Page?.media ?? []
      if (!fetched.length) break
      for (const n of fetched) {
        if (isAnimeNode(n)) nodes.set(n.id, n)
      }
    } catch (err) {
      // Do not cache a truncated single-node graph if hop 0 failed (e.g. transient 429/offline).
      if (hop === 0) throw err
      break
    }
  }

  return buildFranchiseGraph(best.id, nodes)
}
