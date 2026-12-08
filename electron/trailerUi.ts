// Our own controls for the fullscreen trailer, injected into the sealed youtube-nocookie embed page (main.ts).
// YouTube's player keeps doing the streaming; its chrome is hidden and the <video> element is driven directly.
// Both the main window (commands.ts) and a focus-gated gamepad fallback here drive window.__cdTrailer(cmd),
// so Deck controls always respond even if the trailer view holds focus after a screen tap.

export const TRAILER_COMMANDS = ['toggle', 'back', 'forward', 'show'] as const
export type TrailerCommand = (typeof TRAILER_COMMANDS)[number]

export const TRAILER_CLOSE_SIGNAL = '__cd_trailer_close__'

export const TRAILER_CSS = `
/* Hide every sibling of #player (YouTube's #player-controls header, center pause button, "More videos"
   recommendations, YouTube logo, bottom sheets) and every layer inside #movie_player except video + captions. */
body > :not(#player),
#player > :not(#movie_player),
#movie_player > :not(.html5-video-container):not(.ytp-caption-window-container) {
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
#cd-trailer { position: fixed; inset: 0; z-index: 2147483647; font-family: system-ui, sans-serif; color: #fff;
  display: flex; flex-direction: column; justify-content: space-between; transition: opacity .25s; }
#cd-trailer.cd-hidden { opacity: 0; }
#cd-trailer .cd-top { padding: 28px 40px 60px; background: linear-gradient(#000d, #0000); }
#cd-trailer .cd-eyebrow { font-size: 12px; font-weight: 800; letter-spacing: .1em; text-transform: uppercase; color: #F47521; }
#cd-trailer .cd-title { margin-top: 4px; font-size: 22px; font-weight: 800; line-height: 1.25; }
#cd-trailer .cd-bottom { padding: 60px 40px 28px; background: linear-gradient(#0000, #000e); }
#cd-trailer .cd-row { display: flex; align-items: center; gap: 16px; }
#cd-trailer .cd-play { width: 28px; height: 28px; flex: 0 0 28px; display: inline-flex; align-items: center; justify-content: center; color: #fff; }
#cd-trailer .cd-play svg { width: 22px; height: 22px; display: block; fill: currentColor; }
#cd-trailer .cd-bar-hit { flex: 1; padding: 10px 0; display: flex; align-items: center; }
#cd-trailer .cd-bar { width: 100%; height: 5px; border-radius: 3px; background: #ffffff40; overflow: hidden; }
#cd-trailer .cd-fill { height: 100%; width: 0; background: #F47521; }
#cd-trailer .cd-time { font: 600 14px ui-monospace, monospace; color: #ffffffcc; white-space: nowrap; }
#cd-trailer .cd-hints { display: flex; gap: 22px; margin-top: 10px; font-size: 14px; font-weight: 600; color: #ffffffb0; }
#cd-trailer .cd-hints i { font-style: normal; }
#cd-trailer .cd-hints b { display: inline-grid; place-items: center; min-width: 22px; height: 22px; padding: 0 6px;
  margin-right: 6px; border-radius: 11px; background: #fff; color: #000; font-size: 12px; }
`

/** The overlay script for one trailer; falls back to `title`/`channel` until YouTube's player reports the live video title & channel. */
export function trailerUiScript(title: string, channel = ''): string {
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

  const root = el('div')
  root.id = 'cd-trailer'
  const top = el('div', 'cd-top', '', root)
  const eyebrowEl = el('div', 'cd-eyebrow', fallbackChannel ? 'Trailer \\u00b7 ' + fallbackChannel : 'Trailer', top)
  const titleEl = el('div', 'cd-title', fallbackTitle, top)
  const bottom = el('div', 'cd-bottom', '', root)
  const row = el('div', 'cd-row', '', bottom)
  const playBtn = el('span', 'cd-play', '', row)
  playBtn.appendChild(pauseSvg)
  const barHit = el('div', 'cd-bar-hit', '', row)
  const barEl = el('div', 'cd-bar', '', barHit)
  const fillEl = el('div', 'cd-fill', '', barEl)
  const timeEl = el('span', 'cd-time', '', row)
  const hints = el('div', 'cd-hints', '', bottom)
  const hint = (key, label) => { const h = el('span', '', '', hints); el('b', '', key, h); return el('i', '', label, h) }
  const actEl = hint('A', 'Pause')
  actEl.className = 'cd-act'
  hint('\\u25c0 \\u25b6', '10s')
  hint('B', 'Close')
  document.documentElement.appendChild(root)

  const video = () => document.querySelector('video')
  const player = () => document.getElementById('movie_player')
  const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') }
  let hideTimer = 0
  let showingPause = true
  let pendingSeek = null
  let pendingAt = 0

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

  const getPlaybackFlags = () => {
    const p = player(), v = video()
    const st = (p && typeof p.getPlayerState === 'function') ? p.getPlayerState() : -1
    const ended = st === 0 || (!!v && v.ended)
    const playing = !ended && (st !== -1 ? (st === 1 || st === 3) : (!!v && !v.paused))
    return { playing, ended }
  }

  // Always seek via YouTube's movie_player.seekTo so its MSE scheduler fetches unbuffered chunks.
  const seekTo = (sec) => {
    const dur = getDuration()
    const next = Math.max(0, dur > 0 ? Math.min(dur - 0.5, sec) : sec)
    pendingSeek = next
    pendingAt = Date.now()
    const p = player(), v = video()
    if (p && typeof p.seekTo === 'function') p.seekTo(next, true)
    else if (v) v.currentTime = next
    return next
  }

  const updateMeta = () => {
    const p = player()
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
    updateMeta()
    const { playing, ended } = getPlaybackFlags()
    const dur = getDuration()
    const liveTime = getTime()
    if (pendingSeek !== null && (Date.now() - pendingAt > 900 || Math.abs(liveTime - pendingSeek) < 2)) {
      pendingSeek = null
    }
    const cur = pendingSeek !== null ? pendingSeek : liveTime
    if (playing !== showingPause) {
      showingPause = playing
      playBtn.replaceChildren(playing ? pauseSvg : playSvg)
    }
    actEl.textContent = ended ? 'Replay' : playing ? 'Pause' : 'Play'
    fillEl.style.width = dur > 0 ? (cur / dur) * 100 + '%' : '0'
    timeEl.textContent = dur > 0 ? fmt(cur) + ' / ' + fmt(dur) : ''
    if (!playing) root.classList.remove('cd-hidden') // paused or finished: controls stay up
  }

  const show = () => {
    root.classList.remove('cd-hidden')
    clearTimeout(hideTimer)
    hideTimer = setTimeout(() => { if (getPlaybackFlags().playing) root.classList.add('cd-hidden') }, 3000)
  }

  window.__cdTrailer = (cmd) => {
    const p = player(), v = video()
    if (cmd === 'toggle') {
      const { playing, ended } = getPlaybackFlags()
      pendingSeek = null
      if (p && typeof p.playVideo === 'function' && typeof p.pauseVideo === 'function') {
        if (ended) { p.seekTo?.(0, true); p.playVideo() }
        else if (playing) p.pauseVideo()
        else p.playVideo()
      } else if (v) {
        if (v.ended) v.currentTime = 0
        v.paused || v.ended ? v.play().catch(() => {}) : v.pause()
      }
    }
    if (cmd === 'back' || cmd === 'forward') {
      const base = pendingSeek !== null && Date.now() - pendingAt <= 900 ? pendingSeek : getTime()
      seekTo(base + (cmd === 'forward' ? 10 : -10))
    }
    show()
    render()
  }

  // Tap progress bar to seek; tap anywhere else to play/pause.
  barHit.addEventListener('click', (e) => {
    e.stopPropagation()
    const dur = getDuration()
    if (dur <= 0) return
    const r = barEl.getBoundingClientRect()
    if (r.width <= 0) return
    const ratio = Math.max(0, Math.min(1, (e.clientX - r.left) / r.width))
    seekTo(ratio * dur)
    show()
    render()
  })
  root.addEventListener('click', () => window.__cdTrailer('toggle'))

  // Focus-gated gamepad fallback: if this WebContentsView holds focus (e.g. on Steam Deck/gamescope
  // or after a touchscreen tap), Chromium delivers gamepads here instead of the main window.
  const prevBtn = new Map()
  let stickDir = 0
  let seeded = false
  setInterval(() => {
    if (!document.hasFocus()) { seeded = false; prevBtn.clear(); stickDir = 0; return }
    const pads = navigator.getGamepads ? navigator.getGamepads() : []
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
        if (!down || was) return
        if (i === 0) window.__cdTrailer('toggle')
        else if (i === 1 || i === 9) console.log(closeSignal)
        else if (i === 14 || i === 4 || i === 6) window.__cdTrailer('back')
        else if (i === 15 || i === 5 || i === 7) window.__cdTrailer('forward')
        else if (i === 12 || i === 13) window.__cdTrailer('show')
      })
      const ax = pad.axes && pad.axes.length ? pad.axes[0] : 0
      if (ax < -0.55 && stickDir !== -1) { stickDir = -1; window.__cdTrailer('back') }
      else if (ax > 0.55 && stickDir !== 1) { stickDir = 1; window.__cdTrailer('forward') }
      else if (Math.abs(ax) < 0.3) stickDir = 0
    }
  }, 16)

  setInterval(render, 250)
  show()
  render()
})()`
}
