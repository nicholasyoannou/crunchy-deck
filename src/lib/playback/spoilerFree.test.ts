import { describe, it, expect, beforeEach } from 'vitest'
import { get } from 'svelte/store'
import { setCurrentProfile } from '$lib/api/profileStore'
import {
  spoilerFree,
  getSpoilerFree,
  setSpoilerFree,
  shouldHideEpisodeDetails,
  episodeFallbackTitle
} from './spoilerFree'

describe('spoilerFree', () => {
  beforeEach(() => {
    const store = new Map<string, string>()
    ;(globalThis as any).localStorage = {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => {
        store.set(k, v)
      },
      removeItem: (k: string) => {
        store.delete(k)
      }
    }
    setCurrentProfile({ profile_id: 'p-main', profile_name: 'Main' })
  })

  it('is disabled by default and stores settings per profile', () => {
    expect(get(spoilerFree)).toBe(false)
    expect(getSpoilerFree('p-main')).toBe(false)

    setSpoilerFree(true)
    expect(get(spoilerFree)).toBe(true)
    expect(getSpoilerFree('p-main')).toBe(true)
    expect(getSpoilerFree('p-sub')).toBe(false)

    // Switching to another profile immediately switches reactive state to that profile's value
    setCurrentProfile({ profile_id: 'p-sub', profile_name: 'Sub' })
    expect(get(spoilerFree)).toBe(false)

    // Switching back restores main profile's enabled state
    setCurrentProfile({ profile_id: 'p-main', profile_name: 'Main' })
    expect(get(spoilerFree)).toBe(true)

    setSpoilerFree(false)
    expect(get(spoilerFree)).toBe(false)
  })

  it('hides titles and descriptions only for unwatched episodes when enabled', () => {
    expect(shouldHideEpisodeDetails({ watched: false }, false)).toBe(false)
    expect(shouldHideEpisodeDetails({ watched: false }, true)).toBe(true)
    expect(shouldHideEpisodeDetails({ watched: true }, true)).toBe(false)
    expect(episodeFallbackTitle({ episodeNumber: 7 })).toBe('Episode 7')
    expect(episodeFallbackTitle({ episodeNumber: null })).toBe('Episode')
  })
})
