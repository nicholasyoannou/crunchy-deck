<script lang="ts">
  import { tick } from 'svelte'
  import { watchTogether, approvePendingPeer } from './session'
  import { isCrAvatarFile } from './syncEngine'
  import { avatarUrl, onAvatarError } from '$lib/api/profileStore'
  import Icon from '$lib/ui/Icon.svelte'

  const req = $derived($watchTogether.role === 'host' ? ($watchTogether.pendingRequests[0] ?? null) : null)
  const extraCount = $derived(Math.max(0, $watchTogether.pendingRequests.length - 1))
  const avatarSrc = $derived(req && isCrAvatarFile(req.avatar) ? avatarUrl(req.avatar) : null)

  $effect(() => {
    const id = req?.peerId
    if (!id) return
    void tick().then(() => document.getElementById('wt-approve-accept')?.focus())
  })
</script>

{#if req}
  <div class="fixed inset-0 z-50 flex items-center justify-center bg-black/75 px-6 backdrop-blur-sm">
    <div class="w-full max-w-md rounded-[2rem] bg-surface-1 p-7 text-center shadow-2xl ring-1 ring-white/15">
      <div class="mx-auto mb-3 grid h-16 w-16 place-items-center overflow-hidden rounded-full bg-brand/15 text-brand ring-[3px] ring-brand/60">
        {#if avatarSrc}
          <img src={avatarSrc} alt="" onerror={onAvatarError} class="h-full w-full object-cover" />
        {:else}
          <Icon name="user-plus" size={30} />
        {/if}
      </div>

      <p class="text-[11px] font-bold uppercase tracking-[0.22em] text-brand">
        {$watchTogether.proximity ? 'Incoming nearby request' : 'Incoming Wi-Fi request'}
      </p>
      <h2 class="mt-1 truncate text-2xl font-black text-white">{req.name}</h2>
      <p class="mt-1.5 text-sm text-white/60">
        {$watchTogether.proximity ? 'Verified your 6-digit PIN and wants to join your room.' : 'Wants to join your Watch Together room.'}
      </p>
      {#if req.verifyCode}
        <div class="mt-4 inline-flex flex-col items-center rounded-2xl bg-surface-2 px-5 py-2.5 ring-1 ring-white/10">
          <span class="text-[10px] font-bold uppercase tracking-[0.2em] text-white/45">Match code on guest screen</span>
          <span class="mt-0.5 font-mono text-2xl font-black tracking-[0.25em] text-brand">{req.verifyCode}</span>
        </div>
      {/if}
      {#if extraCount > 0}
        <p class="mt-2 text-xs font-semibold text-white/40">+{extraCount} more waiting</p>
      {/if}

      <div class="mt-6 flex justify-center gap-3">
        <button
          id="wt-approve-accept"
          data-focusable
          data-focus-self
          onclick={() => void approvePendingPeer(req.peerId, true)}
          class="rounded-full bg-brand px-7 py-2.5 text-base font-black text-black outline-none transition select:scale-105 select:ring-4 select:ring-white/50"
        >
          Accept
        </button>
        <button
          id="wt-approve-decline"
          data-focusable
          data-focus-self
          onclick={() => void approvePendingPeer(req.peerId, false)}
          class="rounded-full bg-surface-2 px-7 py-2.5 text-base font-bold text-white outline-none transition select:scale-105 select:bg-white select:text-black"
        >
          Decline
        </button>
      </div>
    </div>
  </div>
{/if}
