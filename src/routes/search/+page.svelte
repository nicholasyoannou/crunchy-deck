<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte'
  import { page } from '$app/stores'
  import { goto, beforeNavigate } from '$app/navigation'
  import type { CrItem } from '$lib/api/types'
  import { mapItems } from '$lib/api/map'
  import { authGuard } from '$lib/api/guard'
  import { pageKey, readBackPageState, restorePageView, savePageState } from '$lib/nav/pageState'
  import PosterGrid from '$lib/ui/PosterGrid.svelte'
  import OnScreenKeyboard from '$lib/ui/OnScreenKeyboard.svelte'

  type SearchSaved = { query: string; items: CrItem[]; phase: 'idle' | 'ready' }
  const stateKey = pageKey($page.url)
  let query = $state('')
  let items: CrItem[] = $state([])
  let phase: 'idle' | 'searching' | 'ready' | 'error' = $state('idle')
  let error = $state('')
  let timer: ReturnType<typeof setTimeout> | undefined
  let seq = 0 // guards against out-of-order responses overwriting a newer query
  // Steam launch -> rely on the Steam OSK over the native field; bare launch -> in-app keyboard.
  let useOSK = $state(false)
  let editingSearch = $state(false)
  let mounted = true
  let scroller: HTMLElement | undefined = $state()
  let lastFocusedId: string | null = null
  let cancelRestore: (() => void) | null = null

  let inputEl: HTMLInputElement | undefined = $state()

  function persistState() {
    if (!scroller?.isConnected || (phase !== 'ready' && !query.trim())) return
    savePageState<SearchSaved>(stateKey, {
      scrollTop: scroller.scrollTop,
      focusedId: lastFocusedId,
      data: { query, items, phase: phase === 'ready' ? 'ready' : 'idle' }
    })
  }

  beforeNavigate(() => {
    persistState()
  })

  function onFocusIn(e: FocusEvent) {
    const t = e.target as HTMLElement | null
    if (t?.id && t.id !== 'app-content') lastFocusedId = t.id
  }

  function beginEditSearch() {
    editingSearch = true
    requestAnimationFrame(() => {
      if (inputEl) {
        inputEl.focus()
        const end = inputEl.value.length
        inputEl.setSelectionRange?.(end, end)
      }
    })
  }

  function finishEditSearch(refocusButton = true) {
    if (document.activeElement === inputEl) inputEl?.blur()
    editingSearch = false
    if (refocusButton) {
      requestAnimationFrame(() => document.getElementById('search-input-btn')?.focus())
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
    useOSK = !window.cr.steam
    const saved = readBackPageState<SearchSaved>(stateKey)
    if (saved?.data && (saved.data.query || saved.data.items.length)) {
      query = saved.data.query
      items = saved.data.items
      phase = saved.data.phase
      lastFocusedId = saved.focusedId
      await tick()
      if (!mounted) return
      cancelRestore = restorePageView(() => scroller, saved, () => mounted, items.length ? 'search-0' : 'search-input-btn')
      return
    }
    if (useOSK) {
      // Bare launch: land on the in-app keyboard so typing starts immediately.
      requestAnimationFrame(() => document.getElementById('key-1-0')?.focus())
    } else {
      // Steam launch: open the native input once on entry; once dismissed it collapses to a Press-A button.
      beginEditSearch()
    }
  })

  onDestroy(() => {
    mounted = false
    cancelRestore?.()
    clearTimeout(timer)
    persistState()
    if (document.activeElement === inputEl) inputEl?.blur()
  })

  // Called both by the on-screen keyboard and a physical keyboard typing in the box.
  function onQuery(v: string) {
    query = v
    clearTimeout(timer)
    const q = query.trim()
    if (!q) {
      items = []
      phase = 'idle'
      return
    }
    timer = setTimeout(() => runSearch(q), 250)
  }

  async function runSearch(q: string) {
    const mine = ++seq
    phase = 'searching'
    const res = await window.cr.api.search(q)
    if (mine !== seq) return // a newer keystroke already superseded this query
    if (!res.ok) {
      if (authGuard(res)) return
      phase = 'error'
      error = res.error
      return
    }
    items = mapItems(res.data)
    phase = 'ready'
  }
</script>

<div bind:this={scroller} onfocusin={onFocusIn} onscroll={persistState} class="h-screen overflow-y-auto px-10 py-8">
  <!-- query field — Press-A-to-edit button on Steam once dismissed so navigation never re-opens OSK -->
  <div class="mb-4 flex items-center gap-3">
    <span class="text-lg text-white/40">🔍</span>
    {#if useOSK || editingSearch}
      <input
        id="search-input"
        bind:this={inputEl}
        data-focusable
        data-focus-self
        bind:value={query}
        oninput={() => onQuery(query)}
        onblur={() => {
          if (!useOSK) {
            editingSearch = false
            requestAnimationFrame(() => {
              if (!document.activeElement || document.activeElement === document.body) {
                document.getElementById('search-input-btn')?.focus()
              }
            })
          }
        }}
        onkeydown={(e) => {
          if (!useOSK && (e.key === 'Enter' || e.key === 'Escape')) {
            e.preventDefault()
            finishEditSearch(true)
          }
        }}
        placeholder="Search series and movies…"
        class="w-full max-w-xl rounded-card bg-surface-2 px-4 py-3 text-lg outline-none ring-2 ring-transparent select:ring-brand"
      />
    {:else}
      <button
        id="search-input-btn"
        type="button"
        data-focusable
        data-focus-self
        onclick={beginEditSearch}
        class="group flex w-full max-w-xl items-center justify-between gap-3 rounded-card bg-surface-2 px-4 py-3 text-left text-lg outline-none ring-2 ring-transparent transition select:ring-brand"
      >
        <span class="truncate {query ? 'text-white' : 'text-white/35'}">{query || 'Search series and movies…'}</span>
        <span class="shrink-0 text-xs font-bold text-brand opacity-0 transition group-select:opacity-100">
          Press A to search
        </span>
      </button>
    {/if}
  </div>

  {#if useOSK}
    <div class="mb-6 max-w-xl">
      <OnScreenKeyboard value={query} onchange={onQuery} />
    </div>
  {/if}

  {#if phase === 'error'}
    <p class="text-sm text-white/50">{error}</p>
  {:else if phase === 'idle'}
    <p class="text-sm text-white/40">Type to search Crunchyroll.</p>
  {:else if phase === 'ready' && items.length === 0}
    <p class="text-sm text-white/50">No results for “{query}”.</p>
  {:else}
    <PosterGrid {items} loading={phase === 'searching'} idPrefix="search" />
  {/if}
</div>
