import { derived, get, writable } from 'svelte/store'
import { currentProfile } from '$lib/api/profileStore'
import { prefs } from '$lib/api/prefsStore'

// Per-profile spoiler-free mode (disabled by default). Stored locally keyed by Crunchyroll profile ID
// so each profile toggles it independently without needing an account password.
const STORAGE_KEY = 'cr.spoilerFree.v1'
const FALLBACK_KEY = '__default__'

function readMap(): Record<string, boolean> {
  try {
    if (typeof localStorage === 'undefined') return {}
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object') return {}
    const out: Record<string, boolean> = {}
    for (const [k, v] of Object.entries(parsed)) {
      if (k && typeof v === 'boolean') out[k] = v
    }
    return out
  } catch {
    return {}
  }
}

function writeMap(map: Record<string, boolean>): void {
  try {
    if (typeof localStorage === 'undefined') return
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map))
  } catch {
    /* ignore storage quota / private mode */
  }
}

function resolveProfileKey(explicit?: string | null): string {
  const raw = (explicit ?? get(currentProfile)?.id ?? get(prefs)?.profileId ?? '').trim()
  return raw || FALLBACK_KEY
}

const revision = writable(0)

export function getSpoilerFree(profileId?: string | null): boolean {
  const key = resolveProfileKey(profileId)
  return readMap()[key] === true
}

export function setSpoilerFree(enabled: boolean, profileId?: string | null): void {
  const key = resolveProfileKey(profileId)
  const map = readMap()
  if (enabled) map[key] = true
  else delete map[key]
  writeMap(map)
  revision.update((n) => n + 1)
}

export const spoilerFree = derived([currentProfile, prefs, revision], ([$profile, $prefs]) => {
  const key = ($profile?.id || $prefs?.profileId || '').trim() || FALLBACK_KEY
  return readMap()[key] === true
})

export function shouldHideEpisodeDetails(
  ep: { watched?: boolean } | null | undefined,
  enabled: boolean
): boolean {
  return Boolean(enabled && ep && !ep.watched)
}

export function episodeFallbackTitle(
  ep: { episodeNumber?: number | null } | null | undefined
): string {
  return ep?.episodeNumber ? `Episode ${ep.episodeNumber}` : 'Episode'
}
