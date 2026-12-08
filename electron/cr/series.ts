import { crFetch, CR } from './client.js'
import { accessToken, accountId } from './auth.js'

// The cms/v2 seasons/episodes endpoints are authorized by signed query params (NOT Bearer),
// obtained from /index/v2 and valid for a while.
interface CmsCookie {
  bucket: string
  policy: string
  signature: string
  key_pair_id: string
  expires: number
}
let cms: CmsCookie | null = null

async function cmsCookie(): Promise<CmsCookie> {
  if (cms && Date.now() < cms.expires - 60_000) return cms
  const token = await accessToken()
  const res: any = await crFetch(`${CR.API}/index/v2`, { bearer: token })
  const c = res.cms
  cms = {
    bucket: c.bucket,
    policy: c.policy,
    signature: c.signature,
    key_pair_id: c.key_pair_id,
    expires: new Date(c.expires).getTime()
  }
  return cms
}

function sign(c: CmsCookie): string {
  return `Signature=${c.signature}&Policy=${c.policy}&Key-Pair-Id=${c.key_pair_id}`
}

const HERO_TTL_MS = 2 * 60_000
const EPISODES_TTL_MS = 60_000
const heroCache = new Map<string, { at: number; data: any }>()
const episodesCache = new Map<string, { at: number; data: any[] }>()

export function invalidateSeriesCaches() {
  heroCache.clear()
  episodesCache.clear()
}

function parseUpNext(un: any) {
  const item = un?.data?.[0]
  if (!item?.panel) return null
  const em = item.panel.episode_metadata ?? {}
  return {
    id: item.panel.id as string,
    seasonNumber: (em.season_number ?? 0) as number,
    episodeNumber: (em.episode_number ?? 0) as number,
    playhead: (item.playhead ?? 0) as number,
    fullyWatched: !!item.fully_watched
  }
}

export async function loadSeries(id: string, locale = 'en-US') {
  const token = await accessToken()
  // Fetch series metadata, seasons, and resume point concurrently (3 sequential RTTs -> 1 RTT).
  const [obj, seasons, upNext] = await Promise.all([
    crFetch<any>(`${CR.API}/content/v2/cms/objects/${id}?locale=${locale}`, { bearer: token }),
    cmsCookie()
      .then((c) => crFetch<any>(`${CR.API}/cms/v2${c.bucket}/seasons?series_id=${id}&locale=${locale}&${sign(c)}`))
      .then((s) => (s?.items ?? s?.data ?? []) as any[])
      .catch(() => [] as any[]),
    crFetch<any>(`${CR.API}/content/v2/discover/up_next/${id}?locale=${locale}`, { bearer: token })
      .then(parseUpNext)
      .catch(() => null)
  ])
  const series = obj?.data?.[0] ?? null
  return { series, seasons, upNext }
}

// Prefer the locale-correct extended rating ("16") over the legacy US code ("TV-14"); render as "16+".
function fmtRating(m: any): string | null {
  const r = m?.extended_maturity_rating?.rating ?? (m?.maturity_ratings ?? [])[0] ?? null
  if (!r) return null
  const s = String(r).replace(/^[A-Za-z]+-/, '') // "TV-14" -> "14"
  return /^\d+$/.test(s) ? `${s}+` : s // "16" -> "16+"; an already-suffixed "14+" passes through
}

// Lightweight detail for the home hero card: age rating, sub/dub, genres, and the resume episode
// (so the hero can show a Continue/Play button). Cheaper than loadSeries (no seasons/episodes).
export async function loadHeroDetail(id: string, locale = 'en-US') {
  const key = `${id}:${locale}`
  const hit = heroCache.get(key)
  if (hit && Date.now() - hit.at < HERO_TTL_MS) return hit.data

  const token = await accessToken()
  const [obj, upNext] = await Promise.all([
    crFetch<any>(`${CR.API}/content/v2/cms/objects/${id}?locale=${locale}`, { bearer: token }),
    crFetch<any>(`${CR.API}/content/v2/discover/up_next/${id}?locale=${locale}`, { bearer: token })
      .then(parseUpNext)
      .catch(() => null)
  ])
  const d = obj?.data?.[0] ?? {}
  const sm = d.series_metadata ?? d.movie_metadata ?? {}

  const data = {
    rating: fmtRating(sm),
    isDubbed: !!sm.is_dubbed,
    isSubbed: !!sm.is_subbed,
    genres: (sm.tenant_categories ?? []) as string[],
    upNext
  }
  if (heroCache.size > 40) heroCache.clear()
  heroCache.set(key, { at: Date.now(), data })
  return data
}

export async function loadEpisodes(seasonId: string, locale = 'en-US') {
  const key = `${seasonId}:${locale}`
  const hit = episodesCache.get(key)
  if (hit && Date.now() - hit.at < EPISODES_TTL_MS) return hit.data

  const c = await cmsCookie()
  const e: any = await crFetch(`${CR.API}/cms/v2${c.bucket}/episodes?season_id=${seasonId}&locale=${locale}&${sign(c)}`)
  const items: any[] = e?.items ?? e?.data ?? []

  // Merge watch progress (playheads) so the grid can show progress bars / watched state.
  try {
    const token = await accessToken()
    const id = accountId()
    const ids = items
      .map((x) => x.id)
      .filter(Boolean)
      .join(',')
    if (ids) {
      const ph: any = await crFetch(`${CR.API}/content/v2/${id}/playheads?content_ids=${ids}&locale=${locale}`, { bearer: token })
      const map = new Map<string, any>((ph?.data ?? []).map((p: any) => [p.content_id, p]))
      for (const it of items) {
        const p = map.get(it.id)
        if (p) {
          it.__playhead = p.playhead
          it.__fully_watched = p.fully_watched
        }
      }
    }
  } catch {
    /* progress optional */
  }

  if (episodesCache.size > 30) episodesCache.clear()
  episodesCache.set(key, { at: Date.now(), data: items })
  return items
}
