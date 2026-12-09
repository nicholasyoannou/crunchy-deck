import { createHash } from 'node:crypto'

export interface TrailerSegment {
  category: string
  label: string
  color: string
  start: number
  end: number
}

// Display-only segment styling (mirrors Crunchy Deck's main player amber Intro / sky Outro palette
// plus standard SponsorBlock colors for other YouTube categories). Never used to skip playback.
const CATEGORY_META: Record<string, { label: string; color: string }> = {
  sponsor: { label: 'Sponsor', color: '#22c55e' },
  selfpromo: { label: 'Self-promo', color: '#facc15' },
  intro: { label: 'Intro', color: '#fbbf24' },
  outro: { label: 'Outro', color: '#38bdf8' },
  interaction: { label: 'Reminder', color: '#e879f9' },
  preview: { label: 'Preview', color: '#60a5fa' },
  filler: { label: 'Filler', color: '#a78bfa' },
  music_offtopic: { label: 'Non-music', color: '#fb923c' }
}

const CATEGORIES = Object.keys(CATEGORY_META)
const CACHE = new Map<string, TrailerSegment[]>()

export function parseSponsorBlockResponse(videoId: string, raw: unknown): TrailerSegment[] {
  if (!Array.isArray(raw)) return []
  const match = raw.find((entry: any) => entry && entry.videoID === videoId)
  if (!match || !Array.isArray(match.segments)) return []
  const out: TrailerSegment[] = []
  for (const s of match.segments) {
    if (!s || typeof s !== 'object') continue
    if (s.actionType === 'full' || s.actionType === 'poi') continue
    const meta = CATEGORY_META[String(s.category ?? '')]
    if (!meta) continue
    const pair = Array.isArray(s.segment) ? s.segment : null
    if (!pair || pair.length < 2) continue
    const start = Number(pair[0])
    const end = Number(pair[1])
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue
    out.push({
      category: String(s.category),
      label: meta.label,
      color: meta.color,
      start,
      end
    })
  }
  return out.sort((a, b) => a.start - b.start)
}

/** Privacy-preserving SHA-256 4-char prefix lookup against SponsorBlock's public API.
 *  Best-effort and display-only: returns [] on offline/404/timeout. */
export async function fetchSponsorBlockSegments(videoId: string): Promise<TrailerSegment[]> {
  const id = videoId.trim()
  if (!/^[A-Za-z0-9_-]{6,20}$/.test(id)) return []
  const cached = CACHE.get(id)
  if (cached) return cached

  try {
    const prefix = createHash('sha256').update(id).digest('hex').slice(0, 4)
    const url = `https://sponsor.ajay.app/api/skipSegments/${prefix}?categories=${encodeURIComponent(JSON.stringify(CATEGORIES))}`
    const res = await fetch(url, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(3_500)
    })
    if (!res.ok) {
      if (res.status === 404) CACHE.set(id, [])
      return []
    }
    const parsed = parseSponsorBlockResponse(id, await res.json())
    CACHE.set(id, parsed)
    return parsed
  } catch {
    return []
  }
}
