<script lang="ts">
  import { tick } from 'svelte'
  import { joinMoment, dismissJoinMoment } from './joinMoment'
  import { isCrAvatarFile } from './syncEngine'
  import { currentProfile, avatarUrl } from '$lib/api/profileStore'
  import JoinArt from './JoinArt.svelte'

  const kind = $derived($joinMoment?.kind)
  // The host's avatar arrives from another device: only ever load it from CR's own CDN.
  const them = $derived.by(() => {
    const a = $joinMoment?.avatar
    return isCrAvatarFile(a) ? avatarUrl(a) : null
  })
  $effect(() => {
    if (kind && kind !== 'success') void tick().then(() => document.getElementById('wt-moment-btn')?.focus())
  })
</script>

{#if $joinMoment}
  <div
    class="fixed inset-0 z-50 flex flex-col items-center justify-center gap-5 bg-surface/90 px-10 text-center backdrop-blur-md"
    class:pointer-events-none={kind === 'success'}
  >
    <JoinArt kind={$joinMoment.kind} you={avatarUrl($currentProfile?.avatar)} {them} />
    <div>
      <h2 class="text-3xl font-black">{$joinMoment.title}</h2>
      {#if $joinMoment.detail}<p class="mx-auto mt-1 max-w-lg text-sm text-white/60">{$joinMoment.detail}</p>{/if}
    </div>
    {#if kind !== 'success'}
      <button
        id="wt-moment-btn"
        data-focusable
        data-focus-self
        onclick={dismissJoinMoment}
        class="rounded-full px-7 py-2.5 text-base font-black outline-none transition select:scale-105 {kind === 'fail'
          ? 'bg-brand text-black select:ring-4 select:ring-white/50'
          : 'bg-surface-2 text-white select:bg-white select:text-black'}"
      >
        {kind === 'fail' ? 'OK' : 'Cancel'}
      </button>
    {/if}
  </div>
{/if}
