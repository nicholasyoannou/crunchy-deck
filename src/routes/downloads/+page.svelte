<script lang="ts">
  import { onMount, onDestroy, tick } from 'svelte'
  import { page } from '$app/stores'
  import { goto, beforeNavigate } from '$app/navigation'
  import { pageKey, readBackPageState, restorePageView, savePageState } from '$lib/nav/pageState'
  import ButtonGlyph from '$lib/ui/ButtonGlyph.svelte'
  import { openEpisodeOptions } from '$lib/ui/episodeOptions'
  import { spoilerFree, shouldHideEpisodeDetails } from '$lib/playback/spoilerFree'
  import {
    downloads,
    downloadSeriesKey,
    episodeFromDownload,
    refreshDownloads,
    startDownload,
    cancelDownload,
    deleteDownload,
    isActive,
    itemLabel,
    fmtBytes,
    fmtProgress,
    stageLabel
  } from '$lib/downloads/store'

  const stateKey = pageKey($page.url)
  let phase = $state<'loading' | 'ready'>('loading')
  let online = $state(typeof navigator === 'undefined' || navigator.onLine)
  let mounted = true
  let scroller: HTMLElement | undefined = $state()
  let lastFocusedId: string | null = null
  let cancelRestore: (() => void) | null = null

  function persistState() {
    if (phase !== 'ready' || !scroller?.isConnected) return
    savePageState(stateKey, { scrollTop: scroller.scrollTop, focusedId: lastFocusedId })
  }

  beforeNavigate(() => {
    persistState()
  })

  function onFocusIn(e: FocusEvent) {
    const t = e.target as HTMLElement | null
    if (t?.id && t.id !== 'app-content') lastFocusedId = t.id
  }

  onMount(async () => {
    if (!window.cr) return
    const saved = readBackPageState(stateKey)
    await refreshDownloads()
    if (!mounted) return
    phase = 'ready'
    if (saved) {
      lastFocusedId = saved.focusedId
      await tick()
      if (!mounted) return
      cancelRestore = restorePageView(() => scroller, saved, () => mounted)
    } else {
      requestAnimationFrame(() => document.querySelector<HTMLElement>('#app-content [data-focusable]')?.focus())
    }
  })

  onDestroy(() => {
    mounted = false
    cancelRestore?.()
    persistState()
  })

  const tool = $derived($downloads.tool)
  const moduleReady = $derived(
    !!tool?.module.supported && tool.module.consented && !!(tool.module.installed || tool.module.browserCopy)
  )
  const needsFfmpegSetup = $derived(!!tool?.module.supported && !tool?.ffmpeg && !!$downloads.canInstallFfmpeg)
  const needsSetup = $derived(!moduleReady || needsFfmpegSetup)

  const activeItems = $derived($downloads.items.filter(isActive))
  const savedItems = $derived([...$downloads.items].filter((i) => i.state === 'done').reverse())
  const otherItems = $derived([...$downloads.items].filter((i) => i.state === 'failed' || i.state === 'cancelled').reverse())
  const totalSavedBytes = $derived(savedItems.reduce((sum, i) => sum + (i.fileSize ?? i.total ?? 0), 0))
  // Newest download first, one card per series: a lone episode is its own card (plays it); several
  // are one stacked card that opens the series with just those episodes.
  const savedGroups = $derived.by(() => {
    const groups = new Map<string, DownloadItem[]>()
    for (const i of savedItems) groups.set(downloadSeriesKey(i), [...(groups.get(downloadSeriesKey(i)) ?? []), i])
    return [...groups].map(([key, eps]) => ({
      key,
      eps,
      series: $downloads.series?.[key] ?? null,
      bytes: eps.reduce((n, i) => n + (i.fileSize ?? i.total ?? 0), 0)
    }))
  })
  const playSaved = (item: DownloadItem) => goto(`/watch/offline/${item.id}`)
  const seasonsLabel = (eps: DownloadItem[]) => {
    const n = [...new Set(eps.map((i) => i.seasonNumber ?? 1))].sort((a, b) => a - b)
    return n.length === 1 ? `Season ${n[0]}` : `Seasons ${n[0]}–${n[n.length - 1]}`
  }

  // X / menu on a single-episode card: the same options as on a series page (Play offline, Delete download).
  onMount(() => {
    const onOptions = (e: Event) => {
      const id = (e as CustomEvent<{ id?: string }>).detail?.id ?? ''
      const item = savedGroups[Number(/^dl-ep-(\d+)$/.exec(id)?.[1] ?? -1)]?.eps[0]
      if (!item) return
      const episode = episodeFromDownload(item)
      openEpisodeOptions({
        episode,
        seriesId: item.seriesId ?? '',
        seriesTitle: item.seriesTitle,
        seasonNumber: item.seasonNumber,
        seasonEpisodes: [episode],
        returnFocusId: id,
        onPlay: () => playSaved(item)
      })
    }
    window.addEventListener('cr:episode-options', onOptions)
    return () => window.removeEventListener('cr:episode-options', onOptions)
  })

  function retry(item: DownloadItem) {
    startDownload(
      item.episodeId,
      {
        title: item.title,
        seriesTitle: item.seriesTitle,
        seriesId: item.seriesId ?? null,
        seasonNumber: item.seasonNumber,
        episodeNumber: item.episodeNumber,
        thumbnail: item.thumbnail ?? null,
        durationMs: item.durationMs ?? null
      },
      { subtitleLocale: item.subtitleLocale }
    )
  }

  const rowButton =
    'rounded bg-surface-2 px-3 py-2 text-xs font-bold outline-none transition select:bg-brand select:text-black disabled:opacity-60'
  const primaryButton =
    'rounded bg-brand px-4 py-2 text-xs font-bold text-black outline-none transition select:ring-4 select:ring-white/40'
</script>

<svelte:window ononline={() => (online = true)} onoffline={() => (online = false)} />

<div bind:this={scroller} onfocusin={onFocusIn} onscroll={persistState} class="h-screen overflow-y-auto px-10 py-8">
  <div class="mb-6 flex items-baseline justify-between gap-4">
    <h1 class="flex items-center gap-3 text-2xl font-black">
      Downloads
      {#if !online}
        <span class="rounded-full bg-white/10 px-2.5 py-0.5 text-xs font-bold text-white/70">Offline</span>
      {/if}
    </h1>
    {#if $downloads.available && $downloads.diskFreeBytes != null}
      <span class="text-xs font-semibold {$downloads.diskFreeBytes < 2e9 ? 'text-brand' : 'text-white/45'}">
        {fmtBytes($downloads.diskFreeBytes)} free{#if $downloads.diskFreeBytes < 2e9} · Low storage{/if}
      </span>
    {/if}
  </div>
  {#if phase === 'ready'}
    {#if !$downloads.available}
      <p class="max-w-lg rounded-card bg-surface-1 p-4 text-sm text-white/70">
        This build does not include the downloader, so episodes cannot be saved for offline viewing.
      </p>
    {:else}
      <div class="space-y-6 pb-10 [&>section:not(#dl-saved)]:max-w-2xl">
        {#if !tool?.module.supported || needsSetup || !tool?.ffmpeg}
          <!-- Only what blocks downloading shows here; the downloader's settings live in Settings › Downloads. -->
          <section class="rounded-card bg-surface-1 p-4 text-sm">
            {#if !tool?.module.supported}
              <p class="text-white/70">Downloading isn't supported on this system.</p>
            {:else if needsSetup}
              <div class="flex items-center justify-between gap-3">
                <span class="min-w-0">
                  <span class="block font-bold text-white/85">Set up downloads</span>
                  <span class="block text-xs text-white/45">
                    {#if !moduleReady && needsFfmpegSetup}
                      Installs the Widevine module and a private copy of FFmpeg once, so episodes can be saved for offline viewing.
                    {:else if !moduleReady}
                      Installs the Widevine module once, so episodes can be saved for offline viewing.
                    {:else}
                      Downloads a private copy of FFmpeg for Crunchy Deck, so episodes can be saved for offline viewing.
                    {/if}
                  </span>
                </span>
                <button
                  id="dl-setup"
                  data-focusable
                  data-focus-self
                  disabled={!!$downloads.setupBusy}
                  onclick={() => window.cr.downloads.setup()}
                  class={rowButton}>{$downloads.setupBusy ? 'Setting up…' : 'Set up…'}</button
                >
              </div>
              {#if $downloads.setupError}
                <p class="mt-2 text-xs text-red-400">{$downloads.setupError}</p>
              {/if}
            {/if}
            {#if tool?.module.supported && !tool?.ffmpeg && !$downloads.canInstallFfmpeg}
              <p class="mt-2 text-xs text-brand">ffmpeg wasn't found: video downloads need it.</p>
            {/if}
          </section>
        {/if}

        {#if activeItems.length > 0}
          <section>
            <h2 class="mb-2 text-xs font-bold uppercase tracking-wide text-white/40">In progress</h2>
            <div class="space-y-3">
              {#each activeItems as item, i (item.id)}
                <div class="rounded-card bg-surface-1 p-4 text-sm">
                  <div class="flex items-start justify-between gap-3">
                    <div class="min-w-0">
                      <div class="truncate font-bold text-white">
                        {$spoilerFree
                          ? `${item.seriesTitle}${item.episodeNumber != null ? ` · S${item.seasonNumber ?? 1} E${item.episodeNumber}` : ''}`
                          : itemLabel(item)}
                      </div>
                      <div class="truncate text-xs text-white/45">
                        {#if item.state === 'downloading' && item.stage !== 'mux'}
                          {stageLabel(item)} · {fmtProgress(item)}{item.height ? ` · ${item.height}p` : ''}
                        {:else}
                          {stageLabel(item)}
                        {/if}
                      </div>
                    </div>
                    <button
                      id={`dl-cancel-${i}`}
                      data-focusable
                      data-focus-self
                      onclick={() => cancelDownload(item.id)}
                      class={rowButton}>Cancel</button
                    >
                  </div>
                  {#if item.state === 'downloading'}
                    <div class="mt-3 h-1.5 overflow-hidden rounded-full bg-white/15">
                      {#if item.stage === 'mux'}
                        <div class="h-full w-full animate-pulse bg-brand"></div>
                      {:else}
                        <div
                          class="h-full bg-brand transition-[width]"
                          style="width:{item.total ? Math.min(100, Math.floor((item.received / item.total) * 100)) : 0}%"
                        ></div>
                      {/if}
                    </div>
                  {/if}
                </div>
              {/each}
            </div>
          </section>
        {/if}

        <section id="dl-saved">
          <h2 class="mb-2 text-xs font-bold uppercase tracking-wide text-white/40">
            Saved{totalSavedBytes > 0 ? ` · ${fmtBytes(totalSavedBytes)}` : ''}
          </h2>
          {#if !savedItems.length}
            <div class="flex max-w-2xl flex-wrap items-center gap-1.5 rounded-card bg-surface-1 p-4 text-sm text-white/55">
              <span>Nothing saved yet. Press</span>
              <ButtonGlyph button="menu" size="xs" />
              <span>or</span>
              <ButtonGlyph button="x" size="xs" />
              <span>on any episode to open options and save it here.</span>
            </div>
          {:else}
            <div class="grid grid-cols-2 gap-x-5 gap-y-8 pt-4 md:grid-cols-3 xl:grid-cols-4">
              {#each savedGroups as g, i (g.key)}
                {@const top = g.eps[0]}
                {#if g.eps.length === 1}
                  {@const ep = episodeFromDownload(top)}
                  <button
                    id={`dl-ep-${i}`}
                    data-focusable
                    data-focus-self
                    data-episode-options
                    onclick={() => playSaved(top)}
                    class="group self-start text-left outline-none"
                  >
                    <div class="relative aspect-video overflow-hidden rounded-card bg-surface-2 transition group-select:shadow-[0_0_0_2px_#F47521]">
                      <img src={ep.background} alt="" class="h-full w-full object-cover {ep.watched ? 'opacity-50' : ''}" />
                      <div class="absolute inset-0 grid place-items-center bg-black/35 opacity-0 transition-opacity group-select:opacity-100">
                        <div class="grid h-12 w-12 place-items-center rounded-full bg-black/60 pl-0.5 text-xl">▶</div>
                      </div>
                      {#if ep.watched}
                        <span class="absolute bottom-1.5 right-1.5 rounded bg-black/70 px-2 py-0.5 text-[10px] font-semibold text-white/90">Watched</span>
                      {:else if ep.duration}
                        <span class="absolute bottom-1.5 right-1.5 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-semibold">{ep.duration}m</span>
                      {/if}
                      {#if ep.progress && !ep.watched}
                        <div class="absolute inset-x-0 bottom-0 h-1 bg-white/25"><div class="h-full bg-brand" style="width:{ep.progress}%"></div></div>
                      {/if}
                    </div>
                    <div class="mt-2 line-clamp-1 text-xs font-bold text-white/50">
                      {top.seriesTitle}{top.episodeNumber != null ? ` · S${top.seasonNumber ?? 1} E${top.episodeNumber}` : ''}
                    </div>
                    {#if !shouldHideEpisodeDetails(ep, $spoilerFree)}
                      <div class="line-clamp-1 text-sm font-bold">{top.title}</div>
                    {/if}
                    <div class="text-xs text-white/45">{[top.height ? `${top.height}p` : '', g.bytes ? fmtBytes(g.bytes) : ''].filter(Boolean).join(' · ')}</div>
                  </button>
                {:else}
                  <!-- Several episodes: the series' art on top, the next two episodes peeking out behind it. -->
                  <button
                    id={`dl-series-${i}`}
                    data-focusable
                    data-focus-self
                    onclick={() => goto(`/series/${encodeURIComponent(g.key)}?downloaded=1`)}
                    class="group self-start text-left outline-none"
                  >
                    <div class="relative">
                      {#each [g.eps[2], g.eps[1]] as behind, layer}
                        {#if behind}
                          <div
                            class="absolute h-full overflow-hidden rounded-card bg-surface-2 ring-1 ring-white/15 {layer === 0 ? 'inset-x-6 -top-4' : 'inset-x-3 -top-2'}"
                          >
                            {#if behind.thumbnail}
                              <img src={behind.thumbnail} alt="" class="h-full w-full object-cover {layer === 0 ? 'opacity-35' : 'opacity-60'}" />
                            {/if}
                          </div>
                        {/if}
                      {/each}
                      <div class="relative aspect-video overflow-hidden rounded-card bg-surface-2 transition group-select:shadow-[0_0_0_2px_#F47521]">
                        <img src={g.series?.background ?? top.thumbnail ?? ''} alt="" class="h-full w-full object-cover" />
                        <span class="absolute bottom-1.5 right-1.5 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-semibold">{g.eps.length} episodes</span>
                      </div>
                    </div>
                    <div class="mt-2 line-clamp-1 text-xs font-bold text-white/50">{seasonsLabel(g.eps)}</div>
                    <div class="line-clamp-1 text-sm font-bold">{g.series?.title || top.seriesTitle}</div>
                    {#if g.bytes}<div class="text-xs text-white/45">{fmtBytes(g.bytes)}</div>{/if}
                  </button>
                {/if}
              {/each}
            </div>
          {/if}
        </section>

        {#if otherItems.length > 0}
          <section>
            <h2 class="mb-2 text-xs font-bold uppercase tracking-wide text-white/40">Failed &amp; cancelled</h2>
            <div class="space-y-3">
              {#each otherItems as item, i (item.id)}
                <div class="flex items-start justify-between gap-3 rounded-card bg-surface-1 p-4 text-sm">
                  <div class="min-w-0">
                    <div class="truncate font-bold text-white/70">{itemLabel(item)}</div>
                    <div class="truncate text-xs text-white/45">
                      {item.state === 'cancelled' ? 'Cancelled' : item.error}
                    </div>
                  </div>
                  <div class="flex shrink-0 gap-2">
                    <button
                      id={`dl-retry-${i}`}
                      data-focusable
                      data-focus-self
                      onclick={() => retry(item)}
                      class={rowButton}>Retry</button
                    >
                    <button
                      id={`dl-remove-${i}`}
                      data-focusable
                      data-focus-self
                      onclick={() => deleteDownload(item.id, false)}
                      class={rowButton}>Remove</button
                    >
                  </div>
                </div>
              {/each}
            </div>
          </section>
        {/if}
      </div>
    {/if}
  {/if}
</div>
