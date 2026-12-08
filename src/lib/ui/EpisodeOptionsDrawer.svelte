<script lang="ts">
  import { fade, fly } from 'svelte/transition'
  import { cubicOut } from 'svelte/easing'
  import { goto } from '$app/navigation'
  import {
    episodeOptions,
    closeEpisodeOptions,
    backEpisodeOptions,
    setOptionsSubview,
    setOptionsWatchlist
  } from './episodeOptions'
  import {
    downloads,
    startDownload,
    cancelDownload,
    deleteDownload,
    findDownloadForEpisode,
    isActive,
    stageLabel,
    fmtBytes
  } from '$lib/downloads/store'
  import { prefs } from '$lib/api/prefsStore'
  import { AUDIO_LANGUAGES, SUBTITLE_LANGUAGES, langLabel } from '$lib/data/languages'
  import { spoilerFree, shouldHideEpisodeDetails, episodeFallbackTitle } from '$lib/playback/spoilerFree'
  import { mapEpisodes } from '$lib/api/map'
  import { openTrailerOverlay } from './trailerOverlay'
  import ButtonGlyph from './ButtonGlyph.svelte'
  import TrackerIcon from './TrackerIcon.svelte'
  import QRCode from 'qrcode'

  const ep = $derived($episodeOptions.episode)
  const isSeries = $derived($episodeOptions.mode === 'series')
  const seriesInfo = $derived($episodeOptions.seriesInfo)
  const subview = $derived($episodeOptions.subview)
  const info = $derived($episodeOptions.mode === 'info' ? $episodeOptions.info : null)
  const audioLabels = $derived(
    (seriesInfo?.audioLocales ?? []).map((loc) => langLabel(AUDIO_LANGUAGES, loc, loc))
  )
  const subtitleLabels = $derived(
    (seriesInfo?.subtitleLocales ?? []).map((loc) => langLabel(SUBTITLE_LANGUAGES, loc, loc))
  )
  let infoQr = $state('')
  $effect(() => {
    const url = info?.url
    infoQr = ''
    if (url) void QRCode.toDataURL(url, { width: 320, margin: 1 }).then((d) => (infoQr = d))
  })

  const dl = $derived(ep ? findDownloadForEpisode($downloads.items, ep.id) : null)
  const dlActive = $derived(!!dl && isActive(dl))
  const dlDone = $derived(dl?.state === 'done')
  const dlPct = $derived(dl?.total ? Math.min(100, Math.floor((dl.received / dl.total) * 100)) : 0)

  const qualityLabel = $derived($downloads.settings.maxHeight ? `${$downloads.settings.maxHeight}p` : 'Best')
  const subPref = $derived($prefs?.subtitleLanguage || '')
  const dlDetail = $derived(
    subPref ? `${qualityLabel} · Subtitles: ${langLabel(SUBTITLE_LANGUAGES, subPref, subPref)}` : qualityLabel
  )

  const remainingSeason = $derived(
    $episodeOptions.seasonEpisodes.filter((e) => {
      const existing = findDownloadForEpisode($downloads.items, e.id)
      return !existing || (!isActive(existing) && existing.state !== 'done')
    })
  )

  const epHeading = $derived(
    ep
      ? [
          $episodeOptions.seasonNumber ? `S${$episodeOptions.seasonNumber}` : '',
          ep.episodeNumber ? `E${ep.episodeNumber}` : ''
        ]
          .filter(Boolean)
          .join(' ')
      : ''
  )

  // Series-mode state: Crunchylists + AniList/MyAnimeList tracking + download-all progress
  let lists = $state<CustomList[]>([])
  let listsLoading = $state(false)
  let listsError = $state('')
  let listBusyId = $state<string | null>(null)
  let creatingList = $state(false)
  let newListName = $state('')
  let createListBusy = $state(false)

  let tracker = $state<TrackerSeriesInfo | null>(null)
  const trailer = $derived(tracker?.trailer ?? null)
  // "Watch trailer" follows the season chip selected on the series page: that season's own trailer when Crunchyroll
  // has one, else the series trailer (in practice the first season's), labelled as such.
  const trailerSeason = $derived.by(() => {
    const all = $episodeOptions.seasons
    const cur = all.find((x) => x.number === $episodeOptions.seasonNumber)
    return all.length > 1 && cur && cur.id !== all[0].id ? cur : null
  })
  let seasonTrailer = $state<SeriesTrailer | null | undefined>(undefined) // undefined: still looking
  $effect(() => {
    const season = trailerSeason
    const title = $episodeOptions.seriesTitle
    seasonTrailer = undefined
    if (!$episodeOptions.open || !season || !window.cr?.trailer?.season) return
    let live = true
    void window.cr.trailer.season(title, season.title, season.number, $episodeOptions.seriesId).then((r) => {
      if (live) seasonTrailer = r.ok ? r.data : null
    })
    return () => (live = false)
  })
  const shownTrailer = $derived(trailerSeason && seasonTrailer ? seasonTrailer : trailer)
  // Season titles often repeat the series name ("Frieren … Season 2"); the label only needs the season part.
  const seasonLabel = $derived.by(() => {
    const t = trailerSeason?.title ?? ''
    const series = $episodeOptions.seriesTitle
    return (series && t.startsWith(series) ? t.slice(series.length).replace(/^[\s:–-]+/, '') : '') || t
  })
  const trailerNote = $derived(
    !trailerSeason
      ? 'Play official trailer'
      : seasonTrailer === undefined
        ? `Looking for the ${seasonLabel} trailer…`
        : seasonTrailer
          ? `${seasonLabel} trailer`
          : 'Series trailer'
  )
  let trackerLoading = $state(false)
  let trackerBusy = $state<'anilist' | 'mal' | null>(null)
  let dlAllBusy = $state(false)

  $effect(() => {
    if ($episodeOptions.open) {
      const _sv = $episodeOptions.subview
      requestAnimationFrame(() => document.querySelector<HTMLElement>('#ep-options-panel [data-focusable]')?.focus())
    }
  })

  // Load tracker state when the drawer opens in series mode
  $effect(() => {
    if (!$episodeOptions.open || !isSeries) {
      tracker = null
      trackerLoading = false
      lists = []
      listsError = ''
      creatingList = false
      newListName = ''
      createListBusy = false
      dlAllBusy = false
      return
    }
    const sid = $episodeOptions.seriesId
    const title = $episodeOptions.seriesTitle
    if (!sid || !title || !window.cr?.trackers) return
    trackerLoading = true
    window.cr.trackers.resolveSeries(sid, title).then((res) => {
      if ($episodeOptions.seriesId === sid) {
        tracker = res.ok ? res.data : null
        trackerLoading = false
      }
    })
  })

  function playOnline() {
    if (!ep) return
    const fn = $episodeOptions.onPlay
    const t = ep.watched ? 0 : (ep.playhead ?? 0)
    closeEpisodeOptions()
    if (fn) fn(ep.id, t)
    else goto(`/watch/${ep.id}${t > 0 ? `?t=${Math.floor(t)}` : ''}`)
  }

  function playOffline() {
    if (!dl || dl.state !== 'done') return
    const id = dl.id
    closeEpisodeOptions()
    goto(`/watch/offline/${id}`)
  }

  function downloadOne() {
    if (!ep) return
    startDownload(ep.id, {
      title: ep.title,
      seriesTitle: $episodeOptions.seriesTitle,
      seriesId: $episodeOptions.seriesId || null,
      seasonNumber: $episodeOptions.seasonNumber,
      episodeNumber: ep.episodeNumber ?? null,
      thumbnail: ep.background || null,
      durationMs: ep.duration ? ep.duration * 60_000 : null
    })
    closeEpisodeOptions()
  }

  function downloadSeason() {
    for (const item of remainingSeason) {
      startDownload(item.id, {
        title: item.title,
        seriesTitle: $episodeOptions.seriesTitle,
        seriesId: $episodeOptions.seriesId || null,
        seasonNumber: $episodeOptions.seasonNumber,
        episodeNumber: item.episodeNumber ?? null,
        thumbnail: item.background || null,
        durationMs: item.duration ? item.duration * 60_000 : null
      })
    }
    closeEpisodeOptions()
  }

  async function downloadEveryEpisode() {
    if (dlAllBusy) return
    dlAllBusy = true
    const seasons = $episodeOptions.seasons
    const seriesId = $episodeOptions.seriesId
    const seriesTitle = $episodeOptions.seriesTitle
    try {
      const all: { ep: (typeof $episodeOptions.seasonEpisodes)[number]; seasonNumber: number | null }[] = []
      if (seasons.length > 1) {
        const fetched = await Promise.all(
          seasons.map(async (s) => {
            const res = await window.cr.api.episodes(s.id)
            return { season: s, eps: res.ok ? mapEpisodes(res.data) : [] }
          })
        )
        for (const group of fetched) {
          for (const item of group.eps) {
            all.push({ ep: item, seasonNumber: item.seasonNumber ?? group.season.number ?? null })
          }
        }
      } else {
        for (const item of $episodeOptions.seasonEpisodes) {
          all.push({ ep: item, seasonNumber: item.seasonNumber ?? $episodeOptions.seasonNumber })
        }
      }
      const seen = new Set<string>()
      for (const { ep: item, seasonNumber } of all) {
        if (seen.has(item.id)) continue
        seen.add(item.id)
        const existing = findDownloadForEpisode($downloads.items, item.id)
        if (existing && (isActive(existing) || existing.state === 'done')) continue
        startDownload(item.id, {
          title: item.title,
          seriesTitle,
          seriesId: seriesId || null,
          seasonNumber,
          episodeNumber: item.episodeNumber ?? null,
          thumbnail: item.background || null,
          durationMs: item.duration ? item.duration * 60_000 : null
        })
      }
    } finally {
      dlAllBusy = false
      closeEpisodeOptions()
    }
  }

  function cancelOne() {
    if (!dl) return
    cancelDownload(dl.id)
    closeEpisodeOptions()
  }

  function removeOne() {
    if (!dl) return
    deleteDownload(dl.id, true)
    closeEpisodeOptions()
  }

  async function toggleWatchlist() {
    const fn = $episodeOptions.onToggleWatchlist
    if (!fn) return
    const next = await fn()
    if (typeof next === 'boolean') setOptionsWatchlist(next)
  }

  async function openListsView() {
    setOptionsSubview('lists')
    creatingList = false
    newListName = ''
    listsLoading = true
    listsError = ''
    const res = await window.cr.api.lists($episodeOptions.seriesId)
    listsLoading = false
    if (res.ok) lists = res.data
    else listsError = res.error || 'Could not load your lists.'
  }

  function startCreateList() {
    creatingList = true
    newListName = ''
    listsError = ''
    requestAnimationFrame(() => document.getElementById('opt-list-new-input')?.focus())
  }

  function cancelCreateList() {
    creatingList = false
    newListName = ''
    requestAnimationFrame(() => document.getElementById('opt-lists-create')?.focus())
  }

  async function submitCreateList() {
    const name = newListName.trim()
    if (!name || createListBusy) return
    createListBusy = true
    listsError = ''
    const res = await window.cr.api.listCreate(name, $episodeOptions.seriesId)
    createListBusy = false
    if (!res.ok) {
      listsError = res.error || 'Could not create list.'
      return
    }
    lists = [res.data, ...lists]
    creatingList = false
    newListName = ''
    requestAnimationFrame(() => document.getElementById('opt-list-0')?.focus())
  }

  async function toggleList(list: CustomList) {
    if (listBusyId) return
    listBusyId = list.id
    const want = !list.hasItem
    lists = lists.map((l) => (l.id === list.id ? { ...l, hasItem: want, total: Math.max(0, l.total + (want ? 1 : -1)) } : l))
    const res = want
      ? await window.cr.api.listAdd(list.id, $episodeOptions.seriesId)
      : await window.cr.api.listRemove(list.id, $episodeOptions.seriesId)
    listBusyId = null
    if (!res.ok) {
      lists = lists.map((l) => (l.id === list.id ? { ...l, hasItem: !want, total: Math.max(0, l.total + (want ? -1 : 1)) } : l))
      listsError = res.error || 'Could not update list.'
    }
  }

  async function toggleTracker(provider: 'anilist' | 'mal') {
    if (trackerBusy || !$episodeOptions.seriesId || !$episodeOptions.seriesTitle) return
    trackerBusy = provider
    const res = await window.cr.trackers.toggleSeries(provider, $episodeOptions.seriesId, $episodeOptions.seriesTitle)
    trackerBusy = null
    if (res.ok) tracker = res.data
  }

  function openSettings() {
    closeEpisodeOptions()
    goto('/settings?s=tracking')
  }

  function openSeriesDetails() {
    setOptionsSubview('details')
  }

  function playTrailer() {
    const t = shownTrailer
    if (!t?.id) return
    const series = $episodeOptions.seriesTitle || seriesInfo?.title || 'Trailer'
    const fallbackTitle = trailerSeason && seasonTrailer ? trailerSeason.title : series
    const title = t.title?.trim() || fallbackTitle
    const channel = t.channel?.trim() || ''
    const ret = $episodeOptions.returnFocusId
    closeEpisodeOptions()
    openTrailerOverlay({ title, channel, videoId: t.id, url: t.url, returnFocusId: ret })
  }

  const rowCls =
    'group flex min-h-[52px] w-full items-center gap-3.5 rounded-lg px-3.5 py-2.5 text-left text-[15px] font-bold text-white/85 outline-none focus:outline-none focus-visible:outline-none transition-colors duration-100 select:bg-white/[0.12] select:text-white'
</script>

{#if $episodeOptions.open && (isSeries || ep || info)}
  <div class="fixed inset-0 z-[58] flex justify-end" transition:fade={{ duration: 150 }}>
    <button
      type="button"
      tabindex="-1"
      aria-label="Close options"
      onclick={closeEpisodeOptions}
      class="flex-1 cursor-default bg-black/60 backdrop-blur-[2px]"
    ></button>

    <aside
      id="ep-options-panel"
      class="flex h-full w-[420px] max-w-[92vw] flex-col bg-[#141519] shadow-2xl"
      transition:fly={{ x: 420, duration: 180, easing: cubicOut }}
    >
      <div class="px-6 pb-3 pt-8">
        {#if subview === 'lists'}
          <div class="mb-1 text-xs font-bold uppercase tracking-wider text-brand">Save to list</div>
          <div class="line-clamp-2 text-xl font-bold leading-snug text-white">{$episodeOptions.seriesTitle || 'Series'}</div>
        {:else if subview === 'details'}
          <div class="mb-1 text-xs font-bold uppercase tracking-wider text-brand">Series info</div>
          <div class="line-clamp-2 text-xl font-bold leading-snug text-white">{$episodeOptions.seriesTitle || 'Series'}</div>
        {:else if isSeries}
          <div class="mb-1 text-xs font-bold uppercase tracking-wider text-brand">Series options</div>
          <div class="line-clamp-2 text-xl font-bold leading-snug text-white">{$episodeOptions.seriesTitle || 'Series'}</div>
        {:else if ep}
          {#if epHeading}
            <div class="mb-1 text-xs font-bold uppercase tracking-wider text-brand">{epHeading}</div>
          {/if}
          <div class="line-clamp-2 text-xl font-bold leading-snug text-white">
            {shouldHideEpisodeDetails(ep, $spoilerFree) ? episodeFallbackTitle(ep) : ep.title || 'Episode'}
          </div>
        {:else if info}
          <div class="mb-1 text-xs font-bold uppercase tracking-wider text-brand">{info.eyebrow}</div>
          <div class="line-clamp-2 text-xl font-bold leading-snug text-white">{info.title}</div>
        {/if}
      </div>

      <div class="min-h-0 flex-1 px-3 pb-3 {subview === 'details' ? 'flex flex-col overflow-hidden' : 'overflow-y-auto'}">
        {#if subview === 'lists'}
          <div class="px-3 pb-1 pt-3 text-xs font-bold uppercase tracking-[0.08em] text-white/45">Your Crunchylists</div>
          {#if creatingList}
            <div class="mb-2 space-y-2 rounded-lg bg-white/[0.06] p-3">
              <input
                id="opt-list-new-input"
                type="text"
                bind:value={newListName}
                placeholder="New list name…"
                maxlength="60"
                data-focusable
                data-focus-self
                onkeydown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    void submitCreateList()
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    cancelCreateList()
                  }
                }}
                class="w-full rounded-md bg-black/40 px-3 py-2 text-sm text-white placeholder-white/35 outline-none focus:ring-2 focus:ring-brand"
              />
              <div class="flex gap-2">
                <button
                  id="opt-list-new-submit"
                  data-focusable
                  data-focus-self
                  disabled={createListBusy || !newListName.trim()}
                  onclick={submitCreateList}
                  class="flex-1 rounded-md bg-brand px-3 py-2 text-xs font-bold text-black outline-none transition select:ring-2 select:ring-white disabled:opacity-45"
                >{createListBusy ? 'Creating…' : 'Create & save'}</button>
                <button
                  id="opt-list-new-cancel"
                  data-focusable
                  data-focus-self
                  disabled={createListBusy}
                  onclick={cancelCreateList}
                  class="rounded-md bg-white/10 px-3 py-2 text-xs font-bold text-white/80 outline-none transition select:bg-white/20"
                >Cancel</button>
              </div>
            </div>
          {:else}
            <button id="opt-lists-create" data-focusable data-focus-self onclick={startCreateList} class={rowCls}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5 shrink-0 text-white/70 transition group-select:text-brand">
                <path d="M12 5l0 14" /><path d="M5 12l14 0" />
              </svg>
              <span>Create new list</span>
            </button>
          {/if}

          {#if listsLoading}
            <div class="px-3.5 py-6 text-sm text-white/50">Loading lists…</div>
          {:else if listsError}
            <div class="px-3.5 py-4 text-sm text-brand">{listsError}</div>
          {:else if lists.length === 0}
            <div class="px-3.5 py-4 text-sm text-white/55">
              You don't have any custom lists yet. Create one above to organize series here.
            </div>
          {:else}
            {#each lists as list, i}
              <button
                id={`opt-list-${i}`}
                data-focusable
                data-focus-self
                disabled={listBusyId === list.id}
                onclick={() => toggleList(list)}
                class={rowCls}
              >
                <span
                  class="grid h-5 w-5 shrink-0 place-items-center rounded border text-xs font-black transition {list.hasItem
                    ? 'border-brand bg-brand text-black'
                    : 'border-white/30 text-transparent'}"
                >✓</span>
                <span class="min-w-0 flex-1 truncate">{list.title}</span>
                <span class="shrink-0 text-xs font-medium text-white/45">{list.total}</span>
              </button>
            {/each}
          {/if}
          <div class="mt-3 border-t border-white/10 pt-3">
            <button id="opt-lists-back" data-focusable data-focus-self onclick={backEpisodeOptions} class={rowCls}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5 shrink-0 text-white/70 transition group-select:text-brand">
                <path d="M15 6l-6 6l6 6" />
              </svg>
              <span>Back</span>
            </button>
          </div>
        {:else if subview === 'details'}
          <div class="flex h-full flex-col">
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <div
              id="opt-details-scroll"
              tabindex="0"
              data-focusable
              data-focus-self
              data-scroll
              data-down={shownTrailer ? '#opt-details-trailer' : '#opt-details-back'}
              class="min-h-0 flex-1 space-y-4 overflow-y-auto rounded-lg px-3 py-2 outline-none ring-1 ring-transparent transition focus:ring-brand/70"
            >
              {#if seriesInfo?.maturityRating || seriesInfo?.seasonCount || seriesInfo?.episodeCount || seriesInfo?.publisher}
                <div class="flex flex-wrap items-center gap-1.5 text-[11px] font-bold">
                  {#if seriesInfo.maturityRating}
                    <span class="rounded bg-white/10 px-2 py-0.5 text-white/90">{seriesInfo.maturityRating}</span>
                  {/if}
                  {#if seriesInfo.seasonCount}
                    <span class="rounded bg-white/[0.06] px-2 py-0.5 text-white/70">
                      {seriesInfo.seasonCount} {seriesInfo.seasonCount === 1 ? 'Season' : 'Seasons'}
                    </span>
                  {/if}
                  {#if seriesInfo.episodeCount}
                    <span class="rounded bg-white/[0.06] px-2 py-0.5 text-white/70">
                      {seriesInfo.episodeCount} {seriesInfo.episodeCount === 1 ? 'Episode' : 'Episodes'}
                    </span>
                  {/if}
                  {#if seriesInfo.publisher}
                    <span class="rounded bg-white/[0.06] px-2 py-0.5 text-white/60">{seriesInfo.publisher}</span>
                  {/if}
                </div>
              {/if}

              {#if seriesInfo?.description}
                <div>
                  <div class="mb-1 text-xs font-bold uppercase tracking-[0.08em] text-white/45">Description</div>
                  <p class="whitespace-pre-line text-sm leading-relaxed text-white/85">{seriesInfo.description}</p>
                </div>
              {/if}

              {#if seriesInfo?.genres?.length}
                <div>
                  <div class="mb-1.5 text-xs font-bold uppercase tracking-[0.08em] text-white/45">Genres</div>
                  <div class="flex flex-wrap gap-1.5">
                    {#each seriesInfo.genres as g}
                      <span class="rounded-full bg-white/[0.07] px-2.5 py-0.5 text-xs font-semibold text-white/80">{g}</span>
                    {/each}
                  </div>
                </div>
              {/if}

              <div>
                <div class="mb-1 text-xs font-bold uppercase tracking-[0.08em] text-white/45">Audio</div>
                {#if audioLabels.length}
                  <p class="text-sm leading-relaxed text-white/80">{audioLabels.join(', ')}</p>
                {:else}
                  <p class="text-xs text-white/45">Not listed</p>
                {/if}
              </div>

              <div>
                <div class="mb-1 text-xs font-bold uppercase tracking-[0.08em] text-white/45">Subtitles</div>
                {#if subtitleLabels.length}
                  <p class="text-sm leading-relaxed text-white/80">{subtitleLabels.join(', ')}</p>
                {:else}
                  <p class="text-xs text-white/45">Not listed</p>
                {/if}
              </div>

              {#if seriesInfo?.contentDescriptors?.length}
                <div>
                  <div class="mb-1 text-xs font-bold uppercase tracking-[0.08em] text-white/45">Content advisories</div>
                  <p class="text-xs leading-relaxed text-white/65">{seriesInfo.contentDescriptors.join(', ')}</p>
                </div>
              {/if}

              {#if seriesInfo?.availabilityNotes}
                <div>
                  <div class="mb-1 text-xs font-bold uppercase tracking-[0.08em] text-white/45">Availability</div>
                  <p class="text-xs leading-relaxed text-white/65">{seriesInfo.availabilityNotes}</p>
                </div>
              {/if}
            </div>

            <div class="mt-3 shrink-0 space-y-1 border-t border-white/10 pt-3">
              {#if shownTrailer}
                <button
                  id="opt-details-trailer"
                  data-focusable
                  data-focus-self
                  data-up="#opt-details-scroll"
                  data-down="#opt-details-back"
                  onclick={playTrailer}
                  class={rowCls}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5 shrink-0 text-white/70 transition group-select:text-brand">
                    <path d="M7 4v16l13 -8z" />
                  </svg>
                  <span class="min-w-0 flex-1">
                    <span class="block">Watch trailer</span>
                    <span class="block truncate text-xs font-normal text-white/45">{trailerNote}</span>
                  </span>
                </button>
              {/if}
              <button
                id="opt-details-back"
                data-focusable
                data-focus-self
                data-up={shownTrailer ? '#opt-details-trailer' : '#opt-details-scroll'}
                onclick={backEpisodeOptions}
                class={rowCls}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5 shrink-0 text-white/70 transition group-select:text-brand">
                  <path d="M15 6l-6 6l6 6" />
                </svg>
                <span>Back</span>
              </button>
            </div>
          </div>
        {:else if isSeries}
          <div class="px-3 pb-1 pt-3 text-xs font-bold uppercase tracking-[0.08em] text-white/45">Library</div>

          {#if $episodeOptions.onToggleWatchlist && $episodeOptions.inWatchlist !== null}
            <button id="series-opt-watchlist" data-focusable data-focus-self onclick={toggleWatchlist} class={rowCls}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5 shrink-0 text-white/70 transition group-select:text-brand">
                {#if $episodeOptions.inWatchlist}
                  <path d="M5 12l5 5l10 -10" />
                {:else}
                  <path d="M12 5l0 14" /><path d="M5 12l14 0" />
                {/if}
              </svg>
              <span class="min-w-0 flex-1">
                <span class="block">{$episodeOptions.inWatchlist ? 'Remove from Watchlist' : 'Add to Watchlist'}</span>
              </span>
              {#if $episodeOptions.inWatchlist}
                <span class="shrink-0 text-xs font-semibold text-brand">Saved</span>
              {/if}
            </button>
          {/if}

          <button id="series-opt-lists" data-focusable data-focus-self onclick={openListsView} class={rowCls}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5 shrink-0 text-white/70 transition group-select:text-brand">
              <path d="M9 6l11 0" /><path d="M9 12l11 0" /><path d="M9 18l11 0" /><path d="M5 6l0 .01" /><path d="M5 12l0 .01" /><path d="M5 18l0 .01" />
            </svg>
            <span class="min-w-0 flex-1">
              <span class="block">Save to list</span>
              <span class="block truncate text-xs font-normal text-white/45">Add or remove from Crunchylists</span>
            </span>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4 shrink-0 text-white/40">
              <path d="M9 6l6 6l-6 6" />
            </svg>
          </button>

          <div class="px-3 pb-1 pt-4 text-xs font-bold uppercase tracking-[0.08em] text-white/45">Details</div>

          {#if seriesInfo}
            <button id="series-opt-info" data-focusable data-focus-self onclick={openSeriesDetails} class={rowCls}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5 shrink-0 text-white/70 transition group-select:text-brand">
                <circle cx="12" cy="12" r="9" /><path d="M12 9h.01" /><path d="M11 12h1v4h1" />
              </svg>
              <span class="min-w-0 flex-1">
                <span class="block">Series info</span>
                <span class="block truncate text-xs font-normal text-white/45">Full description, audio &amp; subtitles</span>
              </span>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-4 w-4 shrink-0 text-white/40">
                <path d="M9 6l6 6l-6 6" />
              </svg>
            </button>
          {/if}

          {#if shownTrailer}
            <button id="series-opt-trailer" data-focusable data-focus-self onclick={playTrailer} class={rowCls}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5 shrink-0 text-white/70 transition group-select:text-brand">
                <path d="M7 4v16l13 -8z" />
              </svg>
              <span class="min-w-0 flex-1">
                <span class="block">Watch trailer</span>
                <span class="block truncate text-xs font-normal text-white/45">{trailerNote}</span>
              </span>
            </button>
          {/if}

          <div class="px-3 pb-1 pt-4 text-xs font-bold uppercase tracking-[0.08em] text-white/45">Tracking</div>

          {#if trackerLoading}
            <div class="flex items-center gap-3 px-3 py-3 text-xs text-white/45">Checking tracker status…</div>
          {:else if tracker && (tracker.anilistConnected || tracker.malConnected)}
            {#if tracker.anilistConnected}
              <button
                id="series-opt-anilist"
                data-focusable
                data-focus-self
                disabled={trackerBusy === 'anilist' || !tracker.anilistId}
                onclick={() => toggleTracker('anilist')}
                class="{rowCls} disabled:opacity-45"
              >
                <TrackerIcon provider="anilist" size="sm" />
                <span class="min-w-0 flex-1">
                  <span class="block">{tracker.trackedAniList ? 'Tracking on AniList' : 'Track on AniList'}</span>
                  <span class="block truncate text-xs font-normal text-white/45">
                    {#if !tracker.anilistId}
                      No AniList match found
                    {:else if tracker.trackedAniList}
                      Auto-syncs watched episodes
                    {:else}
                      Sync progress to your AniList
                    {/if}
                  </span>
                </span>
                {#if tracker.trackedAniList}
                  <span class="shrink-0 text-xs font-semibold text-brand">On</span>
                {/if}
              </button>
            {/if}

            {#if tracker.malConnected}
              <button
                id="series-opt-mal"
                data-focusable
                data-focus-self
                disabled={trackerBusy === 'mal' || !tracker.malId}
                onclick={() => toggleTracker('mal')}
                class="{rowCls} disabled:opacity-45"
              >
                <TrackerIcon provider="mal" size="sm" />
                <span class="min-w-0 flex-1">
                  <span class="block">{tracker.trackedMal ? 'Tracking on MyAnimeList' : 'Track on MyAnimeList'}</span>
                  <span class="block truncate text-xs font-normal text-white/45">
                    {#if !tracker.malId}
                      No MyAnimeList match found
                    {:else if tracker.trackedMal}
                      Auto-syncs watched episodes
                    {:else}
                      Sync progress to your MAL
                    {/if}
                  </span>
                </span>
                {#if tracker.trackedMal}
                  <span class="shrink-0 text-xs font-semibold text-brand">On</span>
                {/if}
              </button>
            {/if}
          {:else}
            <button id="series-opt-tracker-settings" data-focusable data-focus-self onclick={openSettings} class={rowCls}>
              <span class="flex shrink-0 items-center -space-x-1.5">
                <span class="relative z-10 rounded-md ring-2 ring-[#141519]">
                  <TrackerIcon provider="anilist" size="sm" />
                </span>
                <span class="relative z-20 rounded-md ring-2 ring-[#141519]">
                  <TrackerIcon provider="mal" size="sm" />
                </span>
                <span class="relative z-30 grid h-6 w-6 place-items-center rounded-md bg-surface-2 text-white/75 ring-2 ring-[#141519] transition group-select:text-brand">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-3.5 w-3.5">
                    <path d="M12 15a3 3 0 1 0 0 -6a3 3 0 0 0 0 6z" /><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06 .06a2 2 0 1 1 -2.83 2.83l-.06 -.06a1.65 1.65 0 0 0 -1.82 -.33a1.65 1.65 0 0 0 -1 1.51v.17a2 2 0 1 1 -4 0v-.09a1.65 1.65 0 0 0 -1.08 -1.51a1.65 1.65 0 0 0 -1.82 .33l-.06 .06a2 2 0 1 1 -2.83 -2.83l.06 -.06a1.65 1.65 0 0 0 .33 -1.82a1.65 1.65 0 0 0 -1.51 -1h-.17a2 2 0 1 1 0 -4h.09a1.65 1.65 0 0 0 1.51 -1.08a1.65 1.65 0 0 0 -.33 -1.82l-.06 -.06a2 2 0 1 1 2.83 -2.83l.06 .06a1.65 1.65 0 0 0 1.82 .33h.08a1.65 1.65 0 0 0 1 -1.51v-.17a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51a1.65 1.65 0 0 0 1.82 -.33l.06 -.06a2 2 0 1 1 2.83 2.83l-.06 .06a1.65 1.65 0 0 0 -.33 1.82v.08a1.65 1.65 0 0 0 1.51 1h.17a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0 -1.51 1z" />
                  </svg>
                </span>
              </span>
              <span class="min-w-0 flex-1">
                <span class="block text-sm text-white/85">Connect tracker accounts</span>
                <span class="block truncate text-xs font-normal text-white/45">Link AniList or MyAnimeList in Settings</span>
              </span>
            </button>
          {/if}

          {#if $downloads.available}
            <div class="px-3 pb-1 pt-4 text-xs font-bold uppercase tracking-[0.08em] text-white/45">Offline</div>
            <button
              id="series-opt-download-all"
              data-focusable
              data-focus-self
              disabled={dlAllBusy}
              onclick={downloadEveryEpisode}
              class={rowCls}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5 shrink-0 text-white/70 transition group-select:text-brand">
                <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2" /><path d="M7 11l5 5l5 -5" /><path d="M12 4l0 12" />
              </svg>
              <span class="min-w-0 flex-1">
                <span class="block">{dlAllBusy ? 'Queuing episodes…' : 'Download every episode'}</span>
                <span class="block truncate text-xs font-normal text-white/45">
                  {$episodeOptions.seasons.length > 1
                    ? `All ${$episodeOptions.seasons.length} seasons · ${dlDetail}`
                    : `${remainingSeason.length} ${remainingSeason.length === 1 ? 'episode' : 'episodes'} · ${dlDetail}`}
                </span>
              </span>
            </button>
          {/if}
        {:else if info}
          <div class="px-3">
            <p class="mb-4 text-sm leading-relaxed text-white/65 2xl:mb-10">{info.text}</p>
            <!-- Compact on the Deck's 800px height so Close stays high; larger and roomier when docked. -->
            <div class="mx-auto mb-2 grid h-44 w-44 place-items-center rounded-card bg-white p-2.5 2xl:mb-3 2xl:h-60 2xl:w-60">
              {#if infoQr}<img src={infoQr} alt="QR code for {info.title}" class="h-full w-full" />{/if}
            </div>
            <p class="mb-4 text-center text-xs text-white/40 2xl:mb-10">{new URL(info.url).host}</p>
          </div>
          <button id="opt-info-close" data-focusable data-focus-self onclick={closeEpisodeOptions} class={rowCls}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5 shrink-0 text-white/70 transition group-select:text-brand">
              <path d="M18 6l-12 12" /><path d="M6 6l12 12" />
            </svg>
            <span>Close</span>
          </button>
        {:else if ep}
          <div class="px-3 pb-1 pt-3 text-xs font-bold uppercase tracking-[0.08em] text-white/45">Episode</div>

          {#if dlDone}
            <button id="ep-opt-play-offline" data-focusable data-focus-self onclick={playOffline} class={rowCls}>
              <svg viewBox="0 0 24 24" fill="currentColor" class="h-5 w-5 shrink-0 text-white/70 transition group-select:text-brand">
                <path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11.07-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z" />
              </svg>
              <span class="min-w-0 flex-1">
                <span class="block">Play offline</span>
                <span class="block truncate text-xs font-normal text-white/45">
                  Saved{dl?.height ? ` · ${dl.height}p` : ''}{dl?.fileSize ? ` · ${fmtBytes(dl.fileSize)}` : ''}
                </span>
              </span>
            </button>
          {/if}

          <button id="ep-opt-play" data-focusable data-focus-self onclick={playOnline} class={rowCls}>
            <svg viewBox="0 0 24 24" fill="currentColor" class="h-5 w-5 shrink-0 text-white/70 transition group-select:text-brand">
              <path d="M8 5.14v13.72a1 1 0 0 0 1.52.85l11.07-6.86a1 1 0 0 0 0-1.7L9.52 4.29A1 1 0 0 0 8 5.14z" />
            </svg>
            <span class="min-w-0 flex-1">
              <span class="block">{dlDone ? 'Stream online' : ep.playhead && !ep.watched ? 'Resume episode' : 'Play episode'}</span>
            </span>
          </button>

          {#if $downloads.available}
            {#if dlActive && dl}
              <button id="ep-opt-cancel" data-focusable data-focus-self onclick={cancelOne} class={rowCls}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5 shrink-0 text-white/70 transition group-select:text-brand">
                  <path d="M18 6l-12 12" /><path d="M6 6l12 12" />
                </svg>
                <span class="min-w-0 flex-1">
                  <span class="block">Cancel download</span>
                  <span class="block truncate text-xs font-normal text-white/45">
                    {stageLabel(dl)}{dl.state === 'downloading' && dl.total ? ` · ${dlPct}%` : ''}
                  </span>
                </span>
              </button>
            {:else if dlDone}
              <button id="ep-opt-delete" data-focusable data-focus-self onclick={removeOne} class={rowCls}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5 shrink-0 text-white/70 transition group-select:text-brand">
                  <path d="M4 7l16 0" /><path d="M10 11l0 6" /><path d="M14 11l0 6" /><path d="M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2 -2l1 -12" /><path d="M9 7v-3a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v3" />
                </svg>
                <span class="min-w-0 flex-1">
                  <span class="block">Delete download</span>
                  <span class="block truncate text-xs font-normal text-white/45">Remove saved file from device</span>
                </span>
              </button>
            {:else}
              <button id="ep-opt-download" data-focusable data-focus-self onclick={downloadOne} class={rowCls}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5 shrink-0 text-white/70 transition group-select:text-brand">
                  <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2" /><path d="M7 11l5 5l5 -5" /><path d="M12 4l0 12" />
                </svg>
                <span class="min-w-0 flex-1">
                  <span class="block">Download episode</span>
                  <span class="block truncate text-xs font-normal text-white/45">{dlDetail}</span>
                </span>
              </button>
            {/if}

            {#if $episodeOptions.seasonEpisodes.length > 1 && remainingSeason.length > 0}
              <div class="px-3 pb-1 pt-4 text-xs font-bold uppercase tracking-[0.08em] text-white/45">Season</div>
              <button id="ep-opt-download-season" data-focusable data-focus-self onclick={downloadSeason} class={rowCls}>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="h-5 w-5 shrink-0 text-white/70 transition group-select:text-brand">
                  <path d="M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2 -2v-2" /><path d="M7 11l5 5l5 -5" /><path d="M12 4l0 12" />
                </svg>
                <span class="min-w-0 flex-1">
                  <span class="block">Download season</span>
                  <span class="block truncate text-xs font-normal text-white/45">
                    {remainingSeason.length} {remainingSeason.length === 1 ? 'episode' : 'episodes'} · {dlDetail}
                  </span>
                </span>
              </button>
            {/if}
          {/if}
        {/if}
      </div>

      <div class="flex items-center gap-5 border-t border-white/10 px-6 py-3.5 text-sm font-medium text-white/60">
        <span class="inline-flex items-center gap-2"><ButtonGlyph button="a" size="xs" /> Select</span>
        <span class="inline-flex items-center gap-2"><ButtonGlyph button="b" size="xs" /> {subview === 'lists' ? 'Back' : 'Close'}</span>
      </div>
    </aside>
  </div>
{/if}
