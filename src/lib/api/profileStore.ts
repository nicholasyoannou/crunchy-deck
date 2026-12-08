import { writable } from 'svelte/store'

// The currently-selected Crunchyroll profile, surfaced in the sidebar footer. There's no global
// profile state elsewhere (each screen fetches via IPC), so this caches it. Populated lazily when the
// nav opens; null until then (and in a plain browser where window.cr / the IPC bridge is absent).
export type CurrentProfile = { name: string; avatar?: string }

export const currentProfile = writable<CurrentProfile | null>(null)
let inFlight = false

export const DEFAULT_AVATAR = '0001-cr-white-orange.png'
export const DEFAULT_AVATAR_URL = `https://static.crunchyroll.com/assets/avatar/170x170/${DEFAULT_AVATAR}`

// CR serves profile avatars from a fixed CDN path (size confirmed against the TV app).
export const avatarUrl = (a?: string) => {
  const trimmed = (a ?? '').trim()
  if (!trimmed) return DEFAULT_AVATAR_URL
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  return `https://static.crunchyroll.com/assets/avatar/170x170/${trimmed}`
}

export function onAvatarError(e: Event) {
  const img = e.currentTarget as HTMLImageElement | null
  if (!img || img.src === DEFAULT_AVATAR_URL) return
  img.src = DEFAULT_AVATAR_URL
}

export async function loadCurrentProfile(): Promise<void> {
  if (inFlight) return
  const cr = (globalThis as { window?: { cr?: any } }).window?.cr
  if (!cr?.auth?.profiles) return // browser / no preload bridge — leave it null, footer falls back
  inFlight = true
  try {
    const res = await cr.auth.profiles()
    if (res?.ok) {
      const list: any[] = res.data?.profiles ?? []
      const sel = list.find((p) => p.is_selected) ?? list[0]
      if (sel) currentProfile.set({ name: sel.profile_name || sel.username || 'Profile', avatar: sel.avatar })
    }
  } catch {
    /* keep whatever we had */
  } finally {
    inFlight = false
  }
}
