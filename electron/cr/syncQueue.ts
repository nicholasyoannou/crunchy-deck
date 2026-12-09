import { app } from 'electron'
import { readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { EpisodeSyncContext } from './trackerMapper.js'

// Persistent offline sync queue for Crunchyroll playheads and AniList/MAL episode progress.
// Playheads deduplicate by contentId (latest position). Tracker syncs are keyed per episode
// (series + season + episode) and preserve the original `watchedAt` timestamp so watching
// multiple episodes/seasons/cours offline flushes in chronological order with exact watch dates.

export type QueuedTrackerEntry = EpisodeSyncContext & {
  watchedAt: number
  updatedAt: number
}

export interface PendingSyncState {
  playheads: Record<string, { playhead: number; updatedAt: number }>
  trackers: Record<string, QueuedTrackerEntry>
}

export interface SyncQueueDeps {
  load(): PendingSyncState
  save(state: PendingSyncState): void
  pushPlayhead(contentId: string, playhead: number): Promise<boolean>
  pushTracker(entry: QueuedTrackerEntry): Promise<boolean>
  now?(): number
  log?(...args: unknown[]): void
}

const emptyState = (): PendingSyncState => ({ playheads: {}, trackers: {} })

export function trackerQueueKey(ctx: EpisodeSyncContext): string {
  const profilePart = ctx.profileId ? `${ctx.profileId}:` : ''
  const seasonPart = ctx.seasonId || (ctx.seasonNumber != null ? `s${ctx.seasonNumber}` : 's0')
  const epPart =
    ctx.episodeRaw?.trim() ||
    (ctx.episodeNumber != null ? String(ctx.episodeNumber) : ctx.isMovie ? 'movie' : '0')
  return `${profilePart}${ctx.seriesId}:${seasonPart}:${epPart}`
}

function normalizeTrackerInput(
  ctxOrSeriesId: EpisodeSyncContext | string,
  episodeNumber?: number
): EpisodeSyncContext | null {
  if (typeof ctxOrSeriesId === 'string') {
    if (!ctxOrSeriesId || !Number.isFinite(episodeNumber) || (episodeNumber ?? 0) < 0) return null
    return { seriesId: ctxOrSeriesId, episodeNumber: Math.floor(episodeNumber!) }
  }
  if (!ctxOrSeriesId?.seriesId) return null
  const hasId =
    (typeof ctxOrSeriesId.episodeNumber === 'number' && Number.isFinite(ctxOrSeriesId.episodeNumber)) ||
    (typeof ctxOrSeriesId.sequenceNumber === 'number' && Number.isFinite(ctxOrSeriesId.sequenceNumber)) ||
    !!ctxOrSeriesId.episodeRaw?.trim() ||
    !!ctxOrSeriesId.isMovie
  if (!hasId) return null
  return ctxOrSeriesId
}

function sanitize(raw: unknown): PendingSyncState {
  const out = emptyState()
  if (!raw || typeof raw !== 'object') return out
  const r = raw as Record<string, unknown>
  if (r.playheads && typeof r.playheads === 'object') {
    for (const [id, v] of Object.entries(r.playheads as Record<string, any>)) {
      if (id && typeof v?.playhead === 'number' && Number.isFinite(v.playhead) && v.playhead >= 0) {
        out.playheads[id] = { playhead: Math.floor(v.playhead), updatedAt: Number(v.updatedAt) || 0 }
      }
    }
  }
  if (r.trackers && typeof r.trackers === 'object') {
    for (const [key, v] of Object.entries(r.trackers as Record<string, any>)) {
      if (!key || !v || typeof v !== 'object') continue
      const seriesId = typeof v.seriesId === 'string' && v.seriesId ? v.seriesId : key
      const hasEp =
        (typeof v.episodeNumber === 'number' && Number.isFinite(v.episodeNumber) && v.episodeNumber >= 0) ||
        (typeof v.sequenceNumber === 'number' && Number.isFinite(v.sequenceNumber) && v.sequenceNumber >= 0) ||
        (typeof v.episodeRaw === 'string' && v.episodeRaw.trim().length > 0) ||
        !!v.isMovie
      if (!hasEp) continue
      const updatedAt = Number(v.updatedAt) || 0
      const watchedAt = Number(v.watchedAt) || updatedAt
      const entry: QueuedTrackerEntry = {
        seriesId,
        seriesTitle: typeof v.seriesTitle === 'string' ? v.seriesTitle : undefined,
        seasonId: typeof v.seasonId === 'string' ? v.seasonId : undefined,
        seasonNumber: typeof v.seasonNumber === 'number' && Number.isFinite(v.seasonNumber) ? v.seasonNumber : undefined,
        seasonTitle: typeof v.seasonTitle === 'string' ? v.seasonTitle : undefined,
        seasonSequenceNumber:
          typeof v.seasonSequenceNumber === 'number' && Number.isFinite(v.seasonSequenceNumber)
            ? v.seasonSequenceNumber
            : undefined,
        episodeNumber:
          typeof v.episodeNumber === 'number' && Number.isFinite(v.episodeNumber) ? Math.floor(v.episodeNumber) : undefined,
        episodeRaw: typeof v.episodeRaw === 'string' ? v.episodeRaw : undefined,
        sequenceNumber:
          typeof v.sequenceNumber === 'number' && Number.isFinite(v.sequenceNumber) ? v.sequenceNumber : undefined,
        episodeTitle: typeof v.episodeTitle === 'string' ? v.episodeTitle : undefined,
        durationMs: typeof v.durationMs === 'number' && Number.isFinite(v.durationMs) ? v.durationMs : undefined,
        isClip: typeof v.isClip === 'boolean' ? v.isClip : undefined,
        isMovie: typeof v.isMovie === 'boolean' ? v.isMovie : undefined,
        profileId: typeof v.profileId === 'string' && v.profileId ? v.profileId : undefined,
        watchedAt,
        updatedAt
      }
      out.trackers[typeof v.seriesId === 'string' && v.seriesId ? key : trackerQueueKey(entry)] = entry
    }
  }
  return out
}

export function createSyncQueue(deps: SyncQueueDeps) {
  let state: PendingSyncState = sanitize(deps.load())
  let flushing = false
  const now = deps.now ?? (() => Date.now())
  const log = deps.log ?? (() => {})

  const persist = () => {
    try {
      deps.save(state)
    } catch {
      /* ignore */
    }
  }

  return {
    enqueuePlayhead(contentId: string, playhead: number) {
      if (!contentId || !Number.isFinite(playhead) || playhead < 0) return
      state.playheads[contentId] = { playhead: Math.floor(playhead), updatedAt: now() }
      persist()
    },

    clearPlayhead(contentId: string) {
      if (!contentId || !(contentId in state.playheads)) return
      delete state.playheads[contentId]
      persist()
    },

    enqueueTracker(ctxOrSeriesId: EpisodeSyncContext | string, episodeNumber?: number) {
      const ctx = normalizeTrackerInput(ctxOrSeriesId, episodeNumber)
      if (!ctx) return
      const key = trackerQueueKey(ctx)
      const prev = state.trackers[key]
      const ts = now()
      const incomingWatchedAt = typeof ctx.watchedAt === 'number' && ctx.watchedAt > 0 ? ctx.watchedAt : ts
      // Keep the earliest recorded watchedAt so retries or re-triggers never erase the true offline watch date.
      const watchedAt = prev && prev.watchedAt > 0 ? Math.min(prev.watchedAt, incomingWatchedAt) : incomingWatchedAt
      state.trackers[key] = {
        ...prev,
        ...ctx,
        watchedAt,
        updatedAt: ts
      }
      persist()
    },

    clearTracker(ctxOrSeriesId: EpisodeSyncContext | string, upToEpisode?: number) {
      let changed = false
      if (typeof ctxOrSeriesId !== 'string') {
        const key = trackerQueueKey(ctxOrSeriesId)
        if (key in state.trackers) {
          delete state.trackers[key]
          changed = true
        }
      } else {
        const key =
          typeof upToEpisode === 'number' && Number.isFinite(upToEpisode)
            ? trackerQueueKey({ seriesId: ctxOrSeriesId, episodeNumber: Math.floor(upToEpisode) })
            : null
        if (key && key in state.trackers) {
          delete state.trackers[key]
          changed = true
        }
        if (ctxOrSeriesId in state.trackers) {
          const cur = state.trackers[ctxOrSeriesId]
          if (upToEpisode == null || (cur.episodeNumber ?? 0) <= Math.floor(upToEpisode)) {
            delete state.trackers[ctxOrSeriesId]
            changed = true
          }
        }
      }
      if (changed) persist()
    },

    pendingCount(): number {
      return Object.keys(state.playheads).length + Object.keys(state.trackers).length
    },

    snapshot(): PendingSyncState {
      return {
        playheads: { ...state.playheads },
        trackers: { ...state.trackers }
      }
    },

    async flush(): Promise<{ synced: number; remaining: number }> {
      if (flushing || this.pendingCount() === 0) {
        return { synced: 0, remaining: this.pendingCount() }
      }
      flushing = true
      let synced = 0
      try {
        for (const [contentId, entry] of Object.entries({ ...state.playheads })) {
          const ok = await deps.pushPlayhead(contentId, entry.playhead).catch(() => false)
          if (ok) {
            // Only remove if no newer playhead arrived while the request was in flight.
            if (state.playheads[contentId]?.updatedAt === entry.updatedAt) {
              delete state.playheads[contentId]
            }
            synced++
          }
        }
        // Flush tracker syncs chronologically by actual watchedAt so start/finish dates and
        // season/cour completions land in exact viewing order.
        const trackerEntries = Object.entries({ ...state.trackers }).sort(
          ([, a], [, b]) => (a.watchedAt || a.updatedAt) - (b.watchedAt || b.updatedAt) || a.updatedAt - b.updatedAt
        )
        for (const [key, entry] of trackerEntries) {
          const ok = await deps.pushTracker(entry).catch(() => false)
          if (ok) {
            if (state.trackers[key]?.updatedAt === entry.updatedAt) {
              delete state.trackers[key]
            }
            synced++
          }
        }
        if (synced > 0) {
          persist()
          log('[sync-queue] flushed', synced, 'item(s), remaining:', this.pendingCount())
        }
        return { synced, remaining: this.pendingCount() }
      } finally {
        flushing = false
      }
    }
  }
}

export type SyncQueue = ReturnType<typeof createSyncQueue>

let singleton: SyncQueue | null = null
let timer: ReturnType<typeof setInterval> | null = null

export function initSyncQueue(handlers: {
  pushPlayhead: (contentId: string, playhead: number) => Promise<boolean>
  pushTracker: (entry: QueuedTrackerEntry) => Promise<boolean>
}): SyncQueue {
  if (singleton) return singleton
  const file = path.join(app.getPath('userData'), 'pending-sync.json')
  singleton = createSyncQueue({
    load: () => {
      try {
        return JSON.parse(readFileSync(file, 'utf8'))
      } catch {
        return emptyState()
      }
    },
    save: (state) => {
      writeFileSync(file, JSON.stringify(state))
    },
    pushPlayhead: handlers.pushPlayhead,
    pushTracker: handlers.pushTracker,
    log: (...a) => console.log(...a)
  })
  // Periodic retry only runs network calls when items are actually queued.
  if (!timer) {
    timer = setInterval(() => {
      if (singleton && singleton.pendingCount() > 0) void singleton.flush()
    }, 120_000)
    timer.unref?.()
  }
  return singleton
}

export function getSyncQueue(): SyncQueue | null {
  return singleton
}

export function flushSyncQueue(): void {
  if (singleton && singleton.pendingCount() > 0) void singleton.flush()
}
