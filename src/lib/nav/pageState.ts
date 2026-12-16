// In-memory per-URL view state (scroll position, focused element ID, and optional page data)
// restored when navigating Back (popstate) from a deeper page such as /series/[id].
// Fresh forward navigations ignore saved state and start cleanly at the top.

export interface PageState<T = unknown> {
  scrollTop: number
  focusedId: string | null
  data?: T
}

const MAX_ENTRIES = 24
const store = new Map<string, PageState<any>>()
let backNav = false

/** Called from root +layout.svelte `beforeNavigate` so pages know on mount if reached via Back. */
export function markNavigation(type: string | null | undefined): void {
  backNav = type === 'popstate'
}

export function isBackNavigation(): boolean {
  return backNav
}

export function pageKey(url: URL): string {
  return `${url.pathname}${url.search}`
}

export function savePageState<T>(key: string, state: PageState<T>): void {
  store.delete(key)
  store.set(key, state)
  while (store.size > MAX_ENTRIES) {
    const oldest = store.keys().next().value
    if (oldest !== undefined) store.delete(oldest)
    else break
  }
}

/** Returns the saved state for `key` only when arriving via Back (popstate); otherwise clears stale state. */
export function readBackPageState<T>(key: string): PageState<T> | null {
  if (!backNav) {
    store.delete(key)
    return null
  }
  return (store.get(key) as PageState<T> | undefined) ?? null
}

export function clearPageStates(): void {
  store.clear()
  backNav = false
}

/** Restores vertical scroll and focus target once the DOM paints, without stealing focus from overlays. */
export function restorePageView(
  getScroller: () => HTMLElement | undefined | null,
  saved: Pick<PageState, 'scrollTop' | 'focusedId'>,
  isAlive: () => boolean,
  fallbackId?: string
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null
  let raf1 = 0
  let raf2 = 0
  let cancelled = false

  const applyScroll = () => {
    const s = getScroller()
    if (s && saved.scrollTop > 0) s.scrollTop = saved.scrollTop
  }

  const focusNow = (attemptsLeft: number) => {
    if (cancelled || !isAlive()) return
    const root = document.getElementById('app-content')
    if (root?.hasAttribute('inert')) return
    applyScroll()
    const target =
      (saved.focusedId ? document.getElementById(saved.focusedId) : null) ??
      (attemptsLeft <= 0
        ? (fallbackId ? document.getElementById(fallbackId) : null) ??
          document.querySelector<HTMLElement>('#app-content [data-focusable]')
        : null)
    if (target) {
      target.focus({ preventScroll: true })
      const s = getScroller()
      if (s) {
        const sr = s.getBoundingClientRect()
        const tr = target.getBoundingClientRect()
        if (tr.bottom < sr.top || tr.top > sr.bottom) {
          target.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' as ScrollBehavior })
        }
      }
      return
    }
    if (attemptsLeft > 0) {
      timer = setTimeout(() => focusNow(attemptsLeft - 1), 40)
    }
  }

  applyScroll()
  raf1 = requestAnimationFrame(() => {
    if (cancelled || !isAlive()) return
    applyScroll()
    raf2 = requestAnimationFrame(() => focusNow(saved.focusedId ? 8 : 0))
  })

  return () => {
    cancelled = true
    if (raf1) cancelAnimationFrame(raf1)
    if (raf2) cancelAnimationFrame(raf2)
    if (timer) clearTimeout(timer)
  }
}
