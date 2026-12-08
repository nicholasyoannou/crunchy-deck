// Our own controls for the fullscreen trailer, injected into the sealed youtube-nocookie embed page (main.ts).
// YouTube's player keeps doing the streaming; its chrome is hidden and the <video> element is driven directly.
// The app keeps the controller: it forwards commands here through window.__cdTrailer(cmd).

export const TRAILER_COMMANDS = ['toggle', 'back', 'forward', 'show'] as const
export type TrailerCommand = (typeof TRAILER_COMMANDS)[number]

export const TRAILER_CSS = `
/* Only the picture (and any captions) of YouTube's player: every other layer of its chrome is hidden. */
#movie_player > :not(.html5-video-container):not(.ytp-caption-window-container) { display: none !important; }
#cd-trailer { position: fixed; inset: 0; z-index: 2147483647; font-family: system-ui, sans-serif; color: #fff;
  display: flex; flex-direction: column; justify-content: space-between; transition: opacity .25s; }
#cd-trailer.cd-hidden { opacity: 0; }
#cd-trailer .cd-top { padding: 28px 40px 60px; background: linear-gradient(#000c, #0000); }
#cd-trailer .cd-eyebrow { font-size: 12px; font-weight: 800; letter-spacing: .1em; text-transform: uppercase; color: #F47521; }
#cd-trailer .cd-title { margin-top: 4px; font-size: 22px; font-weight: 800; }
#cd-trailer .cd-bottom { padding: 60px 40px 28px; background: linear-gradient(#0000, #000d); }
#cd-trailer .cd-row { display: flex; align-items: center; gap: 16px; }
#cd-trailer .cd-play { width: 22px; font-size: 20px; text-align: center; }
#cd-trailer .cd-bar { flex: 1; height: 5px; border-radius: 3px; background: #ffffff40; overflow: hidden; }
#cd-trailer .cd-fill { height: 100%; width: 0; background: #F47521; }
#cd-trailer .cd-time { font: 600 14px ui-monospace, monospace; color: #ffffffcc; }
#cd-trailer .cd-hints { display: flex; gap: 22px; margin-top: 14px; font-size: 14px; font-weight: 600; color: #ffffffb0; }
#cd-trailer .cd-hints i { font-style: normal; }
#cd-trailer .cd-hints b { display: inline-grid; place-items: center; min-width: 22px; height: 22px; padding: 0 5px;
  margin-right: 6px; border-radius: 11px; background: #fff; color: #000; font-size: 12px; }
`

/** The overlay script for one trailer; `title` is shown top-left. Safe to run twice (it keeps the first). */
export function trailerUiScript(title: string): string {
  return `(() => {
  if (window.__cdTrailer) return
  // Built with DOM calls: YouTube's pages enforce Trusted Types, so assigning innerHTML would throw.
  const el = (tag, cls, text, parent) => {
    const n = document.createElement(tag)
    if (cls) n.className = cls
    if (text) n.textContent = text
    if (parent) parent.appendChild(n)
    return n
  }
  const root = el('div')
  root.id = 'cd-trailer'
  const top = el('div', 'cd-top', '', root)
  el('div', 'cd-eyebrow', 'Trailer', top)
  el('div', 'cd-title', ${JSON.stringify(title)}, top)
  const bottom = el('div', 'cd-bottom', '', root)
  const row = el('div', 'cd-row', '', bottom)
  el('span', 'cd-play', '', row)
  el('div', 'cd-fill', '', el('div', 'cd-bar', '', row))
  el('span', 'cd-time', '', row)
  const hints = el('div', 'cd-hints', '', bottom)
  const hint = (key, label) => { const h = el('span', '', '', hints); el('b', '', key, h); return el('i', '', label, h) }
  hint('A', '').className = 'cd-act'
  hint('◀ ▶', '10s')
  hint('B', 'Close')
  document.documentElement.appendChild(root)
  const q = (s) => root.querySelector(s)
  const video = () => document.querySelector('video')
  const fmt = (s) => { s = Math.max(0, Math.floor(s || 0)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0') }
  let hideTimer = 0
  const render = () => {
    const v = video()
    const playing = !!v && !v.paused && !v.ended
    q('.cd-play').textContent = playing ? '\\u275A\\u275A' : '\\u25B6'
    q('.cd-act').textContent = v && v.ended ? 'Replay' : playing ? 'Pause' : 'Play'
    q('.cd-fill').style.width = v && v.duration ? (v.currentTime / v.duration) * 100 + '%' : '0'
    q('.cd-time').textContent = v ? fmt(v.currentTime) + ' / ' + fmt(v.duration) : ''
    if (!playing) root.classList.remove('cd-hidden') // paused or finished: controls stay up
  }
  const show = () => {
    root.classList.remove('cd-hidden')
    clearTimeout(hideTimer)
    hideTimer = setTimeout(() => { const v = video(); if (v && !v.paused) root.classList.add('cd-hidden') }, 3000)
  }
  window.__cdTrailer = (cmd) => {
    const v = video()
    if (v && cmd === 'toggle') { if (v.ended) v.currentTime = 0; v.paused || v.ended ? v.play() : v.pause() }
    if (v && cmd === 'back') v.currentTime = Math.max(0, v.currentTime - 10)
    if (v && cmd === 'forward' && v.duration) v.currentTime = Math.min(v.duration - 0.5, v.currentTime + 10)
    show()
    render()
  }
  root.addEventListener('click', () => window.__cdTrailer('toggle')) // touch: tap to play/pause
  setInterval(render, 250)
  show()
  render()
})()`
}
