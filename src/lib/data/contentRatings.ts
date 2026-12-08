// Official Crunchyroll Content Restrictions rating systems (verified against
// RestrictionOption.kt and ProfileExtendedMaturityRatingApiModel in Crunchyroll's API).
// The profile payload carries `extended_maturity_rating` keyed by region code:
//   UN (Universal / default), BR (Brazil), IN (India), AU (Australia).

export type RatingSystemKey = 'UN' | 'BR' | 'IN' | 'AU'

export type ExtendedMaturityRating = Partial<Record<RatingSystemKey, string>>

export interface RatingOption {
  /** Exact API value sent in extended_maturity_rating[system]. */
  code: string
  /** Short badge label shown in UI (e.g. 'ALL', '14+', '18+'). */
  badge: string
  /** Human-readable title for the setting row. */
  label: string
  /** Plain-English summary of what this restriction allows. */
  description: string
}

export const RATING_SYSTEMS: Record<RatingSystemKey, { name: string; options: RatingOption[] }> = {
  UN: {
    name: 'Universal',
    options: [
      {
        code: 'ALL',
        badge: 'ALL',
        label: 'All Ages',
        description: 'Suitable for all audiences.'
      },
      {
        code: 'PG',
        badge: 'PG',
        label: 'Parental Guidance',
        description: 'Generally suitable for younger viewers; may contain mild humor or fantasy action.'
      },
      {
        code: '12',
        badge: '12+',
        label: '12+',
        description: 'Suitable for viewers aged 12 and older.'
      },
      {
        code: '14',
        badge: '14+',
        label: '14+ (Teen)',
        description: 'Suitable for teens aged 14 and older; may contain stronger action or mild language.'
      },
      {
        code: '16',
        badge: '16+',
        label: '16+',
        description: 'Suitable for older teens; may contain intense violence, suggestive themes, or strong language.'
      },
      {
        code: '18',
        badge: '18+',
        label: '18+ (Unrestricted)',
        description: 'All titles, including adult and graphic mature content.'
      }
    ]
  },
  BR: {
    name: 'Brazil',
    options: [
      { code: 'L', badge: 'L', label: 'Livre (All Ages)', description: 'Suitable for all audiences.' },
      { code: '10', badge: '10', label: '10+', description: 'Suitable for viewers aged 10 and older.' },
      { code: '12', badge: '12', label: '12+', description: 'Suitable for viewers aged 12 and older.' },
      { code: '14', badge: '14', label: '14+', description: 'Suitable for viewers aged 14 and older.' },
      { code: '16', badge: '16', label: '16+', description: 'Suitable for viewers aged 16 and older.' },
      { code: '18', badge: '18', label: '18+', description: 'All titles, including 18+ adult content.' }
    ]
  },
  IN: {
    name: 'India',
    options: [
      { code: 'U', badge: 'U', label: 'U (All Ages)', description: 'Unrestricted; suitable for all audiences.' },
      { code: 'U/A 7+', badge: 'U/A 7+', label: 'U/A 7+', description: 'Parental guidance for children under 7.' },
      { code: 'U/A 13+', badge: 'U/A 13+', label: 'U/A 13+', description: 'Parental guidance for children under 13.' },
      { code: 'U/A 16+', badge: 'U/A 16+', label: 'U/A 16+', description: 'Parental guidance for viewers under 16.' },
      { code: 'A', badge: 'A', label: 'A (Adults)', description: 'All titles, including adult-only content.' }
    ]
  },
  AU: {
    name: 'Australia',
    options: [
      { code: 'G', badge: 'G', label: 'G (General)', description: 'Suitable for all audiences.' },
      { code: 'PG', badge: 'PG', label: 'PG', description: 'Parental guidance recommended.' },
      { code: 'M', badge: 'M', label: 'M (Mature)', description: 'Recommended for mature audiences aged 15 and older.' },
      { code: 'MA 15+', badge: 'MA 15+', label: 'MA 15+', description: 'Restricted to viewers aged 15 and older.' },
      { code: 'R 18+', badge: 'R 18+', label: 'R 18+', description: 'All titles, including restricted 18+ adult content.' }
    ]
  }
}

/** Picks the Crunchyroll rating system for the user's country (defaults to Universal 'UN'). */
export function resolveRatingSystem(country?: string | null): RatingSystemKey {
  const cc = (country ?? '').trim().toUpperCase()
  if (cc === 'BR') return 'BR'
  if (cc === 'IN') return 'IN'
  if (cc === 'AU') return 'AU'
  return 'UN'
}

/** Extracts the active rating code for the resolved system, matching case-insensitively if needed. */
export function activeRatingCode(
  system: RatingSystemKey,
  extended?: ExtendedMaturityRating | null,
  fallbackMature?: boolean
): string {
  const raw = extended?.[system]?.trim()
  const opts = RATING_SYSTEMS[system].options
  if (raw) {
    const exact = opts.find((o) => o.code === raw || o.badge === raw)
    if (exact) return exact.code
    const ci = opts.find((o) => o.code.toUpperCase() === raw.toUpperCase() || o.badge.toUpperCase() === raw.toUpperCase())
    if (ci) return ci.code
  }
  // If CR omitted extended_maturity_rating for an older profile, reflect whether mature content is allowed.
  if (fallbackMature === true) return opts[opts.length - 1].code
  return opts[Math.max(0, opts.length - 2)].code
}

export function getRatingOption(system: RatingSystemKey, code: string): RatingOption {
  const opts = RATING_SYSTEMS[system].options
  return opts.find((o) => o.code === code) ?? opts[opts.length - 1]
}
