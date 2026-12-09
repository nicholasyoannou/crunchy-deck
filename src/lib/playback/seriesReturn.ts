// The episode last open in the player, so its series page (reached with Back, or View from the player) opens on that
// season with the episode selected. Set by the player, taken once by the next series page.
export type SeriesSpot = { seriesId: string; season: number | null; episode: number | null }

let spot: SeriesSpot | null = null

export function setSeriesReturn(s: SeriesSpot): void {
  spot = s
}

export function takeSeriesReturn(seriesId: string): SeriesSpot | null {
  const hit = spot?.seriesId === seriesId ? spot : null
  spot = null
  return hit
}
