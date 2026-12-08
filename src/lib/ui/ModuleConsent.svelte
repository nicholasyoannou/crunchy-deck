<script lang="ts">
  import { fade, fly } from 'svelte/transition'
  import { cubicOut } from 'svelte/easing'
  import { downloads, refreshDownloads } from '$lib/downloads/store'
  import ButtonGlyph from './ButtonGlyph.svelte'

  // Concise Widevine consent prompt: no raw license text wall. Agreeing downloads/stages and
  // accepts Google's Widevine CDM automatically so downloads start right away.
  let busy = $state(false)
  let error = $state('')
  let wasOpen = false
  let previousFocus: HTMLElement | null = null

  const GOOGLE_TERMS = 'https://policies.google.com/terms'
  const WIDEVINE_TERMS = 'https://www.google.com/intl/en/chrome/terms/'

  function openLink(e: MouseEvent, url: string) {
    e.preventDefault()
    void window.cr?.openExternal?.(url)
  }

  async function answer(accept: boolean) {
    if (busy) return
    busy = true
    error = ''
    const res = accept ? await window.cr.downloads.acceptModule() : await window.cr.downloads.declineModule()
    if (res?.ok) await refreshDownloads()
    else if (accept) error = (res && !res.ok && res.error) || 'Could not install the Widevine module. Try again.'
    busy = false
  }

  $effect(() => {
    const open = !!$downloads.consent
    if (open && !wasOpen) {
      const active = document.activeElement as HTMLElement | null
      previousFocus = active && active !== document.body ? active : null
      requestAnimationFrame(() => document.getElementById('consent-decline')?.focus())
    } else if (!open && wasOpen) {
      const target = previousFocus
      previousFocus = null
      requestAnimationFrame(() => {
        if (target && target.isConnected) target.focus()
        else {
          const fallback =
            document.getElementById('pl-play') ??
            document.querySelector<HTMLElement>('#app-content [data-focusable]')
          fallback?.focus()
        }
      })
    }
    wasOpen = open
  })
</script>

{#if $downloads.consent}
  <div class="fixed inset-0 z-[60] grid place-items-center bg-black/75 p-8" transition:fade={{ duration: 150 }}>
    <div
      class="w-full max-w-lg overflow-hidden rounded-2xl bg-[#141519] shadow-2xl ring-1 ring-white/10"
      transition:fly={{ y: 16, duration: 180, easing: cubicOut }}
    >
      <div class="p-6">
        <h2 class="text-xl font-extrabold text-white">Enable offline downloads</h2>
        <p class="mt-3 text-sm leading-relaxed text-white/75">
          To save episodes for offline viewing, Crunchy Deck uses Google's Widevine CDM module — the same component used by web browsers.
          {#if $downloads.consent.browserCopy}
            An existing browser copy ({$downloads.consent.browserCopy}) was found on this device.
          {:else}
            When you agree, Crunchy Deck will download and install the module (~15 MB) from Google onto this device.
          {/if}
        </p>
        <p class="mt-3 text-xs leading-relaxed text-white/55">
          By selecting <strong class="text-white/80">Agree</strong>, you accept Google's
          <a
            href={GOOGLE_TERMS}
            onclick={(e) => openLink(e, GOOGLE_TERMS)}
            class="text-brand underline hover:text-brand/80"
          >Terms of Service</a>
          and
          <a
            href={WIDEVINE_TERMS}
            onclick={(e) => openLink(e, WIDEVINE_TERMS)}
            class="text-brand underline hover:text-brand/80"
          >Widevine CDM License Terms</a>.
        </p>

        {#if busy}
          <div class="mt-4 flex items-center gap-3 rounded-lg bg-white/5 px-3.5 py-2.5 text-xs text-white/75">
            <span class="h-4 w-4 animate-spin rounded-full border-2 border-white/20 border-t-brand"></span>
            <span>Downloading and setting up the Widevine module…</span>
          </div>
        {/if}

        {#if error}
          <p class="mt-3 text-xs text-red-400">{error}</p>
        {/if}

        <div class="mt-6 flex items-center justify-between gap-3">
          <span class="flex items-center gap-3 text-xs font-semibold text-white/55">
            <span class="flex items-center gap-1.5"><ButtonGlyph button="a" size="xs" /> Select</span>
            <span class="flex items-center gap-1.5"><ButtonGlyph button="b" size="xs" /> Cancel</span>
          </span>
          <div class="flex items-center gap-2">
            <button
              id="consent-decline"
              data-focusable
              data-focus-self
              data-left="#consent-decline"
              data-right="#consent-accept"
              disabled={busy}
              onclick={() => answer(false)}
              class="rounded-lg bg-white/10 px-4 py-2.5 text-sm font-semibold text-white outline-none transition select:bg-white/25 disabled:opacity-50"
            >Decline</button>
            <button
              id="consent-accept"
              data-focusable
              data-focus-self
              data-left="#consent-decline"
              data-right="#consent-accept"
              disabled={busy}
              onclick={() => answer(true)}
              class="rounded-lg bg-brand px-5 py-2.5 text-sm font-bold text-black outline-none transition select:ring-4 select:ring-white/40 disabled:opacity-50"
            >{busy ? 'Installing…' : 'Agree'}</button>
          </div>
        </div>
      </div>
    </div>
  </div>
{/if}
