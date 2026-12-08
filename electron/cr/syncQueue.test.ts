import { describe, expect, it, vi } from 'vitest'
import { createSyncQueue, type PendingSyncState, type QueuedTrackerEntry } from './syncQueue.js'

describe('offline sync queue', () => {
  it('deduplicates playheads to latest and keys trackers per episode preserving earliest watchedAt', () => {
    let saved: PendingSyncState = { playheads: {}, trackers: {} }
    let t = 100
    const q = createSyncQueue({
      load: () => saved,
      save: (s) => (saved = JSON.parse(JSON.stringify(s))),
      pushPlayhead: vi.fn(async () => true),
      pushTracker: vi.fn(async () => true),
      now: () => ++t
    })

    const mon = Date.UTC(2026, 4, 11, 20, 0)
    const tue = Date.UTC(2026, 4, 12, 21, 0)
    const wed = Date.UTC(2026, 4, 13, 18, 0)

    q.enqueuePlayhead('EP1', 42.9)
    q.enqueuePlayhead('EP1', 125.4)
    q.enqueueTracker({ seriesId: 'SER1', seasonNumber: 1, episodeNumber: 12, watchedAt: mon })
    // Re-enqueuing same episode later must NOT clobber the earlier offline watch timestamp
    q.enqueueTracker({ seriesId: 'SER1', seasonNumber: 1, episodeNumber: 12, watchedAt: wed })
    // Watching next cour/season episode offline stays distinct so both cour completion & next cour start sync
    q.enqueueTracker({ seriesId: 'SER1', seasonNumber: 1, episodeNumber: 13, watchedAt: tue })

    expect(q.pendingCount()).toBe(3)
    expect(saved.playheads.EP1.playhead).toBe(125)
    expect(saved.trackers['SER1:s1:12'].watchedAt).toBe(mon)
    expect(saved.trackers['SER1:s1:13'].watchedAt).toBe(tue)
  })

  it('retains failed items while offline and flushes trackers chronologically on reconnect', async () => {
    let saved: PendingSyncState = { playheads: {}, trackers: {} }
    let online = false
    const pushedTrackers: QueuedTrackerEntry[] = []
    const pushPlayhead = vi.fn(async () => online)
    const pushTracker = vi.fn(async (entry: QueuedTrackerEntry) => {
      if (!online) return false
      pushedTrackers.push(entry)
      return true
    })
    const q = createSyncQueue({
      load: () => saved,
      save: (s) => (saved = JSON.parse(JSON.stringify(s))),
      pushPlayhead,
      pushTracker
    })

    const day1 = Date.UTC(2026, 4, 10, 19, 30)
    const day2 = Date.UTC(2026, 4, 11, 22, 15)

    q.enqueuePlayhead('EP1', 1420)
    // Enqueue day2 before day1 to prove flush sorts chronologically by watchedAt
    q.enqueueTracker({ seriesId: 'SER1', seasonNumber: 1, episodeNumber: 2, watchedAt: day2 })
    q.enqueueTracker({ seriesId: 'SER1', seasonNumber: 1, episodeNumber: 1, watchedAt: day1 })

    const offlineRes = await q.flush()
    expect(offlineRes).toEqual({ synced: 0, remaining: 3 })
    expect(q.pendingCount()).toBe(3)

    online = true
    const onlineRes = await q.flush()
    expect(onlineRes).toEqual({ synced: 3, remaining: 0 })
    expect(q.pendingCount()).toBe(0)
    expect(saved).toEqual({ playheads: {}, trackers: {} })
    expect(pushedTrackers.map((e) => [e.episodeNumber, e.watchedAt])).toEqual([
      [1, day1],
      [2, day2]
    ])
  })

  it('migrates legacy { episodeNumber, updatedAt } entries on load without losing watch time', async () => {
    const legacy = {
      playheads: {},
      trackers: {
        SER_OLD: { episodeNumber: 4, updatedAt: 1700000000000 }
      }
    } as unknown as PendingSyncState
    const pushed: QueuedTrackerEntry[] = []
    const q = createSyncQueue({
      load: () => legacy,
      save: () => {},
      pushPlayhead: vi.fn(async () => true),
      pushTracker: vi.fn(async (entry) => {
        pushed.push(entry)
        return true
      })
    })

    expect(q.pendingCount()).toBe(1)
    await q.flush()
    expect(pushed).toHaveLength(1)
    expect(pushed[0]).toMatchObject({
      seriesId: 'SER_OLD',
      episodeNumber: 4,
      watchedAt: 1700000000000
    })
  })

  it('keeps newer updates that arrive while a flush is in flight', async () => {
    let saved: PendingSyncState = { playheads: {}, trackers: {} }
    let t = 10
    let resolveFirst!: (ok: boolean) => void
    const pushPlayhead = vi.fn(
      () =>
        new Promise<boolean>((resolve) => {
          resolveFirst = resolve
        })
    )
    const q = createSyncQueue({
      load: () => saved,
      save: (s) => (saved = JSON.parse(JSON.stringify(s))),
      pushPlayhead,
      pushTracker: vi.fn(async () => true),
      now: () => ++t
    })

    q.enqueuePlayhead('EP1', 100)
    const flushing = q.flush()
    // User seeks further while flush is still in flight
    q.enqueuePlayhead('EP1', 400)
    resolveFirst(true)
    await flushing

    expect(q.snapshot().playheads.EP1.playhead).toBe(400)
    expect(q.pendingCount()).toBe(1)
  })
})
