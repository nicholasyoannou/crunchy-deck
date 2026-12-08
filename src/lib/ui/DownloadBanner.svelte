<script lang="ts">
  import { page } from '$app/stores'
  import { downloads, isActive, itemLabel, stageLabel } from '$lib/downloads/store'

  // Quiet status in the top-right corner: a progress pill while something downloads and a short toast when
  // one finishes. Nothing here is focusable, so it never sits in the controller's path. Hidden in the player
  // (its download button pulses instead) and on /downloads, which shows full status itself.
  const hidden = $derived($page.url.pathname.startsWith('/watch/') || $page.url.pathname === '/downloads')
  const active = $derived($downloads.items.filter(isActive))
  const current = $derived(active.find((i) => i.state !== 'queued') ?? active[0] ?? null)
  const showBar = $derived(current?.state === 'downloading' && current.stage !== 'mux')
  const percent = $derived(current?.total ? Math.min(100, Math.floor((current.received / current.total) * 100)) : 0)

  // Toast only for downloads seen in progress during this run, so nothing is re-announced on startup.
  const seenActive = new Set<string>()
  let toast = $state<{ done: boolean; label: string } | null>(null)
  let toastTimer: ReturnType<typeof setTimeout> | undefined
  $effect(() => {
    for (const i of $downloads.items) {
      if (isActive(i)) seenActive.add(i.id)
      else if (seenActive.delete(i.id) && (i.state === 'done' || i.state === 'failed')) {
        toast = { done: i.state === 'done', label: itemLabel(i) }
        clearTimeout(toastTimer)
        toastTimer = setTimeout(() => (toast = null), 4000)
      }
    }
  })
</script>

{#if !hidden && (current || toast)}
  <div class="pointer-events-none fixed right-5 top-5 z-[55] flex w-64 flex-col gap-2">
    {#if current}
      <div class="rounded-card bg-surface-1/95 px-3 py-2.5 shadow-2xl ring-1 ring-white/10">
        <p class="truncate text-xs font-bold text-white">
          {stageLabel(current)}{showBar ? ` · ${percent}%` : ''}{active.length > 1 ? ` · +${active.length - 1} queued` : ''}
        </p>
        <p class="truncate text-[11px] text-white/55">{itemLabel(current)}</p>
        <div class="mt-1.5 h-1 overflow-hidden rounded-full bg-white/15">
          {#if showBar}
            <div class="h-full bg-brand transition-[width]" style="width:{percent}%"></div>
          {:else}
            <div class="h-full w-full animate-pulse bg-brand/60"></div>
          {/if}
        </div>
      </div>
    {/if}
    {#if toast}
      <div class="rounded-card bg-surface-1/95 px-3 py-2.5 shadow-2xl ring-1 ring-white/10">
        <p class="text-xs font-bold {toast.done ? 'text-brand' : 'text-red-400'}">
          {toast.done ? 'Downloaded' : 'Download failed'}
        </p>
        <p class="truncate text-[11px] text-white/55">{toast.label}</p>
      </div>
    {/if}
  </div>
{/if}
