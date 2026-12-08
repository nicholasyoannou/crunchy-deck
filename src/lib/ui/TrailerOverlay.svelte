<script lang="ts">
  import { fade } from 'svelte/transition'
  import { trailerOverlay, closeTrailerOverlay } from './trailerOverlay'
  import ButtonGlyph from './ButtonGlyph.svelte'

  const embedUrl = $derived(
    $trailerOverlay.videoId
      ? `https://www.youtube-nocookie.com/embed/${encodeURIComponent($trailerOverlay.videoId)}?autoplay=1&rel=0&modestbranding=1&playsinline=1`
      : ''
  )

  $effect(() => {
    if ($trailerOverlay.open) {
      requestAnimationFrame(() => document.getElementById('trailer-close')?.focus())
    }
  })
</script>

{#if $trailerOverlay.open && embedUrl}
  <div
    id="trailer-overlay"
    class="fixed inset-0 z-[70] flex flex-col bg-black/95"
    transition:fade={{ duration: 150 }}
  >
    <div class="flex shrink-0 items-center justify-between gap-4 px-6 py-4">
      <div class="flex min-w-0 items-center gap-3">
        <button
          id="trailer-close"
          data-focusable
          data-focus-self
          onclick={closeTrailerOverlay}
          class="inline-flex shrink-0 items-center gap-2 rounded-lg bg-surface-2 px-4 py-2 text-sm font-bold text-white outline-none transition select:bg-brand select:text-black select:ring-2 select:ring-white/40"
        >
          <span>←</span>
          <span>Close</span>
        </button>
        <div class="min-w-0">
          <div class="text-[11px] font-bold uppercase tracking-wider text-brand">Trailer</div>
          <div class="truncate text-base font-bold text-white">{$trailerOverlay.title}</div>
        </div>
      </div>
      <div class="hidden shrink-0 items-center gap-1.5 text-xs text-white/50 sm:flex">
        <ButtonGlyph button="b" size="sm" />
        <span>Close</span>
      </div>
    </div>

    <div class="min-h-0 flex-1 px-6 pb-6">
      <div class="h-full w-full overflow-hidden rounded-card bg-black ring-1 ring-white/10">
        <iframe
          title={`${$trailerOverlay.title} trailer`}
          src={embedUrl}
          class="h-full w-full border-0"
          allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
          allowfullscreen
          referrerpolicy="strict-origin-when-cross-origin"
        ></iframe>
      </div>
    </div>
  </div>
{/if}
