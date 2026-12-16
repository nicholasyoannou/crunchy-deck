<script lang="ts">
  import { onMount, onDestroy } from 'svelte'
  import { fly } from 'svelte/transition'
  import { goto } from '$app/navigation'
  import { page } from '$app/stores'
  import { clearHome, prefetchHome } from '$lib/api/homeStore'
  import { getSkipSeconds, setSkipSeconds, SKIP_OPTIONS } from '$lib/playback/skip'
  import { getDefaultQuality, setDefaultQuality, QUALITY_OPTIONS, type Quality } from '$lib/playback/quality'
  import {
    autoNext,
    setAutoNext,
    getNextEpStyle,
    setNextEpStyle,
    getCreditsAction,
    setCreditsAction,
    type NextEpStyle,
    type CreditsAction
  } from '$lib/playback/nextEp'
  import { spoilerFree, setSpoilerFree } from '$lib/playback/spoilerFree'
  import { seekPreviews, setSeekPreviews } from '$lib/playback/seekPreviews'
  import { returnToEpisode, setReturnToEpisode } from '$lib/playback/seriesReturn'
  import {
    getSkipBackBinding,
    getSkipForwardBinding,
    setSkipBackBinding,
    setSkipForwardBinding,
    getPrevEpisodeBinding,
    getNextEpisodeBinding,
    setPrevEpisodeBinding,
    setNextEpisodeBinding,
    bindingLabel,
    armBindingCapture,
    cancelButtonCapture,
    DEFAULT_SKIP_BACK_BINDING,
    DEFAULT_SKIP_FORWARD_BINDING,
    type ControlBinding
  } from '$lib/input/bindings'
  import { prefs, loadPrefs, savePref, clearPrefs } from '$lib/api/prefsStore'
  import { avatarUrl, currentProfile, onAvatarError, setCurrentProfile } from '$lib/api/profileStore'
  import { openPicker } from '$lib/ui/picker'
  import {
    pickerOptions,
    langLabel,
    AUDIO_LANGUAGES,
    SUBTITLE_LANGUAGES,
    DISPLAY_LANGUAGES,
    SUBTITLE_NONE
  } from '$lib/data/languages'
  import {
    RATING_SYSTEMS,
    resolveRatingSystem,
    activeRatingCode,
    getRatingOption
  } from '$lib/data/contentRatings'
  import OnScreenKeyboard from '$lib/ui/OnScreenKeyboard.svelte'
  import Icon from '$lib/ui/Icon.svelte'
  import CONTRIBUTORS from '$lib/data/contributors.generated'
  import TrackerIcon from '$lib/ui/TrackerIcon.svelte'
  import QRCode from 'qrcode'
  import { downloads, downloadsUnlocked, fmtBytes, QUALITY_OPTIONS as DL_QUALITY } from '$lib/downloads/store'

  // Settings is a list of categories; each opens as its own history entry (?s=…), so B returns to the
  // list through the normal back path.
  // `points` preview what's inside a category beside the list while its row is focused.
  const SECTIONS = [
    { id: 'account', label: 'Account', icon: 'user', points: ['Plan, billing and region', 'Switch or add profiles', 'Log out'] },
    { id: 'languages', label: 'Languages', icon: 'language', points: ['Display language', 'Audio language', 'Subtitle language'] },
    { id: 'content', label: 'Content restrictions', icon: 'shield-lock', points: ['Maximum maturity rating (ALL to 18+)', 'Mature content filter', 'Password-protected changes'] },
    { id: 'playback', label: 'Playback', icon: 'player-play', points: ['Skip interval, or your own', 'Default video quality', 'Next-up card style', 'At the credits: skip outro or next episode', 'Auto-play next episode', 'Spoiler-free mode', 'Seek previews', 'Jump to last episode on return'] },
    { id: 'downloads', label: 'Downloads', icon: 'download', points: ['Download quality', 'Storage location', 'Offline cache'] },
    { id: 'controls', label: 'Controls', icon: 'device-gamepad-2', points: ['Skip back / forward buttons', 'Previous / next episode buttons'] },
    { id: 'tracking', label: 'Tracking', icon: 'list-check', points: ['AniList & MyAnimeList', 'Per-profile or whole-account scope', 'Link from your phone with a QR code'] },
    { id: 'updates', label: 'Updates', icon: 'refresh', points: ['Current version', 'Stable or Dev channel', 'Check for updates'] },
    { id: 'about', label: 'About', icon: 'info-circle', points: ['What Crunchy Deck is', 'Contributors', 'Projects it builds on', 'Reset app'] }
  ]
  let preview = $state<{ id: string; points: string[]; top: number } | null>(null)
  const showPreview = (cat: (typeof SECTIONS)[number], e: Event) =>
    (preview = { id: cat.id, points: cat.points, top: (e.currentTarget as HTMLElement).offsetTop })

  // About lists contributors as the release build pulled them from GitHub (most first); past 10, "Show all".
  const CONTRIB_SHOWN = 10
  let allContributors = $state(false)
  function showAllContributors() {
    allContributors = true
    requestAnimationFrame(() => document.getElementById(`about-contrib-${CONTRIBUTORS[CONTRIB_SHOWN].login}`)?.focus())
  }
  const BASED_ON = [
    { name: 'Crunchyroll for TIZEN', by: 'jhassan8', url: 'https://github.com/jhassan8/crunchyroll-tizen' },
    { name: 'crunchyroll-linux', by: 'aarron-lee', url: 'https://github.com/aarron-lee/crunchyroll-linux' }
  ]
  let resetConfirm = $state(false)
  let resetBusy = $state(false)
  let resetError = $state('')
  async function resetApp() {
    if (resetBusy) return
    resetBusy = true
    resetError = ''
    try {
      localStorage.clear()
      sessionStorage.clear()
    } catch {
      /* ignore */
    }
    try {
      const res = await window.cr.resetApp()
      if (!res.ok) {
        resetBusy = false
        resetError = res.error
      }
    } catch (e: any) {
      resetBusy = false
      resetError = String(e?.message ?? e)
    }
  }
  // Downloads stays hidden in Settings until the user has triggered their first download.
  const sections = $derived(SECTIONS.filter((x) => x.id !== 'downloads' || downloadsUnlocked($downloads)))
  const section = $derived(sections.find((x) => x.id === $page.url.searchParams.get('s')) ?? null)
  // Entering a category focuses its first control; leaving it focuses that category's row again.
  let prevSection = ''
  let scroller: HTMLElement | undefined = $state()
  $effect(() => {
    if (phase !== 'ready') return
    const id = section?.id ?? ''
    const sel = !id && prevSection ? `#set-cat-${prevSection}` : '#settings-body [data-focusable]'
    prevSection = id
    requestAnimationFrame(() => {
      // A category opens at its top: the list's scroll position would otherwise carry over (one shared scroller).
      if (id) scroller?.scrollTo({ top: 0 })
      document.querySelector<HTMLElement>(sel)?.focus({ preventScroll: !!id })
    })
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
  // --- playback: at the credits, Skip Outro (default) or the Next episode card ---
  let creditsAction = $state<CreditsAction>('skip')
  function chooseCreditsAction(a: CreditsAction) {
    creditsAction = a
    setCreditsAction(a)
  }

  // --- controls: rebindable skip + episode-switch bindings (single press, double-tap, or 2-button chord) ---
  let skipBackBind = $state<ControlBinding>(DEFAULT_SKIP_BACK_BINDING)
  let skipForwardBind = $state<ControlBinding>(DEFAULT_SKIP_FORWARD_BINDING)
  let prevEpBind = $state<ControlBinding | null>(null)
  let nextEpBind = $state<ControlBinding | null>(null)
  let capturing = $state<'back' | 'forward' | 'prevEp' | 'nextEp' | null>(null)
  let captureHint = $state('')
  let captureTimer: ReturnType<typeof setTimeout> | null = null
  function refreshBindings() {
    skipBackBind = getSkipBackBinding()
    skipForwardBind = getSkipForwardBinding()
    prevEpBind = getPrevEpisodeBinding()
    nextEpBind = getNextEpisodeBinding()
  }
  function stopCapture() {
    cancelButtonCapture()
    capturing = null
    captureHint = ''
    if (captureTimer) {
      clearTimeout(captureTimer)
      captureTimer = null
    }
  }
  function rebind(which: 'back' | 'forward' | 'prevEp' | 'nextEp') {
    stopCapture()
    capturing = which
    const optional = which === 'prevEp' || which === 'nextEp'
    captureHint = optional ? 'Press button, ×2, or hold 2 (B to clear)…' : 'Press button, ×2, or hold 2 (B to cancel)…'
    armBindingCapture(
      (binding) => {
        if (which === 'back' && binding !== null) setSkipBackBinding(binding)
        else if (which === 'forward' && binding !== null) setSkipForwardBinding(binding)
        else if (which === 'prevEp') setPrevEpisodeBinding(binding)
        else if (which === 'nextEp') setNextEpisodeBinding(binding)
        refreshBindings()
        stopCapture()
      },
      {
        allowClear: optional,
        onCancel: () => stopCapture(),
        onPreview: (text) => {
          captureHint = text
        }
      }
    )
    captureTimer = setTimeout(() => {
      stopCapture()
    }, 8000)
  }
  onDestroy(() => {
    if (phoneQr) void window.cr.trackers.cancelPhone()
    cancelButtonCapture()
    if (captureTimer) clearTimeout(captureTimer)
  })

  let account = $state<{ account_id?: string; country?: string } | null>(null)
  let membership = $state<AccountMembership | null>(null)
  function fmtDate(iso: string | null | undefined, monthOnly = false): string {
    if (!iso) return '—'
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return '—'
    return d.toLocaleDateString(
      'en-GB',
      monthOnly ? { month: 'short', year: 'numeric' } : { day: 'numeric', month: 'short', year: 'numeric' }
    )
  }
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

  // --- content restrictions (extended_maturity_rating + password verification) ---
  const ratingSystem = $derived(resolveRatingSystem(membership?.subscriptionCountry || account?.country))
  const ratingOptions = $derived(RATING_SYSTEMS[ratingSystem].options)
  const currentRatingCode = $derived(
    activeRatingCode(ratingSystem, $prefs?.extendedMaturityRating, $prefs?.matureContent)
  )
  const currentRatingOption = $derived(getRatingOption(ratingSystem, currentRatingCode))
  const useOSK = typeof window !== 'undefined' && !window.cr?.steam

  let pendingRatingCode = $state<string | null>(null)
  let contentPassword = $state('')
  let contentPassToken = $state('')
  let contentBusy = $state(false)
  let contentError = $state('')
  let contentSavedMsg = $state('')
  let editingContentPwd = $state(false)

  function beginEditContentPwd() {
    editingContentPwd = true
    requestAnimationFrame(() => document.getElementById('content-pwd-input')?.focus())
  }

  function finishEditContentPwd(refocusButton = true) {
    const el = document.getElementById('content-pwd-input') as HTMLInputElement | null
    if (document.activeElement === el) el?.blur()
    editingContentPwd = false
    if (refocusButton) requestAnimationFrame(() => document.getElementById('content-pwd-btn')?.focus())
  }

  $effect(() => {
    if (section?.id !== 'about') {
      resetConfirm = false
      resetError = ''
    }
  })

  // Clear cached password / passToken whenever leaving Content restrictions.
  $effect(() => {
    if (section?.id !== 'content') {
      pendingRatingCode = null
      contentPassword = ''
      contentPassToken = ''
      contentError = ''
      contentSavedMsg = ''
      editingContentPwd = false
    }
  })

  async function applyContentRestriction(code: string, passToken: string) {
    const profileId = $prefs?.profileId
    if (!profileId) {
      contentError = 'Could not determine active profile ID.'
      return false
    }
    contentBusy = true
    contentError = ''
    contentSavedMsg = ''
    const res = await window.cr.auth.updateProfile(
      profileId,
      { extended_maturity_rating: { [ratingSystem]: code } },
      passToken
    )
    if (!res.ok) {
      contentBusy = false
      contentError = res.error
      // Token may have expired — require fresh password on next try.
      contentPassToken = ''
      return false
    }
    await loadPrefs(true)
    contentBusy = false
    clearHome()
    prefetchHome()
    const opt = getRatingOption(ratingSystem, code)
    const verified = activeRatingCode(ratingSystem, $prefs?.extendedMaturityRating, $prefs?.matureContent)
    if (verified !== code) {
      contentError = `Crunchyroll kept the restriction at ${getRatingOption(ratingSystem, verified).badge}. Try again or check account settings.`
      return false
    }
    contentSavedMsg = `Content restriction updated to ${opt.badge}.`
    pendingRatingCode = null
    return true
  }

  async function selectContentRating(code: string) {
    if (contentBusy || code === currentRatingCode) return
    contentError = ''
    contentSavedMsg = ''
    if (contentPassToken) {
      const ok = await applyContentRestriction(code, contentPassToken)
      if (ok) return
    }
    pendingRatingCode = code
    contentPassword = ''
    requestAnimationFrame(() => document.getElementById('content-pwd-submit')?.focus())
  }

  async function submitContentPassword() {
    if (contentBusy || !pendingRatingCode) return
    if (!contentPassword) {
      if (useOSK) document.getElementById('content-pwd-input')?.focus()
      else beginEditContentPwd()
      return
    }
    editingContentPwd = false
    contentBusy = true
    contentError = ''
    const pt = await window.cr.auth.obtainPassToken('password', contentPassword)
    if (!pt.ok) {
      contentBusy = false
      contentError = pt.error
      return
    }
    contentPassword = ''
    contentPassToken = pt.data
    const ok = await applyContentRestriction(pendingRatingCode, pt.data)
    if (ok) {
      requestAnimationFrame(() => document.getElementById(`cr-rating-${currentRatingCode}`)?.focus())
    }
  }

  function cancelContentPassword() {
    const backId = pendingRatingCode ? `cr-rating-${pendingRatingCode}` : 'cr-mature'
    pendingRatingCode = null
    contentPassword = ''
    contentError = ''
    editingContentPwd = false
    requestAnimationFrame(() => document.getElementById(backId)?.focus())
  }

  async function logout() {
    if (busy) return
    busy = true
    await window.cr.auth.logout()
    setCurrentProfile(null)
    clearPrefs()
    clearHome() // drop the signed-in user's cached home feed
    goto('/login')
  }

  // --- updates ---
  let upd = $state<UpdateState | null>(null)
  let checking = $state(false)
  let checkMsg = $state('')

  // --- trackers (AniList / MyAnimeList) ---
  let trackers = $state<TrackerStatus>({
    scope: 'profile',
    isPrimary: false,
    canManageAccounts: true,
    anilist: { connected: false, user: null, clientId: '', redirectUri: 'https://nicholasyoannou.github.io/crunchy-deck/oauth.html' },
    mal: { connected: false, user: null, clientId: '', redirectUri: 'https://nicholasyoannou.github.io/crunchy-deck/oauth.html' }
  })
  let trackerForm = $state<'anilist' | 'mal' | null>(null)
  let trackerMode = $state<'oauth' | 'token'>('oauth')
  let trackerClientId = $state('')
  let trackerToken = $state('')
  let trackerBusy = $state(false)
  let trackerError = $state('')

  async function setTrackerScopeChoice(scope: TrackerScope) {
    if (trackerBusy || !trackers.isPrimary || trackers.scope === scope) return
    trackerBusy = true
    trackerError = ''
    trackerForm = null
    const res = await window.cr.trackers.setScope(scope)
    trackerBusy = false
    if (res.ok) {
      trackers = res.data
    } else {
      trackerError = res.error
    }
  }

  $effect(() => {
    if (section?.id === 'tracking' && typeof window !== 'undefined' && window.cr?.trackers?.status) {
      window.cr.trackers.status().then((r) => {
        if (r?.ok) trackers = r.data
      })
    }
  })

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
    creditsAction = getCreditsAction()
    refreshBindings()
    loadPrefs(true) // current profile's language + maturity prefs
    window.cr.account.membership().then((r: any) => (membership = r?.ok ? r.data : { premium: null }))
    window.cr.trackers?.status().then((r) => {
      if (r?.ok) trackers = r.data
    })
    upd = await window.cr.update.getState()
    window.cr.update.onState((st) => (upd = st))
  })
</script>

<div bind:this={scroller} class="h-screen overflow-y-auto px-10 py-8">
  <h1 class="mb-6 flex items-center gap-2.5 text-2xl font-black">
    <span>Settings</span>{#if section}<span class="text-white/35"><Icon name="chevron-right" size={20} /></span><span>{section.label}</span>{/if}
  </h1>
  {#if phase === 'error'}
    <p class="text-sm text-white/50">{error}</p>
  {:else if phase === 'ready'}
    <div id="settings-body" class="space-y-6 {section ? 'max-w-md' : ''}">
      {#if !section}
        <div class="relative flex items-start gap-8">
          <div class="w-full max-w-md shrink-0 divide-y divide-white/5 overflow-hidden rounded-card bg-surface-1">
            {#each sections as cat}
              <button
                id={`set-cat-${cat.id}`}
                data-focusable
                data-focus-self
                onclick={() => goto(`/settings?s=${cat.id}`)}
                onfocus={(e) => showPreview(cat, e)}
                onmouseenter={(e) => showPreview(cat, e)}
                class="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-bold outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card">
                <span class="flex items-center gap-3 text-white/80"><Icon name={cat.icon} />{cat.label}</span>
                <span class="text-white/55"><Icon name="chevron-right" size={16} /></span>
              </button>
            {/each}
          </div>
          <!-- What's inside the focused category, level with its row. -->
          {#if preview}
            <aside
              aria-hidden="true"
              class="min-w-0 max-w-xs flex-1 pt-1 transition-transform duration-200 ease-out"
              style="transform:translateY({preview.top}px)"
            >
              {#key preview.id}
                <ul class="space-y-2 border-l-2 border-brand/70 pl-4">
                  {#each preview.points as point, i}
                    <li in:fly={{ x: 14, duration: 220, delay: i * 45 }} class="flex items-center gap-2.5 text-sm font-semibold text-white/60">
                      <span class="h-1 w-1 shrink-0 rounded-full bg-white/45"></span>{point}
                    </li>
                  {/each}
                </ul>
              {/key}
            </aside>
          {/if}
        </div>
      {:else if section.id === 'account'}
      <section class="space-y-4">
        <div class="overflow-hidden rounded-card bg-surface-1 text-sm">
          <!-- Profile & plan banner -->
          <div class="flex items-center justify-between gap-4 border-b border-white/5 p-4">
            <div class="flex min-w-0 items-center gap-3.5">
              <img
                src={avatarUrl($currentProfile?.avatar ?? membership?.avatar ?? undefined)}
                alt=""
                onerror={onAvatarError}
                class="h-12 w-12 shrink-0 rounded-xl bg-surface-2 object-cover ring-1 ring-white/10"
              />
              <div class="min-w-0">
                <p class="truncate text-base font-extrabold text-white">
                  {$currentProfile?.name || membership?.profileName || membership?.username || 'Crunchyroll Account'}
                </p>
                {#if membership?.email}
                  <p class="truncate text-xs text-white/50">{membership.email}</p>
                {/if}
              </div>
            </div>
            {#if membership?.planName}
              <span
                class="shrink-0 rounded-full px-3 py-1 text-xs font-extrabold {membership.premium
                  ? 'bg-brand/15 text-brand ring-1 ring-brand/30'
                  : 'bg-white/10 text-white/75'}"
              >
                {membership.planName}
              </span>
            {:else if membership?.premium === true}
              <span class="shrink-0 rounded-full bg-brand/15 px-3 py-1 text-xs font-extrabold text-brand ring-1 ring-brand/30">
                Premium
              </span>
            {:else if membership?.premium === false}
              <span class="shrink-0 rounded-full bg-white/10 px-3 py-1 text-xs font-extrabold text-white/75">
                Free
              </span>
            {/if}
          </div>

          <!-- Plan & subscription details -->
          <div class="divide-y divide-white/5 px-4">
            {#if membership?.planType}
              <div class="flex items-center justify-between py-3">
                <span class="text-white/60">Plan type</span>
                <span class="font-semibold text-white">{membership.planType}</span>
              </div>
            {/if}

            {#if membership?.status}
              <div class="flex items-center justify-between py-3">
                <span class="text-white/60">Status</span>
                <span class="font-semibold text-white">{membership.status}</span>
              </div>
            {/if}

            {#if membership?.nextRenewalDate}
              <div class="flex items-center justify-between py-3">
                <span class="text-white/60">Next renewal</span>
                <span class="font-semibold text-white">{fmtDate(membership.nextRenewalDate)}</span>
              </div>
            {/if}

            {#if membership?.biller}
              <div class="flex items-center justify-between py-3">
                <span class="text-white/60">Billed via</span>
                <span class="font-semibold text-white">{membership.biller}</span>
              </div>
            {/if}

            <div class="flex items-center justify-between py-3">
              <span class="text-white/60">Region</span>
              <span class="font-semibold text-white">{membership?.subscriptionCountry || account?.country || '—'}</span>
            </div>

            {#if membership?.createdAt}
              <div class="flex items-center justify-between py-3">
                <span class="text-white/60">Member since</span>
                <span class="font-semibold text-white">{fmtDate(membership.createdAt, true)}</span>
              </div>
            {/if}

            <div class="flex items-center justify-between gap-4 py-3">
              <span class="shrink-0 text-white/60">Account ID</span>
              <span class="truncate font-mono text-xs text-white/40">{account?.account_id ?? '—'}</span>
            </div>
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
      <section class="space-y-4">
        {#if pendingRatingCode}
          {@const pendingOpt = getRatingOption(ratingSystem, pendingRatingCode)}
          <div class="rounded-card bg-surface-1 p-5 text-sm">
            <div class="flex items-center gap-3">
              <span class="grid h-10 w-10 shrink-0 place-items-center rounded-xl bg-brand/15 text-brand ring-1 ring-brand/30">
                <Icon name="shield-lock" size={20} />
              </span>
              <div class="min-w-0">
                <p class="font-extrabold text-white">Confirm with account password</p>
                <p class="text-xs text-white/55">
                  Changing content restriction to <span class="font-bold text-white">{pendingOpt.label}</span> requires your Crunchyroll account password.
                </p>
              </div>
            </div>

            <div class="mt-4">
              <label for={useOSK || editingContentPwd ? 'content-pwd-input' : 'content-pwd-btn'} class="mb-1.5 block text-xs font-semibold text-white/60">
                Account password
              </label>
              {#if useOSK || editingContentPwd}
                <input
                  id="content-pwd-input"
                  type="password"
                  autocomplete="current-password"
                  data-focusable
                  data-focus-self
                  bind:value={contentPassword}
                  placeholder="Account password"
                  onblur={() => {
                    if (!useOSK) {
                      editingContentPwd = false
                      requestAnimationFrame(() => {
                        if (!document.activeElement || document.activeElement === document.body) {
                          document.getElementById('content-pwd-btn')?.focus()
                        }
                      })
                    }
                  }}
                  onkeydown={(e) => {
                    if (e.key === 'Enter') {
                      e.preventDefault()
                      if (!useOSK) finishEditContentPwd(false)
                      void submitContentPassword()
                    } else if (e.key === 'Escape' && !useOSK) {
                      e.preventDefault()
                      finishEditContentPwd(true)
                    }
                  }}
                  class="w-full rounded-card bg-surface-2 px-3.5 py-2.5 text-base outline-none ring-2 ring-transparent select:ring-brand"
                />
              {:else}
                <button
                  id="content-pwd-btn"
                  type="button"
                  data-focusable
                  data-focus-self
                  onclick={beginEditContentPwd}
                  class="group flex w-full items-center justify-between gap-3 rounded-card bg-surface-2 px-3.5 py-2.5 text-left text-base outline-none ring-2 ring-transparent transition select:ring-brand"
                >
                  <span class="truncate {contentPassword ? 'text-white' : 'text-white/35'}">
                    {contentPassword ? '•'.repeat(Math.min(contentPassword.length, 24)) : 'Account password'}
                  </span>
                  <span class="shrink-0 text-[11px] font-bold text-brand opacity-0 transition group-select:opacity-100">
                    Press A to edit
                  </span>
                </button>
              {/if}
            </div>
            {#if useOSK}
              <div class="mt-2.5"><OnScreenKeyboard value={contentPassword} onchange={(v) => (contentPassword = v)} /></div>
            {/if}
            {#if contentError}<p class="mt-2.5 text-xs font-semibold text-brand">{contentError}</p>{/if}

            <div class="mt-4 flex flex-wrap gap-2.5">
              <button
                id="content-pwd-submit"
                type="button"
                data-focusable
                data-focus-self
                disabled={contentBusy}
                onclick={submitContentPassword}
                class="rounded-lg bg-brand px-6 py-2.5 text-sm font-bold text-black outline-none transition select:ring-4 select:ring-white/40 disabled:opacity-50 {!contentPassword
                  ? 'opacity-75'
                  : ''}"
              >
                {contentBusy ? 'Saving…' : `Set to ${pendingOpt.badge}`}
              </button>
              <button
                id="content-pwd-cancel"
                type="button"
                data-focusable
                data-focus-self
                disabled={contentBusy}
                onclick={cancelContentPassword}
                class="rounded-lg bg-surface-2 px-5 py-2.5 text-sm font-bold text-white/85 outline-none transition select:ring-4 select:ring-white/30"
              >
                Cancel
              </button>
            </div>
          </div>
        {:else}
          <!-- Current profile restriction summary -->
          <div class="flex items-center justify-between gap-3 rounded-card bg-surface-1 px-4 py-3 text-sm">
            <div class="min-w-0">
              <div class="flex items-center gap-2">
                <span class="truncate font-extrabold text-white">
                  {$currentProfile?.name || membership?.profileName || membership?.username || 'Current profile'}
                </span>
                {#if $prefs?.profileType === 'case_closed'}
                  <span class="rounded bg-white/10 px-1.5 py-0.5 text-[10px] font-bold uppercase text-white/75">Teen</span>
                {/if}
              </div>
              <p class="text-xs text-white/45">
                Maximum allowed maturity rating ({RATING_SYSTEMS[ratingSystem].name})
              </p>
            </div>
            <span class="shrink-0 rounded-full bg-brand/15 px-3 py-1 text-xs font-extrabold text-brand ring-1 ring-brand/30">
              {currentRatingOption.badge}
            </span>
          </div>

          <!-- Full maturity rating levels -->
          <div class="divide-y divide-white/5 overflow-hidden rounded-card bg-surface-1">
            {#each ratingOptions as opt}
              {@const selected = opt.code === currentRatingCode}
              <button
                id={`cr-rating-${opt.code}`}
                type="button"
                data-focusable
                data-focus-self
                disabled={contentBusy}
                onclick={() => selectContentRating(opt.code)}
                class="flex w-full items-center justify-between gap-3 px-4 py-3 text-left text-sm outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card disabled:opacity-60"
              >
                <span class="flex min-w-0 items-center gap-3">
                  <span
                    class="grid h-8 w-14 shrink-0 place-items-center rounded-lg text-xs font-black {selected
                      ? 'bg-brand text-black'
                      : 'bg-surface-2 text-white/80'}"
                  >
                    {opt.badge}
                  </span>
                  <span class="min-w-0">
                    <span class="block font-bold {selected ? 'text-white' : 'text-white/85'}">{opt.label}</span>
                    <span class="block text-xs text-white/45">{opt.description}</span>
                  </span>
                </span>
                <span class="shrink-0 text-xs font-bold {selected ? 'text-brand' : 'text-white/30'}">
                  {selected ? 'Active' : ''}
                </span>
              </button>
            {/each}
          </div>

          {#if contentSavedMsg}<p class="px-1 text-xs font-semibold text-emerald-400">{contentSavedMsg}</p>{/if}
          {#if contentError}<p class="px-1 text-xs font-semibold text-brand">{contentError}</p>{/if}

          <!-- Legacy mature content flag -->
          <div class="divide-y divide-white/5 overflow-hidden rounded-card bg-surface-1">
            <button
              id="cr-mature"
              data-focusable
              data-focus-self
              onclick={() => savePref({ matureContent: !$prefs?.matureContent })}
              class="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-bold outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card"
            >
              <span class="min-w-0">
                <span class="block text-white/80">Show mature content</span>
                <span class="block text-xs font-medium text-white/40">Allow mature-rated titles on this profile</span>
              </span>
              <span class="relative h-6 w-11 shrink-0 rounded-full transition-colors {$prefs?.matureContent ? 'bg-brand' : 'bg-surface-3'}">
                <span class="absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all {$prefs?.matureContent ? 'left-[1.375rem]' : 'left-0.5'}"></span>
              </span>
            </button>
          </div>

          <p class="px-1 text-xs text-white/35">
            Titles rated above your chosen level are blocked from playback on this profile. Changing content restrictions requires your account password.
          </p>
        {/if}
      </section>
      {:else if section.id === 'playback'}
      <section>
        <div class="space-y-4 rounded-card bg-surface-1 p-4 text-sm">
          <div>
            <div class="mb-2.5 text-white/70">
              Skip interval <span class="text-white/40">({bindingLabel(skipBackBind)} / {bindingLabel(skipForwardBind)})</span>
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
          <div>
            <div class="mb-2.5 text-white/70">At the credits</div>
            <div class="flex flex-wrap gap-2">
              <button
                id="credits-skip"
                data-focusable
                data-focus-self
                onclick={() => chooseCreditsAction('skip')}
                class="rounded px-3 py-2 font-bold outline-none transition select:ring-2 select:ring-brand {creditsAction ===
                'skip'
                  ? 'bg-brand text-black'
                  : 'bg-surface-2 text-white/80'}">Skip outro</button
              >
              <button
                id="credits-next"
                data-focusable
                data-focus-self
                onclick={() => chooseCreditsAction('next')}
                class="rounded px-3 py-2 font-bold outline-none transition select:ring-2 select:ring-brand {creditsAction ===
                'next'
                  ? 'bg-brand text-black'
                  : 'bg-surface-2 text-white/80'}">Next episode</button
              >
            </div>
            <p class="mt-1.5 text-xs text-white/35">
              Skip outro = a Skip Outro button through the credits, then the card · Next episode = the next-episode card
              when the credits start.
            </p>
          </div>
        </div>

        <div class="mt-4 divide-y divide-white/5 overflow-hidden rounded-card bg-surface-1">
          <button
            id="set-auto-next"
            data-focusable
            data-focus-self
            onclick={() => setAutoNext(!$autoNext)}
            class="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-bold outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card"
          >
            <span class="min-w-0">
              <span class="block text-white/85">Auto-play next episode</span>
              <span class="block text-xs font-medium text-white/40">
                Play the next episode automatically when the current one ends
              </span>
            </span>
            <span class="relative h-6 w-11 shrink-0 rounded-full transition-colors {$autoNext ? 'bg-brand' : 'bg-surface-3'}">
              <span class="absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all {$autoNext ? 'left-[1.375rem]' : 'left-0.5'}"></span>
            </span>
          </button>
          <button
            id="set-spoiler-free"
            data-focusable
            data-focus-self
            onclick={() => setSpoilerFree(!$spoilerFree)}
            class="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-bold outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card"
          >
            <span class="min-w-0">
              <span class="block text-white/85">Spoiler-free mode</span>
              <span class="block text-xs font-medium text-white/40">
                Hide titles and descriptions for episodes you haven't watched on this profile
              </span>
            </span>
            <span class="relative h-6 w-11 shrink-0 rounded-full transition-colors {$spoilerFree ? 'bg-brand' : 'bg-surface-3'}">
              <span class="absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all {$spoilerFree ? 'left-[1.375rem]' : 'left-0.5'}"></span>
            </span>
          </button>
          <button
            id="set-seek-previews"
            data-focusable
            data-focus-self
            onclick={() => setSeekPreviews(!$seekPreviews)}
            class="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-bold outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card"
          >
            <span class="min-w-0">
              <span class="block text-white/85">Seek previews</span>
              <span class="block text-xs font-medium text-white/40">
                Show a picture of the scene while you skim through an episode
              </span>
            </span>
            <span class="relative h-6 w-11 shrink-0 rounded-full transition-colors {$seekPreviews ? 'bg-brand' : 'bg-surface-3'}">
              <span class="absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all {$seekPreviews ? 'left-[1.375rem]' : 'left-0.5'}"></span>
            </span>
          </button>
          <button
            id="set-return-episode"
            data-focusable
            data-focus-self
            onclick={() => setReturnToEpisode(!$returnToEpisode)}
            class="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-bold outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card"
          >
            <span class="min-w-0">
              <span class="block text-white/85">Jump to last episode on return</span>
              <span class="block text-xs font-medium text-white/40">
                When returning to a series from the player, open its season and select where you left off
              </span>
            </span>
            <span class="relative h-6 w-11 shrink-0 rounded-full transition-colors {$returnToEpisode ? 'bg-brand' : 'bg-surface-3'}">
              <span class="absolute top-0.5 h-5 w-5 rounded-full bg-white transition-all {$returnToEpisode ? 'left-[1.375rem]' : 'left-0.5'}"></span>
            </span>
          </button>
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
            {#if ffmpegVersion}
              <span class="text-right text-white/55">{ffmpegVersion}</span>
            {:else if dlTool?.module.supported && $downloads.canInstallFfmpeg && dlModuleReady}
              <button
                id="set-dl-ffmpeg-setup"
                data-focusable
                data-focus-self
                disabled={!!$downloads.setupBusy}
                onclick={() => window.cr.downloads.setup()}
                class={dlRowButton}>{$downloads.setupBusy ? 'Setting up…' : 'Set up…'}</button
              >
            {:else if dlTool?.module.supported && $downloads.canInstallFfmpeg}
              <span class="text-right text-white/55">Included with setup</span>
            {:else}
              <span class="text-right text-brand">Not found: video needs it</span>
            {/if}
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
                  data-down="#set-dl-change"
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
              <button id="set-dl-change" data-focusable data-focus-self data-up="#set-dl-quality-0" disabled={folderBusy} onclick={chooseFolder} class={dlRowButton}>{folderBusy ? 'Moving…' : 'Change…'}</button>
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
              >{capturing === 'back' ? captureHint : bindingLabel(skipBackBind)}</span>
          </button>
          <button
            id="bind-forward"
            data-focusable
            data-focus-self
            onclick={() => rebind('forward')}
            class="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-bold outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card">
            <span class="text-white/80">Skip forward</span>
            <span class="font-bold {capturing === 'forward' ? 'animate-pulse text-brand' : 'text-white/55'}"
              >{capturing === 'forward' ? captureHint : bindingLabel(skipForwardBind)}</span>
          </button>
          <button
            id="bind-prev-ep"
            data-focusable
            data-focus-self
            onclick={() => rebind('prevEp')}
            class="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-bold outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card">
            <span class="text-white/80">Previous episode</span>
            <span class="font-bold {capturing === 'prevEp' ? 'animate-pulse text-brand' : prevEpBind === null ? 'text-white/35' : 'text-white/55'}"
              >{capturing === 'prevEp' ? captureHint : bindingLabel(prevEpBind)}</span>
          </button>
          <button
            id="bind-next-ep"
            data-focusable
            data-focus-self
            onclick={() => rebind('nextEp')}
            class="flex w-full items-center justify-between gap-3 px-4 py-3.5 text-left text-sm font-bold outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card">
            <span class="text-white/80">Next episode</span>
            <span class="font-bold {capturing === 'nextEp' ? 'animate-pulse text-brand' : nextEpBind === null ? 'text-white/35' : 'text-white/55'}"
              >{capturing === 'nextEp' ? captureHint : bindingLabel(nextEpBind)}</span>
          </button>
        </div>
        <p class="mt-2 px-1 text-xs text-white/35">
          Highlight a row, press A, then press a button, double-tap it, or hold two together (L1 / L2 / R1 / R2 / Y / L3 / R3; nav buttons stay safe).
          Hold a skip bind to fast-forward / rewind. Press B while capturing to clear an episode bind or cancel.
        </p>
      </section>
      {:else if section.id === 'tracking'}
      <section class="space-y-4">
        {#if trackers.isPrimary}
          <div class="rounded-card bg-surface-1 p-4 text-sm">
            <div class="mb-2.5 flex items-center justify-between gap-3">
              <div>
                <div class="font-bold text-white/90">Tracking scope</div>
                <div class="text-xs text-white/45">
                  {trackers.scope === 'account'
                    ? 'All profiles share the same AniList and MyAnimeList accounts.'
                    : 'Each profile links its own AniList and MyAnimeList accounts.'}
                </div>
              </div>
            </div>
            <div class="flex flex-wrap gap-2">
              <button
                id="tracker-scope-profile"
                data-focusable
                data-focus-self
                disabled={trackerBusy}
                onclick={() => setTrackerScopeChoice('profile')}
                class="rounded px-3 py-2 font-bold outline-none transition select:ring-2 select:ring-brand {trackers.scope === 'profile'
                  ? 'bg-brand text-black'
                  : 'bg-surface-2 text-white/80'}"
              >Per profile</button>
              <button
                id="tracker-scope-account"
                data-focusable
                data-focus-self
                disabled={trackerBusy}
                onclick={() => setTrackerScopeChoice('account')}
                class="rounded px-3 py-2 font-bold outline-none transition select:ring-2 select:ring-brand {trackers.scope === 'account'
                  ? 'bg-brand text-black'
                  : 'bg-surface-2 text-white/80'}"
              >Whole account</button>
            </div>
          </div>
        {/if}

        <div class="space-y-3 rounded-card bg-surface-1 p-4 text-sm">
          {#if !trackers.canManageAccounts}
            <p class="rounded-md bg-white/[0.04] px-3 py-2 text-xs text-white/55">
              Whole-account tracking is enabled. Connected tracker accounts are managed from the main profile.
            </p>
          {/if}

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
            {#if trackers.canManageAccounts}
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
            {#if trackers.canManageAccounts}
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
      {:else if section.id === 'about'}
      <section class="space-y-4 text-sm">
        <div class="rounded-card bg-surface-1 p-4">
          <div class="mb-2 flex items-baseline justify-between">
            <span class="text-lg font-black">Crunchy Deck</span>
            <span class="font-mono text-white/55">{upd?.currentVersion ?? window.cr.version}</span>
          </div>
          <!-- About text: edit freely. -->
          <p class="text-white/70">
            Crunchy Deck is an unofficial Crunchyroll app for the Steam Deck, built to be used with a controller. It isn't
            made, endorsed or supported by Crunchyroll.
          </p>
          <p class="mt-2 text-white/70">
            Got feedback or an issue you want to report? Pop an email to <span class="font-semibold text-white">nicholas@nicholas.dev</span>.
          </p>
        </div>

        <div>
          <h2 class="mb-2 px-1 text-xs font-bold uppercase tracking-wide text-white/40">Contributors</h2>
          <div class="divide-y divide-white/5 overflow-hidden rounded-card bg-surface-1">
            {#each allContributors ? CONTRIBUTORS : CONTRIBUTORS.slice(0, CONTRIB_SHOWN) as c}
              <button
                id={`about-contrib-${c.login}`}
                data-focusable
                data-focus-self
                onclick={() => window.cr.openExternal(`https://github.com/${c.login}`)}
                class="block w-full px-4 py-3 text-left outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card"
              >
                <span class="block font-bold text-white/85">
                  {c.name}{#if c.name !== c.login}<span class="ml-1.5 font-semibold text-white/40">@{c.login}</span>{/if}
                </span>
                <span class="block text-xs text-white/45">{c.contributions} {c.contributions === 1 ? 'contribution' : 'contributions'}</span>
              </button>
            {/each}
            {#if !allContributors && CONTRIBUTORS.length > CONTRIB_SHOWN}
              <button
                id="about-contrib-more"
                data-focusable
                data-focus-self
                onclick={showAllContributors}
                class="block w-full px-4 py-3 text-left text-sm font-bold text-white/70 outline-none transition select:bg-surface-2 select:text-white select:shadow-[inset_0_0_0_1.5px_#F47521] last:rounded-b-card"
                >Show all {CONTRIBUTORS.length} contributors</button
              >
            {/if}
          </div>
        </div>

        <div>
          <h2 class="mb-2 px-1 text-xs font-bold uppercase tracking-wide text-white/40">Based on</h2>
          <div class="divide-y divide-white/5 overflow-hidden rounded-card bg-surface-1">
            {#each BASED_ON as p}
              <button
                id={`about-base-${p.by}`}
                data-focusable
                data-focus-self
                onclick={() => window.cr.openExternal(p.url)}
                class="block w-full px-4 py-3 text-left outline-none transition select:bg-surface-2 select:shadow-[inset_0_0_0_1.5px_#F47521] first:rounded-t-card last:rounded-b-card"
              >
                <span class="block font-bold text-white/85">{p.name}</span>
                <span class="block text-xs text-white/45">by {p.by} · {p.url.replace('https://', '')}</span>
              </button>
            {/each}
          </div>
        </div>

        <div>
          <h2 class="mb-2 px-1 text-xs font-bold uppercase tracking-wide text-white/40">Reset</h2>
          <div class="rounded-card bg-surface-1 p-4">
            <div class="flex items-center justify-between gap-3">
              <div class="min-w-0">
                <div class="font-bold text-white/85">Reset app</div>
                <p class="mt-0.5 text-xs text-white/45">
                  Sign out and erase local settings, trackers, cached episodes, and setup data.
                  {window.cr.steam ? ' Crunchy Deck will close so you can relaunch fresh.' : ' Crunchy Deck will restart fresh.'}
                </p>
              </div>
              <div class="flex shrink-0 gap-2">
                {#if resetConfirm}
                  <button
                    id="about-reset-confirm"
                    data-focusable
                    data-focus-self
                    disabled={resetBusy}
                    onclick={resetApp}
                    class="rounded bg-red-600/85 px-3 py-2 text-xs font-bold text-white outline-none transition select:ring-2 select:ring-brand disabled:opacity-60"
                  >{resetBusy ? 'Resetting…' : 'Confirm reset'}</button>
                  <button
                    id="about-reset-cancel"
                    data-focusable
                    data-focus-self
                    disabled={resetBusy}
                    onclick={() => {
                      resetConfirm = false
                      requestAnimationFrame(() => document.getElementById('about-reset')?.focus())
                    }}
                    class={dlRowButton}
                  >Cancel</button>
                {:else}
                  <button
                    id="about-reset"
                    data-focusable
                    data-focus-self
                    onclick={() => {
                      resetConfirm = true
                      requestAnimationFrame(() => document.getElementById('about-reset-cancel')?.focus())
                    }}
                    class={dlRowButton}
                  >Reset app…</button>
                {/if}
              </div>
            </div>
            {#if resetError}
              <p class="mt-2 text-xs text-red-400">{resetError}</p>
            {/if}
          </div>
        </div>

        <p class="px-1 text-xs text-white/40">
          Crunchyroll is a trademark of Crunchyroll LLC, a Sony Group Corporation company. All shows, artwork and video
          belong to Crunchyroll, Sony and their licensors. Crunchy Deck isn't affiliated with Crunchyroll or Sony.
        </p>
      </section>
      {/if}
    </div>
  {/if}
</div>
