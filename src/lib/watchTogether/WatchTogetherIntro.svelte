<script lang="ts">
  import { onMount } from 'svelte'
  import Icon from '$lib/ui/Icon.svelte'
  import { downloads, refreshDownloads, fmtBytes } from '$lib/downloads/store'
  import IntroArt from './IntroArt.svelte'
  import { wtIntro, wtIntroBusy, wtIntroPages, stepWtIntro, closeWtIntro } from './intro'

  // Laid out like the Switch 2's feature introductions (GameChat / GameShare), in a dark theme:
  // header with page dots, scene beside a labelled sentence, one wide button, button hints in the footer.
  const pages = $derived($wtIntroPages)
  const step = $derived(Math.min($wtIntro.step, pages.length - 1))
  const page = $derived(pages[step])
  const last = $derived(step === pages.length - 1)
  const onSetup = $derived(page.scene === 'setup')

  const widevineReady = $derived(
    !!(
      $downloads.tool?.module?.supported &&
      $downloads.tool?.module?.consented &&
      ($downloads.tool?.module?.installed || $downloads.tool?.module?.browserCopy)
    )
  )
  const ffmpegReady = $derived(!!$downloads.tool?.ffmpeg)
  const mediaReady = $derived(widevineReady && ffmpegReady)
  const canRunSetup = $derived($downloads.available && !!$downloads.tool && !mediaReady)

  // The Stream over Wi-Fi step runs its own setup, Switch-style:
  // choose (Set Up / Later) → agree (what downloads, and the terms) → installing (progress) → done, or failed (Try Again / Later).
  // `agreeing` is simply "the app is waiting for consent"; the other phases are tracked here.
  let phase = $state<'choose' | 'installing' | 'failed'>('choose')
  let installError = $state('')
  const consent = $derived($downloads.consent)
  const agreeing = $derived(onSetup && phase === 'choose' && !!consent)

  // Its second note names only what this device still needs (no FFmpeg mention if it's already there).
  const setupNote = $derived.by(() => {
    if (mediaReady) return "You're ready to stream over Wi-Fi."
    if (!canRunSetup) return 'You can set this up later in Room settings.'
    const missing = [!widevineReady && 'the Widevine module', !ffmpegReady && 'FFmpeg'].filter(Boolean)
    return `To share, CrunchyDeck downloads ${missing.join(' and ')}. Only the host needs ${missing.length > 1 ? 'them' : 'it'}.`
  })

  // What the text column says right now.
  const view = $derived.by(() => {
    if (!onSetup) return { label: page.label, main: page.main, notes: page.notes }
    if (phase === 'failed') return { label: page.label, main: "Couldn't finish downloading.", notes: ['Check your internet connection and try again.'] }
    if (agreeing && consent) {
      const items: string[] = []
      if (consent.needsWidevine)
        items.push(consent.browserCopy ? 'Widevine module · uses the copy already on this device' : 'Widevine module · about 15 MB, from Google')
      if (consent.needsFfmpeg) items.push(consent.ffmpegSizeMb ? `FFmpeg · about ${consent.ffmpegSizeMb} MB` : 'FFmpeg')
      return { label: page.label, main: 'CrunchyDeck will download:', notes: items }
    }
    return { label: page.label, main: page.main, notes: [...page.notes, setupNote] }
  })

  // Download progress for the installing phase.
  const progress = $derived($downloads.setupProgress ?? null)
  const progressPct = $derived(
    progress?.stage === 'ffmpeg' && progress.total ? Math.min(100, Math.floor((progress.received / progress.total) * 100)) : null
  )
  const progressLine = $derived.by(() => {
    if (progress?.stage === 'ffmpeg') {
      if (progress.total && progress.received >= progress.total) return 'Installing FFmpeg…'
      if (progress.total) return `FFmpeg · ${fmtBytes(progress.received)} of ${fmtBytes(progress.total)}`
      return 'FFmpeg'
    }
    return 'Setting up the Widevine module…'
  })

  // The buttons: one primary, optionally a smaller secondary stacked under it (Nintendo's pattern).
  const buttons = $derived.by((): { primary: string; secondary?: string } | null => {
    if (!onSetup) return { primary: last ? 'OK' : 'Next' }
    if (phase === 'installing') return null
    if (phase === 'failed') return { primary: 'Try Again', secondary: 'Later' }
    if (agreeing) return { primary: 'Agree', secondary: 'Back' }
    if (canRunSetup) return { primary: $downloads.setupBusy ? 'Setting Up…' : 'Set Up', secondary: 'Later' }
    return { primary: 'Next' }
  })
  let selectedBtn = $state(0)
  $effect(() => {
    void [phase, agreeing]
    selectedBtn = 0
  })

  // "Later" asks first, in the style of a Switch pop-up: Skip (0) | Set Up (1), Set Up selected.
  let skipAsk = $state(false)
  let skipSel = $state(1)

  $effect(() => {
    if (page.scene === 'setup') {
      phase = 'choose'
      skipAsk = false
      void refreshDownloads()
    }
  })

  async function runMediaSetup() {
    skipAsk = false
    if ($downloads.setupBusy) return
    await window.cr?.downloads?.setup?.() // raises the consent request if anything is missing
    await refreshDownloads()
  }

  async function install() {
    wtIntroBusy.set(true)
    phase = 'installing'
    installError = ''
    try {
      const res = await window.cr?.downloads?.acceptModule?.()
      if (res?.ok) {
        phase = 'choose'
        stepWtIntro(1) // straight on to "You're all set": one check mark, not two
      }
      else {
        installError = (res && !res.ok && res.error) || ''
        phase = 'failed'
      }
    } catch (e) {
      // never leave the user stuck on "Downloading…"
      installError = e instanceof Error ? e.message : String(e)
      phase = 'failed'
    } finally {
      wtIntroBusy.set(false)
      void refreshDownloads().catch(() => {})
    }
  }

  async function backFromAgree() {
    await window.cr?.downloads?.declineModule?.()
    await refreshDownloads()
  }

  async function giveUp() {
    await window.cr?.downloads?.declineModule?.()
    await refreshDownloads()
    phase = 'choose'
    askSkip()
  }

  function askSkip() {
    skipSel = 1
    skipAsk = true
  }

  function skipSetup() {
    skipAsk = false
    stepWtIntro(1)
  }

  function press(which: number) {
    if (onSetup) {
      if (phase === 'installing') return
      if (phase === 'failed') return void (which === 0 ? install() : giveUp())
      if (agreeing) return void (which === 0 ? install() : backFromAgree())
      if (canRunSetup) return which === 0 ? void runMediaSetup() : askSkip()
    }
    stepWtIntro(1)
  }

  function confirmCurrent() {
    if (skipAsk) {
      if (skipSel === 0) skipSetup()
      else void runMediaSetup()
    } else press(buttons?.secondary ? selectedBtn : 0)
  }

  function back() {
    if (onSetup && phase === 'installing') return
    if (agreeing) void backFromAgree()
    else if (onSetup && phase === 'failed') void giveUp()
    else stepWtIntro(-1)
  }

  onMount(() => {
    void refreshDownloads()
    const onIntroNav = (e: Event) => {
      const cmd = (e as CustomEvent<string>).detail
      if (skipAsk) {
        if (cmd === 'left' || cmd === 'right') skipSel = cmd === 'left' ? 0 : 1
        else if (cmd === 'confirm') confirmCurrent()
        else if (cmd === 'cancel') skipAsk = false
        return
      }
      if (cmd === 'confirm') confirmCurrent()
      else if (cmd === 'up' || cmd === 'down') {
        if (buttons?.secondary) selectedBtn = cmd === 'up' ? 0 : 1
      } else if (cmd === 'cancel') back() // Left/Right don't turn pages: only the buttons (A) and B do
    }
    window.addEventListener('cr:wt-intro', onIntroNav)
    return () => window.removeEventListener('cr:wt-intro', onIntroNav)
  })

  const GOOGLE_TERMS = 'https://policies.google.com/terms'
  const WIDEVINE_TERMS = 'https://www.google.com/intl/en/chrome/terms/'
  const FFMPEG_GPL = 'https://www.gnu.org/licenses/gpl-3.0.html'
  function openLink(e: MouseEvent, url: string) {
    e.preventDefault()
    void window.cr?.openExternal?.(url)
  }
</script>

{#snippet hint(letter: string, label: string, onclick: () => void)}
  <button {onclick} class="flex items-center gap-1.5 text-[15px] text-white/85 outline-none">
    <span class="grid h-[18px] w-[18px] place-items-center rounded-full bg-white/90 text-[11px] font-bold text-black">{letter}</span>
    {label}
  </button>
{/snippet}

{#snippet check(main: string, note = '')}
  <div class="flex flex-col items-center">
    <svg viewBox="0 0 48 48" class="h-[11vh] w-[11vh]" fill="none" stroke="#3b8bff" stroke-width="4.5" stroke-linecap="round" stroke-linejoin="round">
      <path d="M8 25 L19 36 L41 12" />
    </svg>
    <p class="mt-5 whitespace-pre-line text-center text-[clamp(18px,4.3vh,30px)] font-bold leading-[1.35] text-white">{main}</p>
    {#if note}
      <p class="mt-3 max-w-md text-center text-[clamp(13px,2.9vh,18px)] leading-[1.45] text-white/55">{note}</p>
    {/if}
  </div>
{/snippet}

{#snippet link(text: string, url: string)}
  <a href={url} onclick={(e) => openLink(e, url)} class="text-white/70 underline">{text}</a>
{/snippet}

<div id="wt-intro" class="fixed inset-0 z-40 flex flex-col bg-surface-2 font-normal text-white/90">
  <div class="mx-6 flex h-14 shrink-0 items-center justify-between border-b border-white/15">
    <span class="flex items-center gap-2 text-[19px]"><Icon name="users" size={20} /> Watch Together</span>
    <div class="flex items-center gap-2.5">
      {#each pages as _, i}
        <span
          class="h-[7px] w-[7px] rounded-full {i === step
            ? 'bg-[#3b8bff]'
            : i < step
              ? 'bg-white/80'
              : 'border border-white/45'}"
        ></span>
      {/each}
    </div>
  </div>

  {#key step}
    <div class="page flex min-h-0 flex-1 items-center justify-center px-10">
      {#if page.scene === 'done'}
        <!-- Skipped, or gave up after a failed download: say so here, so it isn't silently forgotten. -->
        {@render check(page.main, canRunSetup ? "Stream over Wi-Fi isn't set up yet. You can set it up later in Room settings." : '')}
      {:else if onSetup && phase === 'installing'}
        <!-- Like the Switch's system-update screen: a line of text and a progress bar, nothing to press. -->
        <div class="flex w-full max-w-xl flex-col items-center text-center">
          <p class="text-[clamp(18px,4.3vh,30px)] font-bold text-white">Downloading…</p>
          <p class="mt-1 text-[clamp(13px,2.9vh,18px)] text-white/55">Please keep CrunchyDeck open.</p>
          <div class="mt-[4vh] h-2 w-full overflow-hidden rounded-full bg-white/15">
            {#if progressPct === null}
              <div class="indeterminate h-full w-1/3 rounded-full bg-[#3b8bff]"></div>
            {:else}
              <div class="h-full rounded-full bg-[#3b8bff] transition-[width] duration-300" style="width:{progressPct}%"></div>
            {/if}
          </div>
          <div class="mt-2 flex w-full justify-between text-[clamp(12px,2.6vh,16px)] text-white/55">
            <span>{progressLine}</span>
            {#if progressPct !== null}<span>{progressPct}%</span>{/if}
          </div>
        </div>
      {:else}
        <!-- sized to the screen height so it fills the Deck the way Nintendo's fills the Switch -->
        <div class="grid w-full max-w-5xl grid-cols-[1fr_1.25fr] items-center gap-10">
          <div class="h-[45vh]"><IntroArt scene={page.scene} /></div>
          <!-- Eyebrow label, then the sentence as a bold heading, then the notes, each with room to breathe. -->
          <div class="text-[clamp(17px,4.15vh,29px)]">
            <p class="flex items-center gap-[0.5em] text-[0.72em] font-semibold text-white/60">
              <span class="h-[1.1em] w-[0.2em] rounded-full bg-brand"></span>{view.label}
            </p>
            <p class="mt-[0.5em] text-[1.1em] font-bold leading-[1.28] text-white">{view.main}</p>
            <div class="mt-[0.95em] space-y-[0.5em] text-[0.72em] leading-[1.5] text-white/60">
              {#each view.notes as note}
                <p class="relative pl-[1.15em]"><span class="absolute left-0 text-[0.6em] leading-[2.5]">◆</span>{note}</p>
              {/each}
            </div>
            {#if agreeing && consent}
              <!-- The terms must still be agreed to; kept to one small line. -->
              <p class="mt-[0.9em] text-[0.56em] leading-[1.5] text-white/45">
                By selecting Agree, you accept {#if consent.needsWidevine}Google's {@render link('Terms of Service', GOOGLE_TERMS)} and the
                  {@render link('Widevine CDM License Terms', WIDEVINE_TERMS)}.{/if}
                {#if consent.needsFfmpeg}FFmpeg is provided under the {@render link('GNU GPL v3', FFMPEG_GPL)}.{/if}
              </p>
            {/if}
            {#if onSetup && phase === 'failed' && installError}
              <p class="mt-[0.6em] text-[0.56em] text-white/40">{installError}</p>
            {:else if onSetup && phase === 'choose' && !agreeing && $downloads.setupError}
              <p class="mt-[0.6em] text-[0.62em] text-red-400">{$downloads.setupError}</p>
            {/if}
          </div>
        </div>
      {/if}
    </div>
  {/key}

  <div class="flex shrink-0 flex-col items-center justify-start gap-2 pb-5 {onSetup ? 'min-h-[6.5rem]' : ''}">
    {#if buttons}
      <button
        onclick={() => press(0)}
        onmouseenter={() => (selectedBtn = 0)}
        disabled={onSetup && $downloads.setupBusy}
        class="h-14 w-[20rem] rounded-[5px] bg-[#2a2a2a] text-[17px] text-white/90 outline-none disabled:opacity-60 {!buttons.secondary ||
        selectedBtn === 0
          ? 'selected'
          : 'border-[3.5px] border-transparent'}"
      >
        {buttons.primary}
      </button>
      {#if buttons.secondary}
        <button
          onclick={() => press(1)}
          onmouseenter={() => (selectedBtn = 1)}
          class="h-10 w-[14rem] rounded-[5px] text-[15px] text-white/80 outline-none {selectedBtn === 1
            ? 'selected bg-[#2a2a2a]'
            : 'border border-white/25'}"
        >
          {buttons.secondary}
        </button>
      {/if}
    {/if}
  </div>

  {#if skipAsk}
    <!-- Switch-style pop-up: plain message, a ◆ note about doing it later, two equal buttons under a divider. -->
    <div class="absolute inset-0 z-10 grid place-items-center bg-black/60">
      <div class="w-[min(32rem,88vw)] overflow-hidden rounded-xl bg-[#2b2b2e] text-left shadow-2xl">
        <div class="space-y-[0.8em] px-7 pb-6 pt-7 text-[clamp(15px,3.3vh,19px)] leading-[1.45]">
          <p class="text-white/90">If you skip this, your host options will be limited: friends can't watch your screen, so everyone plays on their own account.</p>
          <p class="relative pl-[1.15em] text-white/60"><span class="absolute left-0 text-[0.6em] leading-[2.5]">◆</span>You can set this up later in Room settings.</p>
        </div>
        <div class="grid grid-cols-2 border-t border-white/15">
          <button
            onclick={skipSetup}
            onmouseenter={() => (skipSel = 0)}
            class="h-14 rounded-[5px] text-[17px] text-[#7cc4ff] outline-none {skipSel === 0 ? 'selected' : 'border-[3.5px] border-transparent'}"
          >
            Skip
          </button>
          <button
            onclick={runMediaSetup}
            onmouseenter={() => (skipSel = 1)}
            class="h-14 rounded-[5px] text-[17px] text-[#7cc4ff] outline-none {skipSel === 1 ? 'selected' : 'border-[3.5px] border-transparent'}"
          >
            Set Up
          </button>
        </div>
      </div>
    </div>
  {/if}

  <div class="mx-6 flex h-12 shrink-0 items-center justify-between border-t border-white/15">
    <svg viewBox="0 0 34 18" width="34" height="18" fill="none" stroke="currentColor" stroke-width="1.6" class="text-white/70" aria-hidden="true">
      <rect x="1" y="2" width="32" height="14" rx="6" />
      <rect x="10" y="4.5" width="14" height="9" rx="1" />
      <circle cx="5.5" cy="7" r="1.4" /><circle cx="28.5" cy="11" r="1.4" />
    </svg>
    {#if !(onSetup && phase === 'installing')}
      <div class="flex items-center gap-5">
        {#if !last}{@render hint('Y', 'Skip', closeWtIntro)}{/if}
        {#if step > 0}{@render hint('B', 'Back', back)}{/if}
        {@render hint('A', 'OK', confirmCurrent)}
      </div>
    {/if}
  </div>
</div>

<style>
  /* The Switch 1 selection cursor (measured off a console capture): a solid ~4px teal border, no glow,
     gently pulsing lighter and back. */
  .selected {
    border: 3.5px solid #5dc6c0;
    animation: cursor-pulse 1.6s ease-in-out infinite;
  }
  @keyframes cursor-pulse {
    50% {
      border-color: #a6e6e2;
    }
  }
  .page {
    animation: page-in 0.3s ease-out both;
  }
  /* A chunk sliding along the bar while the size isn't known yet. */
  .indeterminate {
    animation: indeterminate 1.3s ease-in-out infinite;
  }
  @keyframes indeterminate {
    from {
      transform: translateX(-100%);
    }
    to {
      transform: translateX(300%);
    }
  }
  @keyframes page-in {
    from {
      opacity: 0;
      transform: translateX(16px);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .indeterminate {
      animation: none;
      width: 100%;
      opacity: 0.5;
    }
    .selected,
    .page {
      animation: none;
    }
  }
</style>
