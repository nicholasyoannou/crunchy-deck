import { describe, it, expect } from 'vitest'
import {
  emptyTrackerStore,
  parseTrackerStore,
  resolveBucket,
  switchTrackerScope
} from './trackerStore.js'

describe('trackerStore', () => {
  it('defaults new stores to per-profile scope and isolates buckets by profile ID', () => {
    const store = emptyTrackerStore()
    expect(store.scope).toBe('profile')

    const { bucket: p1 } = resolveBucket(store, { profileId: 'main-1', primaryProfileId: 'main-1' })
    p1.anilistToken = 'tok-main'
    p1.anilistUser = 'MainUser'
    p1.trackedAniList['S1'] = { anilistId: 101 }

    const { bucket: p2 } = resolveBucket(store, { profileId: 'sub-2', primaryProfileId: 'main-1' })
    expect(p2.anilistToken).toBeUndefined()
    expect(p2.trackedAniList['S1']).toBeUndefined()

    p2.malToken = 'tok-sub'
    expect(resolveBucket(store, { profileId: 'main-1', primaryProfileId: 'main-1' }).bucket.malToken).toBeUndefined()
    expect(resolveBucket(store, { profileId: 'sub-2', primaryProfileId: 'main-1' }).bucket.malToken).toBe('tok-sub')
  })

  it('migrates legacy v1 flat tracker config to the primary profile without losing pairings', () => {
    const { store, migrated } = parseTrackerStore({
      anilistToken: 'legacy-al',
      anilistUser: 'Nicho',
      trackedAniList: { SERIES1: { anilistId: 42, lastEp: 5 } },
      trackedMal: {}
    })
    expect(migrated).toBe(true)
    expect(store.scope).toBe('profile')

    const { bucket: sub } = resolveBucket(store, { profileId: 'sub-2', primaryProfileId: 'main-1' })
    expect(sub.anilistToken).toBeUndefined()

    const { bucket: main } = resolveBucket(store, { profileId: 'main-1', primaryProfileId: 'main-1' })
    expect(main.anilistToken).toBe('legacy-al')
    expect(main.anilistUser).toBe('Nicho')
    expect(main.trackedAniList['SERIES1']?.lastEp).toBe(5)
    expect(store.legacyBucket).toBeUndefined()
  })

  it('carries over main profile pairings when toggling to whole-account and shares across profiles', () => {
    const store = emptyTrackerStore()
    const { bucket: main } = resolveBucket(store, { profileId: 'main-1', primaryProfileId: 'main-1' })
    main.anilistToken = 'tok-main'
    main.anilistUser = 'Nicho'
    main.trackedAniList['G1'] = { anilistId: 777 }

    switchTrackerScope(store, 'account', 'main-1')
    expect(store.scope).toBe('account')

    const { bucket: subInAccount } = resolveBucket(store, { profileId: 'sub-2', primaryProfileId: 'main-1' })
    expect(subInAccount.anilistToken).toBe('tok-main')
    expect(subInAccount.trackedAniList['G1']?.anilistId).toBe(777)

    // Switching back to per-profile keeps sub-profile separate again
    switchTrackerScope(store, 'profile', 'main-1')
    expect(resolveBucket(store, { profileId: 'sub-2', primaryProfileId: 'main-1' }).bucket.anilistToken).toBeUndefined()
    expect(resolveBucket(store, { profileId: 'main-1', primaryProfileId: 'main-1' }).bucket.anilistToken).toBe('tok-main')
  })
})
