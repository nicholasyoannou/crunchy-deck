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
  profile_id?: string
  is_primary?: boolean
  primary_profile_id?: string
}
interface TokenState extends Persisted {
  access_token: string
  expiresAt: number
  country?: string
}

export interface ActiveProfileContext {
  profileId: string
  isPrimary: boolean
  primaryProfileId: string | null
}

let state: TokenState | null = null
let cachedProfiles: Profile[] | null = null
let lastProfileCtx: ActiveProfileContext | null = null
let profileGen = 0

/** Monotonic generation counter bumped whenever the active profile, token, or maturity restriction changes. */
export function profileGeneration(): number {
  return profileGen
}

export function accountCountry(): string | undefined {
  return state?.country
}

function sessionFile() {
  return path.join(app.getPath('userData'), 'session.bin')
}

function persist(refresh_token: string, account_id: string) {
  const payload: Persisted = {
    refresh_token,
    account_id,
    ...(lastProfileCtx
      ? {
          profile_id: lastProfileCtx.profileId,
          is_primary: lastProfileCtx.isPrimary,
          primary_profile_id: lastProfileCtx.primaryProfileId ?? undefined
        }
      : {})
  }
  const json = JSON.stringify(payload)
  writeFileSync(sessionFile(), sealSecretString(json, safeStorage), { mode: 0o600 })
}

function decodeJwtProfileId(token?: string): string | null {
  try {
    if (!token) return null
    const part = token.split('.')[1]
    if (!part) return null
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))
    return typeof payload?.profile_id === 'string' && payload.profile_id ? payload.profile_id : null
  } catch {
    return null
  }
}

function updateProfileContextFromList(profiles: Profile[], selectedIdOverride?: string) {
  if (!profiles.length) return
  const primary = profiles.find((p) => p.is_primary) ?? profiles[0]
  const selected =
    (selectedIdOverride ? profiles.find((p) => p.profile_id === selectedIdOverride) : null) ??
    profiles.find((p) => p.is_selected) ??
    primary
  if (!selected?.profile_id) return
  lastProfileCtx = {
    profileId: selected.profile_id,
    isPrimary: !!selected.is_primary,
    primaryProfileId: primary?.profile_id ?? selected.profile_id
  }
  if (state) persist(state.refresh_token, state.account_id)
}

function loadPersisted(): Persisted | null {
  try {
    if (!existsSync(sessionFile())) return null
    const buf = readFileSync(sessionFile())
    const unsealed = unsealSecretString(buf, safeStorage)
    if (!unsealed) return null
    const parsed = JSON.parse(unsealed.text) as Persisted
    if (parsed?.profile_id && !lastProfileCtx) {
      lastProfileCtx = {
        profileId: parsed.profile_id,
        isPrimary: !!parsed.is_primary,
        primaryProfileId: parsed.primary_profile_id ?? (parsed.is_primary ? parsed.profile_id : null)
      }
    }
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
    country: json.country ?? state?.country,
    expiresAt: Date.now() + (json.expires_in ?? 0) * 1000 - 30_000 // 30s safety margin
  }
  profileGen++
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

export type ExtendedMaturityRating = Partial<Record<'UN' | 'BR' | 'IN' | 'AU', string>>

export interface Profile {
  profile_id: string
  profile_name?: string
  username?: string
  avatar?: string
  wallpaper?: string
  is_selected?: boolean
  is_primary?: boolean
  is_pin_protected?: boolean
  can_switch?: boolean // false = past the plan's tier_max_profiles (premium lapsed/on hold); CR refuses the switch
  profile_type?: string
  maturity_rating?: string
  extended_maturity_rating?: ExtendedMaturityRating
}

export interface ProfilePatch {
  profile_name?: string
  avatar?: string
  wallpaper?: string
  maturity_rating?: 'M2' | 'M3'
  extended_maturity_rating?: ExtendedMaturityRating
}

// The account's profiles (GET /accounts/v1/me/multiprofile, Bearer-authed) and how many the plan allows.
export async function getProfiles(): Promise<{ profiles: Profile[]; maxProfiles: number; tierMaxProfiles: number }> {
  const token = await accessToken()
  const res: any = await crFetch(`${CR.API}/accounts/v1/me/multiprofile`, { bearer: token })
  const listed: Profile[] = res?.profiles ?? []
  // CR's is_selected is account-wide: the profile last picked on ANY device. This device acts as the
  // profile its own token was minted for, so mark that one selected when the token names it.
  const tokenPid = decodeJwtProfileId(token)
  const profiles = listed.some((p) => p.profile_id === tokenPid)
    ? listed.map((p) => ({ ...p, is_selected: p.profile_id === tokenPid }))
    : listed
  cachedProfiles = profiles
  updateProfileContextFromList(profiles)
  const maxProfiles = Number(res?.max_profiles) || profiles.length
  // How many profiles the current plan allows: drops to 1 while premium is lapsed or on hold.
  return { profiles, maxProfiles, tierMaxProfiles: Number(res?.tier_max_profiles) || maxProfiles }
}

/** Resolves the active profile ID and whether it is the account's main (primary) profile. */
export async function getActiveProfileContext(forceRefresh = false): Promise<ActiveProfileContext | null> {
  if (!forceRefresh && cachedProfiles?.length) {
    updateProfileContextFromList(cachedProfiles)
    if (lastProfileCtx) return lastProfileCtx
  }
  try {
    await getProfiles()
    if (lastProfileCtx) return lastProfileCtx
  } catch {
    /* offline or unauthenticated — fall back to last persisted context or JWT claim */
  }
  if (!lastProfileCtx) {
    loadPersisted()
  }
  if (lastProfileCtx) return lastProfileCtx
  const jwtPid = decodeJwtProfileId(state?.access_token)
  if (jwtPid) {
    return { profileId: jwtPid, isPrimary: false, primaryProfileId: null }
  }
  return null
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

// Obtains a short-lived CrPassToken by verifying either a 4-digit profile PIN or the main account password.
export async function obtainPassToken(opts: {
  credentialType: 'profile_pin' | 'password'
  value: string
  profileId?: string
}): Promise<string> {
  const token = await accessToken()
  const body: Record<string, string> = {
    credential_type: opts.credentialType,
    value: opts.value
  }
  if (opts.profileId) body.profile_id = opts.profileId
  try {
    const res: any = await crFetch(`${CR.API}/auth/v1/${encodeURIComponent(accountId())}/passtoken`, {
      bearer: token,
      json: body
    })
    const code = String(res?.code ?? '').trim()
    if (!code) throw new Error('Verification did not return a pass token.')
    return code
  } catch (e: any) {
    if (e instanceof CrError && e.status === 429) {
      throw new Error('Too many attempts. Wait a moment and try again.')
    }
    if (e instanceof CrError && (e.status === 400 || e.status === 401 || e.status === 403)) {
      throw new Error(opts.credentialType === 'profile_pin' ? 'Incorrect PIN.' : 'Incorrect account password.')
    }
    throw e
  }
}

// Updates a profile's name, avatar, wallpaper, and/or maturity restrictions. Uses the v2 validated endpoint when a CrPassToken is supplied.
export async function updateProfile(profile_id: string, patch: ProfilePatch, passToken?: string): Promise<Profile> {
  const token = await accessToken()
  const body: Record<string, unknown> = {}
  if (typeof patch.profile_name === 'string' && patch.profile_name.trim()) body.profile_name = patch.profile_name.trim()
  if (typeof patch.avatar === 'string') body.avatar = patch.avatar
  if (typeof patch.wallpaper === 'string') body.wallpaper = patch.wallpaper
  // Crunchyroll's multiprofile v2 endpoint treats extended_maturity_rating and maturity_rating as
  // mutually exclusive (`mutuallyexclusive` validation error if both are sent in one PATCH).
  if (patch.extended_maturity_rating && typeof patch.extended_maturity_rating === 'object') {
    body.extended_maturity_rating = patch.extended_maturity_rating
  } else if (patch.maturity_rating === 'M2' || patch.maturity_rating === 'M3') {
    body.maturity_rating = patch.maturity_rating
  }
  const url = passToken
    ? `${CR.API}/accounts/v2/${encodeURIComponent(accountId())}/multiprofile/${encodeURIComponent(profile_id)}`
    : `${CR.API}/accounts/v1/me/multiprofile/${encodeURIComponent(profile_id)}`
  const res = await crFetch<Profile>(url, {
    bearer: token,
    method: 'PATCH',
    headers: passToken ? { CrPassToken: passToken } : undefined,
    json: body
  })
  cachedProfiles = null
  profileGen++
  if (patch.maturity_rating !== undefined || patch.extended_maturity_rating !== undefined) {
    invalidateSeriesCaches()
    // Crunchyroll embeds maturity claims in the active access token; refresh the token for the
    // active profile so /accounts/v1/me/profile and feeds immediately reflect the updated restriction.
    const isActive = !lastProfileCtx?.profileId || lastProfileCtx.profileId === profile_id
    if (isActive && state?.refresh_token) {
      try {
        await refresh(state.refresh_token)
      } catch {
        /* keep successful PATCH result; multiprofile DB already has the new restriction */
      }
    }
  }
  return res
}

// Sets or updates a 4-digit Profile PIN (requires a password-validated CrPassToken).
export async function setProfilePin(profile_id: string, pin: string, passToken: string): Promise<boolean> {
  if (!/^\d{4}$/.test(pin)) throw new Error('PIN must be 4 digits.')
  const token = await accessToken()
  await crFetch(`${CR.API}/accounts/v1/${encodeURIComponent(accountId())}/pin/${encodeURIComponent(profile_id)}`, {
    bearer: token,
    method: 'PUT',
    headers: { CrPassToken: passToken },
    json: { pin }
  })
  return true
}

// Removes a Profile PIN (requires a password-validated CrPassToken).
export async function removeProfilePin(profile_id: string, passToken: string): Promise<boolean> {
  const token = await accessToken()
  await crFetch(`${CR.API}/accounts/v1/${encodeURIComponent(accountId())}/pin/${encodeURIComponent(profile_id)}`, {
    bearer: token,
    method: 'DELETE',
    headers: { CrPassToken: passToken }
  })
  return true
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
// selection survives restarts. PIN-locked profiles require a CrPassToken header from obtainPassToken().
export async function switchProfile(profile_id: string, passToken?: string) {
  await accessToken() // ensures `state` is populated and the refresh token is current
  if (!state) throw new Error('not_authenticated')
  const json = await crFetch(`${CR.API}/auth/v1/token`, {
    clientAuth: true,
    headers: passToken ? { CrPassToken: passToken } : undefined,
    form: { refresh_token: state.refresh_token, grant_type: 'refresh_token_profile_id', profile_id, scope: 'offline_access' }
  })
  adoptToken(json)
  if (cachedProfiles?.length) {
    cachedProfiles = cachedProfiles.map((p) => ({ ...p, is_selected: p.profile_id === profile_id }))
    updateProfileContextFromList(cachedProfiles, profile_id)
  } else {
    lastProfileCtx = {
      profileId: profile_id,
      isPrimary: lastProfileCtx?.primaryProfileId ? lastProfileCtx.primaryProfileId === profile_id : false,
      primaryProfileId: lastProfileCtx?.primaryProfileId ?? null
    }
    persist(state.refresh_token, state.account_id)
  }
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
  cachedProfiles = null
  lastProfileCtx = null
  try {
    rmSync(sessionFile(), { force: true })
  } catch {
    /* ignore */
  }
}
