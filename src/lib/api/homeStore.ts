import type { CrBanner, CrItem, CrRowDescriptor } from './types'
import { mapBanners } from './map'
import { clearPageStates } from '$lib/nav/pageState'

export type HomeResult =
  | { ok: true; banners: CrBanner[]; rows: CrRowDescriptor[] }
  | { ok: false; error: string; authExpired?: boolean }

export interface HomeViewState {
  scrollTop: number
  visibleCount: number
  focusedId: string | null
  heroIndex: number
  rowScrollLeft: Record<string, number>
}

// Cached so the splash can kick off the (now lightweight) shell fetch DURING the intro;
// /home then awaits the same promise and renders instantly. Rows load lazily on scroll
// and cache their mapped items so pressing B back to /home restores the exact card & scroll.
let cache: Promise<HomeResult> | null = null
let resolvedCache: Extract<HomeResult, { ok: true }> | null = null
const rowCache = new Map<string, CrItem[]>()
let viewState: HomeViewState | null = null

export function rowCacheKey(row: CrRowDescriptor): string {
  return `${row.title}::${row.link ?? (row.ids ? row.ids.join(',') : '')}`
}

export function getCachedRow(row: CrRowDescriptor): CrItem[] | null {
  return rowCache.get(rowCacheKey(row)) ?? null
}

export function setCachedRow(row: CrRowDescriptor, items: CrItem[]): void {
  rowCache.set(rowCacheKey(row), items)
}

export function saveHomeState(patch: Partial<HomeViewState>): void {
  viewState = {
    scrollTop: patch.scrollTop ?? viewState?.scrollTop ?? 0,
    visibleCount: patch.visibleCount ?? viewState?.visibleCount ?? 0,
    focusedId: patch.focusedId !== undefined ? patch.focusedId : (viewState?.focusedId ?? null),
    heroIndex: patch.heroIndex ?? viewState?.heroIndex ?? 0,
    rowScrollLeft: patch.rowScrollLeft ?? viewState?.rowScrollLeft ?? {}
  }
}

export function getHomeState(): HomeViewState | null {
  return viewState
}

export function setRowScrollLeft(key: string, left: number): void {
  if (!viewState) {
    viewState = { scrollTop: 0, visibleCount: 0, focusedId: null, heroIndex: 0, rowScrollLeft: {} }
  }
  viewState.rowScrollLeft[key] = left
}

export function getRowScrollLeft(key: string): number {
  return viewState?.rowScrollLeft[key] ?? 0
}

async function load(): Promise<HomeResult> {
  if (!window.cr) return { ok: false, error: 'Preload bridge unavailable.' }
  const res = await window.cr.api.home() // locale defaults to the profile's display-language pref (setLocale)
  if (!res.ok) return { ok: false, error: res.error, authExpired: res.authExpired }
  const out: Extract<HomeResult, { ok: true }> = {
    ok: true,
    banners: mapBanners(res.data.feed, res.data.heroCards, res.data.heroItems),
    rows: res.data.rows
  }
  resolvedCache = out
  return out
}

export function getResolvedHome(): Extract<HomeResult, { ok: true }> | null {
  return resolvedCache
}

export function prefetchHome(): void {
  if (!cache) cache = load()
}

export function getHome(): Promise<HomeResult> {
  if (!cache) cache = load()
  return cache
}

export function clearHome(): void {
  cache = null
  resolvedCache = null
  rowCache.clear()
  viewState = null
  clearPageStates()
}
