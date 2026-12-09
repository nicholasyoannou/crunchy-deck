import { writable, get } from 'svelte/store'
import type { CrEpisode, CrSeason, CrSeriesInfo } from '$lib/api/types'

export interface EpisodeOptionsState {
  open: boolean
  mode: 'episode' | 'series' | 'info'
  subview: 'main' | 'lists'
  episode: CrEpisode | null
  seriesId: string
  seriesTitle: string
  seriesInfo: CrSeriesInfo | null
  seasonNumber: number | null
  seasonEpisodes: CrEpisode[]
  seasons: CrSeason[]
  inWatchlist: boolean | null
  returnFocusId: string | null
  onPlay: ((epId: string, t?: number) => void) | null
  onToggleWatchlist: (() => Promise<boolean | null> | void) | null
  /** mode 'series': the trailers the series page has already found (null: none, or not found yet), so the
   *  Watch trailer row is there from the start or not at all, never popping in while the D-pad moves. */
  trailer: SeriesTrailer | null
  seasonTrailer: SeriesTrailer | null // the selected later season's own
  /** mode 'info': a heading, a short text and a QR code to a web page, for reading on a phone. */
  info: { eyebrow: string; title: string; text: string; url: string } | null
}

const CLOSED: EpisodeOptionsState = {
  open: false,
  mode: 'episode',
  subview: 'main',
  episode: null,
  seriesId: '',
  seriesTitle: '',
  seriesInfo: null,
  seasonNumber: null,
  seasonEpisodes: [],
  seasons: [],
  inWatchlist: null,
  trailer: null,
  seasonTrailer: null,
  returnFocusId: null,
  onPlay: null,
  onToggleWatchlist: null,
  info: null
}

export const episodeOptions = writable<EpisodeOptionsState>(CLOSED)

export function openEpisodeOptions(params: {
  episode: CrEpisode
  seriesId: string
  seriesTitle: string
  seasonNumber: number | null
  seasonEpisodes: CrEpisode[]
  returnFocusId: string | null
  onPlay: ((epId: string, t?: number) => void) | null
}): void {
  episodeOptions.set({
    ...CLOSED,
    open: true,
    mode: 'episode',
    ...params
  })
}

export function openSeriesOptions(params: {
  seriesId: string
  seriesTitle: string
  seriesInfo?: CrSeriesInfo | null
  seasons: CrSeason[]
  seasonNumber: number | null
  seasonEpisodes: CrEpisode[]
  inWatchlist: boolean | null
  returnFocusId: string | null
  onToggleWatchlist: (() => Promise<boolean | null> | void) | null
  trailer: SeriesTrailer | null
  seasonTrailer: SeriesTrailer | null
}): void {
  episodeOptions.set({
    ...CLOSED,
    open: true,
    mode: 'series',
    ...params
  })
}

export function openInfoSheet(info: NonNullable<EpisodeOptionsState['info']>, returnFocusId: string | null): void {
  episodeOptions.set({ ...CLOSED, open: true, mode: 'info', info, returnFocusId })
}

export function setOptionsSubview(subview: 'main' | 'lists'): void {
  episodeOptions.update((s) => (s.open ? { ...s, subview } : s))
}

export function setOptionsWatchlist(inWatchlist: boolean | null): void {
  episodeOptions.update((s) => (s.open ? { ...s, inWatchlist } : s))
}

export function backEpisodeOptions(): void {
  const cur = get(episodeOptions)
  if (!cur.open) return
  if (cur.subview !== 'main') {
    episodeOptions.update((s) => ({ ...s, subview: 'main' }))
    return
  }
  closeEpisodeOptions()
}

export function closeEpisodeOptions(): void {
  const prev = get(episodeOptions)
  episodeOptions.set(CLOSED)
  if (prev.returnFocusId) {
    const id = prev.returnFocusId
    requestAnimationFrame(() => document.getElementById(id)?.focus())
  }
}

export function isEpisodeOptionsOpen(): boolean {
  return get(episodeOptions).open
}
