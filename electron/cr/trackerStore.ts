export type TrackerScope = 'profile' | 'account'

export interface TrackedAniListEntry {
  anilistId: number
  lastEp?: number
  lastEpByMedia?: Record<string, number>
  seriesTitle?: string
}

export interface TrackedMalEntry {
  malId: number
  lastEp?: number
  lastEpByMedia?: Record<string, number>
  seriesTitle?: string
}

export interface TrackerBucket {
  anilistClientId?: string
  anilistToken?: string
  anilistUser?: string
  malClientId?: string
  malToken?: string
  malRefreshToken?: string
  malExpiresAt?: number
  malUser?: string
  trackedAniList: Record<string, TrackedAniListEntry>
  trackedMal: Record<string, TrackedMalEntry>
}

export interface TrackerStoreData {
  version: 2
  scope: TrackerScope
  account: TrackerBucket
  profiles: Record<string, TrackerBucket>
  /** Pre-v2 flat config waiting to be attached to the primary profile's ID. */
  legacyBucket?: TrackerBucket
}

export function emptyBucket(): TrackerBucket {
  return { trackedAniList: {}, trackedMal: {} }
}

export function cloneBucket(src: TrackerBucket): TrackerBucket {
  const trackedAniList: Record<string, TrackedAniListEntry> = {}
  for (const [k, v] of Object.entries(src.trackedAniList ?? {})) {
    trackedAniList[k] = {
      ...v,
      lastEpByMedia: v.lastEpByMedia ? { ...v.lastEpByMedia } : undefined
    }
  }
  const trackedMal: Record<string, TrackedMalEntry> = {}
  for (const [k, v] of Object.entries(src.trackedMal ?? {})) {
    trackedMal[k] = {
      ...v,
      lastEpByMedia: v.lastEpByMedia ? { ...v.lastEpByMedia } : undefined
    }
  }
  return {
    anilistClientId: src.anilistClientId,
    anilistToken: src.anilistToken,
    anilistUser: src.anilistUser,
    malClientId: src.malClientId,
    malToken: src.malToken,
    malRefreshToken: src.malRefreshToken,
    malExpiresAt: src.malExpiresAt,
    malUser: src.malUser,
    trackedAniList,
    trackedMal
  }
}

export function isBucketEmpty(b?: TrackerBucket | null): boolean {
  if (!b) return true
  return (
    !b.anilistToken &&
    !b.malToken &&
    !b.anilistUser &&
    !b.malUser &&
    Object.keys(b.trackedAniList ?? {}).length === 0 &&
    Object.keys(b.trackedMal ?? {}).length === 0
  )
}

function sanitizeBucket(raw: any): TrackerBucket {
  if (!raw || typeof raw !== 'object') return emptyBucket()
  return {
    anilistClientId: typeof raw.anilistClientId === 'string' ? raw.anilistClientId : undefined,
    anilistToken: typeof raw.anilistToken === 'string' ? raw.anilistToken : undefined,
    anilistUser: typeof raw.anilistUser === 'string' ? raw.anilistUser : undefined,
    malClientId: typeof raw.malClientId === 'string' ? raw.malClientId : undefined,
    malToken: typeof raw.malToken === 'string' ? raw.malToken : undefined,
    malRefreshToken: typeof raw.malRefreshToken === 'string' ? raw.malRefreshToken : undefined,
    malExpiresAt: typeof raw.malExpiresAt === 'number' ? raw.malExpiresAt : undefined,
    malUser: typeof raw.malUser === 'string' ? raw.malUser : undefined,
    trackedAniList: raw.trackedAniList && typeof raw.trackedAniList === 'object' ? raw.trackedAniList : {},
    trackedMal: raw.trackedMal && typeof raw.trackedMal === 'object' ? raw.trackedMal : {}
  }
}

export function emptyTrackerStore(): TrackerStoreData {
  return {
    version: 2,
    scope: 'profile',
    account: emptyBucket(),
    profiles: {}
  }
}

export function parseTrackerStore(raw: unknown): { store: TrackerStoreData; migrated: boolean } {
  if (!raw || typeof raw !== 'object') return { store: emptyTrackerStore(), migrated: false }
  const r = raw as Record<string, any>
  if (r.version === 2) {
    const profiles: Record<string, TrackerBucket> = {}
    if (r.profiles && typeof r.profiles === 'object') {
      for (const [id, b] of Object.entries(r.profiles)) {
        if (id) profiles[id] = sanitizeBucket(b)
      }
    }
    const store: TrackerStoreData = {
      version: 2,
      scope: r.scope === 'account' ? 'account' : 'profile',
      account: sanitizeBucket(r.account),
      profiles
    }
    if (r.legacyBucket && typeof r.legacyBucket === 'object') {
      const legacy = sanitizeBucket(r.legacyBucket)
      if (!isBucketEmpty(legacy) || legacy.anilistClientId || legacy.malClientId) {
        store.legacyBucket = legacy
      }
    }
    return { store, migrated: false }
  }

  // Legacy v1 flat config -> wrap in v2 (default per-profile) and preserve for the primary profile.
  const legacy = sanitizeBucket(r)
  const store = emptyTrackerStore()
  if (!isBucketEmpty(legacy) || legacy.anilistClientId || legacy.malClientId) {
    store.legacyBucket = legacy
  }
  return { store, migrated: true }
}

/** Attaches any pending pre-v2 config to the primary profile bucket once its profile ID is known. */
export function claimLegacyBucket(store: TrackerStoreData, primaryProfileId?: string | null): boolean {
  if (!store.legacyBucket || !primaryProfileId) return false
  if (isBucketEmpty(store.profiles[primaryProfileId])) {
    store.profiles[primaryProfileId] = cloneBucket(store.legacyBucket)
  }
  delete store.legacyBucket
  return true
}

export function resolveBucket(
  store: TrackerStoreData,
  opts: { profileId?: string | null; primaryProfileId?: string | null; overrideProfileId?: string | null }
): { bucket: TrackerBucket; mutated: boolean } {
  let mutated = claimLegacyBucket(store, opts.primaryProfileId)

  if (store.scope === 'account') {
    return { bucket: store.account, mutated }
  }

  const key = (opts.overrideProfileId || opts.profileId || opts.primaryProfileId || '').trim()
  if (!key) {
    if (store.legacyBucket) return { bucket: store.legacyBucket, mutated }
    return { bucket: store.account, mutated }
  }
  if (!store.profiles[key]) {
    store.profiles[key] = emptyBucket()
    mutated = true
  }
  return { bucket: store.profiles[key], mutated }
}

export function switchTrackerScope(
  store: TrackerStoreData,
  nextScope: TrackerScope,
  primaryProfileId?: string | null
): boolean {
  let changed = claimLegacyBucket(store, primaryProfileId)
  if (store.scope === nextScope) return changed

  const pid = (primaryProfileId || '').trim()
  if (nextScope === 'account') {
    if (isBucketEmpty(store.account) && pid && !isBucketEmpty(store.profiles[pid])) {
      store.account = cloneBucket(store.profiles[pid])
    }
  } else {
    if (pid && isBucketEmpty(store.profiles[pid]) && !isBucketEmpty(store.account)) {
      store.profiles[pid] = cloneBucket(store.account)
    }
  }
  store.scope = nextScope
  return true
}
