<script lang="ts">
  import { onMount, onDestroy, untrack } from 'svelte'
  import { get } from 'svelte/store'
  import { page } from '$app/stores'
  import { goto, afterNavigate } from '$app/navigation'
  import { authGuard } from '$lib/api/guard'
  import { prefs } from '$lib/api/prefsStore'
  import { AUDIO_LANGUAGES, SUBTITLE_LANGUAGES, langLabel } from '$lib/data/languages'
  import { parseRestrictedError } from '$lib/data/contentRatings'
  import { resolveQualityHeight } from '$lib/playback/quality'
  import { autoNext, getNextEpStyle, getCreditsAction, endOfEpisodePrompt, type NextEpStyle, type CreditsAction } from '$lib/playback/nextEp'
  import { spoilerFree } from '$lib/playback/spoilerFree'
  import { setSeriesReturn } from '$lib/playback/seriesReturn'
  import { downloads } from '$lib/downloads/store'
  import { isCrunchyrollCdnUrl } from '$lib/playback/crunchyrollRequests'
  import { skimMultiplier, isSkimHeld } from '$lib/input/skim'
  import { sessionAudio, sessionSubtitle } from '$lib/playback/sessionLanguage'
  import { seekPreviews } from '$lib/playback/seekPreviews'
  import { parseBif } from '$lib/playback/bif'
  import SeekPreview, { BifFrames } from '$lib/ui/SeekPreview.svelte'
  import PlayerOptionsDrawer, { type PlayerOptionAction, type PlayerOptionSection } from '$lib/ui/PlayerOptionsDrawer.svelte'
  import Icon from '$lib/ui/Icon.svelte'
  import ButtonGlyph from '$lib/ui/ButtonGlyph.svelte'
  import { fly } from 'svelte/transition'
  import { cubicOut } from 'svelte/easing'
  import {
    watchTogether,
    areAllPeersOnLan,
    attachPlayer,
    fallbackGuestSyncToLanVideo,
    notifyHostLanStream,
    notifyLocalBuffering,
    notifyLocalPause,
    notifyLocalPlay,
    notifyLocalSeek,
    setHostLanVideoMode,
    setHostOnly
  } from '$lib/watchTogether/session'
  import { LiveMsePlayer } from '$lib/watchTogether/liveMse'
  import shaka from 'shaka-player/dist/shaka-player.compiled.js'

  type Stream = {
    accessToken: string
    contentId: string
    assetId?: string
    videoToken: string
    licenseUrl: string
    manifestUrl: string
    audioLocale?: string
    hardSubs: Record<string, { url: string }>
    versions: { audio_locale: string; guid: string; original?: boolean }[]
    meta: {
      title: string
      seriesId?: string | null
      seriesTitle: string
      seasonId?: string | null
      seasonTitle?: string | null
      seasonNumber: number | null
      seasonSequenceNumber?: number | null
      episodeNumber: number | null
      episodeRaw?: string | null
      sequenceNumber?: number | null
      isClip?: boolean
      isMovie?: boolean
      thumbnail?: string | null
      durationMs: number | null
      maturityRating: string | null
      maturitySystem: string | null
      descriptors: string[]
    }
  }

  const routeId = $derived($page.params.id ?? '')
  let video: HTMLVideoElement
  let player: any = null

  let status: 'loading' | 'playing' | 'error' | 'restricted' = $state('loading')
  let errorMsg = $state('')
  let restrictedInfo = $state<{ contentRating: string; profileLimit: string } | null>(null)
  let s = $state<Stream | null>(null)

  // playback state
  let paused = $state(false)
  let cur = $state(0)
  let dur = $state(0)
  let buffered = $state(0)
  let buffering = $state(true)

  // responsive seeking: scrubbing updates the bar instantly; the real seek is committed (debounced)
  let scrubbing = $state(false)
  let scrubTime = $state(0)
  let skimLevel = $state(1) // how fast a held skip trigger is skimming (1×, 2×, 4×, 8×), shown on the seek preview
  let seekTimer: ReturnType<typeof setTimeout> | null = null

  // chrome
  let overlay = $state(true)
  let overlayTimer: ReturnType<typeof setTimeout> | null = null
  let showRating = $state(false)
  let menu: 'none' | 'audio' | 'subtitle' | 'quality' | 'options' = $state('none')

  // tracks
  let audioGuid = $state('') // guid of the currently-loaded audio version
  let curSub = $state('off')
  let qualities: number[] = $state([])
  let curQuality: number | 'auto' = $state('auto')
  let releaseTimer: ReturnType<typeof setTimeout> | null = null

  // in-flight seek: hold the scrubber at the chosen position until the video reports 'seeked'
  let seeking = $state(false)
  let seekTarget = $state(0)

  // skip-intro / next-episode (markers in seconds; next = the following episode or null)
  let markers = $state<{ intro: SkipBlock | null; credits: SkipBlock | null; recap: SkipBlock | null; preview: SkipBlock | null } | null>(null)
  let next = $state<NextEpisode | null>(null)
  let nextStyle = $state<NextEpStyle>('full') // 'full' card vs 'minimal' (just "Next episode" + number)
  let creditsAction = $state<CreditsAction>('skip') // Settings › Playback › At the credits
  let skipShownFor: SkipBlock | null = null // the intro/recap/outro whose Skip button has had its first few seconds
  let skipFresh = $state(false) // Skip button's first few seconds, before it waits for the controls
  let skipFreshTimer: ReturnType<typeof setTimeout> | null = null
  let nextShown = false
  let nextFresh = $state(false) // the Next episode card's first few seconds, the same as Skip's
  let nextFreshTimer: ReturnType<typeof setTimeout> | null = null

  // route-driven episode loading (so "Next episode" + Back re-load without a remount)
  let ready = $state(false)
  let loadedId = ''
  const liveMse = new LiveMsePlayer()
  let lanLiveShare = $state(false)
  let liveSeekSeq = 0
  let liveSeekReloading = $state(false)

  const LICENSE = 'https://cr-license-proxy.prd.crunchyrollsvc.com/v1/license/widevine'
  const CERT =
    'CrsCCAMSEKDc0WAwLAQT1SB2ogyBJEwYv4Tx7gUijgIwggEKAoIBAQC8Xc/GTRwZDtlnBThq8V382D1oJAM0F/YgCQtNDLz7vTWJ+QskNGi5Dd2qzO4s48Cnx5BLvL4H0xCRSw2Ed6ekHSdrRUwyoYOE+M/t1oIbccwlTQ7o+BpV1X6TB7fxFyx1jsBtRsBWphU65w121zqmSiwzZzJ4xsXVQCJpQnNI61gzHO42XZOMuxytMm0F6puNHTTqhyY3Z290YqvSDdOB+UY5QJuXJgjhvOUD9+oaLlvT+vwmV2/NJWxKqHBKdL9JqvOnNiQUF0hDI7Wf8Wb63RYSXKE27Ky31hKgx1wuq7TTWkA+kHnJTUrTEfQxfPR4dJTquE+IDLAi5yeVVxzbAgMBAAE6DGNhc3RsYWJzLmNvbUABEoADMmGXpXg/0qxUuwokpsqVIHZrJfu62ar+BF8UVUKdK5oYQoiTZd9OzK3kr29kqGGk3lSgM0/p499p/FUL8oHHzgsJ7Hajdsyzn0Vs3+VysAgaJAkXZ+k+N6Ka0WBiZlCtcunVJDiHQbz1sF9GvcePUUi2fM/h7hyskG5ZLAyJMzTvgnV3D8/I5Y6mCFBPb/+/Ri+9bEvquPF3Ff9ip3yEHu9mcQeEYCeGe9zR/27eI5MATX39gYtCnn7dDXVxo4/rCYK0A4VemC3HRai2X3pSGcsKY7+6we7h4IycjqtuGtYg8AbaigovcoURAZcr1d/G0rpREjLdVLG0Gjqk63Gx688W5gh3TKemsK3R1jV0dOfj3e6uV/kTpsNRL9KsD0v7ysBQVdUXEbJotcFz71tI5qc3jwr6GjYIPA3VzusD17PN6AGQniMwxJV12z/EgnUopcFB13osydpD2AaDsgWo5RWJcNf+fzCgtUQx/0Au9+xVm5LQBdv8Ja4f2oiHN3dw'

  function b64ToU8(b64: string): Uint8Array {
    const bin = atob(b64)
    const arr = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i)
    return arr
  }
  function fmt(t: number): string {
    if (!t || !isFinite(t)) return '0:00'
    const h = Math.floor(t / 3600)
    const m = Math.floor((t % 3600) / 60)
    const sec = Math.floor(t % 60)
    return h > 0
      ? `${h}:${m.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`
      : `${m}:${sec.toString().padStart(2, '0')}`
  }

  // ---- chrome show/hide --------------------------------------------------
  function showOverlay() {
    overlay = true
    if (overlayTimer) clearTimeout(overlayTimer)
    // use the LIVE video state (the reactive `paused` lags a tick behind a tap, which left the
    // controls stuck on screen after unpausing); only auto-hide while actually playing.
    if (menu === 'none' && video && !video.paused) overlayTimer = setTimeout(() => (overlay = false), 3500)
  }

  // ---- transport ---------------------------------------------------------
  function togglePlay() {
    if (!video) return
    if (video.paused) video.play()
    else video.pause()
    showOverlay()
  }
  function skip(delta: number) {
    if (!dur) return
    if (!scrubbing) scrubTime = seeking ? seekTarget : cur
    scrubbing = true
    skimLevel = skimMultiplier()
    scrubTime = Math.max(0, Math.min(dur, scrubTime + delta * skimLevel))
    showOverlay()
    if (seekTimer) clearTimeout(seekTimer)
    // Give LAN live share a slightly wider coalesce window so rapid skips trigger one clean stream restart.
    // While a skip trigger is held, wait for its release (onSkimEnd) rather than seeking mid-skim.
    seekTimer = setTimeout(commitSeek, isSkimHeld() ? 1500 : lanLiveShare ? 380 : 280)
  }
  function onSkimEnd() {
    skimLevel = 1
    if (!scrubbing || !seekTimer) return
    clearTimeout(seekTimer)
    seekTimer = setTimeout(commitSeek, lanLiveShare ? 380 : 280)
  }
  function seekVideoTo(target: number) {
    if (!video) return
    seekTarget = target
    seeking = true
    if ((liveMse.busy || lanLiveShare) && !liveMse.isBuffered(target)) {
      const mySeek = ++liveSeekSeq
      liveSeekReloading = true
      buffering = true
      void liveMse
        .seek(target)
        .then(() => {
          if (mySeek !== liveSeekSeq) return
          liveSeekReloading = false
          buffering = false
          seeking = false
          cur = video && Number.isFinite(video.currentTime) && video.currentTime > 0 ? video.currentTime : target
          notifyLocalSeek(cur, true)
        })
        .catch((err) => {
          if (mySeek !== liveSeekSeq) return
          const msg = String(err?.message ?? err)
          if (!/Superseded|Aborted/i.test(msg)) {
            window.cr?.log(`[wt] live MSE seek error: ${msg}`)
          }
          liveSeekReloading = false
          buffering = false
          seeking = false
        })
    } else {
      liveSeekSeq++
      liveSeekReloading = false
      video.currentTime = target
    }
  }
  function commitSeek() {
    if (!video) {
      scrubbing = false
      return
    }
    // record the target + mark an in-flight seek so the thumb stays put while the region buffers
    seekVideoTo(scrubTime)
    scrubbing = false
    skimLevel = 1
  }
  // pointer (touch/mouse) scrubbing on the bar
  let bar: HTMLElement
  let suppressClick = false
  function barTime(e: PointerEvent): number {
    const r = bar.getBoundingClientRect()
    return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * dur
  }
  function onBarDown(e: PointerEvent) {
    if (!dur) return
    bar.setPointerCapture(e.pointerId)
    scrubbing = true
    scrubTime = barTime(e)
    showOverlay()
  }
  function onBarMove(e: PointerEvent) {
    if (!scrubbing) return
    scrubTime = barTime(e)
    showOverlay()
  }
  function onBarUp() {
    if (!scrubbing) return
    commitSeek()
    suppressClick = true
    setTimeout(() => (suppressClick = false), 60)
  }
  function onBarClick() {
    if (suppressClick) return // a pointer-drag already seeked
    togglePlay() // controller A / keyboard Enter on the bar
  }

  function back() {
    history.back()
  }

  // Whatever the series page opens next (Back, or View below) starts on the season of what's playing, with it selected.
  $effect(() => {
    const m = s?.meta
    if (m?.seriesId) setSeriesReturn({ seriesId: m.seriesId, season: m.seasonNumber, episode: m.episodeNumber })
  })
  // View (⧉, input/commands.ts): leave the player for this show's series page. Back to it if that's where the player was
  // opened from, else in the player's place, so Back from the series page never lands in the player again.
  let openedFrom = ''
  afterNavigate(({ from }) => {
    if (from && from.route.id !== '/watch/[id]') openedFrom = from.url.pathname // not Next/Previous episode
  })
  function goToSeries(): boolean {
    const id = s?.meta.seriesId
    if (!id) return false
    const url = `/series/${encodeURIComponent(id)}`
    if (openedFrom === url) history.back()
    else void goto(url, { replaceState: true })
    return true
  }
  function onSeriesPage(e: Event) {
    if (goToSeries()) e.preventDefault() // not loaded: View keeps its usual meaning (search)
  }

  // ---- age rating intro --------------------------------------------------
  function playRatingIntro() {
    if (!s?.meta.maturityRating) return
    showRating = true
    setTimeout(() => (showRating = false), 3600)
  }

  /** Transitions the host's online <video> from Shaka EME to an ephemeral non-EME live fMP4
   *  stream so LAN guests on the same Wi-Fi can watch via single-encode LAN HTTP fan-out.
   *  Shaka stays untouched until the helper confirms `LiveReady`, so a failed startup never interrupts playback. */
  async function enterLanLiveShare(guid: string, sub: string, atTime: number, autoplay: boolean): Promise<boolean> {
    if (!video) return false
    let shakaDetached = false
    try {
      const maxHeight = curQuality === 'auto' ? 1080 : curQuality
      const info = await liveMse.start(video, {
        episodeId: guid,
        subtitleLocale: sub,
        startSecs: atTime,
        maxHeight,
        autoplay,
        beforeAttach: async () => {
          buffering = true
          releaseNow()
          if (player) {
            await player.detach().catch(() => {})
          }
          if (video.mediaKeys && typeof video.setMediaKeys === 'function') {
            await video.setMediaKeys(null).catch(() => {})
          }
          shakaDetached = true
        },
        onSessionStarted: (desc) => {
          notifyHostLanStream({ kind: 'live', ...desc }, s?.contentId ?? guid)
        }
      })
      lanLiveShare = true
      liveSeekSeq++
      liveSeekReloading = false
      if (info.durationSecs > 0) dur = info.durationSecs
      cur = video.currentTime || atTime
      buffering = false
      seeking = false
      return true
    } catch (err) {
      window.cr?.log(`[wt] enterLanLiveShare failed, keeping Shaka: ${String(err)}`)
      liveMse.stop()
      lanLiveShare = false
      if (shakaDetached) {
        await doLoad(guid, sub, atTime, false)
      } else {
        buffering = false
      }
      return false
    }
  }

  // ---- track switching (audio + subs reload; quality is in-player) --------
  let loadSeq = 0
  async function doLoad(guid: string, sub: string, atTime: number, initial: boolean) {
    // If a Watch Together guest is already in LAN video mode (e.g. navigated back from the stream
    // onto an earlier /watch/[id] history entry), return to the room lobby instead of re-fetching
    // an online stream that may fail with "subscription not available".
    if ($watchTogether.active && $watchTogether.role === 'guest' && $watchTogether.mode === 'lan-video') {
      void goto('/watch-together', { replaceState: true })
      return
    }
    const myLoad = ++loadSeq
    if (!initial && lanLiveShare) {
      audioGuid = guid
      curSub = sub
      await enterLanLiveShare(guid, sub, atTime, !video?.paused)
      return
    }
    const wasLive = liveMse.busy || lanLiveShare
    if (wasLive) {
      liveSeekSeq++
      liveSeekReloading = false
      liveMse.stop()
      lanLiveShare = false
    }
    if (initial && s) releaseNow() // free the previous episode's stream slot before opening a new one
    if (initial) {
      status = 'loading'
      markers = null
      next = null
    }
    buffering = true
    const res = await window.cr.player.stream(guid)
    if (destroyed || myLoad !== loadSeq) {
      if (res.ok && res.data.videoToken && res.data.contentId) {
        void window.cr.player.release(res.data.contentId, res.data.videoToken)
      }
      return
    }
    if (!res.ok) {
      const restricted = parseRestrictedError(res.error)
      if (restricted) {
        restrictedInfo = restricted
        status = 'restricted'
        buffering = false
        requestAnimationFrame(() => document.getElementById('pl-restricted-back')?.focus())
        return
      }
      if (fallbackGuestSyncToLanVideo(`stream resolve: ${res.error}`)) return
      if (authGuard(res)) return
      status = 'error'
      errorMsg = res.error
      buffering = false
      return
    }
    s = res.data
    audioGuid = guid
    // First load of an episode: honour the profile's language prefs. Audio = the version whose locale
    // matches (re-resolve that guid if it isn't the one we opened); subtitle = the preferred soft-sub
    // when this stream offers it, else stay off. Manual audio/sub switches pass initial=false and skip this.
    // What was picked in this player since it opened wins over the prefs for every later episode (sessionLanguage.ts).
    if (initial) {
      const p = get(prefs)
      const versions = s.versions
      const audio = sessionAudio(pickedAudio, p?.audioLanguage, (l) => versions.some((x) => x.audio_locale === l))
      if (audio) {
        const v = versions.find((x) => x.audio_locale === audio)
        if (v && v.guid !== guid) return doLoad(v.guid, sub, atTime, true)
      }
      const hardSubs = s.hardSubs
      const profileSub = p?.subtitleLanguage && hardSubs[p.subtitleLanguage] ? p.subtitleLanguage : sub
      sub = sessionSubtitle(pickedSub, (l) => !!hardSubs[l], profileSub)
    }
    curSub = sub
    // Fast-path Next Episode: when hosting with active LAN video viewers, start directly in live
    // MSE instead of loading Shaka EME first and immediately tearing it back down.
    const wt = get(watchTogether)
    const hasLanPeer = wt.peers.some((p) => p.transport === 'lan')
    const directLanLive =
      initial &&
      wt.active &&
      wt.role === 'host' &&
      hasLanPeer &&
      (wt.mode === 'lan-video' || wt.peers.some((p) => p.transport === 'lan' && p.watchingStream)) &&
      !!get(downloads).available &&
      !!window.cr?.watchTogether?.liveStart
    if (directLanLive) {
      releaseNow()
      const ok = await enterLanLiveShare(audioGuid, curSub, atTime, true)
      if (ok) {
        status = 'playing'
        buffering = false
        Promise.all([window.cr.player.markers(guid), window.cr.player.nextEpisode(guid)]).then(([mk, nx]) => {
          if (mk.ok) markers = mk.data
          if (nx.ok) next = nx.data
        })
        playRatingIntro()
        showOverlay()
        focusEl('pl-play')
        return
      }
    }
    const manifest = sub !== 'off' && s.hardSubs[sub]?.url ? s.hardSubs[sub].url : s.manifestUrl
    try {
      // If Shaka was detached for live MSE (or <video> was cleared by liveMse.stop()), cleanly
      // re-attach so Shaka creates a fresh open MediaSource instead of throwing on a stale one.
      if (wasLive || !player.getMediaElement()) {
        await player.detach().catch(() => {})
        if (video) {
          video.removeAttribute('src')
          video.load()
          await player.attach(video)
        }
      }
      if (destroyed || myLoad !== loadSeq) return
      player.configure({ drm: { servers: { 'com.widevine.alpha': s.licenseUrl || LICENSE } } })
      await player.load(manifest, atTime > 0 ? atTime : undefined)
      if (destroyed || myLoad !== loadSeq) return
      cur = atTime // reflect the start/resume position immediately so Skip Intro doesn't flash at cur=0 before the seek settles
    } catch (e: any) {
      const d = e?.detail
      const m = d ? `Shaka ${d.category}.${d.code} :: ${JSON.stringify(d.data ?? [])}` : 'Load failed: ' + (e?.code ?? e)
      window.cr.log?.(m)
      releaseNow()
      if (fallbackGuestSyncToLanVideo(m)) return
      status = 'error'
      errorMsg = m.slice(0, 220)
      return
    }
    refreshQualities()
    applyQualityForLoad(initial) // honour the default-quality pref (auto = ABR)
    scheduleRelease()
    status = 'playing'
    buffering = false
    if (initial) {
      // skip markers + next episode for this episode (non-blocking; missing = none)
      Promise.all([window.cr.player.markers(guid), window.cr.player.nextEpisode(guid)]).then(([mk, nx]) => {
        if (mk.ok) markers = mk.data
        if (nx.ok) next = nx.data
      })
      playRatingIntro()
    }
    showOverlay()
    if (initial) focusEl('pl-play') // start on Play, not the back button
    try {
      await video.play()
    } catch {
      /* autoplay may require a gesture; the play button handles it */
    }
  }

  let menuOpener = ''
  function focusEl(id: string) {
    requestAnimationFrame(() => document.getElementById(id)?.focus())
  }
  function openMenu(m: 'audio' | 'subtitle' | 'quality') {
    if (menu === m) return closeMenu()
    menuOpener = m === 'audio' ? 'pl-audio' : m === 'subtitle' ? 'pl-subs' : 'pl-quality'
    menu = m // an $effect (below) moves focus into the panel
  }
  function closeMenu() {
    menu = 'none'
    showOverlay() // presses inside the menu never armed the auto-hide; arm it now it's closed
    focusEl(menuOpener || 'pl-play')
  }
  // Picked here, kept for the next episodes until the player closes (this page stays mounted across episodes).
  let pickedAudio: string | null = null
  let pickedSub: string | null = null
  async function chooseAudio(v: { guid: string; audio_locale: string }) {
    pickedAudio = v.audio_locale
    if (v.guid === audioGuid) return closeMenu()
    menu = 'none'
    await doLoad(v.guid, curSub, video?.currentTime ?? 0, false)
    focusEl('pl-play')
  }
  async function chooseSub(loc: string) {
    pickedSub = loc
    if (loc === curSub) return closeMenu()
    menu = 'none'
    await doLoad(audioGuid, loc, video?.currentTime ?? 0, false)
    focusEl('pl-play')
  }
  function refreshQualities() {
    try {
      const v = player.getVariantTracks() as any[]
      qualities = [...new Set(v.map((t) => t.height).filter((h): h is number => !!h))].sort((a, b) => b - a)
    } catch {
      qualities = []
    }
  }
  // On a fresh episode, set the target from the default-quality pref; on audio/sub reloads keep the
  // current selection. Then apply it — ABR for auto, else lock the matching variant.
  function applyQualityForLoad(initial: boolean) {
    if (initial) {
      const h = resolveQualityHeight(qualities)
      curQuality = h == null ? 'auto' : h
    }
    if (curQuality === 'auto') {
      player.configure('abr.enabled', true)
    } else {
      player.configure('abr.enabled', false)
      const t = (player.getVariantTracks() as any[]).find((v) => v.height === curQuality)
      if (t) player.selectVariantTrack(t, true)
    }
  }
  function chooseQuality(h: number | 'auto') {
    curQuality = h
    if (h === 'auto') player.configure('abr.enabled', true)
    else {
      player.configure('abr.enabled', false)
      const t = (player.getVariantTracks() as any[]).find((v) => v.height === h)
      if (t) player.selectVariantTrack(t, true)
    }
    closeMenu()
  }

  const subLocales = $derived(s ? Object.keys(s.hardSubs).filter(Boolean) : [])
  const ratingText = $derived(s?.meta.maturityRating ?? '')
  const canLanShare = $derived(!!$downloads.available && typeof window !== 'undefined' && !!window.cr?.watchTogether?.liveStart)
  const showLanVideoBtn = $derived(
    $watchTogether.active &&
      $watchTogether.role === 'host' &&
      (lanLiveShare || (areAllPeersOnLan($watchTogether) && canLanShare))
  )
  const showHostOnlyBtn = $derived($watchTogether.active && $watchTogether.role === 'host')

  // Deterministic Left/Right chain across the control row (audio/subs are conditional, so the cone
  // can't be trusted across the wide gap). Each button reads its neighbour from this list.
  const rowIds = $derived([
    'pl-play',
    'pl-back10',
    'pl-fwd10',
    ...(showHostOnlyBtn ? ['pl-wt-lock'] : []),
    ...(showLanVideoBtn ? ['pl-wt-lan'] : []),
    ...(s && s.versions.length > 1 ? ['pl-audio'] : []),
    ...(subLocales.length ? ['pl-subs'] : []),
    'pl-quality'
  ])
  const navL = (id: string) => {
    const i = rowIds.indexOf(id)
    return i > 0 ? `#${rowIds[i - 1]}` : undefined
  }
  const navR = (id: string) => {
    const i = rowIds.indexOf(id)
    return i >= 0 && i < rowIds.length - 1 ? `#${rowIds[i + 1]}` : undefined
  }

  // ---- token slot release (the play token is only needed for the license) -
  function scheduleRelease() {
    if (releaseTimer) clearTimeout(releaseTimer)
    const tok = s?.videoToken
    const cid = s?.contentId
    releaseTimer = setTimeout(() => {
      if (tok && cid) window.cr.player.release(cid, tok)
    }, 3000)
  }
  function releaseNow() {
    if (releaseTimer) clearTimeout(releaseTimer)
    if (s?.videoToken && s?.contentId) window.cr.player.release(s.contentId, s.videoToken)
  }

  // Progress sync: push the playhead (seconds) to CR periodically + on pause/exit, like the official
  // apps, so Continue Watching / resume points stay current across devices.
  let syncTimer: ReturnType<typeof setInterval> | null = null
  let destroyed = false
  let trackerSyncedId = ''
  function syncProgress() {
    if (!s || !video || !(video.currentTime > 1)) return
    window.cr.player.setPlayhead(s.contentId, video.currentTime)
    const hasTrackableEp =
      s.meta.episodeNumber != null ||
      s.meta.sequenceNumber != null ||
      !!s.meta.episodeRaw ||
      !!s.meta.isMovie
    if (
      trackerSyncedId !== s.contentId &&
      s.meta.seriesId &&
      hasTrackableEp &&
      !s.meta.isClip &&
      dur > 60 &&
      (video.currentTime / dur >= 0.85 || video.currentTime >= dur - 90)
    ) {
      trackerSyncedId = s.contentId
      void window.cr.trackers?.syncEpisode(s.meta.seriesId, s.meta.episodeNumber ?? null, {
        seriesTitle: s.meta.seriesTitle,
        seasonId: s.meta.seasonId ?? null,
        seasonTitle: s.meta.seasonTitle ?? null,
        seasonNumber: s.meta.seasonNumber,
        seasonSequenceNumber: s.meta.seasonSequenceNumber ?? null,
        episodeRaw: s.meta.episodeRaw ?? null,
        sequenceNumber: s.meta.sequenceNumber ?? null,
        episodeTitle: s.meta.title,
        durationMs: s.meta.durationMs ?? (dur > 0 ? Math.round(dur * 1000) : null),
        isClip: s.meta.isClip,
        isMovie: s.meta.isMovie,
        watchedAt: Date.now()
      })
    }
  }

  onMount(async () => {
    nextStyle = getNextEpStyle()
    creditsAction = getCreditsAction()
    if (!window.cr) {
      status = 'error'
      errorMsg = 'Preload bridge unavailable.'
      return
    }
    await window.cr.cdm.ready() // the Widevine component check runs in the background after launch
    if (destroyed) return // left the page while waiting: don't build a player nobody will destroy
    shaka.polyfill.installAll()
    if (!shaka.Player.isBrowserSupported()) {
      if (fallbackGuestSyncToLanVideo('Browser/CDM unsupported')) return
      status = 'error'
      errorMsg = 'Browser/CDM unsupported.'
      return
    }
    player = new shaka.Player()
    // configure() MUST run before attach() — Shaka reads serverCertificate during attach()'s DRM
    // init; setting it after is ignored, so the CDM builds a CLEAR challenge CR rejects.
    player.configure({
      drm: {
        servers: { 'com.widevine.alpha': LICENSE },
        advanced: {
          'com.widevine.alpha': {
            serverCertificate: b64ToU8(CERT),
            videoRobustness: 'SW_SECURE_CRYPTO',
            audioRobustness: 'SW_SECURE_CRYPTO'
          }
        }
      }
    })
    await player.attach(video)

    const net = player.getNetworkingEngine()
    net.registerRequestFilter((type: any, req: any) => {
      const uri: string = req.uris?.[0] ?? ''
      if (!isCrunchyrollCdnUrl(uri)) req.headers['Authorization'] = 'Bearer ' + (s?.accessToken ?? '')
      if (type === shaka.net.NetworkingEngine.RequestType.LICENSE) {
        req.headers['X-Cr-Content-Id'] = s?.contentId
        req.headers['X-Cr-Video-Token'] = s?.videoToken
        req.headers['Content-Type'] = 'application/octet-stream'
      }
    })
    net.registerResponseFilter((type: any, res: any) => {
      if (type !== shaka.net.NetworkingEngine.RequestType.LICENSE) return
      try {
        const txt = new TextDecoder('utf-8').decode(new Uint8Array(res.data))
        const obj = JSON.parse(txt)
        if (obj && obj.license) res.data = b64ToU8(obj.license).buffer
      } catch {
        /* raw license bytes */
      }
    })
    player.addEventListener('buffering', (e: any) => (buffering = e.buffering))
    player.addEventListener('error', (e: any) => {
      const d = e.detail
      const m = d ? `Shaka ${d.category}.${d.code} :: ${JSON.stringify(d.data ?? [])}` : 'unknown'
      window.cr.log?.(m)
      if (status !== 'playing') {
        if (fallbackGuestSyncToLanVideo(m)) return
        status = 'error'
        errorMsg = m.slice(0, 220)
      }
    })

    ready = true // the $effect below loads the current episode (and re-loads it on Next / Back)
    syncTimer = setInterval(() => {
      if (video && !video.paused) syncProgress()
    }, 30000)
  })

  // Load whenever the route's episode id changes — initial mount, "Next episode", and Back all flow here.
  $effect(() => {
    const id = routeId
    if (!ready || !id || id === loadedId) return
    loadedId = id
    const t = Number($page.url.searchParams.get('t') || 0)
    doLoad(id, 'off', t, true)
  })

  // ---- skip intro/recap/outro/preview + next episode ---------------------
  // At the credits: Skip Outro (default) then the card, or Next episode right away (Settings › Playback › At the credits).
  const endPrompt = $derived(endOfEpisodePrompt(cur, dur, markers?.credits, creditsAction, !!next, markers?.preview))
  const skipBlock = $derived(
    markers?.intro && cur >= markers.intro.start && cur < markers.intro.end - 0.3
      ? markers.intro
      : markers?.recap && cur >= markers.recap.start && cur < markers.recap.end - 0.3
        ? markers.recap
        : endPrompt === 'skip-outro'
          ? (markers?.credits ?? null)
          : endPrompt === 'skip-preview'
            ? (markers?.preview ?? null)
            : null
  )
  const skipLabel = $derived(
    skipBlock && skipBlock === markers?.credits
      ? 'Skip Outro'
      : skipBlock && skipBlock === markers?.preview
        ? 'Skip Preview'
        : skipBlock?.type === 'recap'
          ? 'Skip Recap'
          : 'Skip Intro'
  )
  // Skip shows for a few seconds when the intro/recap/outro/preview starts, then hides until the controls are brought up.
  const skipVisible = $derived(!!skipBlock && (skipFresh || overlay))
  // Intro/recap/outro/preview regions drawn directly on the progress bar (non-white so never confused with buffered).
  const barSegments = $derived(
    dur > 0
      ? (
          [
            ['recap', markers?.recap, 'bg-amber-400/85'],
            ['intro', markers?.intro, 'bg-amber-400/90'],
            ['outro', markers?.credits, 'bg-sky-400/85'],
            ['preview', markers?.preview, 'bg-sky-400/70']
          ] as const
        ).flatMap(([key, b, color]) =>
          b && b.start < dur
            ? [{ key, color, left: (b.start / dur) * 100, width: ((Math.min(b.end, dur) - b.start) / dur) * 100 }]
            : []
        )
      : []
  )
  const showNext = $derived(endPrompt === 'next')
  // The Next episode card behaves like Skip: a few seconds when it appears, then only with the controls up.
  const nextVisible = $derived(showNext && !!next && (nextFresh || overlay))
  function skipMarker() {
    if (!video || !skipBlock) return
    const isWtGuest = $watchTogether.active && $watchTogether.role === 'guest'
    if (dur > 0 && skipBlock.end >= dur - 0.5) {
      if ($autoNext && next && !isWtGuest) {
        void playNext()
        return
      }
      seekVideoTo(Math.max(0, dur - 0.1))
    } else {
      seekVideoTo(skipBlock.end)
    }
    showOverlay()
    focusEl('pl-play')
  }
  async function playNext() {
    if (!next) return
    syncProgress()
    goto(`/watch/${next.id}`, { replaceState: true }) // the $effect reloads; replace so Back skips the finished ep
  }
  async function playPrev() {
    const seasonId = s?.meta.seasonId
    if (!seasonId || !s?.contentId) return
    const res = await window.cr.api.episodes(seasonId)
    if (!res.ok || !Array.isArray(res.data)) return
    const idx = res.data.findIndex((ep: any) => ep.id === s!.contentId || ep.id === routeId)
    if (idx > 0 && res.data[idx - 1]?.id) {
      syncProgress()
      goto(`/watch/${res.data[idx - 1].id}`, { replaceState: true })
    }
  }
  // When a transient control (Skip / Next) unmounts while focused, the browser drops focus to <body>
  // and ensureFocus would then grab the FIRST focusable — the Back button. Hand focus back to Play so
  // it never jumps to Back (e.g. Skip Intro flashes up then the playhead seeks past the intro).
  function restoreFocusFrom(id: string) {
    const a = document.activeElement as HTMLElement | null
    if (!a || a === document.body || a.id === id) focusEl('pl-play')
  }
  // auto-focus the Skip / Next button when it first appears, so a controller user just presses A
  $effect(() => {
    if (!!skipBlock && skipBlock !== skipShownFor && menu === 'none') {
      skipShownFor = skipBlock
      skipFresh = true
      if (skipFreshTimer) clearTimeout(skipFreshTimer)
      skipFreshTimer = setTimeout(() => (skipFresh = false), 6000)
      requestAnimationFrame(() => focusEl('pl-skip'))
    }
    if (!skipBlock && skipShownFor) {
      skipShownFor = null
      skipFresh = false
    }
    if (!skipVisible) restoreFocusFrom('pl-skip')
  })
  $effect(() => {
    if (showNext && !nextShown && menu === 'none') {
      nextShown = true
      nextFresh = true
      if (nextFreshTimer) clearTimeout(nextFreshTimer)
      nextFreshTimer = setTimeout(() => (nextFresh = false), 6000)
      requestAnimationFrame(() => focusEl('pl-next'))
    }
    if (!showNext && nextShown) {
      nextShown = false
      nextFresh = false
    }
    if (!nextVisible) restoreFocusFrom('pl-next')
  })

  // ---- seek previews (Settings › Playback) -------------------------------
  // Crunchyroll's thumbnails for this episode, fetched once it is playing (not competing with its first segments).
  let previewFrames = $state.raw<BifFrames | null>(null)
  let previewLoading = $state(false)
  let previewFor = ''
  let barWidth = $state(0)
  $effect(() => {
    const id = status === 'playing' && $seekPreviews ? (s?.contentId ?? '') : ''
    if (!id || id === previewFor) return
    previewFor = id
    untrack(() => previewFrames)?.close()
    previewFrames = null
    previewLoading = true
    const timer = setTimeout(async () => {
      const res = await window.cr.player.thumbnails(id).catch(() => null)
      if (destroyed || previewFor !== id) return
      const bytes = res?.ok ? res.data : null
      const index = bytes ? parseBif(bytes) : null
      previewFrames = bytes && index ? new BifFrames(bytes, index) : null
      previewLoading = false
      window.cr?.log(`[preview] ${id}: ${index ? `${index.frames.length} thumbnails` : 'none'}`)
    }, 1500)
    return () => {
      clearTimeout(timer)
      if (previewLoading && previewFor === id) {
        previewFor = '' // left before it loaded: try again when this episode plays next
        previewLoading = false
      }
    }
  })
  // The part of the episode the skim is in, named on the preview in the colours the seek bar marks it with.
  const scrubPart = $derived.by((): { text: string; tone: 'amber' | 'sky' } | null => {
    const t = scrubTime
    const within = (b: SkipBlock | null | undefined) => !!b && t >= b.start && t < b.end
    if (within(markers?.recap)) return { text: 'Recap', tone: 'amber' }
    if (within(markers?.intro)) return { text: 'Intro', tone: 'amber' }
    if (within(markers?.credits)) return { text: 'Credits', tone: 'sky' }
    if (within(markers?.preview)) return { text: 'Preview', tone: 'sky' }
    return null
  })

  onDestroy(() => {
    destroyed = true
    previewFrames?.close()
    if (overlayTimer) clearTimeout(overlayTimer)
    if (skipFreshTimer) clearTimeout(skipFreshTimer)
    if (nextFreshTimer) clearTimeout(nextFreshTimer)
    if (seekTimer) clearTimeout(seekTimer)
    if (syncTimer) clearInterval(syncTimer)
    syncProgress() // final progress push on back/exit
    liveSeekSeq++
    liveSeekReloading = false
    liveMse.stop()
    lanLiveShare = false
    releaseNow()
    player?.destroy()
  })

  // controller Left/Right (routed here by the input dispatcher when the bar is focused), and B/cancel
  // closing an open settings panel (routed via the dispatcher so it doesn't also exit the player).
  function onSeekEvent(e: Event) {
    skip((e as CustomEvent).detail as number)
  }
  function onCloseMenu() {
    if (menu === 'options' && optView !== 'main') optView = 'main' // B in the side menu: back out of a setting first
    else if (menu !== 'none') closeMenu()
  }
  // ☰ (or X): the side menu with Audio, Subtitles and Quality, so changing one needs no trip along the control row.
  let optView = $state('main')
  function onPlayerOptions() {
    if (menu === 'options') return closeMenu()
    if (!s || status !== 'playing') return
    if (menu === 'none') {
      const a = document.activeElement?.id
      menuOpener = a?.startsWith('pl-') && a !== 'pl-skip' && a !== 'pl-next' ? a : 'pl-play'
    }
    optView = 'main'
    menu = 'options'
  }
  const optionSections = $derived.by((): PlayerOptionSection[] => {
    if (!s) return []
    const audio = s.versions.find((v) => v.guid === audioGuid)
    return [
      {
        key: 'audio',
        label: 'Audio',
        icon: 'volume',
        value: audio ? langLabel(AUDIO_LANGUAGES, audio.audio_locale, audio.audio_locale) : '',
        options: s.versions.map((v, i) => ({
          key: `aud-${i}`,
          label: `${langLabel(AUDIO_LANGUAGES, v.audio_locale, v.audio_locale)}${v.original ? ' (Original)' : ''}`,
          selected: v.guid === audioGuid,
          pick: () => chooseAudio(v)
        }))
      },
      {
        key: 'subtitles',
        label: 'Subtitles',
        icon: 'badge-cc',
        value: curSub === 'off' ? 'Off' : langLabel(SUBTITLE_LANGUAGES, curSub, curSub),
        options: [
          { key: 'off', label: 'Off', selected: curSub === 'off', pick: () => chooseSub('off') },
          ...subLocales.map((loc, i) => ({
            key: `sub-${i}`,
            label: langLabel(SUBTITLE_LANGUAGES, loc, loc),
            selected: curSub === loc,
            pick: () => chooseSub(loc)
          }))
        ]
      },
      {
        key: 'quality',
        label: 'Quality',
        icon: 'badge-hd',
        value: curQuality === 'auto' ? 'Auto' : `${curQuality}p`,
        options: [
          { key: 'auto', label: 'Auto', selected: curQuality === 'auto', pick: () => chooseQuality('auto') },
          ...qualities.map((h) => ({ key: `q-${h}`, label: `${h}p`, selected: curQuality === h, pick: () => chooseQuality(h) }))
        ]
      }
    ]
  })
  const optionActions = $derived.by((): PlayerOptionAction[] => {
    const out: PlayerOptionAction[] = []
    if (next) {
      out.push({
        key: 'next',
        label: 'Next episode',
        icon: 'player-skip-forward',
        value: next.episodeNumber ? `E${next.episodeNumber}` : undefined,
        pick: () => {
          closeMenu()
          void playNext()
        }
      })
    }
    if (s?.meta.seriesId) {
      out.push({
        key: 'episodes',
        label: 'Episodes',
        icon: 'list-details',
        pick: () => {
          closeMenu()
          goToSeries()
        }
      })
    }
    return out
  })
  function onEpisodeStep(e: Event) {
    const dir = (e as CustomEvent).detail as number
    if (dir > 0) void playNext()
    else if (dir < 0) void playPrev()
  }
  onMount(() => {
    window.addEventListener('cr:seek', onSeekEvent)
    window.addEventListener('cr:closemenu', onCloseMenu)
    window.addEventListener('cr:episode-step', onEpisodeStep)
    window.addEventListener('cr:player-series', onSeriesPage)
    window.addEventListener('cr:command', showOverlay)
    window.addEventListener('cr:skim-end', onSkimEnd)
    window.addEventListener('cr:player-options', onPlayerOptions)
    return () => {
      window.removeEventListener('cr:player-options', onPlayerOptions)
      window.removeEventListener('cr:skim-end', onSkimEnd)
      window.removeEventListener('cr:command', showOverlay)
      window.removeEventListener('cr:player-series', onSeriesPage)
      window.removeEventListener('cr:seek', onSeekEvent)
      window.removeEventListener('cr:closemenu', onCloseMenu)
      window.removeEventListener('cr:episode-step', onEpisodeStep)
    }
  })

  // move focus into the settings panel when it opens
  $effect(() => {
    if (menu !== 'none') {
      requestAnimationFrame(() => document.querySelector<HTMLElement>('#pl-menu [data-focusable]')?.focus())
    }
  })

  function onKey(e: KeyboardEvent) {
    if (e.key === ' ') {
      e.preventDefault()
      togglePlay()
    } else {
      showOverlay()
    }
  }

  // active drag > in-flight seek (held at target) > live playhead
  const shownTime = $derived(scrubbing ? scrubTime : seeking ? seekTarget : cur)

  // Watch Together: attach online player (Sync over LAN/P2P + ephemeral LAN-only Video Share via helper).
  // Track only episodeId + canShare so refreshing the Shaka stream token for the same episode never
  // tears down and re-runs attachPlayer().
  const attachedEpId = $derived.by(() => (status === 'playing' && s ? s.contentId : ''))
  $effect(() => {
    const epId = attachedEpId
    const canShare = !!$downloads.available && !!window.cr?.watchTogether?.liveStart
    if (!epId) return
    const stream = untrack(() => s)
    if (!stream) return
    return attachPlayer({
      episodeId: epId,
      seriesId: stream.meta.seriesId ?? null,
      title: stream.meta.title,
      seriesTitle: stream.meta.seriesTitle,
      seasonNumber: stream.meta.seasonNumber,
      episodeNumber: stream.meta.episodeNumber,
      canShareVideo: canShare,
      prepareVideoShare: canShare
        ? async () => {
            if (lanLiveShare && liveMse.currentDescriptor) return true
            if (liveMse.busy) {
              const ok = await liveMse.waitPending()
              if (ok && liveMse.currentDescriptor) return true
            }
            const liveT = video && Number.isFinite(video.currentTime) && video.currentTime > 0.5 ? video.currentTime : 0
            const at = liveT > 0 ? liveT : cur
            return enterLanLiveShare(audioGuid || epId, curSub, at, !video?.paused)
          }
        : undefined,
      isLanHttpPending: () => liveMse.busy || lanLiveShare,
      getLanStream: () => {
        const desc = liveMse.currentDescriptor
        return desc ? { kind: 'live', ...desc } : null
      },
      releaseVideoShare: () => {
        if (!lanLiveShare && !liveMse.busy) return
        const liveT = video && Number.isFinite(video.currentTime) && video.currentTime > 0.5 ? video.currentTime : 0
        const resumeAt = seeking ? seekTarget : liveT > 0 ? liveT : cur > 0.5 ? cur : (liveMse.currentDescriptor?.baseSecs ?? 0)
        liveSeekSeq++
        liveSeekReloading = false
        liveMse.stop()
        lanLiveShare = false
        if (!destroyed && s?.contentId === epId) {
          void doLoad(audioGuid || epId, curSub, resumeAt, false)
        }
      },
      getSeekState: () => (seeking ? { target: seekTarget, reloading: liveSeekReloading } : null),
      getVideo: () => video ?? null,
      applySync: ({ play, seekTo, playbackRate }) => {
        if (!video) return
        if (typeof seekTo === 'number' && Number.isFinite(seekTo)) {
          seekVideoTo(seekTo)
        }
        if (typeof playbackRate === 'number' && Number.isFinite(playbackRate)) {
          video.playbackRate = playbackRate
        }
        if (play === true && video.paused) void video.play().catch(() => {})
        else if (play === false && !video.paused) video.pause()
      }
    })
  })
  const progressPct = $derived(dur ? (shownTime / dur) * 100 : 0)
  const bufferedPct = $derived(dur ? (buffered / dur) * 100 : 0)
  const epLine = $derived(
    s
      ? [s.meta.seasonNumber ? `S${s.meta.seasonNumber}` : '', s.meta.episodeNumber ? `E${s.meta.episodeNumber}` : '']
          .filter(Boolean)
          .join(' ')
      : ''
  )
</script>

<!-- no onmousemove: gamescope delivers touch as a mouse, so pressing the Steam button (overlay cursor
     jiggle) would otherwise pop the player chrome. Controls show on tap / D-pad / keypress instead. -->
<svelte:window onkeydown={onKey} />

<div class="relative h-screen w-screen overflow-hidden bg-black">
  <!-- svelte-ignore a11y_media_has_caption -->
  <video
    bind:this={video}
    class="h-full w-full"
    ontimeupdate={() => {
      // while a seek is in flight, ignore the stale playhead so the thumb doesn't snap back;
      // release the hold once the playhead actually reaches the target (covers a missing 'seeked')
      if (liveSeekReloading) return
      if (seeking) {
        if (Math.abs(video.currentTime - seekTarget) < 0.5) seeking = false
        else return
      }
      cur = video.currentTime
      dur = video.duration || dur
    }}
    onseeking={() => {
      seeking = true
      buffering = true
    }}
    onseeked={() => {
      if (liveSeekReloading) return
      seeking = false
      buffering = false
      cur = video.currentTime
      notifyLocalSeek(video.currentTime)
    }}
    onprogress={() => {
      try {
        const b = video.buffered
        for (let i = 0; i < b.length; i++)
          if (b.start(i) <= cur && cur <= b.end(i) + 0.5) {
            buffered = b.end(i)
            break
          }
      } catch {
        /* ignore */
      }
    }}
    onplay={() => {
      paused = false
      showOverlay() // restart the auto-hide timer once playback actually resumes
      notifyLocalPlay()
    }}
    onpause={() => {
      paused = true
      syncProgress()
      notifyLocalPause()
    }}
    onended={() => {
      paused = true
      syncProgress()
      notifyLocalPause()
      const isWtGuest = $watchTogether.active && $watchTogether.role === 'guest'
      if ($autoNext && next && !isWtGuest) {
        void playNext()
      } else {
        showOverlay()
      }
    }}
    onwaiting={() => {
      buffering = true
      notifyLocalBuffering(true)
    }}
    onplaying={() => {
      buffering = false
      notifyLocalBuffering(false)
    }}
  ></video>

  <!-- tap anywhere on the picture toggles play/pause + reveals controls (sits BELOW the chrome, so
       only the actual buttons act; a tap on the empty top bar no longer triggers Back) -->
  <button
    type="button"
    tabindex="-1"
    aria-label={paused ? 'Play' : 'Pause'}
    onclick={togglePlay}
    class="absolute inset-0 z-0 h-full w-full cursor-default bg-transparent outline-none"
  ></button>

  <!-- age-rating intro (fades in then out, like the CR TV app) -->
  {#if ratingText}
    <div
      class="pointer-events-none absolute right-10 top-8 z-10 flex items-center gap-3 transition-opacity duration-700 ease-out"
      style="opacity:{showRating ? 1 : 0}"
    >
      <div class="text-right text-sm text-white/70">
        <div class="font-semibold uppercase tracking-wide text-white/90">Rating</div>
        {#if s?.meta.descriptors?.length}<div>{s.meta.descriptors.join(' · ')}</div>{/if}
      </div>
      <div class="grid h-12 min-w-12 place-items-center rounded-md border-2 border-white/80 px-2 text-2xl font-black text-white">
        {ratingText}
      </div>
    </div>
  {/if}

  <!-- Watch Together HUD badge & toast -->
  {#if $watchTogether.active}
    <div
      class="pointer-events-none absolute right-8 top-6 z-20 flex flex-col items-end gap-2 transition-opacity duration-200"
      style="opacity:{overlay || $watchTogether.toast ? 1 : 0}"
    >
      <div class="flex items-center gap-2 rounded-full bg-black/75 px-3.5 py-1.5 text-xs font-bold text-white ring-1 ring-white/15">
        <span class="h-2 w-2 rounded-full bg-brand"></span>
        <span>{$watchTogether.peers.length + 1} watching</span>
        {#if lanLiveShare}
          <span class="font-mono text-emerald-300">LAN Video</span>
        {/if}
        {#if $watchTogether.roomCode}<span class="font-mono text-brand">{$watchTogether.roomCode}</span>{/if}
      </div>
      {#if $watchTogether.toast}
        <div class="rounded-full bg-black/80 px-3.5 py-1 text-xs font-semibold text-white/90 ring-1 ring-white/15">
          {$watchTogether.toast.text}
        </div>
      {/if}
    </div>
  {/if}

  <!-- buffering / loading spinner -->
  {#if (buffering || status === 'loading') && status !== 'error' && status !== 'restricted'}
    <div class="pointer-events-none absolute inset-0 grid place-items-center">
      <div class="h-14 w-14 animate-spin rounded-full border-[3px] border-white/15 border-t-brand"></div>
    </div>
  {/if}

  {#if status === 'restricted' && restrictedInfo}
    <div class="absolute inset-0 z-30 grid place-items-center bg-black/95 px-8 text-center">
      <div class="max-w-lg">
        <div class="mx-auto mb-4 grid h-14 w-14 place-items-center rounded-full bg-brand/15 text-brand ring-1 ring-brand/40">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" class="h-7 w-7" aria-hidden="true">
            <rect x="4" y="11" width="16" height="10" rx="2" />
            <path d="M8 11V7a4 4 0 0 1 8 0v4" />
          </svg>
        </div>
        <p class="mb-2 text-2xl font-black text-white">Content Restricted</p>
        <p class="mx-auto text-sm leading-relaxed text-white/70">
          This title is rated <span class="font-bold text-white">{restrictedInfo.contentRating}</span>, which exceeds your
          profile's <span class="font-bold text-brand">{restrictedInfo.profileLimit}</span> content restriction.
        </p>
        <p class="mx-auto mt-2 text-xs text-white/45">
          Update Content Restrictions in Settings (requires your account password) or switch profiles to watch.
        </p>
        <div class="mt-6 flex items-center justify-center gap-3">
          <button
            id="pl-restricted-back"
            data-focusable
            data-focus-self
            onclick={back}
            class="rounded-lg bg-brand px-6 py-2.5 text-sm font-bold text-black outline-none transition select:ring-4 select:ring-white/40"
          >Go back</button>
          <button
            id="pl-restricted-settings"
            data-focusable
            data-focus-self
            onclick={() => goto('/settings')}
            class="rounded-lg bg-surface-2 px-5 py-2.5 text-sm font-bold text-white outline-none transition select:ring-4 select:ring-white/30"
          >Content restrictions</button>
        </div>
      </div>
    </div>
  {/if}

  {#if status === 'error'}
    <div class="absolute inset-0 grid place-items-center text-center">
      <div>
        <p class="mb-2 font-bold text-brand">Playback error</p>
        <p class="mx-auto max-w-md break-words text-sm text-white/50">{errorMsg}</p>
        <button
          data-focusable
          onclick={back}
          class="mt-4 rounded bg-brand px-5 py-2 font-bold text-black outline-none select:ring-4 select:ring-white/40"
        >Go back</button>
      </div>
    </div>
  {/if}

  <!-- top + bottom chrome (kept in the DOM so controller focus persists; just faded) -->
  <div
    class="pointer-events-none absolute inset-0 z-10 flex flex-col justify-between transition-opacity duration-300"
    style="opacity:{status === 'restricted' || status === 'error' ? 0 : overlay || menu !== 'none' ? 1 : 0}"
    inert={menu !== 'none' || status === 'restricted' || status === 'error'}
  >
    <!-- top bar — only Back is interactive; taps on the empty bar pass through to the play toggle -->
    <div class="flex items-start gap-4 bg-gradient-to-b from-black/80 to-transparent p-6 pb-12">
      <button
        id="pl-back"
        data-focusable
        data-down="#pl-seek"
        onclick={back}
        class:pointer-events-auto={overlay || menu !== 'none'}
        class="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-black/40 text-xl text-white outline-none transition select:bg-brand select:text-black"
        aria-label="Back">‹</button
      >
      <div class="min-w-0 pt-0.5">
        <div class="truncate text-xl font-black drop-shadow">{s?.meta.seriesTitle || ''}</div>
        <div class="truncate text-sm text-white/70">
          {#if epLine}<span class="font-semibold text-brand">{epLine}</span><span class="px-1.5 text-white/40">·</span>{/if}{s?.meta.title || ''}
        </div>
      </div>
    </div>

    <!-- bottom control bar -->
    <div
      class="bg-gradient-to-t from-black/90 via-black/60 to-transparent px-8 pb-6 pt-16"
      class:pointer-events-auto={overlay || menu !== 'none'}
    >
      <!-- scrub bar -->
      <div class="mb-3 flex items-center gap-3">
        <span class="w-16 text-right font-mono text-xs text-white/80">{fmt(shownTime)}</span>
        <div
          id="pl-seek"
          bind:this={bar}
          data-focusable
          data-focus-self
          data-player-seek
          data-up={skipVisible ? '#pl-skip' : nextVisible ? '#pl-next' : '#pl-back'}
          data-down="#pl-play"
          role="slider"
          aria-label="Seek"
          aria-valuemin="0"
          aria-valuemax={Math.floor(dur)}
          aria-valuenow={Math.floor(shownTime)}
          tabindex="0"
          onpointerdown={onBarDown}
          onpointermove={onBarMove}
          onpointerup={onBarUp}
          onclick={onBarClick}
          bind:clientWidth={barWidth}
          class="group relative h-8 grow cursor-pointer outline-none"
        >
          <div class="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 overflow-hidden rounded-full bg-white/20 transition-all group-select:h-2.5">
            <div class="absolute inset-y-0 left-0 bg-white/30" style="width:{bufferedPct}%"></div>
            <div class="absolute inset-y-0 left-0 bg-brand" style="width:{progressPct}%"></div>
            {#each barSegments as seg (seg.key)}
              <div
                class="absolute inset-y-0 ring-1 ring-black/40 {seg.color}"
                style="left:{seg.left}%;width:{seg.width}%"
              ></div>
            {/each}
          </div>
          <!-- the dot also shows while a preview is up, so the card always points at something -->
          <div
            class="absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full bg-brand opacity-0 shadow transition-opacity group-select:opacity-100"
            style="left:{progressPct}%{$seekPreviews && scrubbing ? ';opacity:1' : ''}"
          ></div>
          {#if $seekPreviews && scrubbing && dur > 0}
            <SeekPreview
              frames={previewFrames}
              loading={previewLoading}
              time={scrubTime}
              timeText={fmt(scrubTime)}
              part={scrubPart?.text}
              partTone={scrubPart?.tone}
              skim={skimLevel}
              pct={scrubTime / dur}
              {barWidth}
            />
          {/if}
        </div>
        <span class="w-16 font-mono text-xs text-white/60">{fmt(dur)}</span>
      </div>

      <!-- buttons -->
      <div class="flex items-center gap-2">
        <button
          id="pl-play"
          data-focusable
          data-focus-self
          data-up="#pl-seek"
          data-left={navL('pl-play')}
          data-right={navR('pl-play')}
          onclick={togglePlay}
          class="grid h-12 w-12 place-items-center rounded-full text-white outline-none transition select:bg-brand select:text-black"
          aria-label={paused ? 'Play' : 'Pause'}
        >
          {#if paused}
            <svg viewBox="0 0 24 24" fill="currentColor" class="h-6 w-6"><path d="M8 5v14l11-7z" /></svg>
          {:else}
            <svg viewBox="0 0 24 24" fill="currentColor" class="h-6 w-6"><path d="M6 5h4v14H6zM14 5h4v14h-4z" /></svg>
          {/if}
        </button
        >
        <button
          id="pl-back10"
          data-focusable
          data-up="#pl-seek"
          data-left={navL('pl-back10')}
          data-right={navR('pl-back10')}
          onclick={() => skip(-10)}
          class="grid h-11 w-11 place-items-center rounded-full text-lg text-white/90 outline-none transition select:bg-white/20"
          aria-label="Back 10 seconds">⟲</button
        >
        <button
          id="pl-fwd10"
          data-focusable
          data-up="#pl-seek"
          data-left={navL('pl-fwd10')}
          data-right={navR('pl-fwd10')}
          onclick={() => skip(10)}
          class="grid h-11 w-11 place-items-center rounded-full text-lg text-white/90 outline-none transition select:bg-white/20"
          aria-label="Forward 10 seconds">⟳</button
        >

        <div class="grow"></div>

        {#if showHostOnlyBtn}
          <button
            id="pl-wt-lock"
            data-focusable
            data-up="#pl-seek"
            data-left={navL('pl-wt-lock')}
            data-right={navR('pl-wt-lock')}
            onclick={() => {
              showOverlay()
              setHostOnly(!$watchTogether.hostOnly)
            }}
            class="flex items-center gap-1.5 rounded-md px-3 py-2 text-sm font-semibold outline-none transition select:bg-white/20 {$watchTogether.hostOnly
              ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-400/40'
              : 'text-white/90'}"
            title={$watchTogether.hostOnly ? 'Only you can pause or seek' : 'Anyone in the room can pause or seek'}
          >
            <span>{$watchTogether.hostOnly ? 'Host Only' : 'Shared Controls'}</span>
          </button>
        {/if}

        {#if showLanVideoBtn}
          <button
            id="pl-wt-lan"
            data-focusable
            data-up="#pl-seek"
            data-left={navL('pl-wt-lan')}
            data-right={navR('pl-wt-lan')}
            onclick={() => {
              showOverlay()
              void setHostLanVideoMode(!lanLiveShare)
            }}
            class="flex items-center gap-2 rounded-md px-3 py-2 text-sm font-semibold outline-none transition select:bg-white/20 {lanLiveShare
              ? 'bg-emerald-500/20 text-emerald-300 ring-1 ring-emerald-400/40'
              : 'text-white/90'}"
          >
            <span class="h-2 w-2 rounded-full {lanLiveShare ? 'bg-emerald-400' : 'bg-white/40'}"></span>
            <span>{lanLiveShare ? 'LAN Video' : 'Wi-Fi Video'}</span>
          </button>
        {/if}

        {#if s && s.versions.length > 1}
          <button
            id="pl-audio"
            data-focusable
            data-up="#pl-seek"
            data-left={navL('pl-audio')}
            data-right={navR('pl-audio')}
            onclick={() => openMenu('audio')}
            class="rounded-md px-3 py-2 text-sm font-semibold text-white/90 outline-none transition select:bg-white/20"
            >Audio</button
          >
        {/if}
        {#if s && subLocales.length}
          <button
            id="pl-subs"
            data-focusable
            data-up="#pl-seek"
            data-left={navL('pl-subs')}
            data-right={navR('pl-subs')}
            onclick={() => openMenu('subtitle')}
            class="rounded-md px-3 py-2 text-sm font-semibold text-white/90 outline-none transition select:bg-white/20"
            >Subtitles</button
          >
        {/if}
        <button
          id="pl-quality"
          data-focusable
          data-up="#pl-seek"
          data-left={navL('pl-quality')}
          data-right={navR('pl-quality')}
          onclick={() => openMenu('quality')}
          class="grid h-11 w-11 place-items-center rounded-full text-xl text-white/90 outline-none transition select:bg-white/20"
          aria-label="Quality">⚙</button
        >
      </div>
    </div>
  </div>

  <!-- skip intro/recap — floating: a few seconds when the marker starts, then only with the controls up -->
  <!-- Calm glass pill over the picture; selected = solid orange with the A glyph ("press A"). -->
  {#if skipVisible}
    <button
      id="pl-skip"
      inert={menu !== 'none'}
      data-focusable
      data-down="#pl-play"
      onclick={skipMarker}
      transition:fly={{ x: 24, duration: 180, easing: cubicOut }}
      class="group absolute bottom-28 right-8 z-30 flex h-11 items-center gap-2 rounded-full bg-black/60 pl-4 pr-5 text-[15px] font-bold text-white ring-1 ring-white/30 backdrop-blur-md outline-none transition-colors duration-150 select:bg-brand select:pr-2.5 select:text-black select:ring-brand"
    >
      <Icon name="player-skip-forward" size={18} stroke={2.25} />
      <span>{skipLabel}</span>
      <span class="hidden group-select:inline-flex"><ButtonGlyph button="a" size="xs" /></span>
    </button>
  {/if}

  <!-- next episode — floating, at the credits (after them with Skip Outro) / last 20s: a few seconds, then with the controls.
       Same glass as Skip; selected = a thin orange outline (how cards select across the app) and the A glyph. -->
  {#if nextVisible && next}
    {@const plainTitle = nextStyle === 'minimal' || $spoilerFree}
    <button
      id="pl-next"
      inert={menu !== 'none'}
      data-focusable
      data-down="#pl-play"
      onclick={playNext}
      transition:fly={{ x: 24, duration: 180, easing: cubicOut }}
      class="group absolute bottom-28 right-8 z-30 flex max-w-[360px] items-center gap-3 rounded-xl bg-black/65 p-2 pr-4 text-left ring-1 ring-white/20 backdrop-blur-md outline-none transition duration-150 select:bg-black/80 select:ring-2 select:ring-brand"
    >
      {#if nextStyle !== 'minimal' && next.thumbnail}
        <img src={next.thumbnail} alt="" class="h-14 w-[100px] shrink-0 rounded-lg object-cover" />
      {/if}
      <div class="min-w-0 {nextStyle === 'minimal' || !next.thumbnail ? 'py-1 pl-2' : ''}">
        <div class="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-white/60 transition-colors group-select:text-brand">
          <Icon name="player-track-next" size={14} stroke={2.25} />
          <span>Next episode</span>
        </div>
        <div class="mt-0.5 line-clamp-1 text-sm font-bold text-white">
          {#if plainTitle}
            {#if next.episodeNumber}Episode {next.episodeNumber}{:else}Play next{/if}
          {:else}
            {#if next.episodeNumber}E{next.episodeNumber} · {/if}{next.title}
          {/if}
        </div>
      </div>
      <span class="hidden shrink-0 group-select:inline-flex"><ButtonGlyph button="a" size="xs" /></span>
    </button>
  {/if}

  <!-- ☰ (or X): the side menu with Audio, Subtitles and Quality -->
  {#if menu === 'options' && s}
    <PlayerOptionsDrawer
      eyebrow="Playback options"
      title={s.meta.seriesTitle || s.meta.title || ''}
      sections={optionSections}
      actions={optionActions}
      bind:view={optView}
      onclose={closeMenu}
    />
  {/if}

  <!-- settings panel (audio / subtitles / quality) -->
  {#if menu !== 'none' && menu !== 'options' && s}
    <div id="pl-menu" class="absolute bottom-28 right-8 z-20 w-72 overflow-hidden rounded-card bg-surface-1/95 shadow-2xl ring-1 ring-white/10 backdrop-blur">
      <div class="border-b border-white/10 px-4 py-3 text-sm font-black uppercase tracking-wide text-white/80">
        {menu === 'audio' ? 'Audio' : menu === 'subtitle' ? 'Subtitles' : 'Quality'}
      </div>
      <div class="max-h-72 overflow-y-auto py-1">
        {#if menu === 'audio'}
          {#each s.versions as v, i}
            <button
              id={`pl-aud-${i}`}
              data-focusable
              onclick={() => chooseAudio(v)}
              class="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-sm outline-none transition select:bg-white/15 {v.guid ===
              audioGuid
                ? 'font-bold text-brand'
                : 'text-white/85'}"
            >
              <span>{langLabel(AUDIO_LANGUAGES, v.audio_locale, v.audio_locale)}{v.original ? ' (Original)' : ''}</span>
              {#if v.guid === audioGuid}<span class="shrink-0">✓</span>{/if}
            </button>
          {/each}
        {:else if menu === 'subtitle'}
          <button
            id="pl-sub-off"
            data-focusable
            data-focus-self
            onclick={() => chooseSub('off')}
            class="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-sm outline-none transition select:bg-white/15 {curSub ===
            'off'
              ? 'font-bold text-brand'
              : 'text-white/85'}"
          >
            <span>Off</span>{#if curSub === 'off'}<span class="shrink-0">✓</span>{/if}
          </button>
          {#each subLocales as loc, i}
            <button
              id={`pl-sub-${i}`}
              data-focusable
              onclick={() => chooseSub(loc)}
              class="flex w-full items-center justify-between gap-2 px-4 py-2.5 text-left text-sm outline-none transition select:bg-white/15 {curSub ===
              loc
                ? 'font-bold text-brand'
                : 'text-white/85'}"
            >
              <span>{langLabel(SUBTITLE_LANGUAGES, loc, loc)}</span>{#if curSub === loc}<span class="shrink-0">✓</span>{/if}
            </button>
          {/each}
        {:else}
          <button
            id="pl-q-auto"
            data-focusable
            data-focus-self
            onclick={() => chooseQuality('auto')}
            class="flex w-full items-center justify-between px-4 py-2.5 text-left text-sm outline-none transition select:bg-white/15 {curQuality ===
            'auto'
              ? 'font-bold text-brand'
              : 'text-white/85'}"
          >
            <span>Auto</span>{#if curQuality === 'auto'}<span>✓</span>{/if}
          </button>
          {#each qualities as h}
            <button
              id={`pl-q-${h}`}
              data-focusable
              onclick={() => chooseQuality(h)}
              class="flex w-full items-center justify-between px-4 py-2.5 text-left text-sm outline-none transition select:bg-white/15 {curQuality ===
              h
                ? 'font-bold text-brand'
                : 'text-white/85'}"
            >
              <span>{h}p</span>{#if curQuality === h}<span>✓</span>{/if}
            </button>
          {/each}
        {/if}
      </div>
    </div>
  {/if}
</div>
