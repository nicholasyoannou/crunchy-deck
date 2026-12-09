<script lang="ts">
  import { onMount, onDestroy } from 'svelte'
  import { onAvatarError } from '$lib/api/profileStore'
  import Icon from '$lib/ui/Icon.svelte'

  let {
    title,
    subtitle = '',
    avatarSrc = null,
    avatarAlt = '',
    busy = false,
    error = '',
    resetKey = 0,
    oncomplete,
    oncancel,
    onforgot
  }: {
    title: string
    subtitle?: string
    avatarSrc?: string | null
    avatarAlt?: string
    busy?: boolean
    error?: string
    resetKey?: number
    oncomplete: (pin: string) => void
    oncancel?: () => void
    onforgot?: () => void
  } = $props()

  let digits = $state('')

  // Clear entered digits and restore keypad focus whenever the parent bumps resetKey (e.g. wrong PIN or confirm step).
  $effect(() => {
    void resetKey
    digits = ''
    if (!busy) requestAnimationFrame(() => document.getElementById('pin-key-1')?.focus())
  })

  function pressDigit(d: string) {
    if (busy || digits.length >= 4) return
    digits += d
    if (digits.length === 4) {
      const code = digits
      oncomplete(code)
    }
  }

  function backspace() {
    if (busy || !digits.length) return
    digits = digits.slice(0, -1)
  }

  function clear() {
    if (busy || !digits.length) return
    digits = ''
  }

  function onKeydown(e: KeyboardEvent) {
    if (busy || e.ctrlKey || e.metaKey || e.altKey) return
    if (/^[0-9]$/.test(e.key)) {
      e.preventDefault()
      pressDigit(e.key)
    } else if (e.key === 'Backspace') {
      e.preventDefault()
      backspace()
    }
  }

  onMount(() => {
    window.addEventListener('keydown', onKeydown)
    requestAnimationFrame(() => document.getElementById('pin-key-1')?.focus())
  })

  onDestroy(() => {
    window.removeEventListener('keydown', onKeydown)
  })

  const ROWS = [
    ['1', '2', '3'],
    ['4', '5', '6'],
    ['7', '8', '9']
  ] as const
</script>

<div class="relative z-10 w-full max-w-sm px-6 text-center">
  {#if avatarSrc}
    <div class="mb-3 flex items-center justify-center gap-3 text-left">
      <div class="relative h-11 w-11 shrink-0">
        <img
          src={avatarSrc}
          alt={avatarAlt}
          onerror={onAvatarError}
          class="h-11 w-11 rounded-xl bg-surface-2 object-cover ring-2 ring-white/15"
        />
        <span
          class="absolute -right-1 -bottom-1 grid h-5 w-5 place-items-center rounded-full bg-surface text-brand ring-2 ring-surface-2"
        >
          <Icon name="lock" size={11} stroke={2.4} />
        </span>
      </div>
      <div class="min-w-0">
        <h1 class="truncate text-xl font-black leading-tight text-white">{title}</h1>
        {#if subtitle}
          <p class="mt-0.5 text-xs text-white/60">{subtitle}</p>
        {/if}
      </div>
    </div>
  {:else}
    <h1 class="text-xl font-black leading-tight text-white">{title}</h1>
    {#if subtitle}
      <p class="mt-0.5 text-xs text-white/60">{subtitle}</p>
    {/if}
  {/if}

  <!-- 4-digit masked PIN indicator -->
  <div class="mt-3 mb-1.5 flex justify-center gap-2.5" aria-label="4-digit PIN">
    {#each [0, 1, 2, 3] as slot}
      {@const filled = slot < digits.length}
      {@const active = slot === digits.length && !busy}
      <div
        class="grid h-11 w-10 place-items-center rounded-xl bg-surface-2 ring-2 transition {error
          ? 'ring-red-400/70'
          : active
            ? 'ring-brand/80'
            : filled
              ? 'ring-white/30'
              : 'ring-white/10'}"
      >
        {#if filled}
          <span class="h-2.5 w-2.5 rounded-full bg-white"></span>
        {/if}
      </div>
    {/each}
  </div>

  <p class="mb-2.5 min-h-[1.125rem] text-xs font-semibold text-brand">{error}</p>

  <!-- 3x4 controller-native numeric pad -->
  <div class="mx-auto grid w-56 grid-cols-3 gap-2">
    {#each ROWS as row}
      {#each row as num}
        <button
          id={`pin-key-${num}`}
          type="button"
          data-focusable
          data-focus-self
          disabled={busy}
          onclick={() => pressDigit(num)}
          class="h-11 rounded-xl bg-surface-2 text-lg font-black text-white outline-none transition select:scale-105 select:bg-brand select:text-black select:ring-2 select:ring-white/50 disabled:opacity-50"
        >
          {num}
        </button>
      {/each}
    {/each}

    <button
      id="pin-clear"
      type="button"
      data-focusable
      data-focus-self
      disabled={busy}
      onclick={clear}
      class="h-11 rounded-xl bg-surface-2/80 text-xs font-bold tracking-wide uppercase outline-none transition select:scale-105 select:bg-surface-3 select:text-white select:ring-2 select:ring-brand disabled:opacity-40 {digits.length
        ? 'text-white/80'
        : 'text-white/35'}"
    >
      Clear
    </button>
    <button
      id="pin-key-0"
      type="button"
      data-focusable
      data-focus-self
      disabled={busy}
      onclick={() => pressDigit('0')}
      class="h-11 rounded-xl bg-surface-2 text-lg font-black text-white outline-none transition select:scale-105 select:bg-brand select:text-black select:ring-2 select:ring-white/50 disabled:opacity-50"
    >
      0
    </button>
    <button
      id="pin-backspace"
      type="button"
      data-focusable
      data-focus-self
      disabled={busy}
      onclick={backspace}
      aria-label="Backspace"
      class="h-11 rounded-xl bg-surface-2/80 text-base font-bold outline-none transition select:scale-105 select:bg-surface-3 select:text-white select:ring-2 select:ring-brand disabled:opacity-40 {digits.length
        ? 'text-white/85'
        : 'text-white/35'}"
    >
      ⌫
    </button>
  </div>

  {#if oncancel || onforgot}
    <div class="mt-3 flex items-center justify-center gap-2.5">
      {#if onforgot}
        <button
          id="pin-forgot"
          type="button"
          data-focusable
          data-focus-self
          disabled={busy}
          onclick={onforgot}
          class="rounded-lg bg-surface-2 px-4 py-2 text-xs font-bold text-brand outline-none transition select:ring-2 select:ring-brand disabled:opacity-50"
        >
          Forgot PIN?
        </button>
      {/if}
      {#if oncancel}
        <button
          id="pin-cancel"
          type="button"
          data-focusable
          data-focus-self
          disabled={busy}
          onclick={oncancel}
          class="rounded-lg bg-surface-2 px-5 py-2 text-xs font-bold text-white/80 outline-none transition select:ring-2 select:ring-brand disabled:opacity-50"
        >
          Cancel
        </button>
      {/if}
    </div>
  {/if}
</div>
