import { beforeEach, describe, expect, it } from 'vitest'
import { get } from 'svelte/store'
import {
  getReturnToEpisode,
  returnToEpisode,
  setReturnToEpisode,
  setSeriesReturn,
  takeSeriesReturn
} from './seriesReturn'

describe('seriesReturn', () => {
  beforeEach(() => {
    const map = new Map<string, string>()
    ;(globalThis as any).localStorage = {
      getItem: (k: string) => map.get(k) ?? null,
      setItem: (k: string, v: string) => {
        map.set(k, String(v))
      },
      removeItem: (k: string) => {
        map.delete(k)
      }
    }
    setReturnToEpisode(true)
  })

  it('defaults to enabled and returns the stored spot once', () => {
    expect(getReturnToEpisode()).toBe(true)
    expect(get(returnToEpisode)).toBe(true)

    setSeriesReturn({ seriesId: 'SER1', season: 2, episode: 5 })
    expect(takeSeriesReturn('SER1')).toEqual({ seriesId: 'SER1', season: 2, episode: 5 })
    expect(takeSeriesReturn('SER1')).toBeNull()
  })

  it('suppresses returning to the last episode when disabled', () => {
    setReturnToEpisode(false)
    expect(getReturnToEpisode()).toBe(false)
    expect(get(returnToEpisode)).toBe(false)

    setSeriesReturn({ seriesId: 'SER1', season: 2, episode: 5 })
    expect(takeSeriesReturn('SER1')).toBeNull()
  })
})
