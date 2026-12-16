<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte'
  import { goto, beforeNavigate, afterNavigate } from '$app/navigation'
  import { page } from '$app/stores'
  import type { CrItem } from '$lib/api/types'
  import { mapItems } from '$lib/api/map'
  import { authGuard } from '$lib/api/guard'
  import { pageKey, readBackPageState, restorePageView, savePageState } from '$lib/nav/pageState'
  import PosterGrid from '$lib/ui/PosterGrid.svelte'
  import OnScreenKeyboard from '$lib/ui/OnScreenKeyboard.svelte'
  import Icon from '$lib/ui/Icon.svelte'

  type WatchlistSaved = {
    wlItems: CrItem[]
    customLists: CustomList[]
    listItems: CrItem[]
    listId: string
  }

  let authed = $state(false)
  let error = $state('')
  let mounted = true
  let scroller: HTMLElement | undefined = $state()
  let lastFocusedId: string | null = null
  let cancelRestore: (() => void) | null = null

  // Watchlist tab state
  let wlPhase: 'loading' | 'ready' | 'empty' | 'error' = $state('loading')
  let wlItems: CrItem[] = $state([])

  // Crunchylists index state
  let listsPhase: 'idle' | 'loading' | 'ready' | 'empty' | 'error' = $state('idle')
  let customLists: CustomList[] = $state([])

  // Selected Crunchylist detail state
  let activeListIdLoaded = ''
  let listItemsPhase: 'idle' | 'loading' | 'ready' | 'empty' | 'error' = $state('idle')
  let listItems: CrItem[] = $state([])
  let listItemsError = $state('')
  let deleteArmed = $state(false)
  let deleting = $state(false)

  // Inline Create Crunchylist form
  let creatingOpen = $state(false)
  let newListTitle = $state('')
  let creatingBusy = $state(false)
  const useOSK = typeof window !== 'undefined' && !window.cr?.steam

  const tab = $derived<'watchlist' | 'lists'>($page.url.searchParams.get('tab') === 'lists' ? 'lists' : 'watchlist')
  const selectedListId = $derived($page.url.searchParams.get('list') ?? '')
  const activeList = $derived(customLists.find((l) => l.id === selectedListId) ?? null)

  function switchTab(next: 'watchlist' | 'lists') {
    creatingOpen = false
    deleteArmed = false
    if (next === 'watchlist') {
      goto('/watchlist', { replaceState: true })
    } else {
      goto('/watchlist?tab=lists', { replaceState: true })
    }
    requestAnimationFrame(() => {
      const target =
        next === 'lists'
          ? (customLists.length ? 'list-0' : 'list-new')
          : (wlItems.length ? 'wl-0' : 'tab-watchlist')
      document.getElementById(target)?.focus()
    })
  }

  function onListsTabEvent(e: Event) {
    if (selectedListId) return
    const dir = (e as CustomEvent<number>).detail
    if (dir < 0 && tab !== 'watchlist') switchTab('watchlist')
    else if (dir > 0 && tab !== 'lists') switchTab('lists')
  }

  function openList(list: CustomList) {
    deleteArmed = false
    goto(`/watchlist?tab=lists&list=${encodeURIComponent(list.id)}`)
  }

  function persistState(url: URL = $page.url) {
    if (!scroller?.isConnected || !authed) return
    savePageState<WatchlistSaved>(pageKey(url), {
      scrollTop: scroller.scrollTop,
      focusedId: lastFocusedId,
      data: { wlItems, customLists, listItems, listId: selectedListId }
    })
  }

  function onFocusIn(e: FocusEvent) {
    const t = e.target as HTMLElement | null
    if (t?.id && t.id !== 'app-content') lastFocusedId = t.id
  }

  beforeNavigate(({ from }) => {
    if (from?.url) persistState(from.url)
  })

  afterNavigate(({ type, to }) => {
    if (type !== 'popstate' || !to?.url || !authed) return
    const saved = readBackPageState<WatchlistSaved>(pageKey(to.url))
    if (!saved) return
    lastFocusedId = saved.focusedId
    cancelRestore?.()
    void tick().then(() => {
      if (!mounted) return
      cancelRestore = restorePageView(() => scroller, saved, () => mounted)
    })
  })

  async function loadWatchlist(silent = false) {
    if (!silent) wlPhase = 'loading'
    const res = await window.cr.api.watchlist()
    if (!mounted) return
    if (!res.ok) {
      if (authGuard(res)) return
      if (!silent) {
        wlPhase = 'error'
        error = res.error
      }
      return
    }
    wlItems = mapItems(res.data)
    wlPhase = wlItems.length ? 'ready' : 'empty'
  }

  async function loadLists(force = false, silent = false) {
    if (!force && (listsPhase === 'ready' || listsPhase === 'empty' || listsPhase === 'loading')) return
    if (!silent) listsPhase = 'loading'
    const res = await window.cr.api.lists()
    if (!mounted) return
    if (!res.ok) {
      if (authGuard(res)) return
      if (!silent) {
        listsPhase = 'error'
        error = res.error
      }
      return
    }
    customLists = res.data
    listsPhase = customLists.length ? 'ready' : 'empty'
  }

  async function loadSelectedList(listId: string, silent = false) {
    activeListIdLoaded = listId
    if (!silent) {
      listItemsPhase = 'loading'
      listItemsError = ''
      deleteArmed = false
    }
    const res = await window.cr.api.listItems(listId)
    if (!mounted || activeListIdLoaded !== listId) return
    if (!res.ok) {
      if (authGuard(res)) return
      if (!silent) {
        listItemsPhase = 'error'
        listItemsError = res.error
      }
      return
    }
    listItems = mapItems(res.data)
    listItemsPhase = listItems.length ? 'ready' : 'empty'
    if (!silent) {
      requestAnimationFrame(() => {
        document.getElementById(listItems.length ? 'cl-0' : 'cl-back')?.focus()
      })
    }
  }

  async function submitCreateList() {
    const title = newListTitle.trim()
    if (!title || creatingBusy) return
    creatingBusy = true
    const res = await window.cr.api.listCreate(title)
    creatingBusy = false
    if (!res.ok) {
      if (!authGuard(res)) error = res.error
      return
    }
    newListTitle = ''
    creatingOpen = false
    await loadLists(true)
    requestAnimationFrame(() => document.getElementById('list-0')?.focus())
  }

  async function confirmDeleteList() {
    if (!selectedListId || deleting) return
    if (!deleteArmed) {
      deleteArmed = true
      return
    }
    deleting = true
    const res = await window.cr.api.listDelete(selectedListId)
    deleting = false
    deleteArmed = false
    if (!res.ok) {
      if (!authGuard(res)) listItemsError = res.error
      return
    }
    customLists = customLists.filter((l) => l.id !== selectedListId)
    listsPhase = customLists.length ? 'ready' : 'empty'
    history.back()
  }

  onMount(async () => {
    window.addEventListener('cr:lists-tab', onListsTabEvent)
    if (!window.cr) {
      wlPhase = 'error'
      error = 'Preload bridge unavailable.'
      return
    }
    const s = await window.cr.auth.status()
    if (!s.ok || !s.data.authenticated) {
      goto('/login')
      return
    }
    authed = true
    const saved = readBackPageState<WatchlistSaved>(pageKey($page.url))
    if (saved?.data) {
      wlItems = saved.data.wlItems
      wlPhase = wlItems.length ? 'ready' : 'empty'
      customLists = saved.data.customLists
      listsPhase = customLists.length ? 'ready' : 'empty'
      if (selectedListId && saved.data.listId === selectedListId) {
        activeListIdLoaded = selectedListId
        listItems = saved.data.listItems
        listItemsPhase = listItems.length ? 'ready' : 'empty'
      }
      lastFocusedId = saved.focusedId
      await tick()
      if (!mounted) return
      const fallback = selectedListId
        ? 'cl-0'
        : tab === 'lists'
          ? (customLists.length ? 'list-0' : 'list-new')
          : (wlItems.length ? 'wl-0' : 'tab-watchlist')
      cancelRestore = restorePageView(() => scroller, saved, () => mounted, fallback)
      // Silently refresh in background so watchlist/list changes on the series page stay current.
      void loadWatchlist(true)
      void loadLists(true, true)
      if (selectedListId && saved.data.listId === selectedListId) {
        void loadSelectedList(selectedListId, true)
      }
      return
    }
    await Promise.all([loadWatchlist(), loadLists(true)])
    if (!mounted) return
    requestAnimationFrame(() => {
      const target = selectedListId
        ? 'cl-0'
        : tab === 'lists'
          ? (customLists.length ? 'list-0' : 'list-new')
          : (wlItems.length ? 'wl-0' : 'tab-watchlist')
      ;(document.getElementById(target) ?? document.querySelector<HTMLElement>('#app-content [data-focusable]'))?.focus()
    })
  })

  onDestroy(() => {
    mounted = false
    cancelRestore?.()
    persistState()
    window.removeEventListener('cr:lists-tab', onListsTabEvent)
  })

  $effect(() => {
    if (!authed) return
    if (selectedListId) {
      if (activeListIdLoaded !== selectedListId) void loadSelectedList(selectedListId)
    } else {
      activeListIdLoaded = ''
      if (tab === 'lists') void loadLists()
    }
  })
</script>

<div bind:this={scroller} onfocusin={onFocusIn} onscroll={() => persistState()} class="h-screen overflow-y-auto px-10 py-8">
  {#if selectedListId}
    <!-- Single Crunchylist detail view -->
    <div class="mb-6 flex flex-wrap items-center justify-between gap-4">
      <div class="flex items-center gap-3">
        <button
          id="cl-back"
          data-focusable
          data-focus-self
          onclick={() => history.back()}
          class="flex items-center gap-1.5 rounded-card bg-surface-2 px-3 py-2 text-sm font-bold text-white/80 outline-none transition select:bg-brand/20 select:text-white select:ring-2 select:ring-brand"
        >
          <span class="inline-flex rotate-180"><Icon name="chevron-right" size={16} /></span>
          <span>Lists</span>
        </button>
        <h1 class="flex items-center gap-2.5 text-2xl font-black">
          <span class="text-white/40">Crunchylists</span>
          <span class="text-white/30"><Icon name="chevron-right" size={20} /></span>
          <span>{activeList?.title ?? 'List'}</span>
        </h1>
        {#if activeList}
          <span class="rounded-full bg-white/10 px-2.5 py-0.5 text-xs font-bold text-white/60">
            {listItemsPhase === 'ready' ? listItems.length : activeList.total} {((listItemsPhase === 'ready' ? listItems.length : activeList.total) === 1) ? 'item' : 'items'}
          </span>
        {/if}
      </div>

      <button
        id="cl-delete"
        data-focusable
        data-focus-self
        disabled={deleting}
        onclick={confirmDeleteList}
        onblur={() => (deleteArmed = false)}
        class="rounded-card px-4 py-2 text-sm font-bold outline-none transition select:ring-2 select:ring-white/40 disabled:opacity-50 {deleteArmed
          ? 'bg-red-600 text-white'
          : 'bg-surface-2 text-white/70 select:bg-red-600/20 select:text-red-300'}"
      >
        {deleting ? 'Deleting…' : deleteArmed ? 'Press again to delete' : 'Delete list'}
      </button>
    </div>

    {#if listItemsPhase === 'error'}
      <p class="text-sm text-white/50">{listItemsError}</p>
    {:else if listItemsPhase === 'empty'}
      <p class="text-sm text-white/50">This Crunchylist is empty — add shows from any series or episode options menu.</p>
    {:else}
      <PosterGrid items={listItems} loading={listItemsPhase === 'loading' || listItemsPhase === 'idle'} idPrefix="cl" />
    {/if}
  {:else}
    <!-- Top-level My Lists (Watchlist | Crunchylists) -->
    <div class="mb-6 flex flex-wrap items-center justify-between gap-4">
      <h1 class="text-2xl font-black">My Lists</h1>
      <div class="flex items-center gap-2 rounded-card bg-surface-1 p-1">
        <button
          id="tab-watchlist"
          data-focusable
          data-focus-self
          data-right="#tab-lists"
          onclick={() => switchTab('watchlist')}
          class="inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-bold outline-none transition select:ring-2 select:ring-brand {tab === 'watchlist'
            ? 'bg-brand text-black'
            : 'text-white/65 select:bg-white/10 select:text-white'}"
        >
          <Icon name="bookmark" size={16} />Watchlist{wlItems.length ? ` (${wlItems.length})` : ''}
        </button>
        <button
          id="tab-lists"
          data-focusable
          data-focus-self
          data-left="#tab-watchlist"
          onclick={() => switchTab('lists')}
          class="inline-flex items-center gap-2 rounded-lg px-4 py-2 text-sm font-bold outline-none transition select:ring-2 select:ring-brand {tab === 'lists'
            ? 'bg-brand text-black'
            : 'text-white/65 select:bg-white/10 select:text-white'}"
        >
          <Icon name="list-details" size={16} />Crunchylists{customLists.length ? ` (${customLists.length})` : ''}
        </button>
      </div>
    </div>

    {#if tab === 'watchlist'}
      {#if wlPhase === 'error'}
        <p class="text-sm text-white/50">{error}</p>
      {:else if wlPhase === 'empty'}
        <p class="text-sm text-white/50">Nothing saved yet — add titles with the bookmark button on a series.</p>
      {:else}
        <PosterGrid items={wlItems} loading={wlPhase === 'loading'} idPrefix="wl" />
      {/if}
    {:else}
      <!-- Crunchylists tab -->
      {#if creatingOpen}
        <div class="mb-6 max-w-xl rounded-card bg-surface-1 p-5 ring-1 ring-white/10">
          <p class="mb-2 text-sm font-bold text-white/75">New Crunchylist</p>
          <input
            id="list-new-input"
            data-focusable
            data-focus-self
            maxlength="50"
            bind:value={newListTitle}
            placeholder="List name…"
            class="mb-3 w-full rounded-card bg-surface-2 px-4 py-2.5 text-base outline-none ring-2 ring-transparent select:ring-brand"
          />
          {#if useOSK}
            <div class="mb-3"><OnScreenKeyboard value={newListTitle} onchange={(v) => (newListTitle = v.slice(0, 50))} /></div>
          {/if}
          <div class="flex gap-2">
            <button
              id="list-new-save"
              data-focusable
              data-focus-self
              disabled={creatingBusy || !newListTitle.trim()}
              onclick={submitCreateList}
              class="rounded-lg bg-brand px-5 py-2 text-sm font-bold text-black outline-none transition select:ring-2 select:ring-white disabled:opacity-40"
            >
              {creatingBusy ? 'Creating…' : 'Create'}
            </button>
            <button
              id="list-new-cancel"
              data-focusable
              data-focus-self
              onclick={() => {
                creatingOpen = false
                newListTitle = ''
              }}
              class="rounded-lg bg-surface-2 px-4 py-2 text-sm font-bold text-white/75 outline-none transition select:ring-2 select:ring-brand"
            >
              Cancel
            </button>
          </div>
        </div>
      {/if}

      {#if listsPhase === 'loading' || listsPhase === 'idle'}
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {#each Array(3) as _}
            <div class="shimmer h-24 rounded-card"></div>
          {/each}
        </div>
      {:else if listsPhase === 'error'}
        <p class="text-sm text-white/50">{error}</p>
      {:else}
        <div class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {#each customLists as list, i (list.id)}
            <button
              id={`list-${i}`}
              data-focusable
              data-focus-self
              onclick={() => openList(list)}
              class="group flex items-center justify-between gap-4 rounded-card bg-surface-1 p-5 text-left ring-1 ring-white/10 outline-none transition duration-150 select:scale-[1.02] select:bg-brand/15 select:ring-2 select:ring-brand"
            >
              <div class="min-w-0">
                <p class="truncate text-lg font-extrabold text-white">{list.title}</p>
                <p class="mt-1 text-xs font-semibold text-white/50">
                  {list.total} {list.total === 1 ? 'title' : 'titles'}
                </p>
              </div>
              <span class="shrink-0 text-white/40 transition group-select:text-brand">
                <Icon name="chevron-right" size={20} />
              </span>
            </button>
          {/each}

          {#if !creatingOpen}
            <button
              id="list-new"
              data-focusable
              data-focus-self
              onclick={() => {
                creatingOpen = true
                requestAnimationFrame(() => document.getElementById('list-new-input')?.focus())
              }}
              class="flex items-center justify-center gap-2 rounded-card border-2 border-dashed border-white/20 p-5 text-sm font-bold text-white/60 outline-none transition duration-150 select:scale-[1.02] select:border-brand select:bg-brand/10 select:text-white"
            >
              <span class="text-xl leading-none">+</span>
              <span>New Crunchylist</span>
            </button>
          {/if}
        </div>

        {#if listsPhase === 'empty' && !creatingOpen}
          <p class="mt-4 text-sm text-white/45">
            No Crunchylists yet — create one above, or add shows via the options menu on any series.
          </p>
        {/if}
      {/if}
    {/if}
  {/if}
</div>
