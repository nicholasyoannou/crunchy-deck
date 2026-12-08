<script lang="ts">
  import { fade } from 'svelte/transition'
  import { trailerOverlay, closeTrailerOverlay } from './trailerOverlay'

  // In the app the trailer is a sealed fullscreen view over this backdrop, with our controls drawn inside it
  // (electron/main.ts, trailerUi.ts); the controller stays with the app (commands.ts). Outside Electron, a plain embed.
  const hasNativeView = typeof window !== 'undefined' && !!window.cr?.trailer?.open

  $effect(() => {
    const { open, videoId, title, channel } = $trailerOverlay
    const api = typeof window !== 'undefined' ? window.cr?.trailer : undefined
    if (!open || !videoId || !api) return
    let active = true
    const offClosed = api.onClosed(() => {
      if (active) closeTrailerOverlay()
    })
    void api.open(videoId, title, channel)
    return () => {
      active = false
      offClosed()
      api.close()
    }
  })
</script>

{#if $trailerOverlay.open && $trailerOverlay.videoId}
  <div id="trailer-overlay" class="fixed inset-0 z-[70] grid place-items-center bg-black" transition:fade={{ duration: 150 }}>
    {#if hasNativeView}
      <div class="h-8 w-8 animate-spin rounded-full border-2 border-white/20 border-t-brand"></div>
    {:else}
      <iframe
        title={`${$trailerOverlay.title} trailer`}
        src={`https://www.youtube-nocookie.com/embed/${encodeURIComponent($trailerOverlay.videoId)}?autoplay=1&rel=0&playsinline=1`}
        class="h-full w-full border-0"
        allow="autoplay; encrypted-media"
        referrerpolicy="strict-origin-when-cross-origin"
      ></iframe>
    {/if}
  </div>
{/if}
