// Our own controls for the fullscreen trailer, injected into the sealed youtube-nocookie embed page (main.ts).
// YouTube's player keeps doing the streaming; its chrome is hidden and #movie_player is driven directly.
// Features: Crunchyroll loading/buffering spinner, reactive debounced scrubbing, display-only SponsorBlock
// segment markers on the progress bar, and reliable Steam Deck controller input regardless of focus.

export const TRAILER_COMMANDS = ['toggle', 'back', 'forward', 'show', 'captions'] as const
export type TrailerCommand = (typeof TRAILER_COMMANDS)[number]

export const TRAILER_CLOSE_SIGNAL = '__cd_trailer_close__'
export const TRAILER_EVENT_PREFIX = '__cd_trailer_evt__:'

export type TrailerEvent =
  | { type: 'ready'; t: number; dur: number; paused: boolean; ended: boolean }
  | { type: 'play'; t: number; dur: number }
  | { type: 'pause'; t: number; dur: number }
  | { type: 'seek'; t: number; dur: number; paused: boolean }
  | { type: 'ended'; t: number; dur: number }
  | { type: 'blocked' }

function nonNeg(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : 0
}

/** Parses a structured Watch Together event emitted by the injected trailer overlay. */
export function parseTrailerEvent(msg: string): TrailerEvent | null {
  if (!msg.startsWith(TRAILER_EVENT_PREFIX)) return null
  let raw: unknown
  try {
    raw = JSON.parse(msg.slice(TRAILER_EVENT_PREFIX.length))
  } catch {
    return null
  }
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  switch (r.type) {
    case 'ready':
      return { type: 'ready', t: nonNeg(r.t), dur: nonNeg(r.dur), paused: r.paused !== false, ended: r.ended === true }
    case 'play':
      return { type: 'play', t: nonNeg(r.t), dur: nonNeg(r.dur) }
    case 'pause':
      return { type: 'pause', t: nonNeg(r.t), dur: nonNeg(r.dur) }
    case 'seek':
      return { type: 'seek', t: nonNeg(r.t), dur: nonNeg(r.dur), paused: r.paused !== false }
    case 'ended':
      return { type: 'ended', t: nonNeg(r.t), dur: nonNeg(r.dur) }
    case 'blocked':
      return { type: 'blocked' }
    default:
      return null
  }
}

export const TRAILER_CSS = `
/* Hide every sibling of #player (YouTube's #player-controls header, center pause button, "More videos"
   recommendations, YouTube logo, bottom sheets) and every layer inside #movie_player except video
   (and captions only when explicitly enabled via .cd-cc-on). */
body > :not(#player),
#player > :not(#movie_player),
#movie_player > :not(.html5-video-container):not(.ytp-caption-window-container),
html:not(.cd-cc-on) .ytp-caption-window-container {
  display: none !important;
  visibility: hidden !important;
  opacity: 0 !important;
  pointer-events: none !important;
}
/* TV/console app — never show a mouse cursor even when tapping the touchscreen. */
html, body, *, #cd-trailer, #cd-trailer * {
  cursor: none !important;
  user-select: none !important;
  -webkit-user-select: none !important;
}
@keyframes cd-spin-kf { to { transform: rotate(360deg); } }
#cd-trailer { --s: 1; position: fixed; inset: 0; z-index: 2147483647; font-family: system-ui, -apple-system, sans-serif; color: #fff;
  display: flex; flex-direction: column; justify-content: space-between; box-sizing: border-box; }
#cd-trailer *, #cd-trailer *::before, #cd-trailer *::after { box-sizing: border-box; }
#cd-trailer .cd-top, #cd-trailer .cd-bottom { transition: opacity .3s; }
#cd-trailer.cd-hidden .cd-top, #cd-trailer.cd-hidden .cd-bottom { opacity: 0; }
#cd-trailer .cd-spin-wrap { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center;
  pointer-events: none; opacity: 0; transition: opacity .15s; }
#cd-trailer .cd-spin-wrap.cd-loading { opacity: 1; }
#cd-trailer .cd-spin { width: calc(42px * var(--s)); height: calc(42px * var(--s)); border-radius: 9999px;
  border: calc(3px * var(--s)) solid rgba(255, 255, 255, 0.2); border-top-color: #F47521; animation: cd-spin-kf .7s linear infinite; }
#cd-trailer .cd-top { padding: calc(28px * var(--s)) calc(40px * var(--s)) calc(64px * var(--s)); background: linear-gradient(rgba(0, 0, 0, 0.8), transparent); }
#cd-trailer .cd-eyebrow { font-size: calc(12px * var(--s)); font-weight: 800; letter-spacing: .1em; text-transform: uppercase; color: #F47521; line-height: 1.3; }
#cd-trailer .cd-title { margin-top: calc(4px * var(--s)); font-size: calc(24px * var(--s)); font-weight: 800; line-height: 1.25; color: #fff;
  display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
#cd-trailer .cd-bottom { padding: calc(64px * var(--s)) calc(40px * var(--s)) calc(28px * var(--s)); background: linear-gradient(transparent, rgba(0, 0, 0, 0.85)); }
#cd-trailer .cd-row { display: flex; align-items: center; gap: calc(16px * var(--s)); }
#cd-trailer .cd-play { width: calc(24px * var(--s)); height: calc(24px * var(--s)); flex: 0 0 calc(24px * var(--s)); display: inline-flex; align-items: center; justify-content: center; color: #fff; }
#cd-trailer .cd-play svg { width: calc(22px * var(--s)); height: calc(22px * var(--s)); display: block; fill: currentColor; }
#cd-trailer .cd-bar-hit { flex: 1; padding: calc(10px * var(--s)) 0; display: flex; align-items: center; position: relative; }
#cd-trailer .cd-bar { position: relative; width: 100%; height: calc(6px * var(--s)); border-radius: 9999px; background: rgba(255, 255, 255, 0.25); overflow: hidden; transition: height .12s; }
#cd-trailer.cd-scrubbing .cd-bar { height: calc(9px * var(--s)); }
#cd-trailer .cd-buf { position: absolute; inset: 0 auto 0 0; width: 0; background: rgba(255, 255, 255, 0.30); }
#cd-trailer .cd-fill { position: absolute; inset: 0 auto 0 0; width: 0; background: #F47521; z-index: 1; }
#cd-trailer .cd-segs { position: absolute; inset: 0; z-index: 2; pointer-events: none; }
#cd-trailer .cd-seg { position: absolute; top: 0; bottom: 0; box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.45); opacity: 0.9; }
#cd-trailer .cd-thumb { position: absolute; top: 50%; left: 0; width: calc(14px * var(--s)); height: calc(14px * var(--s)); border-radius: 9999px;
  background: #F47521; box-shadow: 0 0 0 calc(2px * var(--s)) rgba(0, 0, 0, 0.55); transform: translate(-50%, -50%) scale(0);
  transition: transform .12s; z-index: 3; pointer-events: none; }
#cd-trailer.cd-scrubbing .cd-thumb { transform: translate(-50%, -50%) scale(1); }
#cd-trailer .cd-time { font: 600 calc(14px * var(--s))/1.3 ui-monospace, monospace; color: rgba(255, 255, 255, 0.8); white-space: nowrap; }
#cd-trailer .cd-foot { display: flex; align-items: center; justify-content: space-between; gap: calc(16px * var(--s)); margin-top: calc(14px * var(--s)); }
#cd-trailer .cd-hints { display: flex; align-items: center; gap: calc(24px * var(--s)); font-size: calc(14px * var(--s)); font-weight: 600; color: rgba(255, 255, 255, 0.7); line-height: 1.2; }
#cd-trailer .cd-hints > span { display: inline-flex; align-items: center; gap: calc(8px * var(--s)); }
#cd-trailer .cd-hints i { font-style: normal; }
#cd-trailer .cd-hints b { display: inline-grid; place-items: center; min-width: calc(20px * var(--s)); height: calc(20px * var(--s)); padding: 0 calc(5px * var(--s));
  border-radius: 9999px; background: #fff; color: #000; font-size: calc(11px * var(--s)); font-weight: 900; line-height: 1; }
#cd-trailer .cd-hints b.cd-key-wide { border-radius: calc(6px * var(--s)); padding: 0 calc(6px * var(--s)); }
#cd-trailer .cd-seg-pill { display: none; align-items: center; gap: calc(7px * var(--s)); padding: calc(4px * var(--s)) calc(12px * var(--s)); border-radius: 9999px;
  background: rgba(20, 21, 25, 0.85); border: 1px solid rgba(255, 255, 255, 0.14); font-size: calc(12px * var(--s)); font-weight: 700; color: rgba(255, 255, 255, 0.9); }
#cd-trailer .cd-seg-pill.cd-on { display: inline-flex; }
#cd-trailer .cd-seg-dot { width: calc(8px * var(--s)); height: calc(8px * var(--s)); border-radius: 9999px; flex: 0 0 calc(8px * var(--s)); }
#cd-trailer .cd-lock-pill { display: none; align-items: center; padding: calc(4px * var(--s)) calc(12px * var(--s)); border-radius: 9999px;
  background: rgba(20, 21, 25, 0.88); border: 1px solid rgba(251, 191, 36, 0.35); font-size: calc(12px * var(--s)); font-weight: 700; color: #fcd34d; }
#cd-trailer .cd-lock-pill.cd-on { display: inline-flex; }
`

/** The overlay script for one trailer; falls back to `title`/`channel` until YouTube's player reports the live video title & channel. */
export function trailerUiScript(title: string, channel = '', uiScale = 1.5): string {
  const safeScale = Number.isFinite(uiScale) && uiScale > 0 ? Number(uiScale.toFixed(2)) : 1.5
  return `(() => {
  if (window.__cdTrailer) return
  // Built with DOM calls: YouTube's pages enforce Trusted Types, so assigning innerHTML would throw.
  const SVG_NS = 'http://www.w3.org/2000/svg'
  const el = (tag, cls, text, parent) => {
    const n = document.createElement(tag)
    if (cls) n.className = cls
    if (text) n.textContent = text
    if (parent) parent.appendChild(n)
    return n
  }
  const makeIcon = (d) => {
    const svg = document.createElementNS(SVG_NS, 'svg')
    svg.setAttribute('viewBox', '0 0 24 24')
    const path = document.createElementNS(SVG_NS, 'path')
    path.setAttribute('d', d)
    svg.appendChild(path)
    return svg
  }
  const playSvg = makeIcon('M8 5v14l11-7z')
  const pauseSvg = makeIcon('M6 5h4v14H6zM14 5h4v14h-4z')

  const fallbackTitle = ${JSON.stringify(title)}
  const fallbackChannel = ${JSON.stringify(channel)}
  const closeSignal = ${JSON.stringify(TRAILER_CLOSE_SIGNAL)}
  const eventPrefix = ${JSON.stringify(TRAILER_EVENT_PREFIX)}
  const emitEvent = (ev) => {
    try { console.log(eventPrefix + JSON.stringify(ev)) } catch {}
  }

  const root = el('div')
  root.id = 'cd-trailer'
  root.style.setProperty('--s', String(${safeScale}))
  window.__cdTrailerScale = (s) => {
    const n = Number(s)
    if (Number.isFinite(n) && n > 0) root.style.setProperty('--s', String(n))
  }
  const spinWrap = el('div', 'cd-spin-wrap cd-loading', '', root)
  el('div', 'cd-spin', '', spinWrap)
  const top = el('div', 'cd-top', '', root)
  const eyebrowEl = el('div', 'cd-eyebrow', fallbackChannel ? 'Trailer \\u00b7 ' + fallbackChannel : 'Trailer', top)
  const titleEl = el('div', 'cd-title', fallbackTitle, top)
  const bottom = el('div', 'cd-bottom', '', root)
  const row = el('div', 'cd-row', '', bottom)
  const playBtn = el('span', 'cd-play', '', row)
  playBtn.appendChild(pauseSvg)
  const barHit = el('div', 'cd-bar-hit', '', row)
  const barEl = el('div', 'cd-bar', '', barHit)
  const bufEl = el('div', 'cd-buf', '', barEl)
  const fillEl = el('div', 'cd-fill', '', barEl)
  const segsEl = el('div', 'cd-segs', '', barEl)
  const thumbEl = el('div', 'cd-thumb', '', barHit)
  const timeEl = el('span', 'cd-time', '', row)
  const foot = el('div', 'cd-foot', '', bottom)
  const hints = el('div', 'cd-hints', '', foot)
  const hint = (key, label) => { const h = el('span', '', '', hints); if (key) el('b', '', key, h); return el('i', '', label, h) }
  const actEl = hint('A', 'Pause')
  actEl.className = 'cd-act'
  hint('', '\\u25c0 \\u25b6 5s')
  const ccHintWrap = el('span', '', '', hints)
  ccHintWrap.style.display = 'none'
  el('b', '', 'X', ccHintWrap)
  const ccEl = el('i', '', 'CC: Off', ccHintWrap)
  ccHintWrap.addEventListener('click', (e) => { e.stopPropagation(); window.__cdTrailer('captions') })
  hint('B', 'Close')
  const segPill = el('span', 'cd-seg-pill', '', foot)
  const segDot = el('span', 'cd-seg-dot', '', segPill)
  const segText = el('span', '', '', segPill)
  const lockPill = el('span', 'cd-lock-pill', 'Host-only controls', foot)
  document.documentElement.appendChild(root)

  const video = () => document.querySelector('video')
  const player = () => document.getElementById('movie_player')
  const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') }
  let hideTimer = 0
  let showingPause = true

  // Reactive debounced scrubbing: UI moves immediately on every tap/hold; movie_player.seekTo
  // fires once ~200ms after the user stops scrubbing so YouTube's MSE decoder never gets flooded.
  let scrubTarget = null
  let scrubTimer = 0
  let seekingUntil = 0
  let seekExpected = null
  let adMuted = false
  let segments = []
  let renderedSegDur = 0
  let locked = false
  let lockNoticeTimer = 0
  let pendingApply = null
  let suppressAutoPlay = false
  let readyEmitted = false
  let readyWasPaused = false
  let hasStartedPlaying = false
  let wasEnded = false

  const flashLocked = () => {
    lockPill.classList.add('cd-on')
    clearTimeout(lockNoticeTimer)
    lockNoticeTimer = setTimeout(() => lockPill.classList.remove('cd-on'), 2200)
    emitEvent({ type: 'blocked' })
  }

  window.__cdTrailerLock = (v) => {
    locked = !!v
    if (!locked) {
      clearTimeout(lockNoticeTimer)
      lockPill.classList.remove('cd-on')
    }
  }

  const getDuration = () => {
    const p = player(), v = video()
    const d = (p && typeof p.getDuration === 'function') ? Number(p.getDuration()) : (v ? Number(v.duration) : 0)
    return Number.isFinite(d) && d > 0 ? d : 0
  }

  const getTime = () => {
    const p = player(), v = video()
    const t = (p && typeof p.getCurrentTime === 'function') ? Number(p.getCurrentTime()) : (v ? Number(v.currentTime) : 0)
    return Number.isFinite(t) && t >= 0 ? t : 0
  }

  const getBufferedEnd = () => {
    const p = player(), v = video()
    const dur = getDuration()
    if (p && typeof p.getVideoLoadedFraction === 'function' && dur > 0) {
      const f = Number(p.getVideoLoadedFraction())
      if (Number.isFinite(f) && f >= 0) return Math.min(dur, f * dur)
    }
    if (v && v.buffered && v.buffered.length) {
      try { return v.buffered.end(v.buffered.length - 1) } catch {}
    }
    return 0
  }

  const getPlaybackFlags = () => {
    const p = player(), v = video()
    const st = (p && typeof p.getPlayerState === 'function') ? p.getPlayerState() : -1
    const ended = st === 0 || (!!v && v.ended)
    // The video element knows: after a seek while paused YouTube still reports 3 (buffering), and A paused again.
    const paused = !ended && (v ? v.paused : st === 2)
    const playing = !ended && !paused && (st === 1 || st === 3 || (st === -1 && !!v && !v.paused))
    const buffering =
      !ended &&
      !paused &&
      (st === -1 || st === 3 || st === 5 || !v || v.readyState < 3 || (seekExpected !== null && Date.now() < seekingUntil))
    return { playing, paused, ended, buffering, st }
  }

  // A seek into YouTube's last moment ends the video at once, often on a black frame it never loaded; stop short of it.
  const lastSeekable = (dur) => Math.max(0, dur > 6 ? dur - 3 : dur - 0.5)

  const commitSeek = (sec, fromUser = false) => {
    clearTimeout(scrubTimer)
    scrubTimer = 0
    const dur = getDuration()
    const next = Math.max(0, dur > 0 ? Math.min(lastSeekable(dur), sec) : sec)
    scrubTarget = null
    seekExpected = next
    seekingUntil = Date.now() + 1800
    root.classList.remove('cd-scrubbing')
    const p = player(), v = video()
    if (p && typeof p.seekTo === 'function') p.seekTo(next, true)
    else if (v) v.currentTime = next
    if (fromUser) {
      const f = getPlaybackFlags()
      emitEvent({ type: 'seek', t: next, dur, paused: f.paused || f.ended })
    }
    render()
  }

  const flushPendingApply = () => {
    if (!pendingApply) return
    const p = player(), v = video()
    if (!p && !v) return
    const cmd = pendingApply
    const dur = getDuration()
    const canSeek = cmd.seekTo === undefined || dur > 0
    const nextPending = {}
    if (cmd.seekTo !== undefined) {
      if (canSeek) commitSeek(cmd.seekTo, false)
      else nextPending.seekTo = cmd.seekTo
    }
    if (cmd.play === true) {
      suppressAutoPlay = false
      if (p && typeof p.playVideo === 'function') p.playVideo()
      else if (v) v.play().catch(() => {})
    } else if (cmd.play === false) {
      suppressAutoPlay = true
      if (p && typeof p.pauseVideo === 'function') p.pauseVideo()
      else if (v) v.pause()
    }
    pendingApply = nextPending.seekTo !== undefined ? nextPending : null
  }

  const renderSegmentsOnBar = (dur) => {
    if (!dur || !segments.length) return
    if (Math.abs(dur - renderedSegDur) < 0.5 && segsEl.childElementCount === segments.length) return
    renderedSegDur = dur
    segsEl.replaceChildren()
    for (const s of segments) {
      if (s.start >= dur) continue
      const end = Math.min(s.end, dur)
      if (end <= s.start) continue
      const segNode = el('div', 'cd-seg', '', segsEl)
      segNode.style.left = (s.start / dur) * 100 + '%'
      segNode.style.width = Math.max(0.4, ((end - s.start) / dur) * 100) + '%'
      segNode.style.backgroundColor = s.color
    }
  }

  window.__cdTrailerSegments = (list) => {
    if (!Array.isArray(list)) return
    segments = list
    renderedSegDur = 0
    render()
  }

  // Smart captions: auto-enable ONLY manual English tracks (e.g. trailers without burned-in subs like Overgeared),
  // keep auto-generated (asr) captions off by default, and allow toggling any available caption track via X.
  let ccInitDone = false
  let ccEnabled = false
  let ccTracks = []
  let ccPreferred = null

  const readCaptionTracks = (p) => {
    const out = []
    const prTracks = p && typeof p.getPlayerResponse === 'function'
      ? p.getPlayerResponse()?.captions?.playerCaptionsTracklistRenderer?.captionTracks
      : null
    if (Array.isArray(prTracks) && prTracks.length) {
      for (const t of prTracks) {
        if (!t || !t.languageCode) continue
        out.push({ languageCode: String(t.languageCode), kind: t.kind ? String(t.kind) : '', vssId: t.vssId ? String(t.vssId) : '' })
      }
      return out
    }
    const optTracks = p && typeof p.getOption === 'function' ? p.getOption('captions', 'tracklist') : null
    if (Array.isArray(optTracks) && optTracks.length) {
      for (const t of optTracks) {
        if (!t || !t.languageCode) continue
        out.push({ languageCode: String(t.languageCode), kind: t.kind ? String(t.kind) : '', vssId: t.vss_id ? String(t.vss_id) : '' })
      }
    }
    return out
  }

  const setTrackOnce = (p, lang) => {
    try {
      if (typeof p.loadModule === 'function') p.loadModule('captions')
      if (typeof p.setOption === 'function') p.setOption('captions', 'track', { languageCode: lang })
    } catch {}
  }

  let ccRetryTimers = []
  const applyCaptions = (enable) => {
    const p = player()
    ccEnabled = !!enable
    for (const id of ccRetryTimers) clearTimeout(id)
    ccRetryTimers = []
    document.documentElement.classList.toggle('cd-cc-on', ccEnabled)
    ccEl.textContent = ccEnabled ? 'CC: On' : 'CC: Off'
    if (!p) return
    try {
      if (ccEnabled && ccPreferred) {
        const lang = ccPreferred.languageCode
        setTrackOnce(p, lang)
        // YouTube loads the captions module asynchronously when cc_load_policy=0; re-apply once loaded.
        for (const delay of [350, 1000]) {
          ccRetryTimers.push(setTimeout(() => {
            if (!ccEnabled) return
            const curP = player()
            if (curP) setTrackOnce(curP, lang)
          }, delay))
        }
      } else {
        // Never call unloadModule('captions') / unloadModule('cc'): in YouTube's SABR embed player,
        // unloading caption modules corrupts the MSE segment scheduler and stalls playback past 60s.
        if (typeof p.setOption === 'function') p.setOption('captions', 'track', {})
      }
    } catch {}
  }

  const syncCaptionsInit = (p) => {
    if (ccInitDone || !p) return
    const pr = typeof p.getPlayerResponse === 'function' ? p.getPlayerResponse() : null
    const tracks = readCaptionTracks(p)
    // Wait until playerResponse is available so we don't lock in an empty list before YouTube loads metadata.
    if (!pr && !tracks.length) return
    ccInitDone = true
    ccTracks = tracks
    const manualEn = tracks.find((t) => /^en(?:-|$)/i.test(t.languageCode) && t.kind !== 'asr')
    const anyEn = tracks.find((t) => /^en(?:-|$)/i.test(t.languageCode))
    ccPreferred = manualEn || anyEn || tracks[0] || null
    if (ccPreferred) {
      ccHintWrap.style.display = ''
    }
    // Auto-enable ONLY when a manual English subtitle track is present (not auto-generated ASR captions).
    applyCaptions(!!manualEn)
  }

  const updateMeta = () => {
    const p = player()
    syncCaptionsInit(p)
    const vd = (p && typeof p.getVideoData === 'function') ? p.getVideoData() : null
    const liveTitle = (vd && vd.title ? String(vd.title) : (document.title || '').replace(/\\s*-\\s*YouTube\\s*$/i, '')).trim()
    const liveAuthor = (vd && vd.author ? String(vd.author) : '').trim()
    const shownTitle = liveTitle || fallbackTitle
    const shownChannel = liveAuthor || fallbackChannel
    if (shownTitle && titleEl.textContent !== shownTitle) titleEl.textContent = shownTitle
    const eb = shownChannel ? 'Trailer \\u00b7 ' + shownChannel : 'Trailer'
    if (eyebrowEl.textContent !== eb) eyebrowEl.textContent = eb
  }

  const render = () => {
    const pAd = player(), vAd = video()
    if (pAd && (pAd.classList.contains('ad-showing') || pAd.classList.contains('ad-interrupting'))) {
      if (vAd) {
        try {
          if (!vAd.muted) { vAd.muted = true; adMuted = true }
          if (Number.isFinite(vAd.duration) && vAd.duration > 0 && vAd.currentTime < vAd.duration - 0.1) {
            vAd.currentTime = vAd.duration
          }
        } catch {}
      }
      const skipBtn = document.querySelector('.ytp-skip-ad-button, .ytp-ad-skip-button, .ytp-ad-skip-button-modern')
      if (skipBtn) try { skipBtn.click() } catch {}
    } else if (adMuted && vAd) {
      try { vAd.muted = false } catch {}
      adMuted = false
    }
    updateMeta()
    flushPendingApply()
    const { playing, paused, ended, buffering, st } = getPlaybackFlags()
    if (suppressAutoPlay && playing) {
      const pCur = player(), vCur = video()
      if (pCur && typeof pCur.pauseVideo === 'function') pCur.pauseVideo()
      else if (vCur) vCur.pause()
    }
    const dur = getDuration()
    const liveTime = getTime()
    if (seekExpected !== null && (Date.now() > seekingUntil || Math.abs(liveTime - seekExpected) < 1.5)) {
      seekExpected = null
    }
    if (!readyEmitted && (st === 1 || st === 2 || (dur > 0 && st !== -1))) {
      readyEmitted = true
      readyWasPaused = paused || ended
      if (playing) hasStartedPlaying = true
      emitEvent({ type: 'ready', t: seekExpected !== null ? seekExpected : liveTime, dur, paused: readyWasPaused, ended })
    } else if (readyEmitted && readyWasPaused && playing && !hasStartedPlaying && !suppressAutoPlay) {
      hasStartedPlaying = true
      readyWasPaused = false
      emitEvent({ type: 'ready', t: seekExpected !== null ? seekExpected : liveTime, dur, paused: false, ended: false })
    }
    if (ended && !wasEnded) {
      wasEnded = true
      emitEvent({ type: 'ended', t: dur || liveTime, dur })
    } else if (!ended) {
      wasEnded = false
    }
    const cur = scrubTarget !== null ? scrubTarget : (seekExpected !== null ? seekExpected : liveTime)
    const pct = dur > 0 ? Math.max(0, Math.min(100, (cur / dur) * 100)) : 0
    const bufPct = dur > 0 ? Math.max(0, Math.min(100, (getBufferedEnd() / dur) * 100)) : 0

    if (playing !== showingPause) {
      showingPause = playing
      playBtn.replaceChildren(playing ? pauseSvg : playSvg)
    }
    actEl.textContent = ended ? 'Replay' : playing ? 'Pause' : 'Play'
    bufEl.style.width = bufPct + '%'
    fillEl.style.width = pct + '%'
    thumbEl.style.left = pct + '%'
    timeEl.textContent = dur > 0 ? fmt(cur) + ' / ' + fmt(dur) : ''
    spinWrap.classList.toggle('cd-loading', buffering && scrubTarget === null)
    renderSegmentsOnBar(dur)

    const activeSeg = segments.find((s) => cur >= s.start && cur <= s.end)
    if (activeSeg) {
      segDot.style.backgroundColor = activeSeg.color
      segText.textContent = activeSeg.label
      segPill.classList.add('cd-on')
    } else {
      segPill.classList.remove('cd-on')
    }

    if (!playing || scrubTarget !== null) root.classList.remove('cd-hidden')
  }

  const show = () => {
    root.classList.remove('cd-hidden')
    clearTimeout(hideTimer)
    hideTimer = setTimeout(() => {
      if (scrubTarget === null && getPlaybackFlags().playing) root.classList.add('cd-hidden')
    }, 3000)
  }

  window.__cdTrailer = (cmd) => {
    const p = player(), v = video()
    if (locked && (cmd === 'toggle' || cmd === 'back' || cmd === 'forward')) {
      flashLocked()
      show()
      render()
      return
    }
    if (cmd === 'toggle') {
      suppressAutoPlay = false
      if (scrubTarget !== null) {
        commitSeek(scrubTarget, true)
      }
      const { playing, ended } = getPlaybackFlags()
      const dur = getDuration()
      const willPlay = ended || !playing
      if (p && typeof p.playVideo === 'function' && typeof p.pauseVideo === 'function') {
        if (ended) { seekExpected = 0; seekingUntil = Date.now() + 1200; p.seekTo?.(0, true); p.playVideo() }
        else if (playing) p.pauseVideo()
        else p.playVideo()
      } else if (v) {
        if (v.ended) v.currentTime = 0
        v.paused || v.ended ? v.play().catch(() => {}) : v.pause()
      }
      const at = ended ? 0 : (seekExpected !== null ? seekExpected : getTime())
      emitEvent({ type: willPlay ? 'play' : 'pause', t: at, dur })
    }
    if (cmd === 'back' || cmd === 'forward') {
      const dur = getDuration()
      const base = scrubTarget !== null ? scrubTarget : (seekExpected !== null ? seekExpected : getTime())
      const step = cmd === 'forward' ? 5 : -5
      scrubTarget = Math.max(0, dur > 0 ? Math.min(lastSeekable(dur), base + step) : base + step)
      root.classList.add('cd-scrubbing')
      clearTimeout(scrubTimer)
      scrubTimer = setTimeout(() => {
        if (scrubTarget !== null) commitSeek(scrubTarget, true)
      }, 200)
    }
    if (cmd === 'captions') {
      if (!ccInitDone) syncCaptionsInit(p)
      if (ccPreferred) applyCaptions(!ccEnabled)
    }
    show()
    render()
  }

  // Watch Together reads the trailer's position and drives it to follow the room (main.ts trailer:state / trailer:sync).
  window.__cdTrailerState = () => {
    const f = getPlaybackFlags()
    const t = scrubTarget !== null ? scrubTarget : (seekExpected !== null ? seekExpected : getTime())
    return { t, dur: getDuration(), paused: f.paused || f.ended, ended: f.ended, ready: readyEmitted }
  }
  window.__cdTrailerApply = (o) => {
    if (!o || typeof o !== 'object') return
    pendingApply = {
      play: typeof o.play === 'boolean' ? o.play : pendingApply?.play,
      seekTo: typeof o.seekTo === 'number' && Number.isFinite(o.seekTo) ? Math.max(0, o.seekTo) : pendingApply?.seekTo
    }
    flushPendingApply()
    render()
  }

  // Tap progress bar to seek immediately; tap anywhere else to play/pause.
  barHit.addEventListener('click', (e) => {
    e.stopPropagation()
    if (locked) {
      flashLocked()
      show()
      render()
      return
    }
    const dur = getDuration()
    if (dur <= 0) return
    const r = barEl.getBoundingClientRect()
    if (r.width <= 0) return
    const ratio = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width))
    commitSeek(ratio * dur, true)
    show()
    render()
  })
  root.addEventListener('click', () => window.__cdTrailer('toggle'))

  // Focus-gated gamepad poller with hold-to-repeat: seamlessly handles Deck input whenever this
  // WebContentsView holds focus (e.g. after tapping the touchscreen), without swallowing presses on focus changes.
  const prevBtn = new Map()
  let heldCmd = null
  let heldBtn = null
  let nextRepeatAt = 0
  let stickDir = 0
  let stickNextAt = 0
  let seeded = false
  const btnToCmd = (i) => {
    if (i === 0) return 'toggle'
    if (i === 1 || i === 9) return 'close'
    if (i === 2) return 'captions'
    if (i === 14 || i === 4 || i === 6) return 'back'
    if (i === 15 || i === 5 || i === 7) return 'forward'
    if (i === 12 || i === 13) return 'show'
    return null
  }
  const fire = (cmd) => {
    if (cmd === 'close') console.log(closeSignal)
    else window.__cdTrailer(cmd)
  }
  setInterval(() => {
    const pads = navigator.getGamepads ? navigator.getGamepads() : []
    if (!document.hasFocus()) {
      heldCmd = null
      heldBtn = null
      stickDir = 0
      // Keep prevBtn synced with current pressed state so gaining focus never drops or double-fires.
      for (const pad of pads) {
        if (!pad || !pad.connected) continue
        pad.buttons.forEach((b, i) => prevBtn.set(pad.index + ':' + i, !!b.pressed))
      }
      return
    }
    const now = performance.now()
    for (const pad of pads) {
      if (!pad || !pad.connected) continue
      if (!seeded) {
        pad.buttons.forEach((b, i) => prevBtn.set(pad.index + ':' + i, !!b.pressed))
        seeded = true
        return
      }
      pad.buttons.forEach((b, i) => {
        const key = pad.index + ':' + i
        const down = !!b.pressed
        const was = prevBtn.get(key) === true
        prevBtn.set(key, down)
        const cmd = btnToCmd(i)
        if (!cmd) return
        if (down && !was) {
          fire(cmd)
          if (cmd === 'back' || cmd === 'forward') {
            heldCmd = cmd
            heldBtn = key
            nextRepeatAt = now + 260
          }
        } else if (down && was && heldBtn === key && heldCmd && now >= nextRepeatAt) {
          fire(heldCmd)
          nextRepeatAt = now + 110
        } else if (!down && was && heldBtn === key) {
          heldCmd = null
          heldBtn = null
        }
      })
      if (!heldBtn) {
        const ax = pad.axes && pad.axes.length ? pad.axes[0] : 0
        if (ax < -0.55) {
          if (stickDir !== -1) { stickDir = -1; fire('back'); stickNextAt = now + 260 }
          else if (now >= stickNextAt) { fire('back'); stickNextAt = now + 110 }
        } else if (ax > 0.55) {
          if (stickDir !== 1) { stickDir = 1; fire('forward'); stickNextAt = now + 260 }
          else if (now >= stickNextAt) { fire('forward'); stickNextAt = now + 110 }
        } else if (Math.abs(ax) < 0.3) {
          stickDir = 0
        }
      }
    }
  }, 16)

  setInterval(render, 120)
  show()
  render()
})()`
}
