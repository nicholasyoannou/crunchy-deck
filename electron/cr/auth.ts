import { app, safeStorage } from 'electron'
import { writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import path from 'node:path'
import { crFetch, CR, CrError } from './client.js'
import { flushSyncQueue } from './syncQueue.js'
import { invalidateSeriesCaches } from './series.js'
import { sealSecretString, unsealSecretString } from './offlineVault.js'

interface Persisted {
  refresh_token: string
  account_id: string
}
interface TokenState extends Persisted {
  access_token: string
  expiresAt: number
  country?: string
}

let state: TokenState | null = null

function sessionFile() {
  return path.join(app.getPath('userData'), 'session.bin')
}

function persist(refresh_token: string, account_id: string) {
  const json = JSON.stringify({ refresh_token, account_id } satisfies Persisted)
  writeFileSync(sessionFile(), sealSecretString(json, safeStorage), { mode: 0o600 })
}

function loadPersisted(): Persisted | null {
  try {
    if (!existsSync(sessionFile())) return null
    const buf = readFileSync(sessionFile())
    const unsealed = unsealSecretString(buf, safeStorage)
    if (!unsealed) return null
    const parsed = JSON.parse(unsealed.text) as Persisted
    if (unsealed.needsReseal && parsed?.refresh_token && parsed?.account_id) {
      persist(parsed.refresh_token, parsed.account_id)
    }
    return parsed
  } catch {
    return null
  }
}

export function adoptToken(json: any) {
  state = {
    access_token: json.access_token,
    refresh_token: json.refresh_token,
    account_id: json.account_id,
    country: json.country,
    expiresAt: Date.now() + (json.expires_in ?? 0) * 1000 - 30_000 // 30s safety margin
  }
  persist(state.refresh_token, state.account_id)
}

async function refresh(refresh_token: string) {
  try {
    const json = await crFetch(`${CR.API}/auth/v1/token`, {
      clientAuth: true,
      form: { refresh_token, grant_type: 'refresh_token', scope: 'offline_access' }
    })
    adoptToken(json)
  } catch (e) {
    // refresh token revoked / signed out elsewhere -> drop the local session so we re-prompt login. Only on a
    // rejected token (same test as ipc.ts wrap): a network error or timeout must not wipe the saved session.
    if (e instanceof CrError && (e.status === 401 || /invalid_grant|unauthorized/i.test(e.message))) logout()
    throw e
  }
}

export async function login(username: string, password: string) {
  const json = await crFetch(`${CR.API}/auth/v1/token`, {
    clientAuth: true,
    form: { username, password, grant_type: 'password', scope: 'offline_access' }
  })
  adoptToken(json)
  return { authenticated: true, account_id: state!.account_id, country: state!.country }
}

export interface Profile {
  profile_id: string
  profile_name?: string
  username?: string
  avatar?: string
  wallpaper?: string
  is_selected?: boolean
  is_primary?: boolean
}

export interface ProfilePatch {
  profile_name?: string
  avatar?: string
  wallpaper?: string
}

// The account's profiles (GET /accounts/v1/me/multiprofile, Bearer-authed) and how many the plan allows.
export async function getProfiles(): Promise<{ profiles: Profile[]; maxProfiles: number }> {
  const token = await accessToken()
  const res: any = await crFetch(`${CR.API}/accounts/v1/me/multiprofile`, { bearer: token })
  const profiles: Profile[] = res?.profiles ?? []
  return { profiles, maxProfiles: Number(res?.max_profiles) || profiles.length }
}

// Adds a profile (POST /accounts/v1/me/multiprofile), as the Crunchyroll apps do from "Who's watching?".
export async function createProfile(profile_name: string, avatar: string, wallpaper?: string, teen = false): Promise<Profile> {
  const token = await accessToken()
  const body: Record<string, string> = { profile_name, avatar }
  if (wallpaper) body.wallpaper = wallpaper
  // A teen profile, as the Android app creates one (CreateLupinBody / ProfileTypeApiModel): CR's codename for
  // TEEN is "case_closed" (STANDARD is "aggretsuko", the default when omitted). CR then caps it at 14+ titles.
  if (teen) body.profile_type = 'case_closed'
  return crFetch(`${CR.API}/accounts/v1/me/multiprofile`, { bearer: token, json: body })
}

// Updates a profile's name, avatar, and/or wallpaper (PATCH /accounts/v1/me/multiprofile/{id}).
export async function updateProfile(profile_id: string, patch: ProfilePatch): Promise<Profile> {
  const token = await accessToken()
  const body: Record<string, string> = {}
  if (typeof patch.profile_name === 'string' && patch.profile_name.trim()) body.profile_name = patch.profile_name.trim()
  if (typeof patch.avatar === 'string') body.avatar = patch.avatar
  if (typeof patch.wallpaper === 'string') body.wallpaper = patch.wallpaper
  return crFetch(`${CR.API}/accounts/v1/me/multiprofile/${encodeURIComponent(profile_id)}`, {
    bearer: token,
    method: 'PATCH',
    json: body
  })
}

// Deletes a non-primary profile (DELETE /accounts/v1/me/multiprofile/{id}).
export async function deleteProfile(profile_id: string): Promise<boolean> {
  const token = await accessToken()
  await crFetch(`${CR.API}/accounts/v1/me/multiprofile/${encodeURIComponent(profile_id)}`, {
    bearer: token,
    method: 'DELETE'
  })
  return true
}

// The avatar catalogue (GET /assets/v2/{locale}/avatar): collections, one per series, of avatar file ids.
export async function getAvatars(locale = 'en-US'): Promise<{ title: string; avatars: string[] }[]> {
  const token = await accessToken()
  const res: any = await crFetch(`${CR.API}/assets/v2/${encodeURIComponent(locale)}/avatar`, { bearer: token })
  return (res?.items ?? [])
    .map((c: any) => ({
      title: String(c?.title ?? ''),
      avatars: (c?.assets ?? []).map((a: any) => String(a?.id ?? '')).filter(Boolean)
    }))
    .filter((c: { avatars: string[] }) => c.avatars.length > 0)
}

// The profile background wallpaper catalogue (GET /assets/v2/{locale}/wallpaper).
export async function getWallpapers(locale = 'en-US'): Promise<{ title: string; wallpapers: string[] }[]> {
  const token = await accessToken()
  const res: any = await crFetch(`${CR.API}/assets/v2/${encodeURIComponent(locale)}/wallpaper`, { bearer: token })
  const items: any[] = res?.items ?? res?.data ?? []
  const grouped = items
    .map((c: any) => ({
      title: String(c?.title ?? ''),
      wallpapers: (c?.assets ?? []).map((a: any) => String(a?.id ?? '')).filter(Boolean)
    }))
    .filter((c: { wallpapers: string[] }) => c.wallpapers.length > 0)
  if (grouped.length > 0) return grouped
  // Fallback if CR returns a flat array of wallpaper assets.
  const flat = items.map((a: any) => String(a?.id ?? '')).filter(Boolean)
  return flat.length ? [{ title: 'Wallpapers', wallpapers: flat }] : []
}

// Re-mint the token scoped to a profile (grant_type=refresh_token_profile_id) and persist it so the
// selection survives restarts. Returns the new account/profile ids.
export async function switchProfile(profile_id: string) {
  await accessToken() // ensures `state` is populated and the refresh token is current
  if (!state) throw new Error('not_authenticated')
  const json = await crFetch(`${CR.API}/auth/v1/token`, {
    clientAuth: true,
    form: { refresh_token: state.refresh_token, grant_type: 'refresh_token_profile_id', profile_id, scope: 'offline_access' }
  })
  adoptToken(json)
  invalidateSeriesCaches()
  return { profile_id, account_id: state.account_id }
}

// Dedupe concurrent refreshes — CR rotates refresh tokens, so parallel refreshes with the
// same token would invalidate each other and fail all-but-one (breaks lazy row loads).
let inflight: Promise<void> | null = null

function ensureFresh(): Promise<void> {
  if (inflight) return inflight
  if (state && Date.now() < state.expiresAt) return Promise.resolve()
  inflight = (async () => {
    if (!state) {
      const p = loadPersisted()
      if (!p) throw new Error('not_authenticated')
      await refresh(p.refresh_token)
    } else {
      await refresh(state.refresh_token)
    }
  })().finally(() => {
    inflight = null
  })
  return inflight
}

export async function accessToken(): Promise<string> {
  await ensureFresh()
  return state!.access_token
}

export function accountId(): string {
  if (!state) throw new Error('not_authenticated')
  return state.account_id
}

export async function status() {
  if (!state) {
    const p = loadPersisted()
    if (!p) return { authenticated: false, offline: false }
    try {
      await refresh(p.refresh_token)
    } catch (e) {
      // A revoked token was cleared by refresh(); anything else means a network failure while we
      // still have a saved session, so the app can offer offline downloads instead of forcing login.
      const revoked = e instanceof CrError && (e.status === 401 || /invalid_grant|unauthorized/i.test(e.message))
      return { authenticated: false, offline: !revoked }
    }
  }
  flushSyncQueue()
  return { authenticated: true, offline: false, account_id: state!.account_id, country: state!.country }
}

export function logout() {
  state = null
  try {
    rmSync(sessionFile(), { force: true })
  } catch {
    /* ignore */
  }
}
