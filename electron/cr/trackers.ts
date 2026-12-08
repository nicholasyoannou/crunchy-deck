import { app, BrowserWindow, safeStorage } from 'electron'
import { randomBytes } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { networkInterfaces } from 'node:os'
import path from 'node:path'
import { getSyncQueue } from './syncQueue.js'
import { sealSecretString, unsealSecretString } from './offlineVault.js'
import { getActiveProfileContext } from './auth.js'
import { fetchCrunchyrollYoutubeTrailer, fetchSeasonTrailer } from './crunchyrollTrailer.js'
import {
  emptyTrackerStore,
  parseTrackerStore,
  resolveBucket,
  switchTrackerScope,
  type TrackerBucket,
  type TrackerScope,
  type TrackerStoreData
} from './trackerStore.js'
import {
  fetchFranchiseGraph,
  formatAniListDate,
  formatMalDate,
  normalizeTitle,
  resolveEpisodeInFranchise,
  type EpisodeSyncContext,
  type FranchiseEntry,
  type FranchiseGraph,
  type ResolvedEpisodeTarget
} from './trackerMapper.js'

export { normalizeTitle, type EpisodeSyncContext, type TrackerScope }

// Resolves Crunchyroll series to AniList and MyAnimeList entries via AniList's public GraphQL API,
// caches full franchise relation graphs locally (seasons, split cours, movies, specials, Ep 0s),
// handles OAuth pairing + MAL refresh token rotation, and syncs watched episodes with watch dates.

const ANILIST_API = 'https://graphql.anilist.co'
const MAL_API = 'https://api.myanimelist.net/v2'
const CACHE_TTL_MS = 7 * 86_400_000

// Both providers redirect to this static page (docs/oauth.html on GitHub Pages; register this exact URL in the
// AniList and MyAnimeList developer settings). On a phone it forwards the login result to the Deck's pairing
// listener; the in-app login window intercepts the redirect before the page loads.
export const OAUTH_CALLBACK = 'https://nicholasyoannou.github.io/crunchy-deck/oauth.html'
export const ANILIST_REDIRECT_URI = OAUTH_CALLBACK
export const MAL_REDIRECT_URI = OAUTH_CALLBACK

// Build-time OAuth Client IDs (injected by CI / .env.local into dist-electron/tracker-keys.json).
function readBuiltClientIds(): { anilistClientId: string; malClientId: string } {
  try {
    const file = path.join(__dirname, '..', 'tracker-keys.json')
    if (existsSync(file)) {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      return {
        anilistClientId: String(parsed?.anilistClientId ?? '').trim(),
        malClientId: String(parsed?.malClientId ?? '').trim()
      }
    }
  } catch {
    /* ignore */
  }
  return { anilistClientId: '', malClientId: '' }
}

const BUILT_KEYS = readBuiltClientIds()
const DEFAULT_ANILIST_CLIENT_ID = (process.env.CR_ANILIST_CLIENT_ID || BUILT_KEYS.anilistClientId || '').trim()
const DEFAULT_MAL_CLIENT_ID = (process.env.CR_MAL_CLIENT_ID || BUILT_KEYS.malClientId || '').trim()

export interface SeriesTrailer {
  id: string
  site: 'youtube'
  url: string
  thumbnail: string | null
  title?: string | null
  channel?: string | null
}

export interface TrackerSeriesInfo {
  seriesId: string
  anilistId: number | null
  malId: number | null
  anilistUrl: string | null
  malUrl: string | null
  trackedAniList: boolean
  trackedMal: boolean
  anilistConnected: boolean
  malConnected: boolean
  episodes: number | null
  trailer: SeriesTrailer | null
}

const TRAILER_CACHE_VERSION = 5

interface CachedMatch {
  anilistId: number | null
  malId: number | null
  episodes: number | null
  trailer?: SeriesTrailer | null
  trailerVersion?: number
  graph?: FranchiseGraph | null
  at: number
  offlineError?: boolean
}

const cacheFile = () => path.join(app.getPath('userData'), 'tracker-ids.json')
const configFile = () => path.join(app.getPath('userData'), 'trackers.bin')

function readCache(): Record<string, CachedMatch> {
  try {
    return JSON.parse(readFileSync(cacheFile(), 'utf8'))
  } catch {
    return {}
  }
}

function writeCache(cache: Record<string, CachedMatch>) {
  try {
    writeFileSync(cacheFile(), JSON.stringify(cache))
  } catch {
    /* ignore */
  }
}

function readStore(): TrackerStoreData {
  try {
    if (!existsSync(configFile())) return emptyTrackerStore()
    const buf = readFileSync(configFile())
    const unsealed = unsealSecretString(buf, safeStorage)
    if (!unsealed) return emptyTrackerStore()
    const parsed = JSON.parse(unsealed.text)
    const { store, migrated } = parseTrackerStore(parsed)
    if (unsealed.needsReseal || migrated) writeStore(store)
    return store
  } catch {
    return emptyTrackerStore()
  }
}

function writeStore(store: TrackerStoreData) {
  try {
    const json = JSON.stringify(store)
    writeFileSync(configFile(), sealSecretString(json, safeStorage), { mode: 0o600 })
  } catch {
    /* ignore */
  }
}

async function loadActive(overrideProfileId?: string) {
  const ctx = await getActiveProfileContext()
  const store = readStore()
  const { bucket, mutated } = resolveBucket(store, {
    profileId: ctx?.profileId,
    primaryProfileId: ctx?.primaryProfileId,
    overrideProfileId
  })
  if (mutated) writeStore(store)
  const canManageAccounts = store.scope === 'profile' || !!ctx?.isPrimary
  return { store, bucket, ctx, canManageAccounts }
}

function assertCanManageAccounts(canManageAccounts: boolean) {
  if (!canManageAccounts) {
    throw new Error('Tracking accounts are shared across the account and managed from the main profile.')
  }
}

function effectiveAniListClientId(cfg: TrackerBucket, override?: string): string {
  return (override?.trim() || cfg.anilistClientId || DEFAULT_ANILIST_CLIENT_ID).trim()
}

function effectiveMalClientId(cfg: TrackerBucket, override?: string): string {
  return (override?.trim() || cfg.malClientId || DEFAULT_MAL_CLIENT_ID).trim()
}

function createPkceVerifier(): string {
  return randomBytes(64).toString('base64url').slice(0, 100)
}

/** Opens an in-app OAuth login window and intercepts the redirect back to `redirectPrefix`. */
function captureOAuthRedirect(authUrl: string, redirectPrefix: string, title: string): Promise<URL> {
  return new Promise((resolve, reject) => {
    const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0]
    const win = new BrowserWindow({
      width: 520,
      height: 680,
      parent,
      modal: false,
      title,
      backgroundColor: '#141519',
      autoHideMenuBar: true,
      webPreferences: {
        partition: 'persist:tracker-oauth',
        contextIsolation: true,
        nodeIntegration: false
      }
    })

    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      fn()
      if (!win.isDestroyed()) win.destroy()
    }

    const inspectUrl = (url: string, prevent?: () => void): boolean => {
      if (!url.startsWith(redirectPrefix)) return false
      prevent?.()
      finish(() => {
        try {
          resolve(new URL(url))
        } catch (err) {
          reject(err)
        }
      })
      return true
    }

    win.webContents.on('will-redirect', (e, url) => {
      inspectUrl(url, () => e.preventDefault())
    })
    win.webContents.on('will-navigate', (e, url) => {
      inspectUrl(url, () => e.preventDefault())
    })
    win.webContents.on('did-navigate', (_e, url) => {
      inspectUrl(url)
    })
    win.webContents.on('did-fail-load', (_e, _code, _desc, validatedURL) => {
      if (validatedURL) inspectUrl(validatedURL)
    })
    win.on('closed', () => {
      if (!settled) {
        settled = true
        reject(new Error('Pairing cancelled.'))
      }
    })

    win.loadURL(authUrl).catch((err) => {
      finish(() => reject(err))
    })
  })
}

/** How a pairing gets the provider's redirect: the in-app login window by default, or a phone (below). */
type CaptureRedirect = (authUrl: string, title: string) => Promise<URL>
const windowCapture: CaptureRedirect = (authUrl, title) => captureOAuthRedirect(authUrl, OAUTH_CALLBACK, title)

// --- pairing from a phone: QR → phone logs in → docs/oauth.html → this short-lived LAN listener ---
const PRIVATE_IPV4 = /^(10|192\.168|172\.(1[6-9]|2\d|3[01]))\./
let phonePairing: { url: string; fail: (err: Error) => void } | null = null
let phoneUrlWaiters: Array<(url: string) => void> = []

function lanAddress(): string | null {
  for (const list of Object.values(networkInterfaces())) {
    for (const n of list ?? []) if (n.family === 'IPv4' && !n.internal && PRIVATE_IPV4.test(n.address)) return n.address
  }
  return null
}

/**
 * Serves `http://<lan-ip>:<port>/` (the QR target), which forwards to the provider's login with
 * state "<lan-ip>:<port>~<nonce>". The callback page sends the result back to /oauth here; only the
 * matching nonce is accepted. Gives up after 5 minutes. With no private LAN address (offline, or a
 * network that hands out public IPs) a phone could never reach the Deck, so it opens the login window.
 */
const phoneCapture: CaptureRedirect = (authUrl, title) =>
  new Promise<URL>((resolve, reject) => {
    cancelPhonePairing()
    const ip = lanAddress()
    if (!ip) return resolve(windowCapture(authUrl, title))
    const nonce = randomBytes(16).toString('base64url')
    let state = ''
    const server = http.createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://deck')
      if (u.pathname === '/') {
        res.writeHead(302, { Location: `${authUrl}&state=${encodeURIComponent(state)}` }).end()
      } else if (u.pathname === '/oauth' && u.searchParams.get('state') === state) {
        res
          .writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
          .end('<meta name="viewport" content="width=device-width"><p style="font:18px system-ui">Linked. You can close this page and go back to your Deck.</p>')
        done()
        resolve(u)
      } else {
        res.writeHead(404).end()
      }
    })
    const timer = setTimeout(() => fail(new Error('Linking timed out. Try again.')), 5 * 60_000)
    const done = () => {
      clearTimeout(timer)
      server.close()
      phonePairing = null
    }
    const fail = (err: Error) => {
      done()
      reject(err)
    }
    server.on('error', fail)
    server.listen(0, '0.0.0.0', () => {
      const { port } = server.address() as AddressInfo
      state = `${ip}:${port}~${nonce}`
      phonePairing = { url: `http://${ip}:${port}/`, fail }
      for (const w of phoneUrlWaiters.splice(0)) w(phonePairing.url)
    })
  })

/** The QR target of the phone pairing in progress (waits until its listener is up). */
export function phoneLinkUrl(): Promise<string> {
  return phonePairing ? Promise.resolve(phonePairing.url) : new Promise((r) => phoneUrlWaiters.push(r))
}

export function cancelPhonePairing() {
  phonePairing?.fail(new Error('Pairing cancelled.'))
}

async function anilistQuery<T = any>(query: string, variables: Record<string, unknown>, token?: string): Promise<T> {
  const res = await fetch(ANILIST_API, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {})
    },
    body: JSON.stringify({ query, variables }),
    signal: AbortSignal.timeout(12_000)
  })
  if (!res.ok) throw new Error(`AniList HTTP ${res.status}`)
  const body = (await res.json()) as { data?: T }
  return body.data as T
}

async function refreshMalToken(store: TrackerStoreData, cfg: TrackerBucket): Promise<string | null> {
  const cid = effectiveMalClientId(cfg)
  if (!cfg.malRefreshToken || !cid) return null
  try {
    const res = await fetch('https://myanimelist.net/v1/oauth2/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: cid,
        grant_type: 'refresh_token',
        refresh_token: cfg.malRefreshToken
      }).toString(),
      signal: AbortSignal.timeout(12_000)
    })
    const body = (await res.json().catch(() => ({}))) as {
      access_token?: string
      refresh_token?: string
      expires_in?: number
      error?: string
    }
    if (!res.ok) {
      if (body.error === 'invalid_grant') {
        delete cfg.malToken
        delete cfg.malRefreshToken
        delete cfg.malExpiresAt
        delete cfg.malUser
        writeStore(store)
      }
      return null
    }
    if (!body.access_token) return null
    cfg.malToken = body.access_token
    if (body.refresh_token) cfg.malRefreshToken = body.refresh_token
    if (body.expires_in) cfg.malExpiresAt = Date.now() + body.expires_in * 1000
    writeStore(store)
    return body.access_token
  } catch {
    return null
  }
}

async function malAuthedFetch(store: TrackerStoreData, cfg: TrackerBucket, url: string, init: RequestInit): Promise<Response | null> {
  let token = cfg.malToken
  if (!token) return null
  if (cfg.malExpiresAt && Date.now() >= cfg.malExpiresAt - 300_000) {
    const refreshed = await refreshMalToken(store, cfg)
    if (refreshed) token = refreshed
    else if (!cfg.malToken) return null
  }
  const send = (t: string) =>
    fetch(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string>), Authorization: `Bearer ${t}` },
      signal: AbortSignal.timeout(12_000)
    })
  let res = await send(token)
  if (res.status === 401) {
    const refreshed = await refreshMalToken(store, cfg)
    if (refreshed) res = await send(refreshed)
  }
  return res
}

function trailerFromEntry(entry: FranchiseEntry | null | undefined): SeriesTrailer | null {
  const t = entry?.trailer
  const id = t?.id?.trim() ?? ''
  if (t?.site?.toLowerCase() === 'youtube' && /^[A-Za-z0-9_-]{6,20}$/.test(id)) {
    return {
      id,
      site: 'youtube',
      url: `https://www.youtube-nocookie.com/embed/${id}`,
      thumbnail: t.thumbnail ?? `https://i.ytimg.com/vi/${id}/hqdefault.jpg`
    }
  }
  return null
}

function pickYoutubeTrailer(graph: FranchiseGraph | null | undefined): SeriesTrailer | null {
  if (!graph) return null
  // Only check the root Season 1 entry (or standalone movie if there is no TV chain) so a Season 1
  // page never falls back to a movie or later-season trailer.
  const root = graph.chain[0] ?? graph.extras[0] ?? null
  return trailerFromEntry(root)
}

/** Resolves a specific season's trailer: tries official international YouTube channels first,
 *  then falls back to that exact season's AniList entry in the cached franchise graph (never Season 1). */
export async function resolveSeasonTrailer(
  seriesTitle: string,
  seasonTitle: string,
  seasonNumber: number,
  seriesId?: string
): Promise<SeriesTrailer | null> {
  const yt = await fetchSeasonTrailer(seriesTitle, seasonTitle, seasonNumber)
  if (yt) return yt
  if (!seriesId) return null
  try {
    const match = await lookupIds(seriesId, seriesTitle)
    if (!match.graph) return null
    const target = resolveEpisodeInFranchise(match.graph, {
      seriesId,
      seriesTitle,
      seasonTitle,
      seasonNumber,
      episodeNumber: 1
    })
    if (!target) return null
    const rootId = match.graph.chain[0]?.anilistId ?? null
    if (seasonNumber > 1 && target.anilistId === rootId) return null
    const allEntries = [...match.graph.chain, ...match.graph.extras]
    const entry = allEntries.find((e) => e.anilistId === target.anilistId)
    return trailerFromEntry(entry) ?? (await fetchTrailerByAniListId(target.anilistId))
  } catch {
    return null
  }
}

async function fetchTrailerByAniListId(anilistId: number): Promise<SeriesTrailer | null> {
  try {
    const data = await anilistQuery<{ Media?: { trailer?: { id?: string | null; site?: string | null; thumbnail?: string | null } | null } }>(
      `query ($id: Int) { Media(id: $id, type: ANIME) { trailer { id site thumbnail } } }`,
      { id: anilistId }
    )
    const t = data?.Media?.trailer
    if (t?.site?.toLowerCase() === 'youtube' && t.id && /^[A-Za-z0-9_-]{6,20}$/.test(t.id.trim())) {
      const id = t.id.trim()
      return {
        id,
        site: 'youtube',
        url: `https://www.youtube-nocookie.com/embed/${id}`,
        thumbnail: typeof t.thumbnail === 'string' ? t.thumbnail : `https://i.ytimg.com/vi/${id}/hqdefault.jpg`
      }
    }
  } catch {
    /* best effort */
  }
  return null
}

async function lookupIds(seriesId: string, title: string): Promise<CachedMatch> {
  const cache = readCache()
  const hit = cache[seriesId]
  if (hit && Date.now() - hit.at < CACHE_TTL_MS && hit.graph !== undefined) {
    // Upgrade cached entries to v2 so international Crunchyroll subbed trailers replace Japanese AniList PVs.
    if (hit.trailer === undefined || (hit.trailerVersion ?? 0) < TRAILER_CACHE_VERSION) {
      let trailer: SeriesTrailer | null = title.trim() ? await fetchCrunchyrollYoutubeTrailer(title) : null
      if (!trailer) trailer = pickYoutubeTrailer(hit.graph)
      if (!trailer && hit.anilistId) {
        trailer = await fetchTrailerByAniListId(hit.anilistId)
      }
      hit.trailer = trailer
      hit.trailerVersion = TRAILER_CACHE_VERSION
      cache[seriesId] = hit
      writeCache(cache)
    }
    return hit
  }
  if (!title.trim()) {
    return hit ?? { anilistId: null, malId: null, episodes: null, trailer: null, trailerVersion: TRAILER_CACHE_VERSION, graph: null, at: 0 }
  }

  try {
    const [graph, crTrailer] = await Promise.all([
      fetchFranchiseGraph((q, v) => anilistQuery(q, v), title),
      fetchCrunchyrollYoutubeTrailer(title)
    ])
    const root = graph?.chain[0] ?? graph?.extras[0] ?? null
    const result: CachedMatch = {
      anilistId: root?.anilistId ?? null,
      malId: root?.malId ?? null,
      episodes: root?.episodes ?? null,
      trailer: crTrailer ?? pickYoutubeTrailer(graph),
      trailerVersion: TRAILER_CACHE_VERSION,
      graph,
      at: Date.now()
    }
    cache[seriesId] = result
    writeCache(cache)
    return result
  } catch {
    if (hit?.graph) return hit
    return {
      anilistId: hit?.anilistId ?? null,
      malId: hit?.malId ?? null,
      episodes: hit?.episodes ?? null,
      trailer: hit?.trailer ?? null,
      trailerVersion: hit?.trailerVersion,
      graph: null,
      at: 0,
      offlineError: true
    }
  }
}

export async function getTrackerStatus() {
  const { store, bucket: cfg, ctx, canManageAccounts } = await loadActive()
  return {
    scope: store.scope,
    isPrimary: !!ctx?.isPrimary,
    canManageAccounts,
    anilist: {
      connected: !!cfg.anilistToken,
      user: cfg.anilistUser ?? null,
      clientId: effectiveAniListClientId(cfg),
      redirectUri: ANILIST_REDIRECT_URI
    },
    mal: {
      connected: !!cfg.malToken,
      user: cfg.malUser ?? null,
      clientId: effectiveMalClientId(cfg),
      redirectUri: MAL_REDIRECT_URI
    }
  }
}

export async function setTrackerScope(scope: TrackerScope) {
  const ctx = await getActiveProfileContext(true)
  if (!ctx?.isPrimary) {
    throw new Error('Only the main profile can change tracking scope.')
  }
  const store = readStore()
  if (switchTrackerScope(store, scope === 'account' ? 'account' : 'profile', ctx.primaryProfileId || ctx.profileId)) {
    writeStore(store)
  }
  return getTrackerStatus()
}

export async function pairAniList(clientId?: string, viaPhone = false) {
  const { store, bucket: cfg, canManageAccounts } = await loadActive()
  assertCanManageAccounts(canManageAccounts)
  const cid = effectiveAniListClientId(cfg, clientId)
  if (!cid) throw new Error('Enter your AniList Client ID first.')
  cfg.anilistClientId = cid
  writeStore(store)

  const authUrl = `https://anilist.co/api/v2/oauth/authorize?client_id=${encodeURIComponent(cid)}&response_type=token`
  const redirected = await (viaPhone ? phoneCapture : windowCapture)(authUrl, 'Pair AniList')
  const frag = new URLSearchParams(redirected.hash.replace(/^#/, ''))
  const token = frag.get('access_token') ?? redirected.searchParams.get('access_token')
  if (!token) throw new Error('AniList did not return an access token.')
  return connectAniListToken(token)
}

export async function connectAniListToken(token: string) {
  const trimmed = token.trim()
  if (!trimmed) throw new Error('Token is required')
  const { canManageAccounts } = await loadActive()
  assertCanManageAccounts(canManageAccounts)
  const data = await anilistQuery<{ Viewer?: { name?: string } }>('query { Viewer { name } }', {}, trimmed)
  const user = data?.Viewer?.name
  if (!user) throw new Error('Could not verify AniList token')
  const latest = await loadActive()
  assertCanManageAccounts(latest.canManageAccounts)
  latest.bucket.anilistToken = trimmed
  latest.bucket.anilistUser = user
  writeStore(latest.store)
  return {
    connected: true,
    user,
    clientId: effectiveAniListClientId(latest.bucket),
    redirectUri: ANILIST_REDIRECT_URI
  }
}

export async function disconnectAniList() {
  const { store, bucket: cfg, canManageAccounts } = await loadActive()
  assertCanManageAccounts(canManageAccounts)
  delete cfg.anilistToken
  delete cfg.anilistUser
  writeStore(store)
  return {
    connected: false,
    user: null,
    clientId: effectiveAniListClientId(cfg),
    redirectUri: ANILIST_REDIRECT_URI
  }
}

export async function pairMal(clientId?: string, viaPhone = false) {
  const { store, bucket: cfg, canManageAccounts } = await loadActive()
  assertCanManageAccounts(canManageAccounts)
  const cid = effectiveMalClientId(cfg, clientId)
  if (!cid) throw new Error('Enter your MyAnimeList Client ID first.')
  cfg.malClientId = cid
  writeStore(store)

  const codeVerifier = createPkceVerifier()
  const authUrl =
    `https://myanimelist.net/v1/oauth2/authorize?response_type=code` +
    `&client_id=${encodeURIComponent(cid)}` +
    `&code_challenge=${encodeURIComponent(codeVerifier)}` +
    `&code_challenge_method=plain` +
    `&redirect_uri=${encodeURIComponent(MAL_REDIRECT_URI)}`

  const redirected = await (viaPhone ? phoneCapture : windowCapture)(authUrl, 'Pair MyAnimeList')
  const code = redirected.searchParams.get('code')
  if (!code) throw new Error('MyAnimeList did not return an authorization code.')

  const res = await fetch('https://myanimelist.net/v1/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: cid,
      grant_type: 'authorization_code',
      code,
      code_verifier: codeVerifier,
      redirect_uri: MAL_REDIRECT_URI
    }).toString(),
    signal: AbortSignal.timeout(12_000)
  })
  if (!res.ok) throw new Error(`MyAnimeList token exchange failed (HTTP ${res.status})`)
  const body = (await res.json()) as { access_token?: string; refresh_token?: string; expires_in?: number }
  if (!body.access_token) throw new Error('MyAnimeList token exchange did not return an access token.')

  const verified = await connectMalToken(body.access_token)
  const latest = await loadActive()
  if (body.refresh_token) latest.bucket.malRefreshToken = body.refresh_token
  if (body.expires_in) latest.bucket.malExpiresAt = Date.now() + body.expires_in * 1000
  writeStore(latest.store)
  return verified
}

export async function connectMalToken(token: string) {
  const trimmed = token.trim()
  if (!trimmed) throw new Error('Token is required')
  const { canManageAccounts } = await loadActive()
  assertCanManageAccounts(canManageAccounts)
  const res = await fetch(`${MAL_API}/users/@me`, {
    headers: { Authorization: `Bearer ${trimmed}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(12_000)
  })
  if (!res.ok) throw new Error(`MyAnimeList HTTP ${res.status}`)
  const body = (await res.json()) as { name?: string }
  const user = body?.name
  if (!user) throw new Error('Could not verify MyAnimeList token')
  const latest = await loadActive()
  assertCanManageAccounts(latest.canManageAccounts)
  latest.bucket.malToken = trimmed
  latest.bucket.malUser = user
  writeStore(latest.store)
  return {
    connected: true,
    user,
    clientId: effectiveMalClientId(latest.bucket),
    redirectUri: MAL_REDIRECT_URI
  }
}

export async function disconnectMal() {
  const { store, bucket: cfg, canManageAccounts } = await loadActive()
  assertCanManageAccounts(canManageAccounts)
  delete cfg.malToken
  delete cfg.malRefreshToken
  delete cfg.malExpiresAt
  delete cfg.malUser
  writeStore(store)
  return {
    connected: false,
    user: null,
    clientId: effectiveMalClientId(cfg),
    redirectUri: MAL_REDIRECT_URI
  }
}

export async function resolveSeriesTracker(seriesId: string, title: string): Promise<TrackerSeriesInfo> {
  const { bucket: cfg } = await loadActive()
  const match = await lookupIds(seriesId, title)
  return {
    seriesId,
    anilistId: match.anilistId,
    malId: match.malId,
    anilistUrl: match.anilistId ? `https://anilist.co/anime/${match.anilistId}` : null,
    malUrl: match.malId ? `https://myanimelist.net/anime/${match.malId}` : null,
    trackedAniList: !!cfg.trackedAniList[seriesId],
    trackedMal: !!cfg.trackedMal[seriesId],
    anilistConnected: !!cfg.anilistToken,
    malConnected: !!cfg.malToken,
    episodes: match.episodes,
    trailer: match.trailer ?? null
  }
}

export async function toggleTrackSeries(
  provider: 'anilist' | 'mal',
  seriesId: string,
  title: string
): Promise<TrackerSeriesInfo> {
  const { store, bucket: cfg } = await loadActive()
  const match = await lookupIds(seriesId, title)
  if (provider === 'anilist') {
    if (cfg.trackedAniList[seriesId]) {
      delete cfg.trackedAniList[seriesId]
    } else if (match.anilistId) {
      cfg.trackedAniList[seriesId] = { anilistId: match.anilistId, seriesTitle: title }
      if (cfg.anilistToken) {
        await anilistQuery(
          `mutation ($mediaId: Int, $status: MediaListStatus) {
            SaveMediaListEntry(mediaId: $mediaId, status: $status) { id status }
          }`,
          { mediaId: match.anilistId, status: 'CURRENT' },
          cfg.anilistToken
        ).catch(() => {})
      }
    }
  } else {
    if (cfg.trackedMal[seriesId]) {
      delete cfg.trackedMal[seriesId]
    } else if (match.malId) {
      cfg.trackedMal[seriesId] = { malId: match.malId, seriesTitle: title }
      if (cfg.malToken) {
        await malAuthedFetch(store, cfg, `${MAL_API}/anime/${match.malId}/my_list_status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ status: 'watching' }).toString()
        }).catch(() => {})
      }
    }
  }
  writeStore(store)
  return resolveSeriesTracker(seriesId, title)
}

function getLastEp(entry: { lastEp?: number; lastEpByMedia?: Record<string, number> }, rootId: number, mediaId: number): number {
  const byMedia = entry.lastEpByMedia?.[String(mediaId)]
  if (typeof byMedia === 'number') return byMedia
  return mediaId === rootId ? (entry.lastEp ?? 0) : 0
}

function recordLastEp(entry: { lastEp?: number; lastEpByMedia?: Record<string, number> }, rootId: number, mediaId: number, ep: number) {
  entry.lastEpByMedia = { ...(entry.lastEpByMedia ?? {}), [String(mediaId)]: ep }
  if (mediaId === rootId) entry.lastEp = ep
}

function toSyncContext(ctxOrSeriesId: EpisodeSyncContext | string, episodeNumber?: number): EpisodeSyncContext {
  if (typeof ctxOrSeriesId === 'string') {
    return { seriesId: ctxOrSeriesId, episodeNumber }
  }
  return { ...ctxOrSeriesId }
}

export async function pushTrackerEpisodeNow(
  ctxOrSeriesId: EpisodeSyncContext | string,
  episodeNumber?: number
): Promise<boolean> {
  const ctx = toSyncContext(ctxOrSeriesId, episodeNumber)
  if (!ctx.seriesId) return true
  const { store, bucket: cfg } = await loadActive(ctx.profileId)
  const al = cfg.trackedAniList[ctx.seriesId]
  const mal = cfg.trackedMal[ctx.seriesId]
  if (!al && !mal) return true

  const watchedAt = typeof ctx.watchedAt === 'number' && ctx.watchedAt > 0 ? ctx.watchedAt : Date.now()
  const seriesTitle = (ctx.seriesTitle || al?.seriesTitle || mal?.seriesTitle || '').trim()

  // Resolve exact season / split cour / movie / Episode 0 via the cached franchise relation graph.
  let target: ResolvedEpisodeTarget | null = null
  const match = await lookupIds(ctx.seriesId, seriesTitle)
  if (match.offlineError && !match.graph) {
    // Offline and we haven't cached this franchise graph yet — keep queued with original watchedAt.
    return false
  }
  if (match.graph) {
    target = resolveEpisodeInFranchise(match.graph, { ...ctx, seriesTitle })
    if (!target) {
      // Cleanly skip clips, .5 recaps, or unmatched Episode 0 specials instead of retrying forever.
      return true
    }
  } else {
    const fallbackEp = Math.floor(ctx.episodeNumber ?? 0)
    if (fallbackEp <= 0) return true
    target = {
      anilistId: al?.anilistId ?? match.anilistId ?? 0,
      malId: mal?.malId ?? match.malId ?? null,
      episode: fallbackEp,
      totalEpisodes: match.episodes,
      isCompleted: match.episodes != null && fallbackEp >= match.episodes,
      matchedTitle: seriesTitle,
      reason: 'fallback-root'
    }
  }

  let allOk = true

  if (al && cfg.anilistToken && target.anilistId > 0) {
    const prevEp = getLastEp(al, al.anilistId, target.anilistId)
    if (prevEp < target.episode) {
      try {
        const varDecls = ['$mediaId: Int', '$progress: Int', '$status: MediaListStatus']
        const argList = ['mediaId: $mediaId', 'progress: $progress', 'status: $status']
        const vars: Record<string, unknown> = {
          mediaId: target.anilistId,
          progress: target.episode,
          status: target.isCompleted ? 'COMPLETED' : 'CURRENT'
        }
        const alDate = formatAniListDate(watchedAt)
        const setStart = target.episode === 1 || (target.isCompleted && prevEp === 0 && (target.totalEpisodes ?? 1) <= 1)
        if (setStart) {
          varDecls.push('$startedAt: FuzzyDateInput')
          argList.push('startedAt: $startedAt')
          vars.startedAt = alDate
        }
        if (target.isCompleted) {
          varDecls.push('$completedAt: FuzzyDateInput')
          argList.push('completedAt: $completedAt')
          vars.completedAt = alDate
        }
        await anilistQuery(
          `mutation (${varDecls.join(', ')}) {
            SaveMediaListEntry(${argList.join(', ')}) { id progress status }
          }`,
          vars,
          cfg.anilistToken
        )
        recordLastEp(al, al.anilistId, target.anilistId, target.episode)
        if (seriesTitle && !al.seriesTitle) al.seriesTitle = seriesTitle
        writeStore(store)
      } catch {
        allOk = false
      }
    }
  }

  if (mal && cfg.malToken && target.malId) {
    const prevEp = getLastEp(mal, mal.malId, target.malId)
    if (prevEp < target.episode) {
      try {
        const params = new URLSearchParams({
          status: target.isCompleted ? 'completed' : 'watching',
          num_watched_episodes: String(target.episode)
        })
        const malDate = formatMalDate(watchedAt)
        const setStart = target.episode === 1 || (target.isCompleted && prevEp === 0 && (target.totalEpisodes ?? 1) <= 1)
        if (setStart) params.set('start_date', malDate)
        if (target.isCompleted) params.set('finish_date', malDate)
        const res = await malAuthedFetch(store, cfg, `${MAL_API}/anime/${target.malId}/my_list_status`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString()
        })
        if (res?.ok) {
          recordLastEp(mal, mal.malId, target.malId, target.episode)
          if (seriesTitle && !mal.seriesTitle) mal.seriesTitle = seriesTitle
          writeStore(store)
        } else {
          allOk = false
        }
      } catch {
        allOk = false
      }
    }
  }

  return allOk
}

export async function syncTrackerEpisode(
  ctxOrSeriesId: EpisodeSyncContext | string,
  episodeNumber?: number
): Promise<void> {
  const ctx = toSyncContext(ctxOrSeriesId, episodeNumber)
  if (!ctx.seriesId) return
  if (!ctx.profileId) {
    const active = await getActiveProfileContext()
    if (active?.profileId) ctx.profileId = active.profileId
  }
  if (!(typeof ctx.watchedAt === 'number' && ctx.watchedAt > 0)) {
    ctx.watchedAt = Date.now()
  }
  const ok = await pushTrackerEpisodeNow(ctx)
  const q = getSyncQueue()
  if (ok) q?.clearTracker(ctx)
  else q?.enqueueTracker(ctx)
}
