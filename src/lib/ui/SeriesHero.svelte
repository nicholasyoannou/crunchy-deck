<script lang="ts">
  import type { CrSeriesInfo, CrUpNext } from '$lib/api/types'
  import type { SeriesHint } from '$lib/api/seriesHint'

  let {
    hint,
    info,
    upNext,
    playable = true,
    onplay,
    ontrailer,
    inWatchlist = null,
    restricted = null,
    ontoggle,
    onmore
  }: {
    hint: SeriesHint | null
    info: CrSeriesInfo | null
    upNext: CrUpNext
    playable?: boolean
    onplay: () => void
    ontrailer?: () => void
    inWatchlist?: boolean | null
    restricted?: { contentRating: string | null; profileLimit: string } | null
    ontoggle?: () => void
    onmore?: () => void
  } = $props()

  let bgLoaded = $state(false)
  const title = $derived(info?.title ?? hint?.title ?? '')

  const playLabel = $derived(
    upNext && !upNext.fullyWatched
      ? `Continue · S${upNext.seasonNumber} E${upNext.episodeNumber}`
      : 'Play'
  )
</script>

<div class="relative h-[58vh] overflow-hidden">
  {#if hint && !bgLoaded}
    <img src={hint.poster} alt="" class="absolute inset-0 h-full w-full scale-110 object-cover opacity-60 blur-2xl" />
  {:else if !info}
    <div class="absolute inset-0 shimmer"></div>
  {/if}
  {#if info}
    <img
      src={info.background}
      alt={info.title}
      onload={() => (bgLoaded = true)}
      onerror={() => (bgLoaded = true)}
      class="absolute inset-0 h-full w-full object-cover transition-opacity duration-500"
      style="opacity:{bgLoaded ? 1 : 0}"
    />
  {/if}

  <div class="pointer-events-none absolute inset-0 bg-gradient-to-r from-surface via-surface/60 to-transparent"></div>
  <div class="pointer-events-none absolute inset-0 bg-gradient-to-t from-surface via-transparent to-transparent"></div>

  <div class="absolute bottom-8 left-10 max-w-[55%]">
    {#if title}
      <!-- Scale long titles down and cap at three lines so they stay clear of the hero art. -->
      <h1
        class="mb-3 font-black drop-shadow-lg {title.length > 40 ? 'line-clamp-3 text-[26px] leading-[1.15]' : 'text-4xl'}"
      >{title}</h1>
    {:else}
      <div class="shimmer mb-3 h-10 w-80 rounded"></div>
    {/if}

    {#if info}
      <p class="mb-5 line-clamp-3 text-sm text-white/75 drop-shadow">{info.description}</p>
    {:else}
      <div class="shimmer mb-2 h-3.5 w-[28rem] max-w-full rounded"></div>
      <div class="shimmer mb-2 h-3.5 w-[24rem] max-w-full rounded"></div>
      <div class="shimmer mb-5 h-3.5 w-[18rem] max-w-full rounded"></div>
    {/if}

    {#if info}
      {#if restricted}
        <div class="mb-3 inline-flex items-center gap-2 rounded-full bg-brand/15 px-3.5 py-1 text-xs font-extrabold text-brand ring-1 ring-brand/40">
          <span>Restricted · Rated {restricted.contentRating ?? 'Mature'} (Profile limit: {restricted.profileLimit})</span>
        </div>
      {/if}
      <div class="flex items-center gap-3">
        {#if playable}
          <button
            id="hero-play"
            data-focusable
            data-focus-self
            data-scroll-top
            onclick={onplay}
            class="inline-flex items-center gap-2 rounded-lg px-7 py-3 font-bold outline-none transition select:ring-4 {restricted
              ? 'bg-surface-2/90 text-white/75 select:ring-white/30'
              : 'bg-brand text-black select:ring-white/40'}"
          >
            <span class="text-lg">{restricted ? '🔒' : '▶'}</span>
            {restricted ? `Restricted (${restricted.contentRating ?? 'Mature'})` : playLabel}
          </button>
        {:else if ontrailer}
          <button
            id="hero-trailer"
            data-focusable
            data-focus-self
            data-scroll-top
            onclick={ontrailer}
            class="inline-flex items-center gap-2 rounded-lg bg-brand px-7 py-3 font-bold text-black outline-none transition select:ring-4 select:ring-white/40"
          >
            <span class="text-lg">▶</span>
            Trailer
          </button>
        {/if}
        {#if ontoggle && inWatchlist !== null}
          <button
            id="hero-watchlist"
            data-focusable
            data-focus-self
            data-scroll-top
            onclick={ontoggle}
            aria-pressed={inWatchlist}
            class="inline-flex items-center gap-2 rounded-lg bg-surface-2/90 px-5 py-3 font-bold text-white outline-none transition select:ring-4 select:ring-white/30"
          >
            <span class="text-lg">{inWatchlist ? '✓' : '＋'}</span>
            {inWatchlist ? 'In Watchlist' : 'Watchlist'}
          </button>
        {/if}
        {#if onmore}
          <button
            id="hero-more"
            data-focusable
            data-focus-self
            data-scroll-top
            onclick={onmore}
            aria-label="More options"
            title="More options"
            class="inline-flex h-[48px] w-[48px] items-center justify-center rounded-lg bg-surface-2/90 text-white outline-none transition select:ring-4 select:ring-white/30"
          >
            <svg viewBox="0 0 24 24" fill="currentColor" class="h-5 w-5" aria-hidden="true">
              <circle cx="5" cy="12" r="2" />
              <circle cx="12" cy="12" r="2" />
              <circle cx="19" cy="12" r="2" />
            </svg>
          </button>
        {/if}
      </div>
    {:else}
      <div class="shimmer h-12 w-44 rounded-lg"></div>
    {/if}
  </div>
</div>
