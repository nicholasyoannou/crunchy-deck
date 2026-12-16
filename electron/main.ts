import { app, BrowserWindow, WebContentsView, components, session, ipcMain, protocol, screen, shell } from 'electron'
import { spawn } from 'node:child_process'
import path from 'node:path'
import http from 'node:http'
import dns from 'node:dns'
import { createWriteStream, readFileSync, existsSync, renameSync, rmSync, statSync, type WriteStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import {
  TRAILER_COMMANDS,
  TRAILER_CSS,
  TRAILER_CLOSE_SIGNAL,
  parseTrailerEvent,
  trailerUiScript,
  type TrailerCommand
} from './trailerUi.js'
import { fetchSponsorBlockSegments, type TrailerSegment } from './cr/sponsorBlock.js'

// Prefer IPv4: the Steam runtime / gamescope network namespace often has broken IPv6, so Node's default
// "try IPv6 first" makes every auth/profiles/home request stall on a timeout -> minute-long launches.
dns.setDefaultResultOrder('ipv4first')
import { registerIpc } from './ipc.js'
import { initUpdater } from './updater.js'
import { initDownloads, OFFLINE_PROTOCOL, resetDownloadsState } from './downloads.js'
import { logout } from './cr/auth.js'
import { initWatchTogetherLan } from './watchTogetherLan.js'
import { initProximityWifi } from './proximityWifi.js'
import { initSyncQueue, flushSyncQueue } from './cr/syncQueue.js'
import { pushPlayheadNow } from './cr/stream.js'
import { pushTrackerEpisodeNow } from './cr/trackers.js'
import { CR } from './cr/client.js'
import { rewriteRendererRequestHeaders } from './cr/requestHeaders.js'

const isDev = !app.isPackaged && !!process.env.ELECTRON_RENDERER_URL

// Refuse remote-debugging / Node-inspector switches on packaged builds (Electron fuses do not
// cover Chromium's `--remote-debugging-port` / `-remote-debugging-port` switches).
if (
  app.isPackaged &&
  (app.commandLine.hasSwitch('remote-debugging-port') ||
    app.commandLine.hasSwitch('remote-debugging-pipe') ||
    app.commandLine.hasSwitch('inspect') ||
    app.commandLine.hasSwitch('inspect-brk') ||
    app.commandLine.hasSwitch('inspect-port') ||
    process.argv.some((arg) => /^-{1,2}(remote-debugging-(port|pipe)|inspect(-brk|-port)?)(=|$)/i.test(arg)))
) {
  app.exit(1)
}

// Register the in-process offline media scheme before app ready so <video> Range streaming and
// encrypted WebVTT/thumbnail fetches stay purely inside Electron with zero listening TCP ports.
protocol.registerSchemesAsPrivileged([
  {
    scheme: OFFLINE_PROTOCOL,
    privileges: {
      standard: true,
      secure: true,
      corsEnabled: true,
      supportFetchAPI: true,
      stream: true
    }
  }
])

// Boot timing — surfaces where launch time goes (Steam reports ~1min sometimes). T0 ≈ main start.
const T0 = Date.now()
const boot = (stage: string) => console.log(`[boot] ${stage} +${Date.now() - T0}ms`)

// Gaming Mode runs under gamescope; Desktop Mode is plain KDE Wayland. Detect it once — the two fixes
// below are needed ONLY under gamescope and actively BREAK the Desktop launch (blank window).
const onGamescope = !!(
  process.env.GAMESCOPE_WAYLAND_DISPLAY ||
  /gamescope/i.test(process.env.XDG_CURRENT_DESKTOP ?? '') ||
  /gamescope/i.test(process.env.XDG_SESSION_DESKTOP ?? '')
)

// Capture Chromium/GPU-process failures too. These can occur before the JS logger is installed and are
// otherwise invisible when Steam starts the packaged app without a terminal.
app.commandLine.appendSwitch('enable-logging', 'file')
// Allow trailer embeds to autoplay without a gesture.
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required')

// Steam Gaming Mode is an XWayland client inside gamescope. Electron 38+ may auto-select native Wayland,
// which is a materially different compositor path from Desktop Mode and can produce a black window or
// renderer exit. Keep Gaming Mode on the mature XWayland path; Desktop Mode keeps Electron's automatic
// platform selection. No 'no-sandbox' switch here: set this late it reaches the main process but not
// Chromium's already-running sandboxed zygotes, and that half-sandboxed state left the window black.
if (onGamescope) app.commandLine.appendSwitch('ozone-platform', 'x11')

// Valve's im-steam.so (GTK_IM_MODULE=Steam) blindly spawns `steam -if-running steam://open/keyboard`
// on every Chromium GtkIMContext focus_in — including focus transitions when leaving/unmounting an
// input — causing the Steam OSK to reopen right after dismissal. Switch Chromium to GTK's built-in
// simple IM context and summon the Steam keyboard explicitly on genuine text-input focus instead.
if (onGamescope && process.env.GTK_IM_MODULE === 'Steam') {
  process.env.GTK_IM_MODULE = 'gtk-im-context-simple'
}

// Keep the normal accelerated compositor under gamescope. Disabling it changes video/compositing behavior
// and has caused black windows on Deck-class systems. CR_NO_GPU remains an explicit recovery switch, while
// CR_GL=<gl|gles|vulkan> lets diagnostics select a specific ANGLE backend. Must run before app ready.
function tuneGpuForGamescope() {
  const env = process.env
  if (env.CR_GL) {
    app.commandLine.appendSwitch('use-gl', 'angle')
    app.commandLine.appendSwitch('use-angle', env.CR_GL) // experiment with a real backend (e.g. vulkan)
    app.commandLine.appendSwitch('disable-gpu-sandbox')
  } else if (env.CR_NO_GPU) {
    app.disableHardwareAcceleration()
  }
}
tuneGpuForGamescope()

// The UI is laid out at a desktop 16px-root baseline, but the Steam Deck panel is 1280x800 on a
// dense 7" screen — at DPR 1 every CSS px is one tiny physical px, so the whole UI reads as
// minuscule held-in-hand. Apply a page zoom so text/cards/video all scale up crisply (zoom also
// multiplies devicePixelRatio, so images stay sharp). The zoom is 1.5 at the Deck's 800px height and
// scales linearly with the display height, so bigger screens (docked TV, Steam Machine) keep the same
// layout instead of shrinking it. Gaming Mode's gamescope X screen stays 1280x800 even when docked
// (unless the shortcut's Steam "Game Resolution" is raised), so there it remains 1.5. Tunable via
// CR_UI_SCALE, which overrides the calculation.
function calculateUiScale(win?: BrowserWindow): number {
  const envScale = Number(process.env.CR_UI_SCALE)
  if (Number.isFinite(envScale) && envScale > 0) return envScale

  try {
    const display = win ? screen.getDisplayMatching(win.getBounds()) : screen.getPrimaryDisplay()
    const { height } = display.bounds
    // Baseline ratio: 800p baseline -> scale 1.5. Scales linearly with screen height.
    const calculatedScale = (height / 800) * 1.5
    return Math.max(1.0, Math.min(Number(calculatedScale.toFixed(2)), 4.0))
  } catch {
    return 1.5 // the Deck baseline, if the display can't be queried
  }
}

// Mirror console output to a size-capped rotating log file using an async write stream so
// packaged builds stay debuggable without blocking the main event loop on disk I/O.
const MAX_LOG_BYTES = 1024 * 1024
function installFileLogger() {
  try {
    const logPath = path.join(app.getPath('userData'), 'app.log')
    const rotate = () => {
      try {
        if (existsSync(logPath) && statSync(logPath).size >= MAX_LOG_BYTES) {
          renameSync(logPath, `${logPath}.old`)
        }
      } catch {
        /* ignore */
      }
    }
    rotate()
    let stream: WriteStream = createWriteStream(logPath, { flags: 'a' })
    stream.on('error', () => {})
    let written = 0
    try {
      written = existsSync(logPath) ? statSync(logPath).size : 0
    } catch {
      written = 0
    }
    const orig = console.log.bind(console)
    const write = (...a: any[]) => {
      orig(...a)
      try {
        const line = a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ') + '\n'
        written += Buffer.byteLength(line)
        if (written > MAX_LOG_BYTES * 2) {
          stream.end()
          rotate()
          stream = createWriteStream(logPath, { flags: 'a' })
          stream.on('error', () => {})
          written = Buffer.byteLength(line)
        }
        stream.write(line)
      } catch {
        /* ignore */
      }
    }
    console.log = write
    console.error = write
    app.once('will-quit', () => {
      try {
        stream.end()
      } catch {
        /* ignore */
      }
    })
  } catch {
    /* ignore */
  }
}

// Serve the built SvelteKit SPA over localhost. We can't use file:// because the adapter-static
// fallback emits absolute (/_app/...) asset URLs; an HTTP origin also gives the SPA client router
// a real base + lets unknown routes fall back to index.html.
const MIME: Record<string, string> = {
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.css': 'text/css',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json'
}

// Fixed loopback port for the bundled SPA so the origin (and its localStorage) is stable across launches.
const STABLE_PORT = 43547
function serveStatic(dir: string): Promise<number> {
  // Cache built SPA assets in memory after first read so route transitions never stall on disk I/O.
  const cache = new Map<string, { data: Buffer; mime: string; immutable: boolean }>()
  const server = http.createServer((req, res) => {
    let pathname = '/'
    try {
      pathname = decodeURIComponent(new URL(req.url || '/', 'http://localhost').pathname)
    } catch {
      /* default */
    }
    const respond = (entry: { data: Buffer; mime: string; immutable: boolean }) => {
      res.writeHead(200, {
        'Content-Type': entry.mime,
        'Content-Length': entry.data.length,
        'Cache-Control': entry.immutable ? 'public, max-age=31536000, immutable' : 'no-cache'
      })
      res.end(entry.data)
    }
    let file = path.join(dir, pathname)
    if (!existsSync(file) || pathname === '/') file = path.join(dir, 'index.html')
    if (!existsSync(file)) file = path.join(dir, 'index.html') // SPA fallback for client routes
    const hit = cache.get(file)
    if (hit) {
      respond(hit)
      return
    }
    void readFile(file)
      .then((data) => {
        const entry = {
          data,
          mime: MIME[path.extname(file)] || 'application/octet-stream',
          immutable: pathname.startsWith('/_app/immutable/')
        }
        if (data.length <= 2 * 1024 * 1024 && cache.size < 256) cache.set(file, entry)
        respond(entry)
      })
      .catch(() => {
        res.writeHead(404)
        res.end('not found')
      })
  })
  // Listen on a STABLE port so the page origin (http://127.0.0.1:PORT) is the same every launch.
  // localStorage / IndexedDB are scoped to the exact origin, so a random port (listen 0) silently wiped
  // every persisted setting (e.g. the skip interval) on each restart. Fall back to a random port only if
  // the fixed one is taken — rare, since the quit teardown frees it (settings just won't persist that run).
  return new Promise((resolve) => {
    const onUp = () => resolve((server.address() as { port: number }).port)
    server.once('error', (e: NodeJS.ErrnoException) => {
      console.log('[serve] fixed port unavailable:', e.code, '— using a random port (settings may reset this run)')
      server.listen(0, '127.0.0.1', onUp)
    })
    server.listen(STABLE_PORT, '127.0.0.1', onUp)
  })
}

// Shaka runs in the renderer, but Crunchyroll uses different header profiles for TV API/license
// requests and signed media URLs. Page JS cannot reliably set Origin, Referer, User-Agent, or
// Accept-Encoding, so enforce the profiles in the main process immediately before each request.
function installMediaHeaderRules() {
  session.defaultSession.webRequest.onBeforeSendHeaders(
    {
      urls: [
        '*://*.crunchyrollcdn.com/*',
        '*://*.gccrunchyroll.com/*', // CR's Google-Edge-Cache CDN — some content routes here, not Akamai
        '*://*.vrv.co/*',
        '*://*.akamaized.net/*',
        '*://*.crunchyrollsvc.com/*',
        '*://*.crunchyroll.com/*'
      ]
    },
    (details, cb) => {
      cb({ requestHeaders: rewriteRendererRequestHeaders(details.url, details.requestHeaders) })
    }
  )
  // Diagnostic: log the final license profile without logging complete credentials.
  session.defaultSession.webRequest.onSendHeaders({ urls: ['*://*.crunchyrollsvc.com/*'] }, (details) => {
    if (!details.url.includes('license')) return
    const hs = Object.entries(details.requestHeaders)
      .map(([k, v]) => `${k}=${String(v).slice(0, 28)}`)
      .join(' | ')
    console.log('[lic-req]', details.method, hs)
  })
}

function createWindow(loadUrl: string) {
  // Dynamically match current display resolution instead of hardcoded 1280x800
  const primaryDisplay = screen.getPrimaryDisplay()
  const { width, height } = primaryDisplay.bounds

  const win = new BrowserWindow({
    width,
    height,
    title: 'Crunchy Deck',
    backgroundColor: '#0a0a0a',
    autoHideMenuBar: true,
    // gamescope already presents the Steam app fullscreen. Asking Electron to transition the X11 window
    // into native fullscreen as it is being embedded can crash/restart gamescope on some Deck setups.
    fullscreen: !onGamescope,

    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      devTools: isDev,
      // Keep the gamepad poller's rAF active even when a fullscreen WebContentsView (trailer) covers the window.
      backgroundThrottling: false,
      // Shaka fetches CR's DASH manifest/segments + the Widevine license cross-origin from the
      // renderer (all Bearer-authed); CR's media servers don't answer CORS preflights, so disable
      // web security. Safe here: we only ever load our own bundled SvelteKit app, never remote content.
      webSecurity: false
    }
  })

  const applyZoom = () => {
    if (!win.isDestroyed()) {
      win.webContents.setZoomFactor(calculateUiScale(win))
    }
  }

  win.webContents.setUserAgent(CR.UA) // Tizen-TV UA to match the cr_smart_tv client
  const appOrigin = (() => {
    try {
      return new URL(loadUrl).origin
    } catch {
      return ''
    }
  })()
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (e, targetUrl) => {
    try {
      if (appOrigin && new URL(targetUrl).origin === appOrigin) return
    } catch {
      /* invalid URL -> block */
    }
    e.preventDefault()
  })
  if (!isDev) {
    win.webContents.on('before-input-event', (e, input) => {
      const k = input.key.toLowerCase()
      if (k === 'f12' || ((input.control || input.meta) && input.shift && (k === 'i' || k === 'j' || k === 'c'))) {
        e.preventDefault()
      }
    })
  }
  win.on('page-title-updated', (e) => e.preventDefault()) // keep the OS window titled "Crunchy Deck"

  // Scale the UI for the current display. Pin the zoom on every load so SPA reloads / HMR can't
  // reset it, and clamp pinch-zoom so the layout can't drift off this baseline.
  win.webContents.once('did-finish-load', () => {
    app
      .getGPUInfo('basic')
      .then((i) => {
        console.log('[gpu]', JSON.stringify(i))
        console.log('[gpu-features]', JSON.stringify(app.getGPUFeatureStatus()))
      })
      .catch((err) => console.log('[gpu] info error', String(err)))
  })
  win.webContents.on('did-finish-load', () => {
    boot('did-finish-load')
    win.webContents.setVisualZoomLevelLimits(1, 1)
    applyZoom()
  })

  // Recalculate when the window resizes or moves: it may now sit on a different display. Resolution
  // changes on the same display (docking/undocking) are handled by display-metrics-changed below.
  win.on('resize', applyZoom)
  win.on('move', applyZoom)
  win.on('blur', () => {
    console.log('[win] blur')
    if (!win.isDestroyed()) win.webContents.send('app:windowFocus', false)
  })
  win.on('focus', () => {
    console.log('[win] focus')
    if (!win.isDestroyed()) win.webContents.send('app:windowFocus', true)
  })

  // Under gamescope (--xwayland-count 2), Steam's OSK and overlay run on XWayland :0 without
  // blurring our X11 window on :1. Watch GAMESCOPE_FOCUSED_APP on :0 via line-buffered `xprop -spy`
  // (event-driven, zero polling) so the renderer learns the exact millisecond the Steam OSK opens
  // (appId 769) and closes (back to our SteamAppId).
  if (onGamescope) {
    const myAppId = (process.env.SteamAppId ?? '').trim()
    let lastFocused: boolean | null = null
    let buf = ''
    let spy: ReturnType<typeof spawn> | null = null
    try {
      spy = spawn('stdbuf', ['-oL', 'xprop', '-display', ':0', '-root', '-spy', 'GAMESCOPE_FOCUSED_APP'], {
        stdio: ['ignore', 'pipe', 'ignore']
      })
      spy.on('error', () => {
        spy = null
      })
      spy.stdout?.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8')
        let nl: number
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          const m = /GAMESCOPE_FOCUSED_APP\(CARDINAL\)\s*=\s*(\d+)/.exec(line)
          if (!m) continue
          const appId = m[1]
          const focused = myAppId ? appId === myAppId : appId !== '769'
          if (focused !== lastFocused) {
            lastFocused = focused
            console.log('[gamescope] focused=' + focused, 'app=' + appId)
            if (!win.isDestroyed()) win.webContents.send('app:windowFocus', focused)
          }
        }
      })
    } catch {
      spy = null
    }
    const stopSpy = () => {
      if (spy && !spy.killed) {
        try {
          spy.kill()
        } catch {
          /* ignore */
        }
      }
      spy = null
    }
    win.on('closed', stopSpy)
    app.once('will-quit', stopSpy)
  }

  // Blank-screen diagnostics: pinpoint WHERE the load dies (start -> dom-ready -> finish), surface a
  // renderer crash / failed load / its console errors. All land in app.log.
  win.webContents.on('did-start-loading', () => boot('did-start-loading'))
  win.webContents.on('dom-ready', () => boot('dom-ready'))
  win.webContents.on('did-fail-load', (_e, code, desc, url, isMainFrame) =>
    console.log('[did-fail-load]', code, desc, url, 'main=' + isMainFrame)
  )
  win.webContents.on('render-process-gone', (_e, d) => console.log('[render-gone]', JSON.stringify(d)))
  win.webContents.on('unresponsive', () => console.log('[unresponsive]'))
  win.webContents.on('console-message', (_e, level, message, line, sourceId) =>
    console.log('[rconsole]', level, (sourceId || '') + ':' + line, String(message).slice(0, 280))
  )
  win.loadURL(loadUrl).catch((err) => console.log('[loadURL] rejected', String(err)))
  return win
}

app.whenReady().then(async () => {
  installFileLogger()
  boot('app-ready')

  // Listen for screen resolution changes (e.g., plugging into 1080p/4K TVs in SteamOS Gaming Mode)
  screen.on('display-metrics-changed', () => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.setZoomFactor(calculateUiScale(win))
      }
    }
    fitTrailerView()
  })

  app.on('child-process-gone', (_e, d) => console.log('[child-gone]', JSON.stringify(d)))
  // Diagnostics: session/compositor + GPU backend, so a blank Gaming-Mode window is debuggable from app.log.
  const e = process.env
  console.log(
    '[env]',
    JSON.stringify({
      sessionType: e.XDG_SESSION_TYPE,
      desktop: e.XDG_CURRENT_DESKTOP,
      sessionDesktop: e.XDG_SESSION_DESKTOP,
      gamescope: e.GAMESCOPE_WAYLAND_DISPLAY,
      wayland: e.WAYLAND_DISPLAY,
      display: e.DISPLAY,
      steam: !!(e.SteamEnv || e.SteamGameId || e.SteamAppId),
      ozone: app.commandLine.getSwitchValue('ozone-platform') || '(auto)',
      angle: app.commandLine.getSwitchValue('use-angle') || '(default)',
      hardwareAcceleration: app.isHardwareAccelerationEnabled()
    })
  )
  // CastLabs recommends waiting for the component updater before PLAYBACK, not before the window: a first run
  // that has to download the CDM can take minutes. Only the player awaits this (cdm:ready IPC). It never
  // rejects, so a failed update (for example, offline) still lets playback try the installed CDM.
  const cdmReady = components
    .whenReady()
    .then(() => console.log('[cdm] components ready:', components.status()))
    .catch((err) => console.error('[cdm] init error:', err))
    .then(() => boot('components-ready'))
  ipcMain.handle('cdm:ready', () => cdmReady.then(() => true))
  let lastOskOpenAt = 0
  ipcMain.on('app:openKeyboard', () => {
    if (!onGamescope) return
    const now = Date.now()
    if (now - lastOskOpenAt < 450) return
    lastOskOpenAt = now
    const candidates = [
      process.env.STEAM_RUNTIME ? path.join(path.dirname(process.env.STEAM_RUNTIME), 'steam') : null,
      '/usr/bin/steam',
      'steam',
      path.join(app.getPath('home'), '.local', 'share', 'Steam', 'steam.sh')
    ].filter((v, i, a): v is string => !!v && a.indexOf(v) === i)

    const trySpawn = (index: number) => {
      const bin = candidates[index]
      if (!bin) {
        void shell.openExternal('steam://open/keyboard').catch(() => {})
        return
      }
      console.log('[osk] spawn', bin, 'steam://open/keyboard')
      try {
        const child = spawn(bin, ['-if-running', 'steam://open/keyboard'], {
          detached: true,
          stdio: 'ignore'
        })
        child.on('error', () => trySpawn(index + 1))
        child.unref()
      } catch {
        trySpawn(index + 1)
      }
    }
    trySpawn(0)
  })
  installMediaHeaderRules()
  initSyncQueue({ pushPlayhead: pushPlayheadNow, pushTracker: pushTrackerEpisodeNow })
  // Flush any offline-watched playheads/trackers shortly after launch (auth:status also flushes on sign-in).
  const startupFlush = setTimeout(() => flushSyncQueue(), 5000)
  startupFlush.unref?.()
  registerIpc()
  initDownloads() // optional on-device offline media cache
  initWatchTogetherLan() // local LAN discovery + sync/signaling server for Watch Together
  initProximityWifi() // offline hidden direct Wi-Fi + PIN pairing for Watch Together
  const url = isDev
    ? process.env.ELECTRON_RENDERER_URL!
    : `http://127.0.0.1:${await serveStatic(path.join(__dirname, '../build'))}/`
  boot('served')
  let win = createWindow(url)
  boot('window-created')
  initTrailerPlayer(win)
  initUpdater(win) // self-update from GitHub Releases (packaged AppImage only)
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      win = createWindow(url)
      initTrailerPlayer(win)
    }
  })
}).catch((err) => {
  console.error('[boot-fatal]', err)
  app.exit(1)
})

// Isolated, ephemeral (in-memory) WebContentsView for YouTube No-Cookie trailers.
// The main BrowserWindow uses Crunchyroll's Tizen SMART-TV User-Agent, which causes YouTube's
// embed JS to display "YouTube is not available". Running the embed in its own WebContentsView
// gives it a standard Linux Chrome UA matching Electron's Chromium version (avoiding Sec-CH-UA
// mismatches that trigger BotGuard 60s SABR caps) and a clean HTTPS Referer on main-frame loads.
const TRAILER_UA = `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${process.versions.chrome || '144.0.0.0'} Safari/537.36`
let trailerHost: BrowserWindow | null = null
let trailerView: WebContentsView | null = null
let trailerIpcRegistered = false
let trailerSessionReady: Promise<void> | null = null
let pendingTrailerSync: { play?: boolean; seekTo?: number } | null = null
let trailerOverlayReady = false
let trailerLocked = false

// Fullscreen: the trailer covers the whole window; our controls are drawn inside it (trailerUi.ts).
function fitTrailerView() {
  if (!trailerHost || trailerHost.isDestroyed() || !trailerView) return
  const [width, height] = trailerHost.getContentSize()
  trailerView.setBounds({ x: 0, y: 0, width, height })
  void runInEmbed(trailerView, `window.__cdTrailerScale && window.__cdTrailerScale(${calculateUiScale(trailerHost)})`)
}

// YouTube only trusts its player inside a frame on a real page: loaded as the top-level page, it streams just the first
// 60s, then stalls and unloads (a black screen). So the view holds a tiny in-memory page with the embed in a full-window
// iframe, and our controls run inside that frame (the main process can reach into it).
const EMBED_URL = 'https://www.youtube-nocookie.com/embed/'
const EMBEDDER = 'https://nicholasyoannou.github.io/crunchy-deck/' // the page YouTube sees the player embedded on
function runInEmbed(view: WebContentsView, js: string): Promise<unknown> {
  if (view.webContents.isDestroyed()) return Promise.resolve()
  const frame = view.webContents.mainFrame.framesInSubtree.find((f) => f.url.startsWith(EMBED_URL))
  return (frame?.executeJavaScript(js) ?? Promise.resolve()).catch(() => {})
}

function destroyTrailerView(notifyRenderer = false) {
  const view = trailerView
  trailerView = null
  pendingTrailerSync = null
  trailerOverlayReady = false
  trailerLocked = false
  if (view) {
    try {
      if (trailerHost && !trailerHost.isDestroyed()) {
        trailerHost.contentView.removeChildView(view)
      }
    } catch {
      /* ignore */
    }
    try {
      if (!view.webContents.isDestroyed()) view.webContents.close()
    } catch {
      /* ignore */
    }
    void session.fromPartition('trailer-nocookie').clearStorageData() // nothing from YouTube outlives the trailer
  }
  if (trailerHost && !trailerHost.isDestroyed()) {
    trailerHost.webContents.focus() // hand the controller back to the app (the view had taken focus before)
    if (notifyRenderer) trailerHost.webContents.send('trailer:closed')
  }
}

// The trailer's own in-memory session (not `persist:` — cleared on close so nothing outlives a trailer):
// matching Chrome UA, main-frame HTTPS Referer, and a surgical ad-only filter that blocks ad networks
// without blocking YouTube's BotGuard / SABR attestation endpoints (which would stall playback at 60s).
function trailerSession(): Promise<void> {
  const ses = session.fromPartition('trailer-nocookie')
  trailerSessionReady ??= Promise.resolve().then(() => {
    ses.setUserAgent(TRAILER_UA)
    ses.webRequest.onBeforeRequest(
      {
        urls: [
          '*://*.doubleclick.net/*',
          '*://*.googleadservices.com/*',
          '*://*.googlesyndication.com/pagead/*',
          '*://*.youtube-nocookie.com/pagead/*',
          '*://*.youtube.com/pagead/*',
          '*://*.youtube-nocookie.com/api/stats/ads*',
          '*://*.youtube.com/api/stats/ads*',
          '*://*.youtube-nocookie.com/get_midroll_info*',
          '*://*.youtube.com/get_midroll_info*',
          '*://*.youtube-nocookie.com/youtubei/v1/player/ad_break*',
          '*://*.youtube.com/youtubei/v1/player/ad_break*'
        ]
      },
      (_details, cb) => cb({ cancel: true })
    )
    ses.webRequest.onBeforeSendHeaders({ urls: ['*://*.youtube-nocookie.com/*', '*://*.youtube.com/*'] }, (details, cb) => {
      const headers = { ...details.requestHeaders }
      for (const k of Object.keys(headers)) {
        const lk = k.toLowerCase()
        if (lk === 'user-agent' || lk === 'accept-language') delete headers[k]
      }
      headers['User-Agent'] = TRAILER_UA
      headers['Accept-Language'] = 'en-US,en;q=0.9'
      cb({ requestHeaders: headers })
    })
  })
  return trailerSessionReady
}

function initTrailerPlayer(win: BrowserWindow) {
  trailerHost = win
  win.on('resize', fitTrailerView)
  win.on('closed', () => {
    destroyTrailerView(false)
    if (trailerHost === win) trailerHost = null
  })
  if (trailerIpcRegistered) return
  trailerIpcRegistered = true

  ipcMain.handle(
    'trailer:open',
    async (
      _e,
      { videoId, title, channel, autoplay }: { videoId: string; title: string; channel?: string; autoplay?: boolean }
    ) => {
      if (!trailerHost || trailerHost.isDestroyed()) return false
      const cleanId = String(videoId ?? '').trim()
      if (!/^[A-Za-z0-9_-]{6,20}$/.test(cleanId)) return false
      destroyTrailerView(false)
      await trailerSession()

      const view = new WebContentsView({
        webPreferences: {
          session: session.fromPartition('trailer-nocookie'),
          preload: path.join(__dirname, 'trailerPreload.js'),
          nodeIntegrationInSubFrames: true, // the (sandboxed) ad-stripping preload runs in the embed frame too; no Node access
          contextIsolation: true,
          nodeIntegration: false,
          sandbox: true
        }
      })
      const shouldAutoplay = autoplay !== false
      let allowNextNav = false
      const loadEmbed = () => {
        if (trailerView !== view || view.webContents.isDestroyed()) return
        allowNextNav = true
        const src = `${EMBED_URL}${encodeURIComponent(cleanId)}?autoplay=${shouldAutoplay ? 1 : 0}&controls=0&disablekb=1&fs=0&iv_load_policy=3&rel=0&modestbranding=1&playsinline=1&cc_load_policy=0&hl=en`
        const page = `<!doctype html><html><body style="margin:0;background:#000;overflow:hidden"><iframe src="${src}" allow="autoplay; encrypted-media" style="position:fixed;inset:0;width:100vw;height:100vh;border:0"></iframe></body></html>`
        void view.webContents.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(page)}`, { baseURLForDataURL: EMBEDDER })
      }
      view.setBackgroundColor('#000000')
      view.webContents.setUserAgent(TRAILER_UA)
      view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
      view.webContents.on('will-navigate', (e) => {
        if (allowNextNav) {
          allowNextNav = false
          return
        }
        e.preventDefault() // YouTube's own links stay inert
      })
      view.webContents.on('console-message', (ev: any, _lvl?: number, legacyMsg?: string) => {
        if (trailerView !== view) return
        const msg = typeof ev?.message === 'string' ? ev.message : legacyMsg
        if (typeof msg !== 'string') return
        if (msg === TRAILER_CLOSE_SIGNAL) {
          destroyTrailerView(true)
          return
        }
        const parsed = parseTrailerEvent(msg)
        if (parsed && trailerHost && !trailerHost.isDestroyed()) {
          trailerHost.webContents.send('trailer:event', parsed)
        }
      })
      view.webContents.on('before-input-event', (e, input) => {
        if (input.type !== 'keyDown') return
        if (input.key === 'Escape' || input.key === 'Backspace') {
          e.preventDefault()
          destroyTrailerView(true)
        } else if (input.key === ' ' || input.key === 'Enter') {
          e.preventDefault()
          void runInEmbed(view, `window.__cdTrailer && window.__cdTrailer('toggle')`)
        } else if (input.key === 'ArrowLeft') {
          e.preventDefault()
          void runInEmbed(view, `window.__cdTrailer && window.__cdTrailer('back')`)
        } else if (input.key === 'ArrowRight') {
          e.preventDefault()
          void runInEmbed(view, `window.__cdTrailer && window.__cdTrailer('forward')`)
        } else if (input.key === 'c' || input.key === 'C') {
          e.preventDefault()
          void runInEmbed(view, `window.__cdTrailer && window.__cdTrailer('captions')`)
        }
      })
      let sbSegments: TrailerSegment[] | null = null
      const pushSegments = () => {
        if (!sbSegments?.length || trailerView !== view) return
        void runInEmbed(view, `window.__cdTrailerSegments && window.__cdTrailerSegments(${JSON.stringify(sbSegments)})`)
      }
      void fetchSponsorBlockSegments(cleanId).then((segs) => {
        sbSegments = segs
        pushSegments()
      })
      // Into the embed frame once it has loaded (the overlay script ignores a second injection).
      const injectOverlay = () => {
        if (trailerView !== view) return
        const scale = trailerHost && !trailerHost.isDestroyed() ? calculateUiScale(trailerHost) : 1.5
        const css = `if (!document.getElementById('cd-trailer-css')) { const s = document.createElement('style'); s.id = 'cd-trailer-css'; s.textContent = ${JSON.stringify(TRAILER_CSS)}; document.documentElement.appendChild(s) }`
        void runInEmbed(view, css)
          .then(() => runInEmbed(view, trailerUiScript(String(title ?? ''), String(channel ?? ''), scale)))
          .then(() => {
            if (trailerView !== view) return
            trailerOverlayReady = true
            pushSegments()
            if (trailerLocked) {
              void runInEmbed(view, `window.__cdTrailerLock && window.__cdTrailerLock(true)`)
            }
            if (pendingTrailerSync) {
              const cmd = pendingTrailerSync
              pendingTrailerSync = null
              void runInEmbed(view, `window.__cdTrailerApply && window.__cdTrailerApply(${JSON.stringify(cmd)})`)
            }
          })
      }
      view.webContents.on('did-frame-finish-load', (_e, isMainFrame) => {
        if (!isMainFrame) injectOverlay()
      })
      view.webContents.on('did-finish-load', () => {
        if (trailerView === view && trailerHost && !trailerHost.isDestroyed()) {
          trailerHost.webContents.focus()
        }
      })

      trailerView = view
      trailerHost.contentView.addChildView(view)
      fitTrailerView()
      trailerHost.webContents.focus()
      loadEmbed()
      return true
    }
  )

  ipcMain.on('trailer:command', (_e, cmd: TrailerCommand) => {
    if (!trailerView || !TRAILER_COMMANDS.includes(cmd)) return
    void runInEmbed(trailerView, `window.__cdTrailer && window.__cdTrailer(${JSON.stringify(cmd)})`)
  })

  ipcMain.on('trailer:close', () => {
    destroyTrailerView(false)
  })

  // Watch Together: the trailer's position for the room, lock state, and room play/pause/seek commands.
  ipcMain.handle('trailer:state', async () => {
    if (!trailerView || !trailerOverlayReady) return null
    const st = (await runInEmbed(trailerView, 'window.__cdTrailerState ? window.__cdTrailerState() : null')) as Record<string, unknown> | null
    if (!st || typeof st !== 'object') return null
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, v) : 0)
    return { t: num(st.t), dur: num(st.dur), paused: st.paused !== false, ended: st.ended === true, ready: st.ready === true }
  })
  ipcMain.on('trailer:sync', (_e, o: { play?: unknown; seekTo?: unknown }) => {
    if (!trailerView) return
    const play = typeof o?.play === 'boolean' ? o.play : undefined
    const seekTo = typeof o?.seekTo === 'number' && Number.isFinite(o.seekTo) ? Math.max(0, o.seekTo) : undefined
    if (play === undefined && seekTo === undefined) return
    if (!trailerOverlayReady) {
      pendingTrailerSync = {
        play: play !== undefined ? play : pendingTrailerSync?.play,
        seekTo: seekTo !== undefined ? seekTo : pendingTrailerSync?.seekTo
      }
      return
    }
    void runInEmbed(trailerView, `window.__cdTrailerApply && window.__cdTrailerApply(${JSON.stringify({ play, seekTo })})`)
  })
  ipcMain.on('trailer:lock', (_e, locked: unknown) => {
    trailerLocked = locked === true
    if (!trailerView || !trailerOverlayReady) return
    void runInEmbed(trailerView, `window.__cdTrailerLock && window.__cdTrailerLock(${JSON.stringify(trailerLocked)})`)
  })
}

const RESET_USER_DATA_ENTRIES = [
  'session.bin',
  'device_id.txt',
  'active-tokens.json',
  'pending-sync.json',
  'tracker-ids.json',
  'trackers.bin',
  'downloads.json',
  'downloads-library.cdv',
  'downloads-library.json',
  'downloads-series.cdv',
  'downloads-series.json',
  'offline-vault.key',
  'offline',
  'offline-series',
  'wdv-cdm',
  'bin',
  'update-state.json'
]

ipcMain.handle('app:reset', async () => {
  console.log('[reset] wiping app data')
  try {
    resetDownloadsState()
  } catch {
    /* ignore */
  }
  try {
    logout()
  } catch {
    /* ignore */
  }
  const userData = app.getPath('userData')
  for (const entry of RESET_USER_DATA_ENTRIES) {
    try {
      rmSync(path.join(userData, entry), { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  try {
    await session.defaultSession.clearStorageData()
  } catch {
    /* ignore */
  }
  try {
    await session.defaultSession.clearCache()
  } catch {
    /* ignore */
  }
  // Under gamescope (Steam Deck Gaming Mode), never self-relaunch (spawning a second Electron
  // window can hard-lock the compositor); exit cleanly so the user relaunches fresh from Steam.
  const relaunch = !onGamescope
  setTimeout(() => {
    if (relaunch) {
      app.relaunch(
        process.env.APPIMAGE
          ? { execPath: process.env.APPIMAGE, args: process.argv.slice(1) }
          : undefined
      )
    }
    app.quit()
  }, 120)
  return { ok: true as const, data: { relaunching: relaunch } }
})

// Plain graceful quit. On the Deck (Gaming Mode, launched from Steam, including mid-playback) it exits in
// ~0.1s with every child process gone, and Steam sees the game end within ~0.5s. SIGTERM from Steam's
// "Exit game" takes this same path through Electron's own signal handler.
ipcMain.on('app:quit', () => {
  console.log('[quit] ipc')
  app.quit()
})
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
