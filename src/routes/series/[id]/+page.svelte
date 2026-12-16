<script lang="ts">
  import { onMount } from 'svelte'
  import { page } from '$app/stores'
  import { goto } from '$app/navigation'
  import { mapSeriesInfo, mapSeasons, mapEpisodes, placeholder } from '$lib/api/map'
  import { downloads, refreshDownloads, downloadSeriesKey, episodeFromDownload } from '$lib/downloads/store'
  import { authGuard } from '$lib/api/guard'
  import { takeHint, type SeriesHint } from '$lib/api/seriesHint'
  import { takeSeriesReturn, getReturnToEpisode } from '$lib/playback/seriesReturn'
  import type { CrSeriesInfo, CrSeason, CrEpisode, CrUpNext } from '$lib/api/types'
  import SeriesHero from '$lib/ui/SeriesHero.svelte'
  import EpisodeGrid from '$lib/ui/EpisodeGrid.svelte'
  import { openEpisodeOptions, openSeriesOptions } from '$lib/ui/episodeOptions'
  import { openTrailerOverlay } from '$lib/ui/trailerOverlay'
  import { prefs, loadPrefs } from '$lib/api/prefsStore'
  import { checkContentRestriction } from '$lib/data/contentRatings'
  import { formatAvailabilityNote } from '$lib/data/availabilityNotes'

  const startId = $page.params.id ?? ''
  let hint: SeriesHint | null = $state(takeHint(startId))
  const spot = takeSeriesReturn(startId) // back from the player: what was playing
  let phase: 'loading' | 'ready' | 'error' = $state('loading')
  let info: CrSeriesInfo | null = $state(null)
  let seasons: CrSeason[] = $state([])
  let selected = $state(0)
  let episodes: CrEpisode[] = $state([])
  let epsLoading = $state(true)
  let upNext = $state<CrUpNext>(null)
  let inWatchlist: boolean | null = $state(null)
  let wlBusy = false
  let error = $state('')
  let mounted = true
  let epsReq = 0

  // Focus `resolve()` only if the page is still mounted, no overlay has #app-content inert, and
  // focus hasn't already moved to another control on the page.
  function focusIfIdle(resolve: () => HTMLElement | null, allowReplacingId?: string) {
    requestAnimationFrame(() => {
      if (!mounted) return
      const root = document.getElementById('app-content')
      if (root?.hasAttribute('inert')) return
      const a = document.activeElement as HTMLElement | null
      const idle =
        !a ||
        a === document.body ||
        a === root ||
        (!!allowReplacingId && a.id === allowReplacingId)
      if (!idle) return
      const el = resolve()
      if (el && !el.closest('[inert]')) el.focus()
    })
  }

  const restriction = $derived.by(() => {
    if (!info?.maturityRating || !$prefs) return null
    const res = checkContentRestriction(info.maturityRating, $prefs.extendedMaturityRating, $prefs.matureContent, $prefs.country)
    return res.restricted ? res : null
  })
  const playable = $derived.by(() => {
    const u = upNext
    return epsLoading || episodes.length > 0 || !!(u && !u.fullyWatched)
  })

  // ?downloaded (Downloads › a series): only what is saved on the device, so the page works offline.
  const downloadedView = $page.url.searchParams.has('downloaded')
  const saved = $derived(
    downloadedView
      ? $downloads.items.filter((i) => i.state === 'done' && downloadSeriesKey(i) === startId)
      : []
  )
  const savedEpisodes = (season: number): CrEpisode[] =>
    saved
      .filter((i) => (i.seasonNumber ?? 0) === season)
      .sort((a, b) => (a.episodeNumber ?? 0) - (b.episodeNumber ?? 0))
      .map(episodeFromDownload)
  // Follows the store, so deleting from the options drawer drops the episode here too.
  $effect(() => {
    if (downloadedView && seasons[selected]) episodes = savedEpisodes(seasons[selected].number)
  })

  async function showDownloaded() {
    const snap = await refreshDownloads()
    if (!mounted) return
    if (!saved.length) {
      phase = 'error'
      error = 'No downloaded episodes of this series are left.'
      return
    }
    const s = snap?.series?.[startId]
    info = {
      id: startId,
      title: s?.title || saved[0].seriesTitle,
      description: s?.description ?? '',
      background: s?.background ?? saved[0].thumbnail ?? placeholder(startId)
    }
    const numbers = [...new Set(saved.map((i) => i.seasonNumber ?? 0))].sort((a, b) => a - b)
    seasons = numbers.map((n) => ({ id: String(n), number: n, title: s?.seasons.find((x) => x.number === n)?.title ?? `Season ${n}` }))
    // Resume like the online page: the episode in progress, else the first one not watched yet
    // (nothing started yet: plain Play from the first season).
    const all = numbers.flatMap(savedEpisodes)
    const next = all.find((e) => e.progress && !e.watched) ?? all.find((e) => !e.watched)
    if (next && all.some((e) => e.progress)) {
      upNext = { id: next.id, seasonNumber: next.seasonNumber, episodeNumber: next.episodeNumber, playhead: next.playhead ?? 0, fullyWatched: false }
      if (getReturnToEpisode()) selected = numbers.indexOf(next.seasonNumber)
    }
    if (spot) {
      const want = numbers.indexOf(spot.season ?? -1)
      if (want >= 0) selected = want
    }
    epsLoading = false
    phase = 'ready'
    const curEps = seasons[selected] ? savedEpisodes(seasons[selected].number) : []
    const ep = spot?.episode != null ? curEps.findIndex((e) => e.episodeNumber === spot.episode) : -1
    if (ep >= 0) {
      focusIfIdle(() => document.getElementById(`ep-${ep}`), 'hero-play')
    } else {
      focusIfIdle(() => document.querySelector<HTMLElement>('#app-content [data-focusable]'))
    }
  }

  async function toggleWatchlist(): Promise<boolean | null> {
    if (wlBusy || inWatchlist === null) return inWatchlist
    const want = !inWatchlist
    inWatchlist = want // optimistic
    wlBusy = true
    const res = want
      ? await window.cr.api.watchlistAdd(startId)
      : await window.cr.api.watchlistRemove(startId)
    wlBusy = false
    if (!res.ok) {
      inWatchlist = !want // revert on failure
      authGuard(res)
    }
    return inWatchlist
  }

  async function loadEps(seasonId: string) {
    const req = ++epsReq
    epsLoading = true
    episodes = []
    const res = await window.cr.api.episodes(seasonId)
    if (!mounted || req !== epsReq) return
    episodes = res.ok ? mapEpisodes(res.data) : []
    epsLoading = false
  }

  // Trailers for the options drawer, looked up ahead of time (the series trailer on load, a later season's own when
  // its chip is picked) so the drawer shows Watch trailer from the start or not at all.
  let seriesTrailer = $state<SeriesTrailer | null>(null)
  let seasonTrailers = $state<Record<string, SeriesTrailer | null>>({})
  let askedSeriesTrailer = false
  const askedTrailers = new Set<string>()
  $effect(() => {
    const title = info?.title
    if (!title || downloadedView || askedSeriesTrailer || !window.cr.trackers) return
    askedSeriesTrailer = true
    void window.cr.trackers.resolveSeries(startId, title).then((r) => (seriesTrailer = r.ok ? r.data.trailer : null))
  })
  $effect(() => {
    const s = seasons[selected]
    const title = info?.title
    if (!s || selected === 0 || !title || downloadedView || askedTrailers.has(s.id) || !window.cr.trailer?.season) return
    askedTrailers.add(s.id)
    void window.cr.trailer.season(title, s.title, s.number, startId).then((r) => (seasonTrailers[s.id] = r.ok ? r.data : null))
  })

  async function selectSeason(i: number) {
    if (i === selected && episodes.length) return
    selected = i
    if (seasons[i] && !downloadedView) await loadEps(seasons[i].id)
  }

  // L1/R1: previous / next season, focusing its chip so the change is visible.
  $effect(() => {
    const onStep = (e: Event) => {
      const i = selected + (e as CustomEvent<number>).detail
      if (i < 0 || i >= seasons.length) return
      void selectSeason(i)
      requestAnimationFrame(() => document.getElementById(`season-${i}`)?.focus())
    }
    window.addEventListener('cr:season-step', onStep)
    return () => window.removeEventListener('cr:season-step', onStep)
  })

  const heroTrailer = $derived.by(() => {
    const curSeason = seasons[selected]
    return (curSeason && seasonTrailers[curSeason.id]) || seriesTrailer
  })
  function playHeroTrailer() {
    const t = heroTrailer
    if (!t?.id) return
    const curSeason = seasons[selected]
    const series = info?.title ?? hint?.title ?? 'Trailer'
    const fallbackTitle = curSeason && seasonTrailers[curSeason.id] ? curSeason.title : series
    openTrailerOverlay({
      title: t.title?.trim() || fallbackTitle,
      channel: t.channel?.trim() || '',
      videoId: t.id,
      url: t.url,
      returnFocusId: 'hero-trailer'
    })
  }

  function play(epId: string, t = 0) {
    const local = saved.find((i) => i.episodeId === epId)
    if (local) return goto(`/watch/offline/${local.id}`) // resumes from its own saved playhead
    goto(`/watch/${epId}${t > 0 ? `?t=${Math.floor(t)}` : ''}`)
  }
  function playMain() {
    if (upNext && !upNext.fullyWatched) play(upNext.id, upNext.playhead)
    else if (episodes[0]) play(episodes[0].id)
  }

  function openOptions(ep: CrEpisode, returnFocusId: string) {
    const curSeason = seasons[selected]
    openEpisodeOptions({
      episode: ep,
      seriesId: startId,
      seriesTitle: info?.title ?? hint?.title ?? '',
      seasonNumber: ep.seasonNumber ?? curSeason?.number ?? null,
      seasonEpisodes: episodes,
      returnFocusId,
      onPlay: play
    })
  }

  function openSeriesMenu() {
    const curSeason = seasons[selected]
    openSeriesOptions({
      seriesId: startId,
      seriesTitle: info?.title ?? hint?.title ?? '',
      seriesInfo: info,
      seasons,
      seasonNumber: curSeason?.number ?? null,
      seasonEpisodes: episodes,
      inWatchlist,
      returnFocusId: 'hero-more',
      onToggleWatchlist: toggleWatchlist,
      trailer: seriesTrailer,
      seasonTrailer: (curSeason && seasonTrailers[curSeason.id]) ?? null
    })
  }

  onMount(() => {
    mounted = true
    void init()
    return () => {
      mounted = false
    }
  })

  async function init() {
    if (!window.cr) {
      phase = 'error'
      error = 'Preload bridge unavailable.'
      return
    }
    if (downloadedView) return showDownloaded()
    void loadPrefs()
    // Fire watchlist check alongside series metadata (still non-blocking) so the Watchlist button
    // is usually ready before the hero paints instead of shifting the More button mid-navigation.
    void window.cr.api.watchlistCheck(startId).then((r) => {
      if (mounted && r.ok) inWatchlist = r.data
    })
    const res = await window.cr.api.series(startId)
    if (!mounted) return
    if (!res.ok) {
      if (authGuard(res)) return
      phase = 'error'
      error = res.error
      return
    }
    const mappedInfo = mapSeriesInfo(res.data.series)
    if (!mappedInfo) {
      phase = 'error'
      error = 'This series is not available.'
      return
    }
    info = mappedInfo
    seasons = mapSeasons(res.data.seasons)
    upNext = res.data.upNext
    if (!seasons.length) {
      episodes = []
      epsLoading = false
    }
    phase = 'ready'
    // Focus the hero as soon as it renders so the first D-pad press works while episodes still load.
    focusIfIdle(() => document.querySelector<HTMLElement>('#app-content [data-focusable]'))
    // Back from the player: open on the season of what was playing, with that episode selected.
    const want = spot ? seasons.findIndex((s) => s.number === spot.season) : -1
    if (want > 0) selected = want
    if (seasons[selected]) {
      const initialReq = epsReq + 1
      await loadEps(seasons[selected].id)
      if (!mounted || epsReq !== initialReq) return
      const ep = spot?.episode != null ? episodes.findIndex((e) => e.episodeNumber === spot.episode) : -1
      if (ep >= 0) {
        focusIfIdle(() => document.getElementById(`ep-${ep}`), 'hero-play')
      } else {
        focusIfIdle(() => document.querySelector<HTMLElement>('#app-content [data-focusable]'), playable ? undefined : 'hero-play')
      }
    }
  }
</script>

{#if phase === 'error'}
  <div class="grid h-screen place-items-center text-center">
    <div>
      <p class="mb-2 text-xl font-bold text-brand">Couldn't load this title</p>
      <p class="max-w-md text-sm text-white/50">{error}</p>
    </div>
  </div>
{:else}
  <div class="h-screen overflow-y-auto" style="scroll-padding-top:1.5rem">
    <SeriesHero {hint} {info} {upNext} {playable} onplay={playMain}
      ontrailer={heroTrailer ? playHeroTrailer : undefined}
      {inWatchlist}
      restricted={restriction}
      ontoggle={downloadedView ? undefined : toggleWatchlist}
      onmore={downloadedView ? undefined : openSeriesMenu}
    />

    <div class="px-10 pb-16 pt-3">
      {#if info && seasons.length > 1}
        <div class="mb-6 flex flex-wrap items-center gap-2">
          {#each seasons as season, i}
            <button
              id={`season-${i}`}
              data-focusable
              data-focus-self
              data-up={playable ? '#hero-play' : heroTrailer ? '#hero-trailer' : undefined}
              data-down={episodes.length ? '#ep-0' : undefined}
              data-left={i > 0 ? `#season-${i - 1}` : undefined}
              data-right={i < seasons.length - 1 ? `#season-${i + 1}` : undefined}
              onclick={() => selectSeason(i)}
              class="rounded-full px-4 py-1.5 text-sm font-semibold outline-none transition select:ring-2 select:ring-brand {i ===
              selected
                ? 'bg-brand text-black'
                : 'bg-surface-2 text-white/80'}"
            >{season.title}</button>
          {/each}
        </div>
      {/if}

      <EpisodeGrid
        {episodes}
        loading={epsLoading}
        onplay={play}
        onoptions={openOptions}
        emptyTitle={seasons.length > 1 ? 'No episodes in this season' : 'No episodes available'}
        emptyDetail={info?.availabilityNotes
          ? formatAvailabilityNote(info.availabilityNotes)
          : seasons.length > 1
            ? "This season doesn't have any episodes available to watch yet."
            : "This series doesn't have any episodes available to watch yet."}
      />
    </div>
  </div>
{/if}
