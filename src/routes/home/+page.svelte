<script lang="ts">
  import { onMount } from 'svelte'
  import { goto } from '$app/navigation'
  import type { CrBanner, CrRowDescriptor } from '$lib/api/types'
  import { getHome } from '$lib/api/homeStore'
  import { authGuard } from '$lib/api/guard'
  import Row from '$lib/ui/Row.svelte'
  import HeroBanner from '$lib/ui/HeroBanner.svelte'
  import SkeletonCard from '$lib/ui/SkeletonCard.svelte'

  const INITIAL_ROWS = 6
  const ROW_BATCH = 5

  let phase: 'loading' | 'ready' | 'error' = $state('loading')
  let banners: CrBanner[] = $state([])
  let rows: CrRowDescriptor[] = $state([])
  let visibleCount = $state(INITIAL_ROWS)
  let error = $state('')
  let scroller: HTMLElement | undefined = $state()
  let sentinel: HTMLElement | undefined = $state()

  const visibleRows = $derived(rows.slice(0, visibleCount))
  const hasMore = $derived(visibleCount < rows.length)

  function loadMoreRows() {
    if (visibleCount < rows.length) {
      visibleCount = Math.min(rows.length, visibleCount + ROW_BATCH)
    }
  }

  onMount(async () => {
    if (!window.cr) {
      phase = 'error'
      error = 'Preload bridge unavailable (window.cr missing).'
      return
    }
    const s = await window.cr.auth.status()
    if (!s.ok || !s.data.authenticated) {
      goto('/login')
      return
    }
    const r = await getHome() // shell only — usually resolved from the splash prefetch
    if (!r.ok) {
      if (authGuard(r)) return
      phase = 'error'
      error = r.error
      return
    }
    banners = r.banners
    rows = r.rows
    visibleCount = Math.min(r.rows.length, INITIAL_ROWS)
    phase = 'ready'
    // Leave focus on nothing so the hero carousel auto-advances. The first D-pad press resolves by
    // intent (commands.ts homeIntent): up -> hero, down -> Continue Watching, left -> menu.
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
  <div bind:this={scroller} onfocusin={onFocusIn} class="h-screen overflow-y-auto">
    <HeroBanner {banners} />
    <div class="px-10 pb-10">
      {#each visibleRows as row, i (row.title + (row.link ?? ''))}
        <Row {row} index={i} />
      {/each}
      {#if hasMore}
        <div bind:this={sentinel} class="py-4">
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
