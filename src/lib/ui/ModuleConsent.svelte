<script lang="ts">
  import { fade, fly } from 'svelte/transition'
  import { cubicOut } from 'svelte/easing'
  import { downloads, fmtBytes, refreshDownloads } from '$lib/downloads/store'
  import ButtonGlyph from './ButtonGlyph.svelte'
  import { introOwnsSetup } from '$lib/watchTogether/intro'

  // Concise offline-download setup prompt: explains what Crunchy Deck will fetch (Google's
  // Widevine CDM and/or an app-private copy of FFmpeg when the system doesn't already have it)
  // without a raw license wall.
  let busy = $state(false)
  let error = $state('')
  let wasOpen = false
  let previousFocus: HTMLElement | null = null

  const GOOGLE_TERMS = 'https://policies.google.com/terms'
  const WIDEVINE_TERMS = 'https://www.google.com/intl/en/chrome/terms/'
  const FFMPEG_GPL = 'https://www.gnu.org/licenses/gpl-3.0.html'

  const consent = $derived($downloads.consent)
  // The Watch Together explainer shows its own agreement and progress while it's on its setup step.
  const shown = $derived(!!consent && !$introOwnsSetup)
  const needsWidevine = $derived(consent ? (consent.needsWidevine ?? true) : false)
  const needsFfmpeg = $derived(!!consent?.needsFfmpeg)
  const ffmpegSize = $derived(consent?.ffmpegSizeMb ? `~${consent.ffmpegSizeMb} MB` : null)
  const progress = $derived($downloads.setupProgress ?? null)
  const progressPct = $derived(
    progress?.total && progress.total > 0 ? Math.min(100, Math.floor((progress.received / progress.total) * 100)) : null
  )
  const busyLabel = $derived.by(() => {
    if (progress?.stage === 'ffmpeg') {
      if (progress.total && progress.received >= progress.total) return 'Verifying and installing FFmpeg…'
      if (progress.total) return `Downloading FFmpeg… ${fmtBytes(progress.received)} / ${fmtBytes(progress.total)}`
      if (progress.received > 0) return `Downloading FFmpeg… ${fmtBytes(progress.received)}`
      return 'Downloading FFmpeg…'
    }
    if (progress?.stage === 'widevine' || needsWidevine) {
      return 'Downloading and setting up the Widevine module…'
    }
    return 'Downloading and setting up FFmpeg…'
  })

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
    else if (accept) {
      const fallback =
        needsWidevine && needsFfmpeg
          ? 'Could not finish setting up offline downloads. Try again.'
          : needsFfmpeg
            ? 'Could not install FFmpeg. Try again.'
            : 'Could not install the Widevine module. Try again.'
      error = (res && !res.ok && res.error) || fallback
    }
    busy = false
  }

  $effect(() => {
    const open = shown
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

{#if shown && consent}
  <div class="fixed inset-0 z-[60] grid place-items-center bg-black/75 p-8" transition:fade={{ duration: 150 }}>
    <div
      class="w-full max-w-lg overflow-hidden rounded-2xl bg-[#141519] shadow-2xl ring-1 ring-white/10"
      transition:fly={{ y: 16, duration: 180, easing: cubicOut }}
    >
      <div class="p-6">
        <h2 class="text-xl font-extrabold text-white">Enable offline downloads</h2>
        {#if needsWidevine && needsFfmpeg}
          <p class="mt-3 text-sm leading-relaxed text-white/75">
            To save episodes for offline viewing, Crunchy Deck uses Google's Widevine CDM module and FFmpeg.
            {#if consent.browserCopy}
              An existing browser Widevine copy ({consent.browserCopy}) was found on this device. Since FFmpeg wasn't
              found on your system, Crunchy Deck will also download a private copy of FFmpeg{ffmpegSize
                ? ` (${ffmpegSize})`
                : ''} inside its own app folder — nothing is installed system-wide.
            {:else}
              When you agree, Crunchy Deck will download Google's Widevine module (~15 MB) and a private copy of
              FFmpeg{ffmpegSize ? ` (${ffmpegSize})` : ''} inside its own app folder — nothing is installed system-wide.
            {/if}
          </p>
        {:else if needsWidevine}
          <p class="mt-3 text-sm leading-relaxed text-white/75">
            To save episodes for offline viewing, Crunchy Deck uses Google's Widevine CDM module — the same component used by web browsers.
            {#if consent.browserCopy}
              An existing browser copy ({consent.browserCopy}) was found on this device.
            {:else}
              When you agree, Crunchy Deck will download and install the module (~15 MB) from Google onto this device.
            {/if}
          </p>
        {:else}
          <p class="mt-3 text-sm leading-relaxed text-white/75">
            Offline downloads need FFmpeg to process and save episodes, and none was found on your system. When you
            agree, Crunchy Deck will download a private copy{ffmpegSize ? ` (${ffmpegSize})` : ''} into its own app
            folder — nothing is installed system-wide.
          </p>
        {/if}

        {#if needsWidevine}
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
            >Widevine CDM License Terms</a>.{#if needsFfmpeg}
              {' '}FFmpeg is provided under the
              <a
                href={FFMPEG_GPL}
                onclick={(e) => openLink(e, FFMPEG_GPL)}
                class="text-brand underline hover:text-brand/80"
              >GNU GPL v3</a>
              license.
            {/if}
          </p>
        {:else}
          <p class="mt-3 text-xs leading-relaxed text-white/55">
            FFmpeg is open-source software provided under the
            <a
              href={FFMPEG_GPL}
              onclick={(e) => openLink(e, FFMPEG_GPL)}
              class="text-brand underline hover:text-brand/80"
            >GNU GPL v3</a>
            license.
          </p>
        {/if}

        {#if busy}
          <div class="mt-4 rounded-lg bg-white/5 px-3.5 py-2.5 text-xs text-white/75">
            <div class="flex items-center gap-3">
              <span class="h-4 w-4 shrink-0 animate-spin rounded-full border-2 border-white/20 border-t-brand"></span>
              <span>{busyLabel}</span>
            </div>
            {#if progressPct !== null}
              <div class="mt-2.5 h-1.5 overflow-hidden rounded-full bg-white/15">
                <div class="h-full bg-brand transition-[width]" style="width:{progressPct}%"></div>
              </div>
            {/if}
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
