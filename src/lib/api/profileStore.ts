import { writable, get } from 'svelte/store'

// The currently-selected Crunchyroll profile, surfaced in the sidebar footer. Preloaded on boot,
// updated immediately on profile switch/edit, and cached in localStorage + browser Image cache so
// opening the side menu displays the avatar on frame 0 with zero delay.
export type CurrentProfile = { id?: string; name: string; avatar?: string }

const STORAGE_KEY = 'cr.currentProfile'
export const DEFAULT_AVATAR = '0001-cr-white-orange.png'
export const DEFAULT_AVATAR_URL = `https://static.crunchyroll.com/assets/avatar/170x170/${DEFAULT_AVATAR}`

const preloadedUrls = new Set<string>()

// CR serves profile avatars from a fixed CDN path (size confirmed against the TV app).
export const avatarUrl = (a?: string) => {
  const trimmed = (a ?? '').trim()
  if (!trimmed) return DEFAULT_AVATAR_URL
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  return `https://static.crunchyroll.com/assets/avatar/170x170/${trimmed}`
}

export function preloadAvatar(avatar?: string): void {
  if (typeof Image === 'undefined') return
  const url = avatarUrl(avatar)
  if (preloadedUrls.has(url)) return
  preloadedUrls.add(url)
  const img = new Image()
  img.decoding = 'async'
  img.src = url
  img.decode?.().catch(() => {
    /* ignore decode errors — onAvatarError handles fallback */
  })
}

function readCachedProfile(): CurrentProfile | null {
  try {
    if (typeof localStorage === 'undefined') return null
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<CurrentProfile>
    if (typeof parsed?.name === 'string' && parsed.name.trim()) {
      return {
        id: typeof parsed.id === 'string' && parsed.id ? parsed.id : undefined,
        name: parsed.name,
        avatar: typeof parsed.avatar === 'string' ? parsed.avatar : undefined
      }
    }
  } catch {
    /* ignore */
  }
  return null
}

function writeCachedProfile(p: CurrentProfile | null): void {
  try {
    if (typeof localStorage === 'undefined') return
    if (p) localStorage.setItem(STORAGE_KEY, JSON.stringify(p))
    else localStorage.removeItem(STORAGE_KEY)
  } catch {
    /* ignore */
  }
}

const initialProfile = readCachedProfile()
// Warm the default CR avatar (and last known profile avatar) immediately on startup so the sidebar never flickers.
preloadAvatar(undefined)
if (initialProfile) preloadAvatar(initialProfile.avatar)

export const currentProfile = writable<CurrentProfile | null>(initialProfile)
let inFlight = false

export function setCurrentProfile(
  p: { profile_id?: string; id?: string; profile_name?: string; username?: string; name?: string; avatar?: string } | null
): void {
  if (!p) {
    currentProfile.set(null)
    writeCachedProfile(null)
    return
  }
  const id = (p.profile_id || p.id || '').trim() || undefined
  const next: CurrentProfile = {
    id,
    name: (p.profile_name || p.name || p.username || 'Profile').trim() || 'Profile',
    avatar: typeof p.avatar === 'string' ? p.avatar : undefined
  }
  preloadAvatar(next.avatar)
  currentProfile.set(next)
  writeCachedProfile(next)
}

export function onAvatarError(e: Event) {
  const img = e.currentTarget as HTMLImageElement | null
  if (!img || img.src === DEFAULT_AVATAR_URL) return
  img.src = DEFAULT_AVATAR_URL
}

export async function loadCurrentProfile(force = false): Promise<void> {
  if (inFlight) return
  if (!force && get(currentProfile)) {
    preloadAvatar(get(currentProfile)?.avatar)
  }
  const cr = (globalThis as { window?: { cr?: any } }).window?.cr
  if (!cr?.auth?.profiles) return // browser / no preload bridge — leave cached/null
  inFlight = true
  try {
    const res = await cr.auth.profiles()
    if (res?.ok) {
      const list: any[] = res.data?.profiles ?? []
      const sel = list.find((p) => p.is_selected) ?? list[0]
      if (sel) setCurrentProfile(sel)
    }
  } catch {
    /* keep whatever we had */
  } finally {
    inFlight = false
  }
}
