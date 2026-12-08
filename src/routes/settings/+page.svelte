<script lang="ts">
  import { onMount, onDestroy } from 'svelte'
  import { goto } from '$app/navigation'
  import { page } from '$app/stores'
  import { clearHome, prefetchHome } from '$lib/api/homeStore'
  import { getSkipSeconds, setSkipSeconds, SKIP_OPTIONS } from '$lib/playback/skip'
  import { getDefaultQuality, setDefaultQuality, QUALITY_OPTIONS, type Quality } from '$lib/playback/quality'
  import { getNextEpStyle, setNextEpStyle, type NextEpStyle } from '$lib/playback/nextEp'
  import {
    getSkipBackBtn,
    getSkipForwardBtn,
    setSkipBackBtn,
    setSkipForwardBtn,
    buttonName,
    armButtonCapture,
    cancelButtonCapture,
    DEFAULT_SKIP_BACK,
    DEFAULT_SKIP_FORWARD
  } from '$lib/input/bindings'
  import { prefs, loadPrefs, savePref } from '$lib/api/prefsStore'
  import { openPicker } from '$lib/ui/picker'
  import {
    pickerOptions,
    langLabel,
    AUDIO_LANGUAGES,
    SUBTITLE_LANGUAGES,
    DISPLAY_LANGUAGES,
    SUBTITLE_NONE
  } from '$lib/data/languages'
  import Icon from '$lib/ui/Icon.svelte'
  import TrackerIcon from '$lib/ui/TrackerIcon.svelte'
  import QRCode from 'qrcode'
  import { downloads, downloadsUnlocked, fmtBytes, QUALITY_OPTIONS as DL_QUALITY } from '$lib/downloads/store'

  // Settings is a list of categories; each opens as its own history entry (?s=…), so B returns to the
  // list through the normal back path.
  const SECTIONS = [
    { id: 'account', label: 'Account', icon: 'user' },
    { id: 'languages', label: 'Languages', icon: 'language' },
    { id: 'content', label: 'Content restrictions', icon: 'shield-lock' },
    { id: 'playback', label: 'Playback', icon: 'player-play' },
    { id: 'downloads', label: 'Downloads', icon: 'download' },
    { id: 'controls', label: 'Controls', icon: 'device-gamepad-2' },
    { id: 'tracking', label: 'Tracking', icon: 'list-check' },
    { id: 'updates', label: 'Updates', icon: 'refresh' }
  ]
  // Downloads stays hidden in Settings until the user has triggered their first download.
  const sections = $derived(SECTIONS.filter((x) => x.id !== 'downloads' || downloadsUnlocked($downloads)))
  const section = $derived(sections.find((x) => x.id === $page.url.searchParams.get('s')) ?? null)
  // Entering a category focuses its first control; leaving it focuses that category's row again.
  let prevSection = ''
  $effect(() => {
    if (phase !== 'ready') return
    const id = section?.id ?? ''
    const sel = !id && prevSection ? `#set-cat-${prevSection}` : '#settings-body [data-focusable]'
    prevSection = id
    requestAnimationFrame(() => document.querySelector<HTMLElement>(sel)?.focus())
  })

  // --- downloads (moved here from the Downloads page) ---
  const dlTool = $derived($downloads.tool)
  const dlModuleReady = $derived(
    !!dlTool?.module.supported && dlTool.module.consented && !!(dlTool.module.installed || dlTool.module.browserCopy)
  )
  const ffmpegVersion = $derived(dlTool?.ffmpeg ? dlTool.ffmpeg.split(/\s+/)[2]?.slice(0, 28) ?? 'found' : '')
  let folderBusy = $state(false)
  let folderNote = $state('')
  let clearConfirm = $state(false)
  let clearBusy = $state(false)
  const cachedCount = $derived($downloads.items.filter((i) => i.state === 'done').length)
  const cachedBytes = $derived(
    $downloads.cacheBytes ?? $downloads.items.reduce((sum, i) => sum + (i.state === 'done' && i.fileSize ? i.fileSize : 0), 0)
  )
  function applyStorageMigration(res: { ok: true; data: { moved?: number; failed?: number } } | { ok: false }) {
    if (res.ok && res.data.moved) {
      folderNote = res.data.failed
        ? `Moved ${res.data.moved} cached episode${res.data.moved === 1 ? '' : 's'} (${res.data.failed} left in previous folder).`
        : `Moved ${res.data.moved} cached episode${res.data.moved === 1 ? '' : 's'} to the new location.`
    }
  }
  async function chooseFolder() {
    if (folderBusy) return
    const locsRes = await window.cr.downloads.storageLocations?.()
    const locs = locsRes?.ok ? locsRes.data : []
    if (!locs.length) {
      folderBusy = true
      folderNote = ''
      const res = await window.cr.downloads.chooseFolder()
      folderBusy = false
      await applyStorageMigration(res)
      return
    }
    const CUSTOM_SENTINEL = '__custom_folder__'
    openPicker({
      title: 'Storage location',
      current: $downloads.settings.dir,
      options: [
        ...locs.map((l) => ({
          code: l.path,
          label: l.label,
          detail: l.freeBytes != null ? `${fmtBytes(l.freeBytes)} free · ${l.path}` : l.path
        })),
        {
          code: CUSTOM_SENTINEL,
          label: 'Custom folder…',
          detail: 'Open system folder chooser'
        }
      ],
      onSelect: async (code) => {
        if (code === $downloads.settings.dir) return
        folderBusy = true
        folderNote = ''
        const res =
          code === CUSTOM_SENTINEL
            ? await window.cr.downloads.chooseFolder()
            : await window.cr.downloads.setSettings({ dir: code })
        folderBusy = false
        await applyStorageMigration(res)
      }
    })
  }
  async function clearCache() {
    if (clearBusy) return
    clearBusy = true
    await window.cr.downloads.clearAll()
    clearBusy = false
    clearConfirm = false
    folderNote = ''
  }
  async function setDlQuality(maxHeight: number | null) {
    await window.cr.downloads.setSettings({ maxHeight })
  }
  const dlChip = (on: boolean) =>
    `rounded px-3 py-2 font-bold outline-none transition select:ring-2 select:ring-brand ${on ? 'bg-brand text-black' : 'bg-surface-2 text-white/80'}`
  const dlRowButton =
    'rounded bg-surface-2 px-3 py-2 text-xs font-bold outline-none transition select:bg-brand select:text-black disabled:opacity-60'

  // --- playback: skip interval ---
  let skip = $state(3)
  function chooseSkip(n: number) {
    skip = n
    setSkipSeconds(n)
  }
  // Custom interval: any whole number of seconds from 1 to 600, set with -/+ or typed.
  let skipCustomOpen = $state(false)
  const skipIsCustom = $derived(!SKIP_OPTIONS.includes(skip))
  function stepSkip(delta: number) {
    chooseSkip(Math.min(600, Math.max(1, skip + delta)))
  }
  function typeSkip(e: Event) {
    const input = e.currentTarget as HTMLInputElement
    const n = Math.round(Number(input.value))
    if (Number.isFinite(n) && n >= 1 && n <= 600) chooseSkip(n)
    else input.value = String(skip)
  }

  // --- playback: default quality ---
  let quality = $state<Quality>('auto')
  function chooseQuality(q: Quality) {
    quality = q
    setDefaultQuality(q)
  }

  // --- playback: next-up card style ---
  let nextStyle = $state<NextEpStyle>('full')
  function chooseNextStyle(s: NextEpStyle) {
    nextStyle = s
    setNextEpStyle(s)
  }

  // --- controls: rebindable skip buttons (press a gamepad button to capture it) ---
  let skipBackBtn = $state(DEFAULT_SKIP_BACK)
  let skipForwardBtn = $state(DEFAULT_SKIP_FORWARD)
  let capturing = $state<'back' | 'forward' | null>(null)
  let captureTimer: ReturnType<typeof setTimeout> | null = null
  function rebind(which: 'back' | 'forward') {
    cancelButtonCapture()
    if (captureTimer) clearTimeout(captureTimer)
    capturing = which
    armButtonCapture((index) => {
      if (which === 'back') {
        setSkipBackBtn(index)
        skipBackBtn = index
      } else {
        setSkipForwardBtn(index)
        skipForwardBtn = index
      }
      capturing = null
      if (captureTimer) clearTimeout(captureTimer)
    })
    captureTimer = setTimeout(() => {
      cancelButtonCapture()
      capturing = null
    }, 6000)
  }
  onDestroy(() => {
    if (phoneQr) void window.cr.trackers.cancelPhone()
    cancelButtonCapture()
    if (captureTimer) clearTimeout(captureTimer)
  })

  let account = $state<{ account_id?: string; country?: string } | null>(null)
  let membership = $state<{ premium: boolean | null } | null>(null)
  let phase = $state<'loading' | 'ready' | 'error'>('loading')
  let error = $state('')
  let busy = $state(false)

  // --- account preferences (current profile, synced to CR) ---
  function pickDisplay() {
    const cur = $prefs?.displayLanguage ?? ''
    openPicker({
      title: 'Display language',
      options: pickerOptions(DISPLAY_LANGUAGES, cur),
      current: cur,
      onSelect: async (code) => {
        // savePref sets the app's content-metadata locale; drop + re-warm the cached home so its hero
        // and row titles ("Continue Watching", …) come back in the new language.
        if (await savePref({ displayLanguage: code })) {
          clearHome()
          prefetchHome()
        }
      }
    })
  }
  function pickAudio() {
    const cur = $prefs?.audioLanguage ?? ''
    openPicker({
      title: 'Audio language',
      options: pickerOptions(AUDIO_LANGUAGES, cur),
      current: cur,
      onSelect: (code) => savePref({ audioLanguage: code })
    })
  }
  function pickSubtitle() {
    const cur = $prefs?.subtitleLanguage ?? ''
    openPicker({
      title: 'Subtitle language',
      options: pickerOptions(SUBTITLE_LANGUAGES, cur, [SUBTITLE_NONE]),
      current: cur,
      onSelect: (code) => savePref({ subtitleLanguage: code })
    })
  }

  async function logout() {
    if (busy) return
    busy = true
    await window.cr.auth.logout()
    clearHome() // drop the signed-in user's cached home feed
    goto('/login')
  }

  // --- updates ---
  let upd = $state<UpdateState | null>(null)
  let checking = $state(false)
  let checkMsg = $state('')

  // --- trackers (AniList / MyAnimeList) ---
  let trackers = $state<TrackerStatus>({
    anilist: { connected: false, user: null, clientId: '', redirectUri: 'https://nicholasyoannou.github.io/crunchy-deck/oauth.html' },
    mal: { connected: false, user: null, clientId: '', redirectUri: 'https://nicholasyoannou.github.io/crunchy-deck/oauth.html' }
  })
  let trackerForm = $state<'anilist' | 'mal' | null>(null)
  let trackerMode = $state<'oauth' | 'token'>('oauth')
  let trackerClientId = $state('')
  let trackerToken = $state('')
  let trackerBusy = $state(false)
  let trackerError = $state('')

  async function startTrackerPair(provider: 'anilist' | 'mal') {
    if (trackerBusy) return
    const existingClientId = trackers[provider].clientId.trim()
    if (existingClientId && trackerForm !== provider) {
      trackerBusy = true
      trackerError = ''
      const res = await pairWithPhone(provider, existingClientId)
      trackerBusy = false
      if (res.ok) {
        trackers = { ...trackers, [provider]: res.data }
        trackerForm = null
        requestAnimationFrame(() => document.getElementById(`tracker-${provider === 'anilist' ? 'al' : 'mal'}-disconnect`)?.focus())
      } else if (res.error !== 'Pairing cancelled.') {
        trackerForm = provider
        trackerMode = 'oauth'
        trackerClientId = existingClientId
        trackerError = res.error
      }
      return
    }
    trackerForm = trackerForm === provider ? null : provider
    trackerMode = 'oauth'
    trackerClientId = trackers[provider].clientId
    trackerToken = ''
    trackerError = ''
  }

  // Phone pairing: the Deck shows a QR, the phone logs in, and the provider's redirect comes back to the Deck
  // over Wi-Fi. "Log in on Deck instead" swaps to the in-app login window for the same pairing.
  let phoneQr = $state<{ provider: 'anilist' | 'mal'; img: string } | null>(null)
  let switchToWindow = false
  async function pairWithPhone(provider: 'anilist' | 'mal', clientId: string) {
    const pair = (viaPhone: boolean) =>
      provider === 'anilist'
        ? window.cr.trackers.pairAniList(clientId, viaPhone)
        : window.cr.trackers.pairMal(clientId, viaPhone)
    const pairing = pair(true)
    // The QR shows once the Deck's listener is up; a failure before that (no Wi-Fi) wins the race instead.
    const url = await Promise.race([window.cr.trackers.phoneLinkUrl(), pairing.then(() => null)])
    if (url) {
      phoneQr = { provider, img: await QRCode.toDataURL(url, { width: 176, margin: 1 }) }
      requestAnimationFrame(() => document.getElementById('tracker-phone-cancel')?.focus())
    }
    let res = await pairing
    phoneQr = null
    if (!res.ok && switchToWindow) {
      switchToWindow = false
      res = await pair(false)
    }
    return res
  }
  function useLoginWindow() {
    switchToWindow = true
    void window.cr.trackers.cancelPhone()
  }

  async function submitTrackerPair() {
    if (!trackerForm || trackerBusy) return
    trackerBusy = true
    trackerError = ''
    const provider = trackerForm
    const res =
      trackerMode === 'oauth'
        ? provider === 'anilist'
          ? await window.cr.trackers.pairAniList(trackerClientId)
          : await window.cr.trackers.pairMal(trackerClientId)
        : provider === 'anilist'
          ? await window.cr.trackers.connectAniList(trackerToken)
          : await window.cr.trackers.connectMal(trackerToken)
    trackerBusy = false
    if (!res.ok) {
      trackerError = res.error
      return
    }
    trackers = {
      ...trackers,
      [provider]: res.data
    }
    trackerForm = null
    trackerToken = ''
  }

  async function disconnectTracker(provider: 'anilist' | 'mal') {
    if (trackerBusy) return
    trackerBusy = true
    const res =
      provider === 'anilist'
        ? await window.cr.trackers.disconnectAniList()
        : await window.cr.trackers.disconnectMal()
    trackerBusy = false
    if (res.ok) trackers = { ...trackers, [provider]: res.data }
  }
  function relTime(ts: number | null | undefined) {
    if (!ts) return 'never'
    const sec = Math.floor((Date.now() - ts) / 1000)
    if (sec < 60) return 'just now'
    if (sec < 3600) return `${Math.floor(sec / 60)}m ago`
    if (sec < 86400) return `${Math.floor(sec / 3600)}h ago`
    return `${Math.floor(sec / 86400)}d ago`
  }
  function resultMsg(r: { available: boolean; version?: string; error?: string }) {
    return r.error ? 'Check failed' : r.available ? `Update available — ${r.version}` : 'Up to date'
  }
  async function checkUpdates() {
    if (checking) return
    checking = true
    checkMsg = ''
    const r = await window.cr.update.check()
    upd = await window.cr.update.getState()
    checking = false
    checkMsg = resultMsg(r)
  }
  async function setChannel(ch: 'stable' | 'dev') {
    if (checking || upd?.channel === ch) return
    checking = true
    checkMsg = ''
    const r = await window.cr.update.setChannel(ch)
    upd = await window.cr.update.getState()
    checking = false
    checkMsg = resultMsg(r)
  }

  onMount(async () => {
    if (!window.cr) {
      phase = 'error'
      error = 'Preload bridge unavailable.'
      return
    }
    const s = await window.cr.auth.status()
    if (!s.ok || !s.data.authenticated) {
      goto('/login')
      return
    }
    account = { account_id: s.data.account_id, country: s.data.country }
    phase = 'ready'
    skip = getSkipSeconds()
    quality = getDefaultQuality()
    nextStyle = getNextEpStyle()
    skipBackBtn = getSkipBackBtn()
    skipForwardBtn = getSkipForwardBtn()
    loadPrefs(true) // current profile's language + maturity prefs
    window.cr.account.membership().then((r: any) => (membership = r?.ok ? r.data : { premium: null }))
    window.cr.trackers?.status().then((r) => {
      if (r?.ok) trackers = r.data
    })
    upd = await window.cr.update.getState()
    window.cr.update.onState((st) => (upd = st))
  })
</script>

<div class="h-screen overflow-y-auto px-10 py-8">
  <h1 class="mb-6 flex items-center gap-2.5 text-2xl font-black">
    <span>Settings</span>{#if section}<span class="text-white/35"><Icon name="chevron-right" size={20} /></span><span>{section.label}</span>{/if}
  </h1>
  {#if phase === 'error'}
    <p class="text-sm text-white/50">{error}</p>
  {:else if phase === 'ready'}
    <div id="settings-body" class="max-w-md space-y-6">
      {#if !section}
        <div class="divide-y divide-white/5 overflow-hidden rounded-card bg-surface-1">
          {#each sections as cat}
            <button
              id={`set-cat-${cat.id}`}
              data-focusable
              data-focus-self
              onclick={() => goto(`/settings?s=${cat.id}`)}
              class="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-bold outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card">
              <span class="flex items-center gap-3 text-white/80"><Icon name={cat.icon} />{cat.label}</span>
              <span class="text-white/55"><Icon name="chevron-right" size={16} /></span>
            </button>
          {/each}
        </div>
      {:else if section.id === 'account'}
      <section>
        <div class="rounded-card bg-surface-1 p-4 text-sm">
          <div class="mb-3 flex items-center justify-between">
            <span class="text-white/70">Membership</span>
            {#if membership?.premium === true}
              <span class="font-bold text-brand">Crunchyroll Premium</span>
            {:else if membership?.premium === false}
              <span class="font-bold text-white/80">Free</span>
            {:else}
              <span class="text-white/40">—</span>
            {/if}
          </div>
          <div class="flex items-center justify-between text-white/70">
            <span>Region</span><span class="text-white">{account?.country ?? '—'}</span>
          </div>
          <div class="mt-1 flex items-center justify-between text-white/70">
            <span>Account ID</span><span class="break-all text-white/40">{account?.account_id ?? '—'}</span>
          </div>
        </div>
      </section>
      <section class="space-y-3">
        <button
          id="set-profiles"
          data-focusable
          data-focus-self
          onclick={() => goto('/profiles?pick=1')}
          class="w-full rounded-card bg-surface-2 px-4 py-3 text-left font-bold outline-none transition select:ring-2 select:ring-brand"
          >Switch profile</button
        >
        <button
          id="set-logout"
          data-focusable
          data-focus-self
          disabled={busy}
          onclick={logout}
          class="w-full rounded-card bg-surface-2 px-4 py-3 text-left font-bold text-brand outline-none transition select:bg-brand select:text-black disabled:opacity-60"
          >{busy ? 'Logging out…' : 'Log out'}</button
        >
      </section>
      {:else if section.id === 'languages'}
      <section>
        <div class="divide-y divide-white/5 overflow-hidden rounded-card bg-surface-1">
          <button
            id="pref-display"
            data-focusable
            data-focus-self
            onclick={pickDisplay}
            class="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-bold outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card">
            <span class="text-white/80">Display language</span>
            <span class="flex items-center gap-1.5 text-white/55">
              {langLabel(DISPLAY_LANGUAGES, $prefs?.displayLanguage ?? '', '—')}<Icon name="chevron-right" size={16} />
            </span>
          </button>
          <button
            id="pref-audio"
            data-focusable
            data-focus-self
            onclick={pickAudio}
            class="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-bold outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card">
            <span class="text-white/80">Audio language</span>
            <span class="flex items-center gap-1.5 text-white/55">
              {langLabel(AUDIO_LANGUAGES, $prefs?.audioLanguage ?? '', '—')}<Icon name="chevron-right" size={16} />
            </span>
          </button>
          <button
            id="pref-subtitle"
            data-focusable
            data-focus-self
            onclick={pickSubtitle}
            class="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-bold outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card">
            <span class="text-white/80">Subtitle language</span>
            <span class="flex items-center gap-1.5 text-white/55">
              {langLabel(SUBTITLE_LANGUAGES, $prefs?.subtitleLanguage ?? '', 'None')}<Icon name="chevron-right" size={16} />
            </span>
          </button>
        </div>
        <p class="mt-2 px-1 text-xs text-white/35">Applied to every video and synced to your Crunchyroll account.</p>
      </section>
      {:else if section.id === 'content'}
      <section>
        <div class="divide-y divide-white/5 overflow-hidden rounded-card bg-surface-1">
          <button
            id="cr-mature"
            data-focusable
            data-focus-self
            onclick={() => savePref({ matureContent: !$prefs?.matureContent })}
            class="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-bold outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card">
            <span class="min-w-0">
              <span class="block text-white/80">Mature content</span>
              <span class="block text-xs font-medium text-white/35">Show 17+ titles</span>
            </span>
            <span class="relative h-6 w-11 shrink-0 rounded-full transition-colors {$prefs?.matureContent ? 'bg-brand' : 'bg-surface-3'}">
              <span class="absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all {$prefs?.matureContent ? 'left-[1.375rem]' : 'left-0.5'}"></span>
            </span>
          </button>
        </div>
      </section>
      {:else if section.id === 'playback'}
      <section>
        <div class="space-y-4 rounded-card bg-surface-1 p-4 text-sm">
          <div>
            <div class="mb-2.5 text-white/70">
              Skip interval <span class="text-white/40">({buttonName(skipBackBtn)} / {buttonName(skipForwardBtn)})</span>
            </div>
            <div class="flex flex-wrap gap-2">
              {#each SKIP_OPTIONS as n, i}
                <button
                  id={`skip-${i}`}
                  data-focusable
                  data-focus-self
                  onclick={() => {
                    chooseSkip(n)
                    skipCustomOpen = false
                  }}
                  class="rounded px-3 py-2 font-bold outline-none transition select:ring-2 select:ring-brand {skip === n
                    ? 'bg-brand text-black'
                    : 'bg-surface-2 text-white/80'}">{n}s</button
                >
              {/each}
              <button
                id="skip-custom"
                data-focusable
                data-focus-self
                onclick={() => (skipCustomOpen = !skipCustomOpen)}
                class="rounded px-3 py-2 font-bold outline-none transition select:ring-2 select:ring-brand {skipIsCustom
                  ? 'bg-brand text-black'
                  : 'bg-surface-2 text-white/80'}">{skipIsCustom ? `Custom · ${skip}s` : 'Custom…'}</button
              >
            </div>
            {#if skipCustomOpen}
              <div class="mt-2.5 flex items-center gap-2">
                <button
                  id="skip-minus"
                  data-focusable
                  data-focus-self
                  disabled={skip <= 1}
                  onclick={() => stepSkip(-1)}
                  aria-label="One second less"
                  class="h-9 w-9 rounded bg-surface-2 text-lg font-bold text-white/85 outline-none transition select:ring-2 select:ring-brand disabled:opacity-40"
                >−</button>
                <input
                  id="skip-input"
                  type="number"
                  inputmode="numeric"
                  min="1"
                  max="600"
                  value={skip}
                  onchange={typeSkip}
                  aria-label="Skip interval in seconds"
                  data-focusable
                  data-focus-self
                  class="h-9 w-20 rounded bg-surface-2 px-2 text-center font-bold text-white outline-none focus:ring-2 focus:ring-brand"
                />
                <button
                  id="skip-plus"
                  data-focusable
                  data-focus-self
                  disabled={skip >= 600}
                  onclick={() => stepSkip(1)}
                  aria-label="One second more"
                  class="h-9 w-9 rounded bg-surface-2 text-lg font-bold text-white/85 outline-none transition select:ring-2 select:ring-brand disabled:opacity-40"
                >+</button>
                <span class="text-xs text-white/40">seconds (1–600)</span>
              </div>
            {/if}
          </div>
          <div>
            <div class="mb-2.5 text-white/70">Default quality</div>
            <div class="flex flex-wrap gap-2">
              {#each QUALITY_OPTIONS as q, i}
                <button
                  id={`quality-${i}`}
                  data-focusable
                  data-focus-self
                  onclick={() => chooseQuality(q.value)}
                  class="rounded px-3 py-2 font-bold outline-none transition select:ring-2 select:ring-brand {quality ===
                  q.value
                    ? 'bg-brand text-black'
                    : 'bg-surface-2 text-white/80'}">{q.label}</button
                >
              {/each}
            </div>
          </div>
          <div>
            <div class="mb-2.5 text-white/70">Next-up card</div>
            <div class="flex flex-wrap gap-2">
              <button
                id="nextstyle-full"
                data-focusable
                data-focus-self
                onclick={() => chooseNextStyle('full')}
                class="rounded px-3 py-2 font-bold outline-none transition select:ring-2 select:ring-brand {nextStyle ===
                'full'
                  ? 'bg-brand text-black'
                  : 'bg-surface-2 text-white/80'}">Full</button
              >
              <button
                id="nextstyle-minimal"
                data-focusable
                data-focus-self
                onclick={() => chooseNextStyle('minimal')}
                class="rounded px-3 py-2 font-bold outline-none transition select:ring-2 select:ring-brand {nextStyle ===
                'minimal'
                  ? 'bg-brand text-black'
                  : 'bg-surface-2 text-white/80'}">Minimal</button
              >
            </div>
            <p class="mt-1.5 text-xs text-white/35">Full = thumbnail + title · Minimal = just "Next episode" + number.</p>
          </div>
        </div>
      </section>
      {:else if section.id === 'downloads'}
      <section>
        <h2 class="mb-2 text-xs font-bold uppercase tracking-wide text-white/40">Downloader</h2>
        <div class="divide-y divide-white/5 rounded-card bg-surface-1 text-sm">
          <div class="flex items-center justify-between gap-3 px-4 py-3.5">
            <span class="text-white/80">Widevine module</span>
            {#if !dlTool?.module.supported}
              <span class="text-right text-white/55">Not supported on this system</span>
            {:else if dlModuleReady}
              <span class="text-right text-white/55">{dlTool?.module.installed ?? dlTool?.module.browserCopy} · licence accepted</span>
            {:else}
              <button
                id="set-dl-setup"
                data-focusable
                data-focus-self
                disabled={!!$downloads.setupBusy}
                onclick={() => window.cr.downloads.setup()}
                class={dlRowButton}>{$downloads.setupBusy ? 'Setting up…' : 'Set up…'}</button
              >
            {/if}
          </div>
          {#if $downloads.setupError}
            <div class="px-4 py-2.5 text-xs text-red-400">{$downloads.setupError}</div>
          {/if}
          <div class="flex items-center justify-between gap-3 px-4 py-3.5">
            <span class="text-white/80">ffmpeg</span>
            <span class="text-right text-white/55">
              {#if ffmpegVersion}{ffmpegVersion}{:else}<span class="text-brand">Not found: video needs it</span>{/if}
            </span>
          </div>
        </div>
        <p class="mt-2 px-1 text-xs text-white/35">
          Episodes are encrypted on-device for offline playback inside Crunchy Deck only.
        </p>
      </section>

      <section>
        <h2 class="mb-2 text-xs font-bold uppercase tracking-wide text-white/40">Saving</h2>
        <div class="divide-y divide-white/5 rounded-card bg-surface-1 text-sm">
          <div class="px-4 py-3.5">
            <div class="mb-2.5 text-white/70">Quality</div>
            <div class="flex flex-wrap gap-2">
              {#each DL_QUALITY as q, i (String(q.value))}
                <button
                  id={`set-dl-quality-${i}`}
                  data-focusable
                  data-focus-self
                  onclick={() => setDlQuality(q.value)}
                  class={dlChip($downloads.settings.maxHeight === q.value)}>{q.label}</button
                >
              {/each}
            </div>
          </div>
          <div class="flex items-center justify-between gap-3 px-4 py-3.5">
            <span class="min-w-0 text-white/80">
              <span class="block">Storage location</span>
              <span class="block truncate text-xs text-white/40" title={$downloads.settings.dir}>{$downloads.settings.dir || '—'}</span>
              {#if $downloads.diskFreeBytes != null}
                <span class="mt-0.5 block text-xs {$downloads.diskFreeBytes < 2e9 ? 'text-brand' : 'text-white/35'}">
                  {fmtBytes($downloads.diskFreeBytes)} free{#if $downloads.diskFreeBytes < 2e9} · Low storage{/if}
                </span>
              {/if}
              {#if folderNote}
                <span class="mt-0.5 block text-xs text-white/55">{folderNote}</span>
              {/if}
            </span>
            <span class="flex shrink-0 gap-2">
              <button id="set-dl-change" data-focusable data-focus-self disabled={folderBusy} onclick={chooseFolder} class={dlRowButton}>{folderBusy ? 'Moving…' : 'Change…'}</button>
            </span>
          </div>
          <div class="flex items-center justify-between gap-3 px-4 py-3.5">
            <span class="min-w-0 text-white/80">
              <span class="block">Offline cache</span>
              <span class="block text-xs text-white/40">
                {#if cachedCount > 0}
                  {fmtBytes(cachedBytes)} across {cachedCount} episode{cachedCount === 1 ? '' : 's'}
                {:else}
                  No cached episodes
                {/if}
              </span>
            </span>
            {#if cachedCount > 0}
              <span class="flex shrink-0 gap-2">
                {#if clearConfirm}
                  <button
                    id="set-dl-clear-confirm"
                    data-focusable
                    data-focus-self
                    disabled={clearBusy}
                    onclick={clearCache}
                    class="rounded bg-red-600/85 px-3 py-2 text-xs font-bold text-white outline-none transition select:ring-2 select:ring-brand disabled:opacity-60"
                  >{clearBusy ? 'Clearing…' : 'Confirm clear'}</button>
                  <button
                    id="set-dl-clear-cancel"
                    data-focusable
                    data-focus-self
                    disabled={clearBusy}
                    onclick={() => (clearConfirm = false)}
                    class={dlRowButton}
                  >Cancel</button>
                {:else}
                  <button
                    id="set-dl-clear"
                    data-focusable
                    data-focus-self
                    onclick={() => (clearConfirm = true)}
                    class={dlRowButton}
                  >Clear cache</button>
                {/if}
              </span>
            {/if}
          </div>
        </div>
      </section>
      {:else if section.id === 'controls'}
      <section>
        <div class="divide-y divide-white/5 overflow-hidden rounded-card bg-surface-1">
          <button
            id="bind-back"
            data-focusable
            data-focus-self
            onclick={() => rebind('back')}
            class="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-bold outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card">
            <span class="text-white/80">Skip back</span>
            <span class="font-bold {capturing === 'back' ? 'animate-pulse text-brand' : 'text-white/55'}"
              >{capturing === 'back' ? 'Press a button…' : buttonName(skipBackBtn)}</span>
          </button>
          <button
            id="bind-forward"
            data-focusable
            data-focus-self
            onclick={() => rebind('forward')}
            class="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-bold outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card">
            <span class="text-white/80">Skip forward</span>
            <span class="font-bold {capturing === 'forward' ? 'animate-pulse text-brand' : 'text-white/55'}"
              >{capturing === 'forward' ? 'Press a button…' : buttonName(skipForwardBtn)}</span>
          </button>
        </div>
        <p class="mt-2 px-1 text-xs text-white/35">
          Highlight a row, press A, then press L1 / L2 / R1 / R2 to assign (only the shoulders + triggers can be
          bound, so nav buttons stay safe). Hold a skip button to fast-forward / rewind.
        </p>
      </section>
      {:else if section.id === 'tracking'}
      <section>
        <div class="space-y-3 rounded-card bg-surface-1 p-4 text-sm">
          <div class="flex items-center justify-between gap-3">
            <div class="flex min-w-0 items-center gap-3">
              <TrackerIcon provider="anilist" size="md" />
              <div class="min-w-0">
                <div class="font-bold text-white/90">AniList</div>
                <div class="truncate text-xs text-white/45">
                  {trackers.anilist.connected ? `Paired as ${trackers.anilist.user}` : 'Not paired'}
                </div>
              </div>
            </div>
            {#if trackers.anilist.connected}
              <button
                id="tracker-al-disconnect"
                data-focusable
                data-focus-self
                disabled={trackerBusy}
                onclick={() => disconnectTracker('anilist')}
                class="rounded bg-surface-2 px-3 py-1.5 text-xs font-bold text-white/80 outline-none transition select:ring-2 select:ring-brand"
              >Disconnect</button>
            {:else}
              <button
                id="tracker-al-connect"
                data-focusable
                data-focus-self
                disabled={trackerBusy}
                onclick={() => startTrackerPair('anilist')}
                class="rounded bg-surface-2 px-3 py-1.5 text-xs font-bold text-white/85 outline-none transition select:ring-2 select:ring-brand"
              >{trackerForm === 'anilist' ? 'Cancel' : 'Pair'}</button>
            {/if}
          </div>

          <div class="flex items-center justify-between gap-3 border-t border-white/5 pt-3">
            <div class="flex min-w-0 items-center gap-3">
              <TrackerIcon provider="mal" size="md" />
              <div class="min-w-0">
                <div class="font-bold text-white/90">MyAnimeList</div>
                <div class="truncate text-xs text-white/45">
                  {trackers.mal.connected ? `Paired as ${trackers.mal.user}` : 'Not paired'}
                </div>
              </div>
            </div>
            {#if trackers.mal.connected}
              <button
                id="tracker-mal-disconnect"
                data-focusable
                data-focus-self
                disabled={trackerBusy}
                onclick={() => disconnectTracker('mal')}
                class="rounded bg-surface-2 px-3 py-1.5 text-xs font-bold text-white/80 outline-none transition select:ring-2 select:ring-brand"
              >Disconnect</button>
            {:else}
              <button
                id="tracker-mal-connect"
                data-focusable
                data-focus-self
                disabled={trackerBusy}
                onclick={() => startTrackerPair('mal')}
                class="rounded bg-surface-2 px-3 py-1.5 text-xs font-bold text-white/85 outline-none transition select:ring-2 select:ring-brand"
              >{trackerForm === 'mal' ? 'Cancel' : 'Pair'}</button>
            {/if}
          </div>

          {#if phoneQr}
            <div class="flex items-center gap-4 border-t border-white/10 pt-3">
              <img src={phoneQr.img} alt="QR code to link with your phone" class="h-36 w-36 shrink-0 rounded bg-white p-1" />
              <div class="min-w-0 space-y-2.5">
                <p class="text-xs leading-relaxed text-white/70">
                  Scan with your phone and log in to {phoneQr.provider === 'anilist' ? 'AniList' : 'MyAnimeList'}. Your
                  phone needs to be on the same Wi-Fi as this Deck.
                </p>
                <p class="text-xs leading-relaxed text-white/40">
                  Page won't load on your phone? Public Wi-Fi often blocks this, so log in on the Deck instead.
                </p>
                <div class="flex gap-2">
                  <button
                    id="tracker-phone-window"
                    data-focusable
                    data-focus-self
                    onclick={useLoginWindow}
                    class="rounded bg-surface-2 px-3 py-1.5 text-xs font-bold text-white/85 outline-none transition select:ring-2 select:ring-brand"
                  >Log in on Deck instead</button>
                  <button
                    id="tracker-phone-cancel"
                    data-focusable
                    data-focus-self
                    onclick={() => window.cr.trackers.cancelPhone()}
                    class="rounded bg-surface-2 px-3 py-1.5 text-xs font-bold text-white/85 outline-none transition select:ring-2 select:ring-brand"
                  >Cancel</button>
                </div>
              </div>
            </div>
          {/if}

          {#if trackerForm}
            {@const info = trackers[trackerForm]}
            <div class="space-y-2.5 border-t border-white/10 pt-3">
              {#if trackerMode === 'oauth'}
                <div class="text-xs leading-relaxed text-white/60">
                  Pair {trackerForm === 'anilist' ? 'AniList' : 'MyAnimeList'} via OAuth. Register this Redirect URI on your app:
                </div>
                <div class="select-all break-all rounded bg-black/35 px-2.5 py-1.5 font-mono text-[11px] text-white/80">
                  {info.redirectUri}
                </div>
                <label for="tracker-client-input" class="block text-xs text-white/60">
                  {trackerForm === 'anilist' ? 'AniList' : 'MyAnimeList'} Client ID
                </label>
                <input
                  id="tracker-client-input"
                  type="text"
                  bind:value={trackerClientId}
                  placeholder="Client ID"
                  data-focusable
                  data-focus-self
                  class="w-full rounded bg-surface-2 px-3 py-2 text-xs text-white placeholder-white/30 outline-none focus:ring-2 focus:ring-brand"
                />
              {:else}
                <label for="tracker-token-input" class="block text-xs text-white/60">
                  Paste your {trackerForm === 'anilist' ? 'AniList' : 'MyAnimeList'} OAuth access token
                </label>
                <input
                  id="tracker-token-input"
                  type="password"
                  bind:value={trackerToken}
                  placeholder="Access token"
                  data-focusable
                  data-focus-self
                  class="w-full rounded bg-surface-2 px-3 py-2 text-xs text-white placeholder-white/30 outline-none focus:ring-2 focus:ring-brand"
                />
              {/if}
              {#if trackerError}
                <p class="text-xs text-brand">{trackerError}</p>
              {/if}
              <div class="flex items-center gap-2">
                <button
                  id="tracker-token-save"
                  data-focusable
                  data-focus-self
                  disabled={trackerBusy || (trackerMode === 'oauth' ? !trackerClientId.trim() : !trackerToken.trim())}
                  onclick={submitTrackerPair}
                  class="flex-1 rounded bg-brand px-4 py-2 text-xs font-bold text-black outline-none transition select:ring-2 select:ring-white disabled:opacity-50"
                >
                  {trackerBusy
                    ? 'Pairing…'
                    : trackerMode === 'oauth'
                      ? `Pair with ${trackerForm === 'anilist' ? 'AniList' : 'MyAnimeList'}`
                      : 'Save token'}
                </button>
                <button
                  id="tracker-mode-toggle"
                  data-focusable
                  data-focus-self
                  onclick={() => {
                    trackerMode = trackerMode === 'oauth' ? 'token' : 'oauth'
                    trackerError = ''
                  }}
                  class="rounded bg-surface-2 px-3 py-2 text-xs font-semibold text-white/70 outline-none transition select:ring-2 select:ring-brand"
                >{trackerMode === 'oauth' ? 'Manual token' : 'OAuth pair'}</button>
              </div>
            </div>
          {/if}
        </div>
        <p class="mt-2 px-1 text-xs text-white/35">
          Enable tracking per series from the ⋯ menu on any series page. Watched episodes sync automatically.
        </p>
      </section>
      {:else if section.id === 'updates'}
      <section>
        <div class="rounded-card bg-surface-1 p-4 text-sm">
          <div class="mb-3 flex items-center justify-between">
            <span class="text-white/70">Version</span>
            <span class="font-mono text-white">{upd?.currentVersion ?? '—'}</span>
          </div>
          <div class="mb-3">
            <div class="mb-1.5 text-white/70">Channel</div>
            <div class="flex gap-2">
              <button
                id="upd-stable"
                data-focusable
                data-focus-self
                disabled={checking}
                onclick={() => setChannel('stable')}
                class="flex-1 rounded px-3 py-2 text-sm font-bold outline-none transition select:ring-2 select:ring-brand disabled:opacity-60 {upd?.channel ===
                'stable'
                  ? 'bg-brand text-black'
                  : 'bg-surface-2 text-white/80'}">Stable</button
              >
              <button
                id="upd-dev"
                data-focusable
                data-focus-self
                disabled={checking}
                onclick={() => setChannel('dev')}
                class="flex-1 rounded px-3 py-2 text-sm font-bold outline-none transition select:ring-2 select:ring-brand disabled:opacity-60 {upd?.channel ===
                'dev'
                  ? 'bg-brand text-black'
                  : 'bg-surface-2 text-white/80'}">Dev</button
              >
            </div>
          </div>
          <div class="mb-1 flex justify-between text-white/55">
            <span>Last checked</span><span class="text-white/80">{relTime(upd?.lastChecked)}</span>
          </div>
          <div class="mb-4 flex justify-between text-white/55">
            <span>Last updated</span>
            <span class="text-white/80">{upd?.lastUpdated ? `${upd.lastUpdated.version} · ${relTime(upd.lastUpdated.at)}` : 'never'}</span>
          </div>
          <button
            id="upd-check"
            data-focusable
            data-focus-self
            disabled={checking}
            onclick={checkUpdates}
            class="w-full rounded bg-surface-2 px-4 py-2.5 font-bold outline-none transition select:bg-brand select:text-black disabled:opacity-60"
            >{checking ? 'Checking…' : 'Check for updates'}</button
          >
          {#if checkMsg}<p class="mt-2 text-center text-xs text-white/60">{checkMsg}</p>{/if}
          {#if upd && !upd.packaged}<p class="mt-2 text-center text-xs text-white/35">Updates only apply to the packaged AppImage build.</p>{/if}
        </div>
      </section>
      {/if}
    </div>
  {/if}
</div>
