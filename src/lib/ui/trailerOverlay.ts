import { writable, get } from 'svelte/store'

export interface TrailerOverlayState {
  open: boolean
  title: string
  channel: string
  videoId: string
  url: string
  returnFocusId: string | null
}

const CLOSED: TrailerOverlayState = {
  open: false,
  title: '',
  channel: '',
  videoId: '',
  url: '',
  returnFocusId: null
}

export const trailerOverlay = writable<TrailerOverlayState>(CLOSED)

export function openTrailerOverlay(params: {
  title: string
  channel?: string
  videoId: string
  url: string
  returnFocusId?: string | null
}): void {
  trailerOverlay.set({
    open: true,
    title: params.title,
    channel: params.channel ?? '',
    videoId: params.videoId,
    url: params.url,
    returnFocusId: params.returnFocusId ?? null
  })
}

export function closeTrailerOverlay(): void {
  const prev = get(trailerOverlay)
  trailerOverlay.set(CLOSED)
  if (prev.returnFocusId) {
    const id = prev.returnFocusId
    requestAnimationFrame(() => document.getElementById(id)?.focus())
  }
}

export function isTrailerOpen(): boolean {
  return get(trailerOverlay).open
}
