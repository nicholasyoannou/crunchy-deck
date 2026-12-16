<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte'
  import { goto, beforeNavigate } from '$app/navigation'
  import type { CrBanner, CrRowDescriptor } from '$lib/api/types'
  import { getHome, getResolvedHome, getHomeState, saveHomeState } from '$lib/api/homeStore'
  import { restorePageView } from '$lib/nav/pageState'
  import { authGuard } from '$lib/api/guard'
  import Row from '$lib/ui/Row.svelte'
  import HeroBanner from '$lib/ui/HeroBanner.svelte'
  import SkeletonCard from '$lib/ui/SkeletonCard.svelte'

  const INITIAL_ROWS = 6
  const ROW_BATCH = 5

  // When returning to /home from a series, initialize synchronously from the cached feed so the
  // scroller and rows exist on frame 1 (no skeleton flash, no lost scroll/focus).
  const initialFeed = getResolvedHome()
  const initialSaved = initialFeed ? getHomeState() : null

  let phase: 'loading' | 'ready' | 'error' = $state(initialFeed ? 'ready' : 'loading')
  let banners: CrBanner[] = $state(initialFeed?.banners ?? [])
  let rows: CrRowDescriptor[] = $state(initialFeed?.rows ?? [])
  let visibleCount = $state(
    initialFeed
      ? Math.min(initialFeed.rows.length, Math.max(INITIAL_ROWS, initialSaved?.visibleCount ?? INITIAL_ROWS))
      : INITIAL_ROWS
  )
  let error = $state('')
  let scroller: HTMLElement | undefined = $state()
  let sentinel: HTMLElement | undefined = $state()
  let lastFocusedId: string | null = initialSaved?.focusedId ?? null
  let mounted = true
  let restoring = !!(initialSaved && (initialSaved.scrollTop > 0 || initialSaved.focusedId))
  let cancelRestore: (() => void) | null = null

  const visibleRows = $derived(rows.slice(0, visibleCount))
  const hasMore = $derived(visibleCount < rows.length)

  function loadMoreRows() {
    if (visibleCount < rows.length) {
      visibleCount = Math.min(rows.length, visibleCount + ROW_BATCH)
    }
  }

  function persistState() {
    if (phase !== 'ready' || restoring || !scroller?.isConnected) return
    const activeId = (document.activeElement as HTMLElement | null)?.id
    const focusedId = activeId && activeId !== 'app-content' && scroller.contains(document.activeElement) ? activeId : lastFocusedId
    saveHomeState({
      scrollTop: scroller.scrollTop,
      visibleCount,
      focusedId
    })
  }

  // Save BEFORE Svelte unmounts the DOM (in onDestroy `scroller` can already be detached with scrollTop === 0).
  beforeNavigate(() => {
    restoring = false
    persistState()
  })

  function runRestore(saved: { scrollTop: number; focusedId: string | null }) {
    restoring = true
    cancelRestore?.()
    cancelRestore = restorePageView(
      () => scroller,
      saved,
      () => mounted
    )
    // Release the restoring guard after the 2-frame scroll+focus restore settles.
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        restoring = false
      })
    )
  }

  onMount(async () => {
    if (!window.cr) {
      phase = 'error'
      error = 'Preload bridge unavailable (window.cr missing).'
      return
    }
    if (initialFeed) {
      if (initialSaved && (initialSaved.scrollTop > 0 || initialSaved.focusedId)) {
        await tick()
        if (!mounted) return
        runRestore(initialSaved)
      }
      // Verify auth silently without flashing a loading skeleton over the restored page.
      void window.cr.auth.status().then((s) => {
        if (mounted && (!s.ok || !s.data.authenticated)) goto('/login')
      })
      return
    }
    const s = await window.cr.auth.status()
    if (!mounted) return
    if (!s.ok || !s.data.authenticated) {
      goto('/login')
      return
    }
    const r = await getHome() // shell only — usually resolved from the splash prefetch
    if (!mounted) return
    if (!r.ok) {
      if (authGuard(r)) return
      phase = 'error'
      error = r.error
      return
    }
    const saved = getHomeState()
    banners = r.banners
    rows = r.rows
    visibleCount = Math.min(r.rows.length, Math.max(INITIAL_ROWS, saved?.visibleCount ?? INITIAL_ROWS))
    lastFocusedId = saved?.focusedId ?? null
    phase = 'ready'

    if (saved && (saved.scrollTop > 0 || saved.focusedId)) {
      await tick()
      if (!mounted) return
      runRestore(saved)
    }
    // Fresh launch (no saved state): leave focus on nothing so the hero carousel auto-advances.
    // The first D-pad press resolves by intent (commands.ts homeIntent).
  })

  onDestroy(() => {
    mounted = false
    cancelRestore?.()
    persistState()
  })

  // Reveal the next batch of rows as the user scrolls or D-pads near the bottom of the feed.
  $effect(() => {
    if (phase !== 'ready' || !hasMore || !sentinel || !scroller) return
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) loadMoreRows()
      },
      { root: scroller, rootMargin: '700px 0px' }
    )
    io.observe(sentinel)
    return () => io.disconnect()
  })

  function onFocusIn(e: FocusEvent) {
    const target = e.target as HTMLElement | null
    if (target?.id && target.id !== 'app-content') {
      lastFocusedId = target.id
    }
    const m = /^r(\d+)i/.exec(target?.id ?? '')
    if (m && Number(m[1]) >= visibleCount - 2) loadMoreRows()
  }
</script>

{#if phase === 'error'}
  <div class="grid h-screen place-items-center text-center">
    <div>
      <p class="mb-2 text-xl font-bold text-brand">Couldn't load Home</p>
      <p class="max-w-md text-sm text-white/50">{error}</p>
    </div>
  </div>
{:else if phase === 'loading'}
  <!-- shell skeleton (brief — the shell is prefetched during the intro) -->
  <div class="h-screen overflow-hidden p-10">
    <div class="shimmer mb-8 h-[42vh] rounded-card"></div>
    {#each Array(2) as _row}
      <section class="mb-8">
        <div class="shimmer mb-3 h-5 w-48 rounded"></div>
        <div class="flex gap-4 overflow-hidden">
          {#each Array(8) as _card}
            <SkeletonCard />
          {/each}
        </div>
      </section>
    {/each}
  </div>
{:else}
  <div bind:this={scroller} onfocusin={onFocusIn} onscroll={persistState} class="h-screen overflow-y-auto">
    <HeroBanner {banners} />
    <div class="px-10 pb-10">
      {#each visibleRows as row, i (row.title + (row.link ?? ''))}
        <Row {row} index={i} />
      {/each}
      {#if hasMore}
        <div bind:this={sentinel} data-loading-section class="py-4">
          <div class="shimmer mb-3 h-5 w-48 rounded"></div>
          <div class="flex gap-4 overflow-hidden">
            {#each Array(6) as _card}
              <SkeletonCard />
            {/each}
          </div>
        </div>
      {/if}
    </div>
  </div>
{/if}
