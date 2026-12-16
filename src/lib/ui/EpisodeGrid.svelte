<script lang="ts">
  import { onMount } from 'svelte'
  import { fade } from 'svelte/transition'
  import type { CrEpisode } from '$lib/api/types'
  import { downloads, findDownloadForEpisode, isActive } from '$lib/downloads/store'
  import { spoilerFree, shouldHideEpisodeDetails, episodeFallbackTitle } from '$lib/playback/spoilerFree'

  let {
    episodes,
    loading,
    onplay,
    onoptions,
    emptyTitle = 'No episodes available',
    emptyDetail = "This series doesn't have any episodes available to watch yet."
  }: {
    episodes: CrEpisode[]
    loading: boolean
    onplay: (epId: string, t?: number) => void
    onoptions?: (ep: CrEpisode, focusId: string) => void
    emptyTitle?: string
    emptyDetail?: string
  } = $props()

  function handleEpisodeOptions(e: Event, ep: CrEpisode, focusId: string) {
    if (!onoptions) return
    e.preventDefault()
    e.stopPropagation()
    onoptions(ep, focusId)
  }

  onMount(() => {
    const onGlobalOptions = (e: Event) => {
      if (!onoptions) return
      const id = (e as CustomEvent<{ id?: string }>).detail?.id ?? ''
      const m = /^ep-(\d+)$/.exec(id)
      if (!m) return
      const ep = episodes[Number(m[1])]
      if (ep) onoptions(ep, id)
    }
    window.addEventListener('cr:episode-options', onGlobalOptions)
    return () => window.removeEventListener('cr:episode-options', onGlobalOptions)
  })
</script>

{#if loading}
  <div class="grid grid-cols-2 gap-x-5 gap-y-7 md:grid-cols-3 xl:grid-cols-4">
    {#each Array(8) as _e}
      <div class="shimmer aspect-video rounded-card"></div>
    {/each}
  </div>
{:else if episodes.length === 0}
  <div in:fade={{ duration: 200 }} class="rounded-card bg-surface-1/80 px-6 py-8 ring-1 ring-white/5">
    <p class="text-base font-bold text-white/85">{emptyTitle}</p>
    <p class="mt-1 max-w-xl text-sm text-white/50">{emptyDetail}</p>
  </div>
{:else}
  <div in:fade={{ duration: 200 }} class="grid grid-cols-2 gap-x-5 gap-y-7 md:grid-cols-3 xl:grid-cols-4">
    {#each episodes as ep, i}
      {@const focusId = `ep-${i}`}
      {@const dl = findDownloadForEpisode($downloads.items, ep.id)}
      {@const dlActive = !!dl && isActive(dl)}
      {@const dlDone = dl?.state === 'done'}
      {@const dlPct = dl?.total ? Math.min(100, Math.floor((dl.received / dl.total) * 100)) : 0}
      {@const hideDetails = shouldHideEpisodeDetails(ep, $spoilerFree)}
      <button
        id={focusId}
        data-focusable
        data-focus-self
        data-episode-options={onoptions ? '' : undefined}
        onclick={() => onplay(ep.id, ep.watched ? 0 : (ep.playhead ?? 0))}
        oncontextmenu={(e) => handleEpisodeOptions(e, ep, focusId)}
        class="group text-left outline-none"
      >
        <div class="relative aspect-video overflow-hidden rounded-card bg-surface-2 transition group-select:shadow-[0_0_0_2px_#F47521]">
          <img
            src={ep.background}
            alt={hideDetails ? episodeFallbackTitle(ep) : ep.title}
            loading="lazy"
            decoding="async"
            class="h-full w-full object-cover transition-transform duration-150 group-select:scale-105 {ep.watched ? 'opacity-50' : ''}"
          />
          <div class="absolute inset-0 grid place-items-center bg-black/35 opacity-0 transition-opacity group-select:opacity-100">
            <div class="grid h-12 w-12 place-items-center rounded-full bg-black/60 text-xl {ep.watched ? '' : 'pl-0.5'}">{ep.watched ? '↻' : '▶'}</div>
          </div>

          {#if dlDone}
            <span
              class="absolute left-2 top-2 grid h-7 w-7 place-items-center rounded-full bg-black/75 text-brand"
              title="Downloaded"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4">
                <path d="M5 12l5 5l10 -10" />
              </svg>
            </span>
          {:else if dlActive}
            <span
              class="absolute left-2 top-2 grid h-7 w-7 place-items-center rounded-full bg-black/75 text-white"
              title="Downloading"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4 animate-pulse">
                <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2" /><path d="M7 11l5 5l5 -5" /><path d="M12 4l0 12" />
              </svg>
            </span>
          {/if}

          {#if onoptions}
            <!-- svelte-ignore a11y_click_events_have_key_events -->
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <span
              role="button"
              tabindex="-1"
              aria-label="Episode options"
              onclick={(e) => handleEpisodeOptions(e, ep, focusId)}
              class="absolute right-2 top-2 grid h-7 w-7 place-items-center rounded-full bg-black/70 text-white/85 opacity-0 transition-opacity hover:bg-brand hover:text-black group-select:opacity-100"
            >
              <svg viewBox="0 0 24 24" fill="currentColor" class="h-4 w-4">
                <circle cx="5" cy="12" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="19" cy="12" r="2" />
              </svg>
            </span>
          {/if}

          {#if ep.watched}
            <span class="absolute bottom-1.5 right-1.5 rounded bg-black/70 px-2 py-0.5 text-[10px] font-semibold text-white/90" title="Watched">Watched</span>
          {:else if ep.duration}
            <span class="absolute bottom-1.5 right-1.5 rounded bg-black/75 px-1.5 py-0.5 text-[10px] font-semibold">{ep.duration}m</span>
          {/if}

          {#if dlActive && dl?.state === 'downloading'}
            <div class="absolute inset-x-0 bottom-0 h-1 bg-white/25">
              <div class="h-full bg-white transition-[width]" style="width:{dlPct}%"></div>
            </div>
          {:else if ep.progress && ep.progress > 0 && !ep.watched}
            <div class="absolute inset-x-0 bottom-0 h-1 bg-white/25">
              <div class="h-full bg-brand" style="width:{ep.progress}%"></div>
            </div>
          {/if}
        </div>
        <div class="mt-2 text-xs font-bold text-white/50">Episode {ep.episodeNumber}</div>
        {#if !hideDetails}
          <div class="line-clamp-1 text-sm font-bold {ep.watched ? 'text-white/55' : ''}">{ep.title}</div>
          <div class="line-clamp-2 text-xs text-white/45">{ep.description}</div>
        {/if}
      </button>
    {/each}
  </div>
{/if}
