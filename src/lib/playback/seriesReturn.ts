import { writable } from 'svelte/store'

// The episode last open in the player, so its series page (reached with Back, View, or Episodes) opens on that
// season with the episode selected. Set by the player, taken once by the next series page when enabled.
export type SeriesSpot = { seriesId: string; season: number | null; episode: number | null }

const RETURN_KEY = 'cr.returnToEpisode'

export function getReturnToEpisode(): boolean {
  try {
    return typeof localStorage === 'undefined' || localStorage.getItem(RETURN_KEY) !== '0'
  } catch {
    return true
  }
}

export const returnToEpisode = writable(getReturnToEpisode())

export function setReturnToEpisode(on: boolean): void {
  try {
    if (on) localStorage.removeItem(RETURN_KEY)
    else localStorage.setItem(RETURN_KEY, '0')
  } catch {
    /* ignore storage quota / private mode */
  }
  returnToEpisode.set(on)
}

let spot: SeriesSpot | null = null

export function setSeriesReturn(s: SeriesSpot): void {
  spot = s
}

export function takeSeriesReturn(seriesId: string): SeriesSpot | null {
  const hit = spot?.seriesId === seriesId ? spot : null
  spot = null
  return getReturnToEpisode() ? hit : null
}
