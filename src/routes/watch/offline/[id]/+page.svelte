<script lang="ts">
  import { onMount, onDestroy, tick, untrack } from 'svelte'
  import { get } from 'svelte/store'
  import { page } from '$app/stores'
  import { goto, afterNavigate } from '$app/navigation'
  import { downloads, refreshDownloads, episodeFromDownload } from '$lib/downloads/store'
  import { prefs } from '$lib/api/prefsStore'
  import { autoNext, getNextEpStyle, getCreditsAction, endOfEpisodePrompt, type NextEpStyle, type CreditsAction } from '$lib/playback/nextEp'
  import { spoilerFree, shouldHideEpisodeDetails } from '$lib/playback/spoilerFree'
  import { setSeriesReturn } from '$lib/playback/seriesReturn'
  import { AUDIO_LANGUAGES, SUBTITLE_LANGUAGES, langLabel } from '$lib/data/languages'
  import { skimMultiplier, isSkimHeld } from '$lib/input/skim'
  import { sessionSubtitle } from '$lib/playback/sessionLanguage'
  import { seekPreviews } from '$lib/playback/seekPreviews'
  import { parseBif } from '$lib/playback/bif'
  import { OfflineMsePlayer } from '$lib/playback/offlineMse'
  import SeekPreview, { BifFrames } from '$lib/ui/SeekPreview.svelte'
  import PlayerOptionsDrawer, { type PlayerOptionAction, type PlayerOptionSection } from '$lib/ui/PlayerOptionsDrawer.svelte'
  import Icon from '$lib/ui/Icon.svelte'
  import {
    watchTogether,
    attachPlayer,
    broadcastHostSubtitles,
    notifyLocalPause,
    notifyLocalPlay,
    notifyLocalSeek,
    setHostOnly
  } from '$lib/watchTogether/session'

  const downloadId = $derived($page.params.id ?? '')

  let video: HTMLVideoElement
  let status = $state<'loading' | 'playing' | 'error'>('loading')
  let errorMsg = $state('')
  let mediaUrl = $state('')
  let playUrl = $state('')
  let useMse = $state(false)
  let item = $state<DownloadItem | null>(null)
  const offlineMse = new OfflineMsePlayer()
  let loadSeq = 0

  let paused = $state(false)
  let cur = $state(0)
  let dur = $state(0)
  let scrubbing = $state(false)
  let scrubTime = $state(0)
  let skimLevel = $state(1)
  let seekTimer: ReturnType<typeof setTimeout> | null = null
  let seeking = $state(false)
  let seekTarget = $state(0)
  let destroyed = false
  let tearingDown = false
  let playbackStarted = $state(false)
  let loadT0 = 0
  let firstPlayLogged = false

  let overlay = $state(true)
  let overlayTimer: ReturnType<typeof setTimeout> | null = null
  let syncTimer: ReturnType<typeof setInterval> | null = null
  let resumed = false
  let mseResumeHandled = false
  let ready = $state(false)
  let loadedId = ''
  let nextStyle = $state<NextEpStyle>('full')
  let creditsAction = $state<CreditsAction>('skip')
  let skipShownFor: SkipBlock | null = null
  let skipFresh = $state(false)
  let skipFreshTimer: ReturnType<typeof setTimeout> | null = null
  let nextShown = false
  let nextFresh = $state(false) // the Next episode card's first few seconds, as with Skip Intro online
  let nextFreshTimer: ReturnType<typeof setTimeout> | null = null

  // Completed saved episodes belonging to the same series, ordered for next/previous navigation.
  const seriesItems = $derived.by(() => {
    const curItem = item
    if (!curItem) return [] as DownloadItem[]
    return $downloads.items
      .filter((x) => {
        if (x.state !== 'done') return false
        if (curItem.seriesId && x.seriesId) return x.seriesId === curItem.seriesId
        return !!curItem.seriesTitle && x.seriesTitle === curItem.seriesTitle
      })
      .sort((a, b) => {
        const sDiff = (a.seasonNumber ?? 0) - (b.seasonNumber ?? 0)
        if (sDiff !== 0) return sDiff
        const eA = a.sequenceNumber ?? a.episodeNumber ?? 0
        const eB = b.sequenceNumber ?? b.episodeNumber ?? 0
        if (eA !== eB) return eA - eB
        return a.addedAt - b.addedAt
      })
  })
  const curSeriesIdx = $derived(item ? seriesItems.findIndex((x) => x.id === item!.id) : -1)
  const nextItem = $derived(curSeriesIdx >= 0 && curSeriesIdx + 1 < seriesItems.length ? seriesItems[curSeriesIdx + 1] : null)
  const prevItem = $derived(curSeriesIdx > 0 ? seriesItems[curSeriesIdx - 1] : null)

  // ---- skip intro/recap/outro/preview + next episode (matches online player) ----
  const markers = $derived(item?.markers ?? null)
  const endPrompt = $derived(endOfEpisodePrompt(cur, dur, markers?.credits, creditsAction, !!nextItem, markers?.preview))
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
  const skipVisible = $derived(!!skipBlock && (skipFresh || overlay))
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
  const scrubPart = $derived.by((): { text: string; tone: 'amber' | 'sky' } | null => {
    const t = scrubTime
    const within = (b: SkipBlock | null | undefined) => !!b && t >= b.start && t < b.end
    if (within(markers?.recap)) return { text: 'Recap', tone: 'amber' }
    if (within(markers?.intro)) return { text: 'Intro', tone: 'amber' }
    if (within(markers?.credits)) return { text: 'Credits', tone: 'sky' }
    if (within(markers?.preview)) return { text: 'Preview', tone: 'sky' }
    return null
  })
  const showNext = $derived(endPrompt === 'next')
  // A few seconds when it appears, then only with the controls up (the online player's Skip and Next behave the same).
  const nextVisible = $derived(showNext && !!nextItem && (nextFresh || overlay))

  function skipMarker() {
    if (!video || !skipBlock) return
    const isWtGuest = $watchTogether.active && $watchTogether.role === 'guest'
    if (dur > 0 && skipBlock.end >= dur - 0.5) {
      if ($autoNext && nextItem && !isWtGuest) {
        playNext()
        return
      }
      const target = Math.max(0, dur - 0.1)
      seekTarget = target
      seeking = true
      video.currentTime = target
    } else {
      seekTarget = skipBlock.end
      seeking = true
      video.currentTime = skipBlock.end
    }
    showOverlay()
    focusEl('pl-play')
  }

  function playEpisode(target: DownloadItem | null) {
    if (!target) return
    savePlayhead()
    goto(`/watch/offline/${encodeURIComponent(target.id)}`, { replaceState: true })
  }

  function playNext() {
    playEpisode(nextItem)
  }

  function playPrev() {
    playEpisode(prevItem)
  }

  $effect(() => {
    if (item?.seriesId) {
      setSeriesReturn({ seriesId: item.seriesId, season: item.seasonNumber, episode: item.episodeNumber })
    }
  })
  let openedFrom = ''
  afterNavigate(({ from }) => {
    if (from && from.route.id !== '/watch/offline/[id]') openedFrom = from.url.pathname
  })
  function goToSeries(): boolean {
    const id = item?.seriesId
    if (!id) return false
    savePlayhead()
    tearingDown = true
    const url = `/series/${encodeURIComponent(id)}`
    if (openedFrom === url) history.back()
    else void goto(url, { replaceState: true })
    return true
  }
  function onSeriesPage(e: Event) {
    if (goToSeries()) e.preventDefault()
  }

  // Audio & Subtitles submenus
  let menu = $state<'none' | 'audio' | 'subtitle' | 'options'>('none')
  let menuOpener = ''
  let curSub = $state<string>('off')
  let activeCueLines = $state<string[]>([])

  const subTracks = $derived(item?.subtitles ?? [])
  const subBaseUrl = $derived(playUrl ? playUrl.replace('/media/', '/sub/') : '')
  const audioDisplay = $derived(
    item?.audioLocale ? langLabel(AUDIO_LANGUAGES, item.audioLocale, item.audioLocale) : 'Default audio'
  )

  // ☰ (or X): the side menu. A download keeps the audio and quality it was saved with, so those rows only show them.
  let optView = $state('main')
  const optionSections = $derived.by((): PlayerOptionSection[] => {
    if (!item) return []
    const burned = item.subtitleLocale ? `${langLabel(SUBTITLE_LANGUAGES, item.subtitleLocale, item.subtitleLocale)} (Burned in)` : ''
    const quality = item.height ? `${item.height}p` : 'Saved quality'
    return [
      {
        key: 'audio',
        label: 'Audio',
        icon: 'volume',
        value: audioDisplay,
        options: [{ key: 'aud-0', label: audioDisplay, selected: true, pick: closeMenu }],
        note: 'Offline episodes include the audio language saved when downloaded.'
      },
      {
        key: 'subtitles',
        label: 'Subtitles',
        icon: 'badge-cc',
        value: subTracks.length ? (curSub === 'off' ? 'Off' : langLabel(SUBTITLE_LANGUAGES, curSub, curSub)) : burned || 'None saved',
        options: subTracks.length
          ? [
              { key: 'off', label: 'Off', selected: curSub === 'off', pick: () => chooseSub('off') },
              ...subTracks.map((tr, i) => ({
                key: `sub-${i}`,
                label: langLabel(SUBTITLE_LANGUAGES, tr.locale, tr.locale),
                selected: curSub === tr.locale,
                pick: () => chooseSub(tr.locale)
              }))
            ]
          : [{ key: 'none', label: burned || 'No subtitle tracks saved', selected: !!burned, pick: closeMenu }]
      },
      {
        key: 'quality',
        label: 'Quality',
        icon: 'badge-hd',
        value: quality,
        options: [{ key: 'saved', label: quality, selected: true, pick: closeMenu }],
        note: 'Offline episodes play in the quality they were downloaded in.'
      }
    ]
  })
  const optionActions = $derived.by((): PlayerOptionAction[] => {
    const out: PlayerOptionAction[] = []
    if (nextItem) {
      out.push({
        key: 'next',
        label: 'Next episode',
        icon: 'player-skip-forward',
        value: nextItem.episodeNumber ? `E${nextItem.episodeNumber}` : undefined,
        pick: () => {
          closeMenu()
          playNext()
        }
      })
    }
    if (item?.seriesId) {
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

  function fmt(t: number): string {
    if (!t || !isFinite(t)) return '0:00'
    const h = Math.floor(t / 3600)
    const m = Math.floor((t % 3600) / 60)
    const sec = Math.floor(t % 60)
    return h > 0
      ? `${h}:${m.toString().padStart(2, '0')}:${sec.toString().padStart(2, '0')}`
      : `${m}:${sec.toString().padStart(2, '0')}`
  }

  function focusEl(id: string) {
    requestAnimationFrame(() => document.getElementById(id)?.focus())
  }

  function showOverlay() {
    overlay = true
    if (overlayTimer) clearTimeout(overlayTimer)
    if (menu === 'none' && video && !video.paused) overlayTimer = setTimeout(() => (overlay = false), 3500)
  }

  function openMenu(which: 'audio' | 'subtitle') {
    menuOpener = which === 'audio' ? 'pl-audio' : 'pl-subs'
    menu = menu === which ? 'none' : which
    showOverlay()
  }

  function closeMenu() {
    menu = 'none'
    showOverlay()
    if (menuOpener) focusEl(menuOpener)
  }

  function applySubtitleTrack(locale: string) {
    curSub = locale
    activeCueLines = []
    if (!video) return
    const tracks = video.textTracks
    for (let i = 0; i < tracks.length; i++) {
      const tr = tracks[i]
      if (locale !== 'off' && tr.language === locale) {
        tr.mode = 'hidden'
        tr.oncuechange = () => {
          const cues = tr.activeCues
          const lines: string[] = []
          if (cues) {
            for (let j = 0; j < cues.length; j++) {
              const text = (cues[j] as VTTCue).text
              if (text) lines.push(text.replace(/<[^>]+>/g, ''))
            }
          }
          activeCueLines = lines
        }
        // Trigger initial cue snapshot right away
        tr.oncuechange(new Event('cuechange'))
      } else {
        tr.oncuechange = null
        tr.mode = 'disabled'
      }
    }
  }

  // Picked here, kept for the next episodes until the player closes (this page stays mounted across episodes).
  let pickedSub: string | null = null
  function chooseSub(locale: string) {
    pickedSub = locale
    applySubtitleTrack(locale)
    closeMenu()
  }

  function togglePlay() {
    if (!video) return
    if (video.paused) void video.play()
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
    // While a skip trigger is held, wait for its release (onSkimEnd) rather than seeking mid-skim.
    seekTimer = setTimeout(commitSeek, isSkimHeld() ? 1500 : 280)
  }
  function onSkimEnd() {
    skimLevel = 1
    if (!scrubbing || !seekTimer) return
    clearTimeout(seekTimer)
    seekTimer = setTimeout(commitSeek, 280)
  }

  function commitSeek() {
    if (!video) {
      scrubbing = false
      skimLevel = 1
      return
    }
    seekTarget = scrubTime
    seeking = true
    video.currentTime = scrubTime
    scrubbing = false
    skimLevel = 1
  }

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
    if (suppressClick) return
    togglePlay()
  }

  let trackerSyncedId = ''
  function savePlayhead() {
    if (!item || !video || tearingDown) return
    const raw = scrubbing
      ? scrubTime
      : seeking
        ? seekTarget
        : video.readyState > 0 && isFinite(video.currentTime)
          ? video.currentTime
          : cur
    if (!isFinite(raw) || raw < 0) return
    // Don't clobber an existing saved playhead with 0 if the user exits before playback actually starts.
    if (raw < 1 && !playbackStarted && (item.playhead ?? 0) > 5) return
    // Save full duration on completion so local UI marks the episode watched and Crunchyroll's
    // queued playhead sync marks it fully watched on reconnect (onloadedmetadata still restarts
    // from 0:00 when playhead >= dur - 15).
    const t = dur > 15 && raw >= dur - 10 ? dur : raw
    const floored = Math.floor(t)
    const savedId = item.id
    item.playhead = floored
    // Optimistically reflect the saved playhead in the shared store so immediately re-opening
    // the episode resumes from the right spot without waiting for the async IPC broadcast.
    downloads.update((s) => ({
      ...s,
      items: s.items.map((x) => (x.id === savedId ? { ...x, playhead: floored } : x))
    }))
    if (t >= 0) void window.cr?.downloads?.setPlayhead(savedId, t)
    const hasTrackableEp =
      item.episodeNumber != null ||
      item.sequenceNumber != null ||
      !!item.episodeRaw ||
      !!item.isMovie
    if (
      trackerSyncedId !== item.id &&
      item.seriesId &&
      hasTrackableEp &&
      dur > 60 &&
      (raw / dur >= 0.85 || raw >= dur - 90)
    ) {
      trackerSyncedId = item.id
      const seasonNum = item.seasonNumber
      const fallbackSeasonTitle =
        item.seasonTitle ??
        ($downloads.series?.[item.seriesId]?.seasons?.find((s) => s.number === seasonNum)?.title || null)
      void window.cr?.trackers?.syncEpisode(item.seriesId, item.episodeNumber ?? null, {
        seriesTitle: item.seriesTitle,
        seasonId: item.seasonId ?? null,
        seasonTitle: fallbackSeasonTitle,
        seasonNumber: item.seasonNumber,
        seasonSequenceNumber: item.seasonSequenceNumber ?? null,
        episodeRaw: item.episodeRaw ?? null,
        sequenceNumber: item.sequenceNumber ?? null,
        episodeTitle: item.title,
        durationMs: item.durationMs ?? (dur > 0 ? Math.round(dur * 1000) : null),
        isMovie: item.isMovie,
        watchedAt: Date.now()
      })
    }
  }

  function back() {
    savePlayhead()
    tearingDown = true
    history.back()
  }

  function onSeekEvent(e: Event) {
    skip((e as CustomEvent).detail as number)
  }

  function onCloseMenu() {
    if (menu === 'options' && optView !== 'main') optView = 'main' // B in the side menu: back out of a setting first
    else if (menu !== 'none') closeMenu()
  }

  function onPlayerOptions() {
    if (menu === 'options') return closeMenu()
    if (!item || status !== 'playing') return
    if (menu === 'none') {
      const a = document.activeElement?.id
      menuOpener = a?.startsWith('pl-') && a !== 'pl-skip' && a !== 'pl-next' ? a : 'pl-play'
    }
    optView = 'main'
    menu = 'options'
    showOverlay()
  }

  function onEpisodeStep(e: Event) {
    const dir = (e as CustomEvent).detail as number
    if (dir > 0) playNext()
    else if (dir < 0) playPrev()
  }

  function onKey(e: KeyboardEvent) {
    if (e.key === ' ') {
      e.preventDefault()
      togglePlay()
    } else {
      showOverlay()
    }
  }

  $effect(() => {
    if (menu !== 'none') {
      requestAnimationFrame(() => document.querySelector<HTMLElement>('#pl-menu [data-focusable]')?.focus())
    }
  })

  function restoreFocusFrom(id: string) {
    const a = document.activeElement as HTMLElement | null
    if (!a || a === document.body || a.id === id) focusEl('pl-play')
  }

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

  async function loadEpisode(id: string) {
    const seq = ++loadSeq
    tearingDown = true
    item = null
    offlineMse.detach()
    tearingDown = false
    playbackStarted = false
    firstPlayLogged = false
    loadT0 = performance.now()
    status = 'loading'
    errorMsg = ''
    mediaUrl = ''
    playUrl = ''
    useMse = false
    paused = false
    scrubbing = false
    resumed = false
    mseResumeHandled = false
    skipShownFor = null
    skipFresh = false
    nextShown = false
    nextFresh = false
    menu = 'none'
    activeCueLines = []
    if (!window.cr?.downloads) {
      cur = 0
      dur = 0
      seeking = false
      status = 'error'
      errorMsg = 'Offline playback is unavailable.'
      return
    }
    // Pre-seed duration and resume playhead synchronously from the cached snapshot so the
    // progress bar and timestamp start directly at the saved spot without flashing 0:00 -> X.
    let found = $downloads.items.find((i) => i.id === id) ?? null
    const seedDur = found?.durationMs ? found.durationMs / 1000 : 0
    const seedResume =
      found?.playhead && found.playhead > 5 && (!seedDur || found.playhead < seedDur - 15) ? found.playhead : 0
    dur = seedDur
    cur = seedResume
    seekTarget = seedResume
    seeking = seedResume > 0
    if (!found) {
      const snap = await refreshDownloads()
      if (destroyed || seq !== loadSeq) return
      found = snap?.items.find((i) => i.id === id) ?? null
      if (found) {
        const refreshedDur = found.durationMs ? found.durationMs / 1000 : 0
        const refreshedResume =
          found.playhead && found.playhead > 5 && (!refreshedDur || found.playhead < refreshedDur - 15) ? found.playhead : 0
        dur = refreshedDur
        cur = refreshedResume
        seekTarget = refreshedResume
        seeking = refreshedResume > 0
      }
    }
    if (!found || found.state !== 'done') {
      cur = 0
      dur = 0
      seeking = false
      status = 'error'
      errorMsg = 'This downloaded episode could not be found.'
      return
    }
    item = found
    const t0 = performance.now()
    const res = await window.cr.downloads.mediaUrl(found.id)
    if (destroyed || seq !== loadSeq) return
    if (!res.ok) {
      status = 'error'
      errorMsg = res.error
      return
    }
    playUrl = res.data
    const subs = found.subtitles ?? []
    if (subs.length > 0) {
      const p = get(prefs)
      const want =
        p?.subtitleLanguage ||
        (found.audioLocale && !found.audioLocale.startsWith('en') ? p?.displayLanguage || 'en-US' : '')
      const hit = want ? subs.find((s) => s.locale === want) : null
      // What was picked in this player since it opened wins over the prefs (sessionLanguage.ts).
      curSub = sessionSubtitle(pickedSub, (l) => subs.some((s) => s.locale === l), hit ? hit.locale : 'off')
    } else {
      curSub = 'off'
    }

    // Fast path: fragmented MP4 downloads (`empty_moov` + `mfra`) play via MSE in <100ms
    // instead of letting Chromium's FFmpegDemuxer scan all ~1,000 moof boxes across 500+ MiB.
    let mseAttached = false
    if (window.cr.downloads.mediaIndex && window.cr.downloads.mediaRange) {
      const idxRes = await window.cr.downloads.mediaIndex(found.id).catch(() => null)
      if (destroyed || seq !== loadSeq) return
      const idx = idxRes?.ok ? idxRes.data : null
      if (idx && OfflineMsePlayer.isSupported(idx.mime)) {
        useMse = true
        dur = idx.duration
        const resumeAt = found.playhead && found.playhead > 5 && found.playhead < idx.duration - 15 ? found.playhead : 0
        if (resumeAt > 0) {
          resumed = true
          mseResumeHandled = true
          cur = resumeAt
          seekTarget = resumeAt
          seeking = true
        } else {
          cur = 0
          seekTarget = 0
          seeking = false
        }
        status = 'playing'
        await tick()
        if (destroyed || seq !== loadSeq) return
        const readRange = async (start: number, end: number) => {
          const r = await window.cr.downloads.mediaRange!(found.id, start, end)
          if (!r.ok) throw new Error(r.error)
          return r.data
        }
        const resolveKeyframe = window.cr.downloads.mediaKeyframe
          ? async (fragIdx: number) => {
              const r = await window.cr.downloads.mediaKeyframe!(found.id, fragIdx)
              return r.ok ? r.data : fragIdx
            }
          : undefined
        mseAttached = await offlineMse.attach(video, idx, readRange, {
          resumeAt,
          resolveKeyframe,
          onError: (err) => {
            if (destroyed || seq !== loadSeq) return
            window.cr?.log(`[offline-mse] fallback to native video after error: ${err.message}`)
            useMse = false
            mseResumeHandled = false
            mediaUrl = playUrl
          }
        })
        if (destroyed || seq !== loadSeq) return
        if (mseAttached) {
          window.cr?.log(`[offline-mse] ready ${found.id} in ${Math.round(performance.now() - t0)}ms (${idx.fragments.length} frags, resume=${Math.round(resumeAt)}s)`)
        }
      }
    }

    if (!mseAttached) {
      useMse = false
      mseResumeHandled = false
      mediaUrl = playUrl
      status = 'playing'
    }
    showOverlay()
    focusEl('pl-play')
  }

  $effect(() => {
    const id = downloadId
    if (!ready || !id || id === loadedId) return
    loadedId = id
    void loadEpisode(id)
  })

  // Watch Together: attach offline player (supports Sync and zero-reencode CDVS-encrypted LAN fan-out).
  let lanOfflineShare: { downloadId: string; lanToken: string; lanStreamKey: string; baseSecs: number } | null = null
  $effect(() => {
    if (status !== 'playing' || !item) return
    const curItem = item
    return attachPlayer({
      episodeId: curItem.episodeId,
      seriesId: curItem.seriesId ?? null,
      title: curItem.title,
      seriesTitle: curItem.seriesTitle,
      seasonNumber: curItem.seasonNumber,
      episodeNumber: curItem.episodeNumber,
      canShareVideo: true,
      prepareVideoShare: async () => {
        if (lanOfflineShare?.downloadId === curItem.id) return true
        const res = await window.cr?.watchTogether?.offlineShareStart?.(curItem.id, video?.currentTime ?? cur)
        if (res?.ok) lanOfflineShare = res.data
        return true
      },
      getLanStream: () =>
        lanOfflineShare && lanOfflineShare.downloadId === curItem.id
          ? {
              kind: 'offline',
              sessionId: lanOfflineShare.downloadId,
              lanToken: lanOfflineShare.lanToken,
              lanStreamKey: lanOfflineShare.lanStreamKey,
              baseSecs: lanOfflineShare.baseSecs,
              durationSecs: dur || 0
            }
          : null,
      releaseVideoShare: () => {
        lanOfflineShare = null
        void window.cr?.watchTogether?.offlineShareStop?.()
      },
      getSeekState: () => (seeking ? { target: seekTarget, reloading: false } : null),
      getVideo: () => video ?? null,
      applySync: ({ play, seekTo, playbackRate }) => {
        if (!video) return
        if (typeof seekTo === 'number' && Number.isFinite(seekTo)) {
          seekTarget = seekTo
          seeking = true
          video.currentTime = seekTo
        }
        if (typeof playbackRate === 'number' && Number.isFinite(playbackRate)) {
          video.playbackRate = playbackRate
        }
        if (play === true && video.paused) void video.play().catch(() => {})
        else if (play === false && !video.paused) video.pause()
      }
    })
  })

  $effect(() => {
    broadcastHostSubtitles(curSub !== 'off' ? activeCueLines : [])
  })

  onMount(() => {
    nextStyle = getNextEpStyle()
    creditsAction = getCreditsAction()
    window.addEventListener('cr:seek', onSeekEvent)
    window.addEventListener('cr:closemenu', onCloseMenu)
    window.addEventListener('cr:episode-step', onEpisodeStep)
    window.addEventListener('cr:player-series', onSeriesPage)
    window.addEventListener('cr:command', showOverlay)
    window.addEventListener('cr:skim-end', onSkimEnd)
    window.addEventListener('cr:player-options', onPlayerOptions)
    ready = true
    syncTimer = setInterval(() => {
      if (video && !video.paused) savePlayhead()
    }, 15_000)
  })

  // ---- seek previews (Settings › Playback) -------------------------------
  // Saved BIF thumbnails from the vault (null for older downloads saved without one).
  // Deferred until playback has started so synchronous BIF decryption never delays frame 1.
  let previewFrames = $state.raw<BifFrames | null>(null)
  let previewLoading = $state(false)
  let previewFor = ''
  let barWidth = $state(0)
  $effect(() => {
    const id = status === 'playing' && playbackStarted && $seekPreviews ? (item?.id ?? '') : ''
    if (!id || id === previewFor) return
    previewFor = id
    untrack(() => previewFrames)?.close()
    previewFrames = null
    previewLoading = true
    void window.cr.downloads
      .thumbnails(id)
      .catch(() => null)
      .then((res) => {
        if (destroyed || previewFor !== id) return
        const bytes = res?.ok ? res.data : null
        const index = bytes ? parseBif(bytes) : null
        previewFrames = bytes && index ? new BifFrames(bytes, index) : null
        previewLoading = false
        window.cr?.log(`[preview] offline ${id}: ${index ? `${index.frames.length} thumbnails` : 'none'}`)
      })
    return () => {
      if (previewLoading && previewFor === id) {
        previewFor = ''
        previewLoading = false
      }
    }
  })

  onDestroy(() => {
    savePlayhead()
    tearingDown = true
    destroyed = true
    offlineMse.detach()
    previewFrames?.close()
    window.removeEventListener('cr:seek', onSeekEvent)
    window.removeEventListener('cr:closemenu', onCloseMenu)
    window.removeEventListener('cr:episode-step', onEpisodeStep)
    window.removeEventListener('cr:player-series', onSeriesPage)
    window.removeEventListener('cr:command', showOverlay)
    window.removeEventListener('cr:skim-end', onSkimEnd)
    window.removeEventListener('cr:player-options', onPlayerOptions)
    if (overlayTimer) clearTimeout(overlayTimer)
    if (skipFreshTimer) clearTimeout(skipFreshTimer)
    if (nextFreshTimer) clearTimeout(nextFreshTimer)
    if (seekTimer) clearTimeout(seekTimer)
    if (syncTimer) clearInterval(syncTimer)
  })

  const shownTime = $derived(scrubbing ? scrubTime : seeking ? seekTarget : cur)
  const progressPct = $derived(dur ? (shownTime / dur) * 100 : 0)
  const epLine = $derived(
    item
      ? [item.seasonNumber ? `S${item.seasonNumber}` : '', item.episodeNumber ? `E${item.episodeNumber}` : '']
          .filter(Boolean)
          .join(' ')
      : ''
  )
</script>

<svelte:window onkeydown={onKey} />

<div class="relative h-screen w-screen overflow-hidden bg-black">
  <!-- svelte-ignore a11y_media_has_caption -->
  <video
    bind:this={video}
    src={useMse ? undefined : (mediaUrl || undefined)}
    crossorigin="anonymous"
    autoplay={useMse ? undefined : true}
    class="h-full w-full"
    onloadedmetadata={() => {
      dur = video.duration || dur
      if (!mseResumeHandled && !resumed && item?.playhead && item.playhead > 5 && (!dur || item.playhead < dur - 15)) {
        resumed = true
        seekTarget = item.playhead
        seeking = true
        video.currentTime = item.playhead
        cur = item.playhead
      }
      if (curSub !== 'off') applySubtitleTrack(curSub)
    }}
    ontimeupdate={() => {
      if (seeking) {
        if (Math.abs(video.currentTime - seekTarget) < 0.5) seeking = false
        else return
      }
      cur = video.currentTime
      dur = video.duration || dur
    }}
    onseeking={() => (seeking = true)}
    onseeked={() => {
      if (seeking && !playbackStarted && Math.abs(video.currentTime - seekTarget) > 1.5) return
      seeking = false
      cur = video.currentTime
      if (playbackStarted) savePlayhead()
      notifyLocalSeek(video.currentTime)
    }}
    onplaying={() => {
      playbackStarted = true
      if (seeking && Math.abs(video.currentTime - seekTarget) < 2) {
        seeking = false
        cur = video.currentTime
      }
      if (!firstPlayLogged && item) {
        firstPlayLogged = true
        window.cr?.log(`[offline-mse] playing ${item.id} in ${Math.round(performance.now() - loadT0)}ms (t=${video.currentTime.toFixed(2)}s)`)
      }
    }}
    onplay={() => {
      paused = false
      showOverlay()
      notifyLocalPlay()
    }}
    onpause={() => {
      paused = true
      savePlayhead()
      notifyLocalPause()
    }}
    onended={() => {
      paused = true
      savePlayhead()
      const isWtGuest = $watchTogether.active && $watchTogether.role === 'guest'
      if ($autoNext && nextItem && !isWtGuest) {
        playNext()
      } else {
        showOverlay()
      }
    }}
    onerror={() => {
      if (!useMse && !mediaUrl) return
      status = 'error'
      errorMsg = 'The saved video file could not be played.'
    }}
  >
    {#each subTracks as tr (tr.locale)}
      <track
        kind="subtitles"
        srclang={tr.locale}
        label={langLabel(SUBTITLE_LANGUAGES, tr.locale, tr.locale)}
        src={`${subBaseUrl}/${encodeURIComponent(tr.locale)}`}
      />
    {/each}
  </video>

  <!-- Watch Together HUD badge & toast -->
  {#if $watchTogether.active}
    <div
      class="pointer-events-none absolute right-8 top-6 z-20 flex flex-col items-end gap-2 transition-opacity duration-200"
      style="opacity:{overlay || $watchTogether.toast ? 1 : 0}"
    >
      <div class="flex items-center gap-2 rounded-full bg-black/75 px-3.5 py-1.5 text-xs font-bold text-white ring-1 ring-white/15">
        <span class="h-2 w-2 rounded-full bg-brand"></span>
        <span>{$watchTogether.peers.length + 1} watching</span>
        {#if $watchTogether.role === 'host' && $watchTogether.lanHost}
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

  <!-- Crisp TV-grade subtitle cue overlay -->
  {#if curSub !== 'off' && activeCueLines.length > 0}
    <div
      class="pointer-events-none absolute inset-x-10 z-[5] flex flex-col items-center gap-1 text-center transition-[bottom] duration-200 {overlay
        ? 'bottom-28'
        : 'bottom-10'}"
    >
      {#each activeCueLines as line}
        <span
          class="whitespace-pre-line rounded bg-black/70 px-3 py-1 text-2xl font-bold leading-snug text-white drop-shadow-[0_2px_4px_rgba(0,0,0,0.95)]"
        >{line}</span>
      {/each}
    </div>
  {/if}

  <button
    type="button"
    tabindex="-1"
    aria-label={paused ? 'Play' : 'Pause'}
    onclick={togglePlay}
    class="absolute inset-0 z-0 h-full w-full cursor-default bg-transparent outline-none"
  ></button>

  {#if status === 'error'}
    <div class="absolute inset-0 z-20 grid place-items-center bg-black/80 text-center">
      <div>
        <p class="mb-2 font-bold text-brand">Offline playback error</p>
        <p class="mx-auto max-w-md break-words text-sm text-white/60">{errorMsg}</p>
        <button
          data-focusable
          data-focus-self
          onclick={back}
          class="mt-4 rounded bg-brand px-5 py-2 font-bold text-black outline-none select:ring-4 select:ring-white/40"
        >Go back</button>
      </div>
    </div>
  {/if}

  <div
    class="pointer-events-none absolute inset-0 z-10 flex flex-col justify-between transition-opacity duration-300"
    style="opacity:{status === 'playing' && (overlay || menu !== 'none') ? 1 : 0}"
    inert={menu !== 'none'}
  >
    <div class="flex items-start gap-4 bg-gradient-to-b from-black/80 to-transparent p-6 pb-12">
      <button
        id="pl-back"
        data-focusable
        data-down="#pl-seek"
        onclick={back}
        class:pointer-events-auto={overlay}
        class="grid h-11 w-11 shrink-0 place-items-center rounded-full bg-black/40 text-xl text-white outline-none transition select:bg-brand select:text-black"
        aria-label="Back">‹</button
      >
      <div class="min-w-0 pt-0.5">
        <div class="flex items-center gap-2">
          <span class="truncate text-xl font-black drop-shadow">{item?.seriesTitle || ''}</span>
          <span class="shrink-0 rounded bg-brand/20 px-2 py-0.5 text-[10px] font-bold uppercase tracking-wider text-brand">Offline</span>
        </div>
        <div class="truncate text-sm text-white/70">
          {#if epLine}<span class="font-semibold text-brand">{epLine}</span><span class="px-1.5 text-white/40">·</span>{/if}{item?.title || ''}
        </div>
      </div>
    </div>

    <div
      class="bg-gradient-to-t from-black/90 via-black/60 to-transparent px-8 pb-6 pt-16"
      class:pointer-events-auto={overlay || menu !== 'none'}
    >
      <div class="mb-3 flex items-center gap-3">
        <span class="w-16 text-right font-mono text-xs text-white/80">{fmt(shownTime)}</span>
        <!-- svelte-ignore a11y_click_events_have_key_events -->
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
            <div class="absolute inset-y-0 left-0 bg-brand" style="width:{progressPct}%"></div>
            {#each barSegments as seg (seg.key)}
              <div
                class="absolute inset-y-0 ring-1 ring-black/40 {seg.color}"
                style="left:{seg.left}%;width:{seg.width}%"
              ></div>
            {/each}
          </div>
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

      <div class="flex items-center gap-2">
        <button
          id="pl-play"
          data-focusable
          data-focus-self
          data-up="#pl-seek"
          data-right="#pl-back10"
          onclick={togglePlay}
          class="grid h-12 w-12 place-items-center rounded-full text-white outline-none transition select:bg-brand select:text-black"
          aria-label={paused ? 'Play' : 'Pause'}
        >
          {#if paused}
            <svg viewBox="0 0 24 24" fill="currentColor" class="h-6 w-6"><path d="M8 5v14l11-7z" /></svg>
          {:else}
            <svg viewBox="0 0 24 24" fill="currentColor" class="h-6 w-6"><path d="M6 5h4v14H6zM14 5h4v14h-4z" /></svg>
          {/if}
        </button>
        <button
          id="pl-back10"
          data-focusable
          data-up="#pl-seek"
          data-left="#pl-play"
          data-right="#pl-fwd10"
          onclick={() => skip(-10)}
          class="grid h-11 w-11 place-items-center rounded-full text-lg text-white/90 outline-none transition select:bg-white/20"
          aria-label="Back 10 seconds">⟲</button
        >
        <button
          id="pl-fwd10"
          data-focusable
          data-up="#pl-seek"
          data-left="#pl-back10"
          data-right={$watchTogether.active && $watchTogether.role === 'host' ? '#pl-wt-lock' : '#pl-audio'}
          onclick={() => skip(10)}
          class="grid h-11 w-11 place-items-center rounded-full text-lg text-white/90 outline-none transition select:bg-white/20"
          aria-label="Forward 10 seconds">⟳</button
        >

        <div class="grow"></div>

        {#if $watchTogether.active && $watchTogether.role === 'host'}
          <button
            id="pl-wt-lock"
            data-focusable
            data-up="#pl-seek"
            data-left="#pl-fwd10"
            data-right="#pl-audio"
            onclick={() => {
              showOverlay()
              setHostOnly(!$watchTogether.hostOnly)
            }}
            class="flex items-center gap-1.5 rounded-md px-3 py-2 text-sm font-semibold outline-none transition select:bg-white/20 {$watchTogether.hostOnly
              ? 'bg-amber-500/20 text-amber-300 ring-1 ring-amber-400/40'
              : 'text-white/90'}"
          >{$watchTogether.hostOnly ? 'Host Only' : 'Shared Controls'}</button>
        {/if}

        <button
          id="pl-audio"
          data-focusable
          data-up="#pl-seek"
          data-left={$watchTogether.active && $watchTogether.role === 'host' ? '#pl-wt-lock' : '#pl-fwd10'}
          data-right="#pl-subs"
          onclick={() => openMenu('audio')}
          class="rounded-md px-3 py-2 text-sm font-semibold text-white/90 outline-none transition select:bg-white/20"
        >Audio</button>
        <button
          id="pl-subs"
          data-focusable
          data-up="#pl-seek"
          data-left="#pl-audio"
          onclick={() => openMenu('subtitle')}
          class="rounded-md px-3 py-2 text-sm font-semibold text-white/90 outline-none transition select:bg-white/20"
        >Subtitles</button>
      </div>
    </div>
  </div>

  <!-- skip intro / recap / outro / preview — matches the online player -->
  {#if skipVisible}
    <button
      id="pl-skip"
      inert={menu !== 'none'}
      data-focusable
      data-down="#pl-play"
      onclick={skipMarker}
      class="absolute bottom-28 right-8 z-30 flex h-11 items-center gap-2 rounded-full bg-black/60 pl-4 pr-5 text-[15px] font-bold text-white ring-1 ring-white/30 backdrop-blur-md outline-none transition-colors duration-150 select:bg-brand select:text-black select:ring-brand"
    >
      <Icon name="player-skip-forward" size={18} stroke={2.25} />
      <span>{skipLabel}</span>
    </button>
  {/if}

  <!-- next saved episode — floating, at the credits / last 20s -->
  {#if nextVisible && nextItem}
    {@const plainTitle = nextStyle === 'minimal' || shouldHideEpisodeDetails(episodeFromDownload(nextItem), $spoilerFree)}
    <!-- same look as the online player's Next card (glass; selected = thin orange outline) -->
    <button
      id="pl-next"
      inert={menu !== 'none'}
      data-focusable
      data-down="#pl-play"
      onclick={playNext}
      class="group absolute bottom-28 right-8 z-30 flex max-w-[360px] items-center gap-3 rounded-xl bg-black/65 p-2 pr-4 text-left ring-1 ring-white/20 backdrop-blur-md outline-none transition-colors duration-150 select:bg-black/80 select:ring-2 select:ring-brand"
    >
      {#if nextStyle !== 'minimal' && nextItem.thumbnail}
        <img src={nextItem.thumbnail} alt="" class="h-14 w-[100px] shrink-0 rounded-lg object-cover" />
      {/if}
      <div class="min-w-0 {nextStyle === 'minimal' || !nextItem.thumbnail ? 'py-1 pl-2' : ''}">
        <div class="flex items-center gap-1.5 text-[11px] font-bold uppercase tracking-wider text-white/60 transition-colors group-select:text-brand">
          <Icon name="player-track-next" size={14} stroke={2.25} />
          <span>Next episode</span>
        </div>
        <div class="mt-0.5 line-clamp-1 text-sm font-bold text-white">
          {#if plainTitle}
            {#if nextItem.episodeNumber}Episode {nextItem.episodeNumber}{:else}Play next{/if}
          {:else}
            {#if nextItem.episodeNumber}E{nextItem.episodeNumber} · {/if}{nextItem.title}
          {/if}
        </div>
      </div>
    </button>
  {/if}

  <!-- ☰ (or X): the side menu with Audio, Subtitles and Quality -->
  {#if menu === 'options' && item}
    <PlayerOptionsDrawer
      eyebrow="Playback options"
      title={item.seriesTitle || item.title || ''}
      sections={optionSections}
      actions={optionActions}
      bind:view={optView}
      onclose={closeMenu}
    />
  {/if}

  <!-- Audio / Subtitles popup menu (matches the online player) -->
  {#if menu !== 'none' && menu !== 'options' && item}
    <div id="pl-menu" class="absolute bottom-28 right-8 z-20 w-72 overflow-hidden rounded-card bg-surface-1/95 shadow-2xl ring-1 ring-white/10 backdrop-blur">
      <div class="border-b border-white/10 px-4 py-3 text-sm font-black uppercase tracking-wide text-white/80">
        {menu === 'audio' ? 'Audio' : 'Subtitles'}
      </div>
      <div class="max-h-72 overflow-y-auto py-1">
        {#if menu === 'audio'}
          <button
            id="pl-aud-0"
            data-focusable
            data-focus-self
            onclick={closeMenu}
            class="flex w-full items-center justify-between px-4 py-2.5 text-left text-sm font-bold text-brand outline-none transition select:bg-white/15"
          >
            <span>{audioDisplay}</span>
            <span>✓</span>
          </button>
          <p class="px-4 py-2 text-xs text-white/45">
            Offline episodes include the audio language saved when downloaded.
          </p>
        {:else if subTracks.length > 0}
          <button
            id="pl-sub-off"
            data-focusable
            data-focus-self
            onclick={() => chooseSub('off')}
            class="flex w-full items-center justify-between px-4 py-2.5 text-left text-sm outline-none transition select:bg-white/15 {curSub ===
            'off'
              ? 'font-bold text-brand'
              : 'text-white/85'}"
          >
            <span>Off</span>{#if curSub === 'off'}<span>✓</span>{/if}
          </button>
          {#each subTracks as tr, i (tr.locale)}
            <button
              id={`pl-sub-${i}`}
              data-focusable
              data-focus-self
              onclick={() => chooseSub(tr.locale)}
              class="flex w-full items-center justify-between px-4 py-2.5 text-left text-sm outline-none transition select:bg-white/15 {curSub ===
              tr.locale
                ? 'font-bold text-brand'
                : 'text-white/85'}"
            >
              <span>{langLabel(SUBTITLE_LANGUAGES, tr.locale, tr.locale)}</span>
              {#if curSub === tr.locale}<span>✓</span>{/if}
            </button>
          {/each}
        {:else if item.subtitleLocale}
          <button
            id="pl-sub-burned"
            data-focusable
            data-focus-self
            onclick={closeMenu}
            class="flex w-full items-center justify-between px-4 py-2.5 text-left text-sm font-bold text-brand outline-none transition select:bg-white/15"
          >
            <span>{langLabel(SUBTITLE_LANGUAGES, item.subtitleLocale, item.subtitleLocale)} (Burned in)</span>
            <span>✓</span>
          </button>
        {:else}
          <button
            id="pl-sub-none"
            data-focusable
            data-focus-self
            onclick={closeMenu}
            class="flex w-full items-center justify-between px-4 py-2.5 text-left text-sm text-white/60 outline-none transition select:bg-white/15"
          >
            <span>No subtitle tracks saved</span>
          </button>
        {/if}
      </div>
    </div>
  {/if}
</div>
