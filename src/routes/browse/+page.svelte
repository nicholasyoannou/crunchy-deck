<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte'
  import { page } from '$app/stores'
  import { goto, beforeNavigate } from '$app/navigation'
  import type { CrItem } from '$lib/api/types'
  import { mapItems } from '$lib/api/map'
  import { authGuard } from '$lib/api/guard'
  import { pageKey, readBackPageState, restorePageView, savePageState } from '$lib/nav/pageState'
  import PosterGrid from '$lib/ui/PosterGrid.svelte'

  const N = 24
  const SORTS = [
    { key: 'popularity', label: 'Popular' },
    { key: 'newly_added', label: 'Newest' },
    { key: 'alphabetical', label: 'A–Z' }
  ]

  // Categories / Seasons deep-link in via these query params (locked design decision).
  const categories = $page.url.searchParams.get('categories') ?? undefined
  const seasonalTag = $page.url.searchParams.get('seasonal_tag') ?? undefined
  const heading = $page.url.searchParams.get('title') ?? 'Browse'

  type BrowseSaved = { sort: string; items: CrItem[]; start: number; hasMore: boolean }
  const stateKey = pageKey($page.url)
  let sort = $state('popularity')
  let items: CrItem[] = $state([])
  let phase: 'loading' | 'ready' | 'empty' | 'error' = $state('loading')
  let error = $state('')
  let start = 0
  let hasMore = $state(false)
  let loadingMore = $state(false)
  let mounted = true
  let fetchReq = 0
  let scroller: HTMLElement | undefined = $state()
  let lastFocusedId: string | null = null
  let cancelRestore: (() => void) | null = null

  function persistState() {
    if (phase !== 'ready' || !scroller?.isConnected) return
    savePageState<BrowseSaved>(stateKey, {
      scrollTop: scroller.scrollTop,
      focusedId: lastFocusedId,
      data: { sort, items, start, hasMore }
    })
  }

  beforeNavigate(() => {
    persistState()
  })

  function onFocusIn(e: FocusEvent) {
    const t = e.target as HTMLElement | null
    if (t?.id && t.id !== 'app-content') lastFocusedId = t.id
  }

  function focusIfIdle() {
    requestAnimationFrame(() => {
      if (!mounted) return
      const root = document.getElementById('app-content')
      if (root?.hasAttribute('inert')) return
      const a = document.activeElement
      if (!a || a === document.body || a === root) {
        document.querySelector<HTMLElement>('#app-content [data-focusable]')?.focus()
      }
    })
  }

  async function fetchPage(reset: boolean) {
    const req = ++fetchReq
    if (reset) {
      start = 0
      items = []
      phase = 'loading'
    } else {
      loadingMore = true
    }
    const res = await window.cr.api.browse({ sortBy: sort, categories, seasonalTag, n: N, start })
    if (!mounted || req !== fetchReq) return
    if (!res.ok) {
      loadingMore = false
      if (authGuard(res)) return
      phase = 'error'
      error = res.error
      return
    }
    const mapped = mapItems(res.data)
    items = reset ? mapped : [...items, ...mapped]
    hasMore = mapped.length >= N
    start += mapped.length
    phase = items.length ? 'ready' : 'empty'
    loadingMore = false
  }

  function changeSort(k: string) {
    if (k === sort) return
    sort = k
    fetchPage(true)
  }

  // Auto-load the next page as the user nears the bottom (controller scroll triggers this too,
  // since moving focus down scrolls the container).
  function onScroll(e: Event) {
    persistState()
    if (phase !== 'ready' || !hasMore || loadingMore) return
    const el = e.currentTarget as HTMLElement
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - 700) fetchPage(false)
  }

  onMount(() => {
    mounted = true
    void init()
    return () => {
      mounted = false
    }
  })

  onDestroy(() => {
    cancelRestore?.()
    persistState()
  })

  async function init() {
    if (!window.cr) {
      phase = 'error'
      error = 'Preload bridge unavailable.'
      return
    }
    const s = await window.cr.auth.status()
    if (!mounted) return
    if (!s.ok || !s.data.authenticated) {
      goto('/login')
      return
    }
    const saved = readBackPageState<BrowseSaved>(stateKey)
    if (saved?.data?.items.length) {
      sort = saved.data.sort
      items = saved.data.items
      start = saved.data.start
      hasMore = saved.data.hasMore
      lastFocusedId = saved.focusedId
      phase = 'ready'
      await tick()
      if (!mounted) return
      cancelRestore = restorePageView(() => scroller, saved, () => mounted, 'browse-0')
      return
    }
    // Sort chips are already rendered while posters load; focus immediately and never steal focus if moved.
    focusIfIdle()
    await fetchPage(true)
    if (!mounted) return
    focusIfIdle()
  }
</script>

<div bind:this={scroller} onfocusin={onFocusIn} class="h-screen overflow-y-auto px-10 py-8" onscroll={onScroll}>
  <div class="mb-5 flex items-center gap-3">
    <h1 class="text-2xl font-black">{heading}</h1>
    <div class="ml-auto flex gap-2">
      {#each SORTS as s, i}
        <button
          id={`sort-${i}`}
          data-focusable
          data-focus-self
          onclick={() => changeSort(s.key)}
          class="rounded-full px-4 py-1.5 text-sm font-semibold outline-none transition select:ring-2 select:ring-brand {s.key ===
          sort
            ? 'bg-brand text-black'
            : 'bg-surface-2 text-white/80'}">{s.label}</button
        >
      {/each}
    </div>
  </div>

  {#if phase === 'error'}
    <p class="text-sm text-white/50">{error}</p>
  {:else if phase === 'empty'}
    <p class="text-sm text-white/50">Nothing to show here.</p>
  {:else}
    <PosterGrid {items} loading={phase === 'loading'} idPrefix="browse" />
    {#if loadingMore}
      <p class="mt-8 text-center text-sm text-white/40">Loading more…</p>
    {/if}
  {/if}
</div>
