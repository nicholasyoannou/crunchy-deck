import { app } from 'electron'
import path from 'node:path'
import { readFileSync, writeFileSync } from 'node:fs'
import { cdnHeaders, crFetch, CR, normalizeLicenseUrl } from './client.js'
import { accessToken, accountId } from './auth.js'
import { getSyncQueue } from './syncQueue.js'
import { invalidateSeriesCaches } from './series.js'
import { getEffectiveProfilePrefs } from './account.js'
import {
  activeRatingCode,
  checkContentRestriction,
  formatRestrictedError,
  isUnrestrictedCode,
  resolveRatingSystem
} from './contentRestrictions.js'

// Push watch progress directly to Crunchyroll (seconds). Returns true if persisted upstream.
export async function pushPlayheadNow(contentId: string, playhead: number): Promise<boolean> {
  if (!contentId || !(playhead >= 0)) return true
  try {
    const token = await accessToken()
    await crFetch(`${CR.API}/content/v2/${accountId()}/playheads`, {
      bearer: token,
      json: { content_id: contentId, playhead: Math.floor(playhead) }
    })
    return true
  } catch {
    return false
  }
}

// Sync watch progress back to Crunchyroll (seconds), like the official apps — called periodically
// while watching and on exit, so Continue Watching / resume points stay in sync across devices.
// Queues locally if offline so progress flushes automatically on reconnect.
export async function setPlayhead(contentId: string, playhead: number) {
  if (!contentId || !(playhead >= 0)) return
  invalidateSeriesCaches()
  const ok = await pushPlayheadNow(contentId, playhead)
  const q = getSyncQueue()
  if (ok) q?.clearPlayhead(contentId)
  else q?.enqueuePlayhead(contentId, playhead)
}

// CR caps concurrent streams. A hard-killed player never runs its release (onDestroy), leaking the
// slot until it idle-expires (~minutes) and eventually 4035s the next license. We track our own play
// tokens on disk and release any leftovers before opening a new session, so leaks can't pile up.
// Tokens minted by this running process stay in `liveTokens` so concurrent playback + downloads
// never release each other's active slots.
const tokensFile = () => path.join(app.getPath('userData'), 'active-tokens.json')
const liveTokens = new Set<string>()

function readTokens(): { contentId: string; token: string }[] {
  try {
    const list = JSON.parse(readFileSync(tokensFile(), 'utf8'))
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}
function writeTokens(list: { contentId: string; token: string }[]) {
  try {
    writeFileSync(tokensFile(), JSON.stringify(list))
  } catch {
    /* ignore */
  }
}

async function deleteToken(contentId: string, token: string) {
  const at = await accessToken()
  try {
    await crFetch(`${CR.PLAY}/v1/token/${contentId}/${token}`, { method: 'DELETE', bearer: at })
    console.log('[play] DELETE ok', String(token).slice(0, 16))
  } catch (e: any) {
    console.log('[play] DELETE FAIL', String(token).slice(0, 16), 'status', e?.status, String(e?.message).slice(0, 80))
    throw e
  }
}

// Release any play tokens left over from a previous hard-kill, before opening a new session.
// Live tokens held by the current process (e.g. an active player or download) are left untouched.
export async function releaseLeakedStreams(): Promise<number> {
  const list = readTokens()
  const leaked = list.filter((entry) => !liveTokens.has(entry.token))
  if (!leaked.length) return 0
  let cleared = 0
  for (const { contentId, token } of leaked) {
    try {
      await deleteToken(contentId, token)
      cleared++
    } catch {
      /* token may already have expired */
    }
  }
  const leakedSet = new Set(leaked.map((entry) => entry.token))
  writeTokens(readTokens().filter((entry) => !leakedSet.has(entry.token)))
  console.log('[streams] released', cleared, 'leaked of', leaked.length)
  return cleared
}

// Resolve an episode's playable stream (DASH manifest + Widevine DRM token) from the TV play service.
// The renderer needs the access token too, for the Bearer on manifest/segments/license.
export interface AudioVersion {
  audio_locale: string
  guid: string
  original?: boolean
}
export interface StreamMeta {
  title: string
  seriesId: string | null
  seriesTitle: string
  seasonId?: string | null
  seasonTitle?: string | null
  seasonNumber: number | null
  seasonSequenceNumber?: number | null
  episodeNumber: number | null
  episodeRaw?: string | null
  sequenceNumber?: number | null
  isClip?: boolean
  isMovie?: boolean
  thumbnail: string | null
  durationMs: number | null
  maturityRating: string | null // e.g. "14"
  description?: string
  maturitySystem: string | null // e.g. "cr-tv"
  descriptors: string[]
}

function pickThumbnail(images: any): string | null {
  const list = images?.thumbnail?.[0]
  if (!Array.isArray(list) || !list.length) return null
  // Prefer a crisp 600-960px variant over the full 1920x1080 PNG (10x smaller for cards & offline cache).
  const sized = list.find((v: any) => typeof v?.width === 'number' && v.width >= 600 && v?.source)
  return sized?.source ?? list[list.length - 1]?.source ?? list[0]?.source ?? null
}

export async function resolveStream(episodeId: string, opts: { fetchSoftSubtitles?: boolean } = {}) {
  const token = await accessToken()
  const profilePrefs = await getEffectiveProfilePrefs()
  const system = resolveRatingSystem(profilePrefs?.country)
  const hasRestriction =
    !!profilePrefs &&
    !isUnrestrictedCode(system, activeRatingCode(system, profilePrefs.extendedMaturityRating, profilePrefs.matureContent))

  let play: any
  let obj: any

  if (hasRestriction && profilePrefs) {
    // Enforce profile Content Restrictions BEFORE opening a stream slot: Crunchyroll's play endpoint
    // does not block restricted episodes server-side, so check the episode/series rating first.
    obj = await crFetch<any>(`${CR.API}/content/v2/cms/objects/${episodeId}?locale=en-US`, { bearer: token }).catch(() => null)
    const o0 = obj?.data?.[0] ?? {}
    const em0 = o0.episode_metadata ?? o0.movie_metadata ?? {}
    let contentRating: string | null = em0.extended_maturity_rating?.rating ?? null
    let contentRatings: string[] = Array.isArray(em0.maturity_ratings) ? em0.maturity_ratings : []
    let isMature = !!em0.is_mature

    if (!contentRating && !contentRatings.length && !isMature && em0.series_id) {
      const serObj = await crFetch<any>(`${CR.API}/content/v2/cms/objects/${em0.series_id}?locale=en-US`, { bearer: token }).catch(
        () => null
      )
      const sm = serObj?.data?.[0]?.series_metadata ?? serObj?.data?.[0]?.movie_metadata ?? {}
      contentRating = sm.extended_maturity_rating?.rating ?? null
      contentRatings = Array.isArray(sm.maturity_ratings) ? sm.maturity_ratings : []
      isMature = !!sm.is_mature
    }

    const check = checkContentRestriction({
      contentRating,
      contentRatings,
      isMature,
      profileExtended: profilePrefs.extendedMaturityRating,
      profileMature: profilePrefs.matureContent,
      country: profilePrefs.country
    })
    if (check.restricted) {
      console.log('[play] blocked by content restriction:', episodeId, '| rated', check.contentRating, '| limit', check.profileLimit)
      throw new Error(formatRestrictedError(check.contentRating, check.profileLimit))
    }

    const released = await releaseLeakedStreams()
    play = await crFetch<any>(`${CR.PLAY}/v1/${episodeId}/tv/samsung/play`, { bearer: token, headers: { Accept: '*/*' } })
    console.log('[play] resolve', episodeId, '| token', String(play.token).slice(0, 16), '| leaksReleased', released)
  } else {
    const released = await releaseLeakedStreams() // free any slot a prior hard-kill leaked before we open a new one
    // Play (DRM token + manifest + audio versions + burned-in subtitle variants) and the content object
    // (title + age rating + episode numbering for the player chrome) in parallel.
    ;[play, obj] = await Promise.all([
      crFetch<any>(`${CR.PLAY}/v1/${episodeId}/tv/samsung/play`, { bearer: token, headers: { Accept: '*/*' } }),
      crFetch<any>(`${CR.API}/content/v2/cms/objects/${episodeId}?locale=en-US`, { bearer: token }).catch(() => null)
    ])
    console.log('[play] resolve', episodeId, '| token', String(play.token).slice(0, 16), '| leaksReleased', released)
  }
  liveTokens.add(play.token)
  writeTokens([...readTokens(), { contentId: episodeId, token: play.token }]) // persist for hard-kill cleanup

  const o = obj?.data?.[0] ?? {}
  const em = o.episode_metadata ?? o.movie_metadata ?? {}
  const isMovie = o.type === 'movie' || (!o.episode_metadata && !!o.movie_metadata)
  const meta: StreamMeta = {
    title: o.title ?? '',
    seriesId: em.series_id ?? em.movie_listing_id ?? null,
    seriesTitle: em.series_title ?? em.movie_listing_title ?? '',
    seasonId: em.season_id ?? null,
    seasonTitle: em.season_title ?? null,
    seasonNumber: em.season_number ?? null,
    seasonSequenceNumber: em.season_sequence_number ?? null,
    episodeNumber: em.episode_number ?? null,
    episodeRaw: typeof em.episode === 'string' && em.episode.trim() ? em.episode.trim() : null,
    sequenceNumber: typeof em.sequence_number === 'number' ? em.sequence_number : null,
    isClip: !!em.is_clip,
    isMovie,
    thumbnail: pickThumbnail(o.images),
    durationMs: em.duration_ms ?? null,
    maturityRating: em.extended_maturity_rating?.rating ?? (em.maturity_ratings ?? [])[0] ?? null,
    maturitySystem: em.extended_maturity_rating?.system ?? null,
    descriptors: em.content_descriptors ?? [],
    description: o.description ?? ''
  }

  const rawSubs: Record<string, { url: string; language?: string; format?: string }> = {}
  const collectSubs = (src: any) => {
    if (!src || typeof src !== 'object') return
    const items = Array.isArray(src) ? src.map((v) => [v?.language || v?.locale || v?.lang || '', v] as const) : Object.entries<any>(src)
    for (const [k, v] of items) {
      if (!v?.url || k === 'none') continue
      const locale = String(v.language || v.locale || v.lang || k)
      if (locale && !rawSubs[locale]) rawSubs[locale] = { url: String(v.url), language: locale, format: v.format ? String(v.format) : undefined }
    }
  }
  collectSubs(play.subtitles)
  collectSubs(play.captions)

  // TV Samsung play often omits soft subtitle maps (returning hardSubs only). For offline downloads,
  // try the zero-token CMS streams endpoint as a best-effort soft-sub fallback (web/android play
  // endpoints reject the TV client's OAuth token with 40016 Outdated Token).
  const streamsLink = typeof o.streams_link === 'string' ? o.streams_link : ''
  if (opts.fetchSoftSubtitles && Object.keys(rawSubs).length === 0) {
    try {
      await cmsStreamsRecord(token, streamsLink, episodeId, (rec) => {
        collectSubs(rec?.subtitles)
        collectSubs(rec?.captions)
        return Object.keys(rawSubs).length > 0
      })
    } catch {
      /* best effort; downloads fall back to hardSubs if soft subtitles are unavailable */
    }
  }
  rememberThumbnails(episodeId, pickBifUrl(play.bifs), streamsLink)
  console.log(
    '[play] tracks',
    episodeId,
    '| softSubs',
    Object.keys(rawSubs).length,
    '| hardSubs',
    Object.keys(play.hardSubs ?? {}).length,
    '| bif',
    pickBifUrl(play.bifs) ? 'yes' : 'no'
  )

  return {
    accessToken: token,
    contentId: episodeId,
    assetId: play.assetId,
    videoToken: play.token,
    licenseUrl: normalizeLicenseUrl(play.drm?.drmUrl),
    manifestUrl: play.url, // raw manifest (no burned-in subtitles)
    audioLocale: play.audioLocale,
    subtitles: rawSubs,
    hardSubs: (play.hardSubs ?? {}) as Record<string, { url: string }>, // { locale: { url(manifest with subs burned in) } }
    versions: (play.versions ?? []) as AudioVersion[], // alternate audio dubs (each a separate guid)
    meta
  }
}

// The signed CMS streams record for an episode. TV Samsung play leaves some fields out, and the web/android play
// endpoints reject the TV client's OAuth token (40016 Outdated Token); this zero-token endpoint fills the gaps.
// `found` is given each candidate record and says whether it has what the caller needs.
async function cmsStreamsRecord(token: string, streamsLink: string, episodeId: string, found: (rec: any) => boolean): Promise<any> {
  const index: any = await crFetch(`${CR.API}/index/v2`, { bearer: token })
  const cms = index?.cms ?? index?.cms_web
  if (!(cms?.bucket && cms?.policy && cms?.signature && cms?.key_pair_id)) return null
  const m = streamsLink.match(/\/videos\/([^/?]+)/)
  const ids = [...new Set([m?.[1], episodeId.slice(0, 9), episodeId].filter((x): x is string => !!x))]
  const query = `Signature=${encodeURIComponent(cms.signature)}&Policy=${encodeURIComponent(cms.policy)}&Key-Pair-Id=${encodeURIComponent(cms.key_pair_id)}`
  for (const sid of ids) {
    try {
      const cmsRes: any = await crFetch(`${CR.API}/cms/v2${cms.bucket}/videos/${sid}/streams?${query}`)
      const rec = cmsRes?.data?.[0] ?? cmsRes
      if (found(rec)) return rec
    } catch {
      /* try next candidate id */
    }
  }
  return null
}

// ---- Seek-preview thumbnails ----
// Crunchyroll renders each episode's frames into a BIF (Roku's trick-play file: an index plus one JPEG every few
// seconds), named by the play response's `bifs` (a URL or a list of them; the CR apps use the first). Remembered per
// episode at resolve so the renderer only ever hands back an episode id, never a URL to fetch.
const thumbSources = new Map<string, { bif: string | null; streamsLink: string }>()
const MAX_BIF_BYTES = 40 * 1024 * 1024

export function pickBifUrl(raw: unknown): string | null {
  const list: unknown[] = Array.isArray(raw) ? raw : [raw]
  return list.find((u): u is string => typeof u === 'string' && /^https:\/\/[^\s]+$/i.test(u)) ?? null
}

function rememberThumbnails(episodeId: string, bif: string | null, streamsLink: string) {
  thumbSources.delete(episodeId)
  thumbSources.set(episodeId, { bif, streamsLink })
  if (thumbSources.size > 40) thumbSources.delete(thumbSources.keys().next().value!)
}

/** The episode's BIF bytes (null when it has none or it's oversized/not a BIF). Only for episodes resolved here. */
export async function loadThumbnails(episodeId: string): Promise<Uint8Array | null> {
  const src = thumbSources.get(episodeId)
  if (!src) return null
  let url = src.bif
  if (!url) {
    const token = await accessToken()
    const rec = await cmsStreamsRecord(token, src.streamsLink, episodeId, (r) => !!pickBifUrl(r?.bifs)).catch(() => null)
    url = pickBifUrl(rec?.bifs)
  }
  console.log('[bif]', episodeId, url ? (src.bif ? 'from play' : 'from cms') : 'none')
  if (!url) return null
  // CDN file on a signed URL: no account bearer token goes with it.
  const res = await fetch(url, { headers: cdnHeaders(), signal: AbortSignal.timeout(20_000) })
  if (!res.ok) throw new Error(`Thumbnails unavailable (${res.status})`)
  if (Number(res.headers.get('content-length') || 0) > MAX_BIF_BYTES) return null
  const bytes = new Uint8Array(await res.arrayBuffer())
  const isBif = bytes[0] === 0x89 && bytes[1] === 0x42 && bytes[2] === 0x49 && bytes[3] === 0x46 // \x89BIF
  return bytes.byteLength <= MAX_BIF_BYTES && isBif ? bytes : null
}

// Free the stream slot when playback ends (CR caps concurrent streams).
// Deduplicated via `liveTokens` so repeated close/destroy calls never fire duplicate DELETE requests.
export async function releaseStream(contentId: string, videoToken: string) {
  if (!contentId || !videoToken) return
  if (!liveTokens.delete(videoToken)) return
  try {
    await deleteToken(contentId, videoToken)
  } catch {
    /* best effort */
  }
  writeTokens(readTokens().filter((t) => t.token !== videoToken)) // forget it (released)
}
