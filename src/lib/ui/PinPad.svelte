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
    oncancel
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
    <div class="relative mx-auto mb-3 h-16 w-16">
      <img
        src={avatarSrc}
        alt={avatarAlt}
        onerror={onAvatarError}
        class="h-16 w-16 rounded-2xl bg-surface-2 object-cover ring-2 ring-white/15"
      />
      <span
        class="absolute -right-1.5 -bottom-1.5 grid h-6 w-6 place-items-center rounded-full bg-surface text-brand ring-2 ring-surface-2"
      >
        <Icon name="lock" size={13} stroke={2.4} />
      </span>
    </div>
  {/if}

  <h1 class="text-2xl font-black text-white">{title}</h1>
  {#if subtitle}
    <p class="mt-1 text-sm text-white/60">{subtitle}</p>
  {/if}

  <!-- 4-digit masked PIN indicator -->
  <div class="mt-5 mb-2 flex justify-center gap-3" aria-label="4-digit PIN">
    {#each [0, 1, 2, 3] as slot}
      {@const filled = slot < digits.length}
      {@const active = slot === digits.length && !busy}
      <div
        class="grid h-14 w-12 place-items-center rounded-xl bg-surface-2 ring-2 transition {error
          ? 'ring-red-400/70'
          : active
            ? 'ring-brand/80'
            : filled
              ? 'ring-white/30'
              : 'ring-white/10'}"
      >
        {#if filled}
          <span class="h-3.5 w-3.5 rounded-full bg-white"></span>
        {/if}
      </div>
    {/each}
  </div>

  <p class="mb-4 min-h-[1.25rem] text-sm font-semibold text-brand">{error}</p>

  <!-- 3x4 controller-native numeric pad -->
  <div class="mx-auto grid w-64 grid-cols-3 gap-2.5">
    {#each ROWS as row}
      {#each row as num}
        <button
          id={`pin-key-${num}`}
          type="button"
          data-focusable
          data-focus-self
          disabled={busy}
          onclick={() => pressDigit(num)}
          class="h-14 rounded-xl bg-surface-2 text-xl font-black text-white outline-none transition select:scale-105 select:bg-brand select:text-black select:ring-2 select:ring-white/50 disabled:opacity-50"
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
      class="h-14 rounded-xl bg-surface-2/80 text-xs font-bold tracking-wide uppercase outline-none transition select:scale-105 select:bg-surface-3 select:text-white select:ring-2 select:ring-brand disabled:opacity-40 {digits.length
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
      class="h-14 rounded-xl bg-surface-2 text-xl font-black text-white outline-none transition select:scale-105 select:bg-brand select:text-black select:ring-2 select:ring-white/50 disabled:opacity-50"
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
      class="h-14 rounded-xl bg-surface-2/80 text-lg font-bold outline-none transition select:scale-105 select:bg-surface-3 select:text-white select:ring-2 select:ring-brand disabled:opacity-40 {digits.length
        ? 'text-white/85'
        : 'text-white/35'}"
    >
      ⌫
    </button>
  </div>

  {#if oncancel}
    <div class="mt-5">
      <button
        id="pin-cancel"
        type="button"
        data-focusable
        data-focus-self
        disabled={busy}
        onclick={oncancel}
        class="rounded-lg bg-surface-2 px-6 py-2.5 text-sm font-bold text-white/80 outline-none transition select:ring-2 select:ring-brand disabled:opacity-50"
      >
        Cancel
      </button>
    </div>
  {/if}
</div>
