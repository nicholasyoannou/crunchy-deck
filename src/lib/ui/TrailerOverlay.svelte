<script lang="ts">
  import { fade } from 'svelte/transition'
  import { trailerOverlay, closeTrailerOverlay } from './trailerOverlay'
  import ButtonGlyph from './ButtonGlyph.svelte'

  let slot: HTMLDivElement | undefined = $state()

  const fallbackEmbedUrl = $derived(
    $trailerOverlay.videoId
      ? `https://www.youtube-nocookie.com/embed/${encodeURIComponent($trailerOverlay.videoId)}?autoplay=1&rel=0&modestbranding=1&playsinline=1&cc_load_policy=1&cc_lang_pref=en&hl=en`
      : ''
  )

  const hasNativeView = typeof window !== 'undefined' && !!window.cr?.trailer?.open

  function readRect(el: HTMLElement) {
    const r = el.getBoundingClientRect()
    return { x: r.left, y: r.top, width: r.width, height: r.height }
  }

  $effect(() => {
    if (!$trailerOverlay.open) return
    requestAnimationFrame(() => document.getElementById('trailer-close')?.focus())
  })

  // Mount the isolated youtube-nocookie WebContentsView over `slot` when running in Electron.
  $effect(() => {
    const open = $trailerOverlay.open
    const videoId = $trailerOverlay.videoId
    const el = slot
    const api = typeof window !== 'undefined' ? window.cr?.trailer : undefined
    if (!open || !videoId || !el || !api) return

    let active = true
    const offClosed = api.onClosed(() => {
      if (active) closeTrailerOverlay()
    })

    const sendOpen = () => {
      if (!active || !el) return
      void api.open(videoId, readRect(el))
    }
    // Wait one frame for layout so getBoundingClientRect() is final.
    const raf = requestAnimationFrame(sendOpen)

    const ro = new ResizeObserver(() => {
      if (active && el) api.resize(readRect(el))
    })
    ro.observe(el)

    return () => {
      active = false
      cancelAnimationFrame(raf)
      ro.disconnect()
      offClosed()
      api.close()
    }
  })
</script>

{#if $trailerOverlay.open && $trailerOverlay.videoId}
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
      <div
        bind:this={slot}
        class="grid h-full w-full place-items-center overflow-hidden rounded-card bg-black ring-1 ring-white/10"
      >
        {#if hasNativeView}
          <div class="h-8 w-8 animate-spin rounded-full border-2 border-white/20 border-t-brand"></div>
        {:else if fallbackEmbedUrl}
          <iframe
            title={`${$trailerOverlay.title} trailer`}
            src={fallbackEmbedUrl}
            class="h-full w-full border-0"
            allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
            allowfullscreen
            referrerpolicy="strict-origin-when-cross-origin"
          ></iframe>
        {/if}
      </div>
    </div>
  </div>
{/if}
