import { crFetch, CR } from './client.js'
import { accessToken, accountId } from './auth.js'

// Fallback content rows when /f/v1/home is unavailable.
const ROW_TYPES = new Set([
  'recommendations',
  'history',
  'watchlist',
  'recent_episodes',
  'browse',
  'series',
  'music_video',
  'because_you_watched'
])

export interface RowDescriptor {
  title: string
  link?: string
  ids?: string[]
}

const WWW = 'https://www.crunchyroll.com'

// The live curated hero lives in the /f/v1/home server-driven UI tree as HeroMediaCard
// nodes (title/description/contentId/wideImage/logoImage). Walk the tree and collect them.
function extractHeroCards(tree: any): any[] {
  const cards: any[] = []
  const seen = new Set<string>()
  const walk = (n: any) => {
    if (Array.isArray(n)) {
      n.forEach(walk)
      return
    }
    if (n && typeof n === 'object') {
      if (n.type === 'HeroMediaCard' && n.props) {
        const key = String(n.props.contentId ?? n.props.title ?? '')
        if (!seen.has(key)) {
          seen.add(key)
          cards.push(n.props)
        }
      }
      for (const k in n) walk(n[k])
    }
  }
  walk(tree)
  return cards
}

/** Extracts all playable anime rows from the live /f/v1/home tree (Trending, Simulcasts, Top Picks,
 *  Continue Watching, Watchlist, New Episodes, editorial collections) in Crunchyroll's exact order. */
export function extractFragmentRows(
  tree: any,
  profileId: string,
  audio: string,
  locale: string
): (RowDescriptor & { kind: string })[] {
  const rows: (RowDescriptor & { kind: string })[] = []
  const seen = new Set<string>()
  const children = Array.isArray(tree?.children) ? tree.children : []

  for (const node of children) {
    if (!node || typeof node !== 'object') continue
    const type = String(node.type ?? '')
    const props = node.props ?? {}
    const title = String(props.title ?? '').trim()
    if (!title) continue

    if (type === 'PersonalizedCollection' && typeof props.link === 'string' && props.link) {
      // Tree links look like `/v1/personalization?vendor=thinkanalytics&collectionId=...` and map
      // to `/personalization/v2/personalization` on www.crunchyroll.com with profileId + locale.
      const qIdx = props.link.indexOf('?')
      const params = new URLSearchParams(qIdx >= 0 ? props.link.slice(qIdx + 1) : '')
      if (!params.get('collectionId')) continue
      params.set('profileId', profileId)
      params.set('ratings', 'true')
      params.set('preferred_audio_language', audio)
      params.set('locale', locale)
      const url = `${WWW}/personalization/v2/personalization?${params.toString()}`
      if (!seen.has(url)) {
        seen.add(url)
        rows.push({ title, link: url, kind: 'personalized' })
      }
    } else if (type === 'HistoryCollection') {
      const url = `${CR.API}/content/v2/discover/${profileId}/history?n=20&preferred_audio_language=${encodeURIComponent(audio)}&locale=${encodeURIComponent(locale)}`
      if (!seen.has('history')) {
        seen.add('history')
        rows.push({ title, link: url, kind: 'history' })
      }
    } else if (type === 'WatchlistCollection') {
      const url = `${CR.API}/content/v2/discover/${profileId}/watchlist?n=20&preferred_audio_language=${encodeURIComponent(audio)}&locale=${encodeURIComponent(locale)}`
      if (!seen.has('watchlist')) {
        seen.add('watchlist')
        rows.push({ title, link: url, kind: 'watchlist' })
      }
    } else if (type === 'RecentEpisodesCollection') {
      const rawLink = typeof props.link === 'string' && props.link
        ? props.link
        : `/content/v2/discover/browse?type=episode&sort_by=newly_added&n=40`
      const base = rawLink.startsWith('http') ? rawLink : `${CR.API}${rawLink}`
      const sep = base.includes('?') ? '&' : '?'
      const url = `${base}${sep}preferred_audio_language=${encodeURIComponent(audio)}&locale=${encodeURIComponent(locale)}`
      if (!seen.has('recent_episodes')) {
        seen.add('recent_episodes')
        rows.push({ title, link: url, kind: 'recent_episodes' })
      }
    }
  }
  return rows
}

/**
 * Loads only the home SHELL: hero data + row descriptors (titles + how to fetch).
 * Row items are NOT fetched here — each row loads lazily on scroll via loadRow().
 */
export async function loadHome(locale = 'en-US') {
  const token = await accessToken()
  const id = accountId()

  let audio = 'ja-JP'
  // Fetch profile audio preference and live /f/v1/home fragment tree in parallel (saves 1 full RTT).
  const [profileRes, treeRes] = await Promise.all([
    crFetch<any>(`${CR.API}/accounts/v1/me/profile`, { bearer: token }).catch(() => null),
    crFetch<any>(`${WWW}/f/v1/home?locale=${encodeURIComponent(locale)}`, { bearer: token }).catch(() => null)
  ])
  if (profileRes?.preferred_content_audio_language) {
    audio = profileRes.preferred_content_audio_language
  }

  // Prefer the live /f/v1/home fragment tree: it has both the curated hero carousel AND the full
  // region-aware Discover row set (Trending, Simulcasts, Top Picks For You, editorial collections).
  let heroCards: any[] = []
  let rows: RowDescriptor[] = []
  let feed: any = null

  if (treeRes) {
    heroCards = extractHeroCards(treeRes)
    const fragRows = extractFragmentRows(treeRes, id, audio, locale)
    if (fragRows.length > 0) {
      // Pin Continue Watching directly under the hero; keep everything else in Crunchyroll's exact order.
      const ordered = fragRows
        .map((r, order) => ({ ...r, order }))
        .sort((a, b) => (a.kind === 'history' ? 0 : 1) - (b.kind === 'history' ? 0 : 1) || a.order - b.order)
      rows = ordered.map(({ title, link, ids }) => ({ title, link, ids }))
    }
  }

  // Fallback to legacy home_feed if /f/v1/home returned no rows.
  if (rows.length === 0) {
    feed = await crFetch(
      `${CR.API}/content/v2/discover/${id}/home_feed?start=0&n=100&preferred_audio_language=${audio}&locale=${locale}`,
      { bearer: token }
    )
    const raw = (feed?.data ?? [])
      .filter((p: any) => ROW_TYPES.has(p?.response_type))
      .map((p: any, i: number) => ({
        title: p.title,
        link: p.resource_type === 'dynamic_collection' ? p.link : undefined,
        ids: p.resource_type !== 'dynamic_collection' ? (p.ids ?? undefined) : undefined,
        type: p.response_type as string,
        order: i
      }))
    raw.sort((a: any, b: any) => (a.type === 'history' ? 0 : 1) - (b.type === 'history' ? 0 : 1) || a.order - b.order)
    rows = raw.map((r: any) => ({ title: r.title, link: r.link, ids: r.ids }))
  }

  // Fallback (only if the fragment hero is unavailable): current-season popular simulcasts.
  let heroItems: any[] = []
  if (heroCards.length === 0) {
    try {
      const tags: any = await crFetch(`${CR.API}/content/v2/discover/seasonal_tags?locale=${locale}`, { bearer: token })
      const tag = tags?.data?.[0]?.id
      if (tag) {
        const browse: any = await crFetch(
          `${CR.API}/content/v1/browse?season_tag=${tag}&sort_by=popularity&n=12&locale=${locale}`,
          { bearer: token }
        )
        heroItems = browse?.items ?? browse?.data ?? []
      }
    } catch {
      /* keep the shell even if the hero fetch fails */
    }
  }

  return { feed, heroCards, heroItems, rows }
}

/** Fetches one row's items on demand (personalization/dynamic_collection -> link, else cms/objects by ids). */
export async function loadRow(desc: RowDescriptor, locale = 'en-US') {
  const token = await accessToken()
  let url: string
  if (desc.link) {
    url = desc.link.startsWith('http') ? desc.link : `${CR.API}${desc.link}`
  } else if (desc.ids?.length) {
    url = `${CR.API}/content/v2/cms/objects/${desc.ids.join(',')}?locale=${locale}`
  } else {
    return []
  }
  try {
    const res: any = await crFetch(url, { bearer: token })
    return res?.recommendations ?? res?.data ?? res?.items ?? []
  } catch {
    return []
  }
}
