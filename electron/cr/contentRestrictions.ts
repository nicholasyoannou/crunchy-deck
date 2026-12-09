// Shared Crunchyroll Content Restrictions evaluation for the Electron main process.
// Mirrors src/lib/data/contentRatings.ts so backend stream enforcement and frontend UI agree 100%.

export type RatingSystemKey = 'UN' | 'BR' | 'IN' | 'AU'
export type ExtendedMaturityRating = Partial<Record<RatingSystemKey | 'KR', string>>

const SYSTEM_LEVELS: Record<RatingSystemKey, Array<{ code: string; badge: string }>> = {
  UN: [
    { code: 'ALL', badge: 'ALL' },
    { code: 'PG', badge: 'PG' },
    { code: '12', badge: '12+' },
    { code: '14', badge: '14+' },
    { code: '16', badge: '16+' },
    { code: '18', badge: '18+' }
  ],
  BR: [
    { code: 'L', badge: 'L' },
    { code: '10', badge: '10' },
    { code: '12', badge: '12' },
    { code: '14', badge: '14' },
    { code: '16', badge: '16' },
    { code: '18', badge: '18' }
  ],
  IN: [
    { code: 'U', badge: 'U' },
    { code: 'U/A 7+', badge: 'U/A 7+' },
    { code: 'U/A 13+', badge: 'U/A 13+' },
    { code: 'U/A 16+', badge: 'U/A 16+' },
    { code: 'A', badge: 'A' }
  ],
  AU: [
    { code: 'G', badge: 'G' },
    { code: 'PG', badge: 'PG' },
    { code: 'M', badge: 'M' },
    { code: 'MA 15+', badge: 'MA 15+' },
    { code: 'R 18+', badge: 'R 18+' }
  ]
}

export function resolveRatingSystem(country?: string | null): RatingSystemKey {
  const cc = (country ?? '').trim().toUpperCase()
  if (cc === 'BR') return 'BR'
  if (cc === 'IN') return 'IN'
  if (cc === 'AU') return 'AU'
  return 'UN'
}

export function activeRatingCode(
  system: RatingSystemKey,
  extended?: ExtendedMaturityRating | null,
  fallbackMature?: boolean
): string {
  const raw = extended?.[system]?.trim()
  const levels = SYSTEM_LEVELS[system]
  if (raw) {
    const exact = levels.find((l) => l.code === raw || l.badge === raw)
    if (exact) return exact.code
    const ci = levels.find((l) => l.code.toUpperCase() === raw.toUpperCase() || l.badge.toUpperCase() === raw.toUpperCase())
    if (ci) return ci.code
  }
  if (fallbackMature === true) return levels[levels.length - 1].code
  return levels[Math.max(0, levels.length - 2)].code
}

export function isUnrestrictedCode(system: RatingSystemKey, code: string): boolean {
  const levels = SYSTEM_LEVELS[system]
  return levels[levels.length - 1].code.toUpperCase() === code.trim().toUpperCase()
}

export function formatRatingBadge(raw?: string | null): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const stripped = trimmed.replace(/^TV-/i, '')
  if (/^\d+$/.test(stripped)) return `${stripped}+`
  return stripped
}

/** Maps any Crunchyroll episode/series maturity rating code (UN, US TV/MPAA, BR, IN, AU, KR)
 *  onto a numeric rank within the active rating system so we can compare content vs profile limit. */
export function ratingRank(raw: string | null | undefined, system: RatingSystemKey): number | null {
  if (!raw) return null
  const norm = raw.trim().toUpperCase().replace(/\s+/g, ' ')
  if (!norm) return null
  const levels = SYSTEM_LEVELS[system]

  // Exact match against this system's own codes/badges first.
  const direct = levels.findIndex((l) => l.code.toUpperCase() === norm || l.badge.toUpperCase() === norm)
  if (direct !== -1) return direct

  // Cross-system / US TV & MPAA normalization (CR episodes frequently return "TV-14", "14+", "TV-MA", "PG", etc.).
  const stripped = norm.replace(/^TV-/, '').replace(/\+$/, '')
  if (system === 'UN') {
    if (stripped === 'ALL' || stripped === 'G' || stripped === 'Y' || stripped === 'U' || stripped === 'L' || stripped === '0') return 0
    if (stripped === 'PG' || stripped === 'Y7' || stripped === 'Y7-FV' || stripped === '7' || stripped === '10' || norm === 'U/A 7+') return 1
    if (stripped === '12' || norm === 'PG-13' || norm === 'U/A 13+') return 2
    if (stripped === '13' || stripped === '14' || stripped === 'M') return 3
    if (stripped === '15' || stripped === '16' || norm === 'MA 15+' || norm === 'U/A 16+') return 4
    if (stripped === '18' || stripped === '19' || stripped === 'MA' || stripped === 'R' || stripped === 'NC-17' || stripped === 'A' || norm === 'R 18+' || stripped === 'MATURE') return 5
  } else if (system === 'BR') {
    if (stripped === 'L' || stripped === 'ALL' || stripped === 'G' || stripped === 'Y' || stripped === '0') return 0
    if (stripped === '10' || stripped === 'PG' || stripped === 'Y7' || stripped === '7') return 1
    if (stripped === '12' || norm === 'PG-13') return 2
    if (stripped === '13' || stripped === '14') return 3
    if (stripped === '15' || stripped === '16') return 4
    if (stripped === '18' || stripped === '19' || stripped === 'MA' || stripped === 'R' || stripped === 'MATURE') return 5
  } else if (system === 'IN') {
    if (stripped === 'U' || stripped === 'ALL' || stripped === 'G' || stripped === 'Y' || stripped === '0') return 0
    if (norm === 'U/A 7+' || stripped === '7' || stripped === 'PG' || stripped === 'Y7' || stripped === '10') return 1
    if (norm === 'U/A 13+' || stripped === '12' || stripped === '13' || stripped === '14' || norm === 'PG-13') return 2
    if (norm === 'U/A 16+' || stripped === '15' || stripped === '16') return 3
    if (stripped === 'A' || stripped === '18' || stripped === '19' || stripped === 'MA' || stripped === 'R' || stripped === 'MATURE') return 4
  } else if (system === 'AU') {
    if (stripped === 'G' || stripped === 'ALL' || stripped === 'Y' || stripped === '0') return 0
    if (stripped === 'PG' || stripped === 'Y7' || stripped === '7' || stripped === '10' || stripped === '12') return 1
    if (stripped === 'M' || stripped === '13' || stripped === '14' || norm === 'PG-13') return 2
    if (norm === 'MA 15+' || stripped === '15' || stripped === '16') return 3
    if (norm === 'R 18+' || stripped === '18' || stripped === '19' || stripped === 'MA' || stripped === 'R' || stripped === 'MATURE') return 4
  }
  return null
}

export interface RestrictionCheckResult {
  restricted: boolean
  contentRating: string | null
  profileLimit: string
}

export function checkContentRestriction(opts: {
  contentRating?: string | null
  contentRatings?: string[] | null
  isMature?: boolean
  profileExtended?: ExtendedMaturityRating | null
  profileMature?: boolean
  country?: string | null
}): RestrictionCheckResult {
  const system = resolveRatingSystem(opts.country)
  const levels = SYSTEM_LEVELS[system]
  const limitCode = activeRatingCode(system, opts.profileExtended, opts.profileMature)
  const limitIdx = Math.max(0, levels.findIndex((l) => l.code === limitCode))
  const profileLimit = levels[limitIdx]?.badge ?? limitCode

  // Highest tier (18+ / A / R 18+) is unrestricted.
  if (limitIdx >= levels.length - 1) {
    return {
      restricted: false,
      contentRating: formatRatingBadge(opts.contentRating ?? opts.contentRatings?.[0]),
      profileLimit
    }
  }

  // Evaluate primary extended rating first, then fall back through legacy maturity_ratings[].
  const candidates = [opts.contentRating, ...(opts.contentRatings ?? [])].filter((v): v is string => !!v && !!v.trim())
  let contentRank: number | null = null
  let matchedRaw: string | null = candidates[0] ?? null
  for (const c of candidates) {
    const r = ratingRank(c, system)
    if (r !== null) {
      contentRank = r
      matchedRaw = c
      break
    }
  }
  if (contentRank === null && opts.isMature) {
    contentRank = levels.length - 1
    matchedRaw = levels[levels.length - 1].badge
  }

  return {
    restricted: contentRank !== null && contentRank > limitIdx,
    contentRating: formatRatingBadge(matchedRaw),
    profileLimit
  }
}

export const CONTENT_RESTRICTED_PREFIX = 'CONTENT_RESTRICTED:'

export function formatRestrictedError(contentRating: string | null, profileLimit: string): string {
  return `${CONTENT_RESTRICTED_PREFIX}${contentRating || 'Restricted'}:${profileLimit}`
}
