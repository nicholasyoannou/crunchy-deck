<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte'
  import { page } from '$app/stores'
  import { goto, beforeNavigate } from '$app/navigation'
  import type { CrItem } from '$lib/api/types'
  import { mapItems } from '$lib/api/map'
  import { authGuard } from '$lib/api/guard'
  import { pageKey, readBackPageState, restorePageView, savePageState } from '$lib/nav/pageState'
  import PosterGrid from '$lib/ui/PosterGrid.svelte'

  type HistorySaved = { items: CrItem[] }
  const stateKey = pageKey($page.url)
  let phase: 'loading' | 'ready' | 'empty' | 'error' = $state('loading')
  let items: CrItem[] = $state([])
  let error = $state('')
  let mounted = true
  let scroller: HTMLElement | undefined = $state()
  let lastFocusedId: string | null = null
  let cancelRestore: (() => void) | null = null

  function persistState() {
    if (phase !== 'ready' || !scroller?.isConnected) return
    savePageState<HistorySaved>(stateKey, {
      scrollTop: scroller.scrollTop,
      focusedId: lastFocusedId,
      data: { items }
    })
  }

  beforeNavigate(() => {
    persistState()
  })

  function onFocusIn(e: FocusEvent) {
    const t = e.target as HTMLElement | null
    if (t?.id && t.id !== 'app-content') lastFocusedId = t.id
  }

  onMount(async () => {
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
    const saved = readBackPageState<HistorySaved>(stateKey)
    if (saved?.data?.items.length) {
      items = saved.data.items
      lastFocusedId = saved.focusedId
      phase = 'ready'
      await tick()
      if (!mounted) return
      cancelRestore = restorePageView(() => scroller, saved, () => mounted, 'hist-0')
      void window.cr.api.history().then((res) => {
        if (!mounted || !res.ok) return
        items = mapItems(res.data)
        phase = items.length ? 'ready' : 'empty'
      })
      return
    }
    const res = await window.cr.api.history()
    if (!mounted) return
    if (!res.ok) {
      if (authGuard(res)) return
      phase = 'error'
      error = res.error
      return
    }
    items = mapItems(res.data)
    phase = items.length ? 'ready' : 'empty'
    requestAnimationFrame(() =>
      document.querySelector<HTMLElement>('#app-content [data-focusable]')?.focus()
    )
  })

  onDestroy(() => {
    mounted = false
    cancelRestore?.()
    persistState()
  })
</script>

<div bind:this={scroller} onfocusin={onFocusIn} onscroll={persistState} class="h-screen overflow-y-auto px-10 py-8">
  <h1 class="mb-6 text-2xl font-black">Watch History</h1>
  {#if phase === 'error'}
    <p class="text-sm text-white/50">{error}</p>
  {:else if phase === 'empty'}
    <p class="text-sm text-white/50">Nothing watched yet.</p>
  {:else}
    <PosterGrid {items} loading={phase === 'loading'} idPrefix="hist" />
  {/if}
</div>
