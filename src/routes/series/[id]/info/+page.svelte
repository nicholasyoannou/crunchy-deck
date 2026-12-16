<script lang="ts">
  import { onMount } from 'svelte'
  import { page } from '$app/stores'
  import { mapSeriesInfo, mapSeasons } from '$lib/api/map'
  import { authGuard } from '$lib/api/guard'
  import type { CrSeriesInfo, CrSeason } from '$lib/api/types'
  import { langLabel, AUDIO_LANGUAGES, SUBTITLE_LANGUAGES } from '$lib/data/languages'
  import { spoilerFree } from '$lib/playback/spoilerFree'
  import { openTrailerOverlay } from '$lib/ui/trailerOverlay'
  import { formatAvailabilityNote } from '$lib/data/availabilityNotes'
  import { openThemePlayer } from '$lib/ui/themePlayer'

  // Series › Series info: everything about the show on one page, with its trailers (one per season) and its
  // openings and endings (AnimeThemes, grouped by season). Each card plays fullscreen; B goes back to the series.
  const id = $page.params.id ?? ''
  let phase = $state<'loading' | 'ready' | 'error'>('loading')
  let error = $state('')
  let info = $state<CrSeriesInfo | null>(null)
  let trailers = $state<{ label: string; trailer: SeriesTrailer }[] | null>(null) // null: still looking
  let groups = $state<ThemeGroup[] | null>(null)

  const norm = (t: string) => t.toLowerCase().replace(/[’`]/g, "'")
  // Season titles usually repeat the series name ("Frieren … Season 2"); labels only need the season part.
  const seasonPart = (title: string) => {
    const series = info?.title ?? ''
    return series && norm(title).startsWith(norm(series)) ? title.slice(series.length).replace(/^[\s:–-]+/, '') : title
  }
  const audio = $derived((info?.audioLocales ?? []).map((l) => langLabel(AUDIO_LANGUAGES, l, l)))
  const subtitles = $derived((info?.subtitleLocales ?? []).map((l) => langLabel(SUBTITLE_LANGUAGES, l, l)))
  // Spoiler-free mode hides songs that only exist in a spoiler cut; otherwise they're tagged.
  const shownGroups = $derived(
    (groups ?? [])
      .map((g) => ({ ...g, themes: g.themes.filter((t) => !(t.spoiler && $spoilerFree)) }))
      .filter((g) => g.themes.length > 0)
  )

  function focusFirstIfIdle() {
    requestAnimationFrame(() => {
      const a = document.activeElement
      if (!a || a === document.body || a.id === 'app-content') document.querySelector<HTMLElement>('#series-info [data-focusable]')?.focus()
    })
  }

  async function loadTrailers(seasons: CrSeason[], first: SeriesTrailer | null) {
    const title = info?.title ?? ''
    const later = await Promise.all(
      seasons.slice(1).map((s) =>
        window.cr.trailer?.season
          ? window.cr.trailer.season(title, s.title, s.number, id).then((r) => (r.ok && r.data ? { season: s, trailer: r.data } : null))
          : Promise.resolve(null)
      )
    )
    const seen = new Set<string>()
    const list: { label: string; trailer: SeriesTrailer }[] = []
    const add = (label: string, t: SeriesTrailer | null) => {
      if (!t?.id || seen.has(t.id)) return // a later season can fall back to the same trailer
      seen.add(t.id)
      list.push({ label, trailer: t })
    }
    add(seasons.length > 1 ? `${seasonPart(seasons[0].title) || 'Season 1'} trailer` : 'Official trailer', first)
    for (const x of later) if (x) add(`${seasonPart(x.season.title) || `Season ${x.season.number}`} trailer`, x.trailer)
    trailers = list
    focusFirstIfIdle()
  }

  onMount(async () => {
    const res = await window.cr.api.series(id)
    if (!res.ok) {
      if (authGuard(res)) return
      phase = 'error'
      error = res.error
      return
    }
    info = mapSeriesInfo(res.data.series)
    const seasons = mapSeasons(res.data.seasons)
    phase = 'ready'
    const tracker = window.cr.trackers ? await window.cr.trackers.resolveSeries(id, info?.title ?? '') : null
    const anilistId = tracker?.ok ? tracker.data.anilistId : null
    void loadTrailers(seasons, tracker?.ok ? tracker.data.trailer : null)
    if (anilistId) {
      void window.cr.api.themes(anilistId).then((r) => {
        groups = r.ok ? r.data : []
        focusFirstIfIdle()
      })
    } else groups = []
  })

  function playTrailer(t: SeriesTrailer, focusId: string) {
    openTrailerOverlay({ title: info?.title ?? 'Trailer', channel: t.channel ?? '', videoId: t.id, url: t.url, returnFocusId: focusId })
  }
  // "Opening 2"; AnimeThemes suffixes alternate songs in the same slot ("ED1-TV": the broadcast-only ending).
  const themeLabel = (t: ThemeSong) => {
    const variant = /-(\w+)$/.exec(t.slug)?.[1]
    return `${t.type === 'OP' ? 'Opening' : 'Ending'} ${t.sequence}${variant ? ` · ${variant}` : ''}`
  }
  function playTheme(t: ThemeSong, focusId: string) {
    openThemePlayer({
      src: t.video,
      karaoke: t.karaoke,
      eyebrow: themeLabel(t),
      title: t.title,
      subtitle: [t.artists.join(', '), t.episodes ? `Episodes ${t.episodes.replace(/-/g, '–')}` : ''].filter(Boolean).join(' · '),
      returnFocusId: focusId
    })
  }

  const card = 'group shrink-0 text-left outline-none transition duration-150'
  const ring = 'transition group-select:shadow-[0_0_0_3px_#F47521,0_12px_30px_rgba(0,0,0,0.6)]'
</script>

{#if phase === 'error'}
  <div class="grid h-screen place-items-center text-center">
    <div>
      <p class="mb-2 text-xl font-bold text-brand">Couldn't load this series</p>
      <p class="max-w-md text-sm text-white/50">{error}</p>
    </div>
  </div>
{:else}
  <div id="series-info" class="relative h-screen overflow-y-auto" style="scroll-padding-top:2rem">
    <!-- The show's art, held back behind a dark wash so the text stays readable. -->
    <div class="pointer-events-none fixed inset-0">
      {#if info?.background}<img src={info.background} alt="" class="h-full w-full object-cover opacity-45" />{/if}
      <div class="absolute inset-0 bg-gradient-to-r from-surface via-surface/[0.92] to-surface/60"></div>
      <div class="absolute inset-0 bg-gradient-to-t from-surface via-surface/40 to-transparent"></div>
    </div>

    <div class="relative px-10 pb-16 pt-8">
      <!-- The details are the page's first stop, so it opens at the top; Down goes on to the trailers and Up from
           them snaps back up here (to the first card, not whichever is nearest its middle). Nothing to press, so no focus ring. -->
      <div id="info-top" data-focusable data-focus-self data-scroll-top data-down="#series-info button[data-focusable]" tabindex="-1" class="outline-none">
        <div class="mb-1 text-xs font-extrabold uppercase tracking-[0.12em] text-brand">Series info</div>
        {#if info}
          <h1 class="max-w-4xl text-4xl font-black leading-tight drop-shadow-lg">{info.title}</h1>

          {#if info.maturityRating || info.contentDescriptors?.length}
            <div class="mt-3 flex flex-wrap items-center gap-3">
              {#if info.maturityRating}
                <span class="rounded-md bg-white px-2.5 py-0.5 text-sm font-black text-black">{info.maturityRating}</span>
              {/if}
              {#if info.contentDescriptors?.length}
                <span class="text-sm font-semibold text-white/70">{info.contentDescriptors.join(' · ')}</span>
              {/if}
            </div>
          {/if}

          <div class="mt-3 flex max-w-4xl flex-wrap gap-2 text-xs font-bold">
            {#if info.seasonCount}<span class="rounded-md bg-white/10 px-2.5 py-1">{info.seasonCount} {info.seasonCount === 1 ? 'Season' : 'Seasons'}</span>{/if}
            {#if info.episodeCount}<span class="rounded-md bg-white/10 px-2.5 py-1">{info.episodeCount} {info.episodeCount === 1 ? 'Episode' : 'Episodes'}</span>{/if}
            {#if info.publisher}<span class="rounded-md bg-white/10 px-2.5 py-1">{info.publisher}</span>{/if}
            {#each info.genres ?? [] as g}<span class="rounded-md bg-white/[0.06] px-2.5 py-1 capitalize text-white/75">{g.replace(/[-_]/g, ' ')}</span>{/each}
          </div>

          {#if info.description}
            <p class="mt-5 max-w-3xl whitespace-pre-line text-[15px] leading-relaxed text-white/85">{info.description}</p>
          {/if}

          {#if audio.length || subtitles.length}
            <dl class="mt-4 max-w-3xl space-y-1 text-sm">
              {#if audio.length}<div class="flex gap-3"><dt class="w-20 shrink-0 font-bold text-white/45">Audio</dt><dd class="text-white/75">{audio.join(', ')}</dd></div>{/if}
              {#if subtitles.length}<div class="flex gap-3"><dt class="w-20 shrink-0 font-bold text-white/45">Subtitles</dt><dd class="text-white/75">{subtitles.join(', ')}</dd></div>{/if}
            </dl>
          {/if}
          {#if info.availabilityNotes}<p class="mt-3 max-w-3xl text-xs text-white/45">{formatAvailabilityNote(info.availabilityNotes)}</p>{/if}
        {:else}
          <div class="shimmer h-10 w-[28rem] max-w-full rounded"></div>
          <div class="shimmer mt-4 h-4 w-[36rem] max-w-full rounded"></div>
          <div class="shimmer mt-2 h-4 w-[30rem] max-w-full rounded"></div>
        {/if}
      </div>

      <!-- Trailers: one per season. -->
      {#if trailers === null || trailers.length > 0}
        <h2 class="mb-3 mt-9 text-xs font-extrabold uppercase tracking-[0.12em] text-white/50">Trailers</h2>
        <div class="flex flex-wrap gap-5">
          {#if trailers === null}
            {#each [0, 1] as _}<div class="shimmer aspect-video w-72 rounded-card"></div>{/each}
          {:else}
            {#each trailers as t, i (t.trailer.id)}
              {@const fid = `info-trailer-${i}`}
              <button id={fid} data-focusable data-focus-self onclick={() => playTrailer(t.trailer, fid)} class="{card} w-72">
                <div class="relative aspect-video overflow-hidden rounded-card bg-surface-2 {ring}">
                  <img
                    src={t.trailer.thumbnail ?? `https://i.ytimg.com/vi/${t.trailer.id}/hqdefault.jpg`}
                    alt=""
                    class="h-full w-full object-cover transition duration-200 group-select:scale-105"
                  />
                  <div class="absolute inset-0 grid place-items-center bg-black/30 transition group-select:bg-black/10">
                    <div class="grid h-12 w-12 place-items-center rounded-full bg-black/60 pl-0.5 text-xl text-white">▶</div>
                  </div>
                </div>
                <div class="mt-2 text-sm font-bold text-white/90">{t.label}</div>
                {#if t.trailer.channel}<div class="text-xs text-white/45">{t.trailer.channel}</div>{/if}
              </button>
            {/each}
          {/if}
        </div>
      {/if}

      <!-- Openings and endings, by season. -->
      {#if groups === null || shownGroups.length > 0}
        <h2 class="mb-1 mt-9 text-xs font-extrabold uppercase tracking-[0.12em] text-white/50">Openings and endings</h2>
        {#if groups === null}
          <div class="mt-3 flex flex-wrap gap-4">{#each [0, 1, 2] as _}<div class="shimmer h-[104px] w-64 rounded-card"></div>{/each}</div>
        {:else}
          {#each shownGroups as g, gi}
            <div class="mb-3 mt-4 text-sm font-bold text-white/70">
              {seasonPart(g.title) || (gi === 0 ? 'Season 1' : g.title)}{#if g.year}<span class="ml-1.5 font-semibold text-white/35">· {g.year}</span>{/if}
            </div>
            <div class="flex flex-wrap gap-4">
              {#each g.themes as t, ti}
                {@const fid = `info-theme-${gi}-${ti}`}
                <button id={fid} data-focusable data-focus-self onclick={() => playTheme(t, fid)} class="{card} w-64">
                  <div class="h-full rounded-card bg-surface-1/90 px-4 py-3.5 ring-1 ring-white/10 {ring} group-select:bg-surface-2">
                    <div class="flex items-center gap-2 text-[11px] font-extrabold uppercase tracking-[0.1em] text-brand">
                      {themeLabel(t)}
                      {#if t.spoiler}<span class="rounded bg-amber-400/15 px-1.5 py-px text-[10px] text-amber-300">Spoiler</span>{/if}
                      {#if t.karaoke}<span class="ml-auto rounded bg-white/10 px-1.5 py-px text-[10px] text-white/70">Karaoke</span>{/if}
                    </div>
                    <div class="mt-1 line-clamp-1 text-base font-extrabold text-white">{t.title || 'Untitled'}</div>
                    <div class="line-clamp-1 text-xs font-semibold text-white/60">{t.artists.join(', ')}</div>
                    {#if t.episodes}<div class="mt-1.5 text-xs text-white/40">Episodes {t.episodes.replace(/-/g, '–')}</div>{/if}
                  </div>
                </button>
              {/each}
            </div>
          {/each}
          <p class="mt-6 text-xs text-white/30">
            Openings and endings from AnimeThemes.moe{#if shownGroups.some((g) => g.themes.some((t) => t.karaoke))}, karaoke from kara.moe{/if}
          </p>
        {/if}
      {/if}
    </div>
  </div>
{/if}
