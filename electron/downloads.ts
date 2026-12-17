import { app, BrowserWindow, dialog, ipcMain, protocol, safeStorage, screen } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, statfsSync, writeFileSync } from 'node:fs'
import { copyFile, rename as renameFile, unlink as unlinkFile } from 'node:fs/promises'
import path from 'node:path'
import { Readable } from 'node:stream'
import {
  buildJob,
  describeFailure,
  fileNameFor,
  removeWorkingFiles,
  selectManifest,
  uniquePath,
  type StreamForJob
} from './cr/downloadJob.js'
import { cdnHeaders } from './cr/client.js'
import { getProfilePrefs } from './cr/account.js'
import {
  VAULT_EXT,
  createVaultReadStream,
  deriveDeviceWrapKey,
  isVaultFile,
  loadOrCreateDeviceKey,
  openVaultBuffer,
  sealBufferToVault,
  vaultPlaintextSize
} from './cr/offlineVault.js'
import { NativeVaultClient } from './cr/nativeVaultClient.js'
import { findKeyframeFragmentIndex, readOfflineFmp4IndexWithMeta, type OfflineFmp4IndexMeta } from './cr/fmp4Index.js'
import { loadThumbnails, releaseStream, resolveStream, setPlayhead as syncRemotePlayhead } from './cr/stream.js'
import { skipMarkers, type SkipMarkers } from './cr/markers.js'
import { loadSeries } from './cr/series.js'
import {
  findManagedFfmpeg,
  findSystemFfmpeg,
  findTrustedSystemFfmpeg,
  installManagedFfmpeg,
  managedFfmpegSpec,
  verifyManagedFfmpegIntegrity,
  type FfmpegInstallProgress
} from './cr/ffmpegInstall.js'
import { wrap } from './ipc.js'
import { initWatchTogetherLiveStream, LiveFmp4Broadcaster } from './liveStream.js'
import {
  allowedLanAppOrigin,
  hasActiveWatchTogetherLanPeer,
  isActiveWatchTogetherLanPeerIp,
  isWatchTogetherLanHosting,
  normalizeLanIp,
  onWatchTogetherLanHostStop,
  setWatchTogetherLanStreamHandler
} from './watchTogetherLan.js'

// Offline media cache: an episode sealed directly into a device-bound CDV2 container by the
// optional `media-cache-helper` sidecar (scripts/build-sidecar.mjs). Everything that carries the
// account's tokens or device keys stays in the main process: the job goes to the helper on stdin,
// and playback decrypts in-process via the custom `crunchy-offline://` Electron protocol with zero
// listening TCP ports. When built without the helper, offline caching stays cleanly disabled.

export const OFFLINE_PROTOCOL = 'crunchy-offline'

export type DownloadState = 'queued' | 'preparing' | 'downloading' | 'done' | 'failed' | 'cancelled'
export type DownloadStage = 'manifest' | 'keys' | 'download' | 'mux'

export interface SavedSubtitle {
  locale: string
  file: string
}

export interface DownloadItem {
  id: string
  episodeId: string
  seriesId: string | null
  title: string
  description?: string | null
  seriesTitle: string
  seasonId?: string | null
  seasonTitle?: string | null
  seasonNumber: number | null
  seasonSequenceNumber?: number | null
  episodeNumber: number | null
  episodeRaw?: string | null
  sequenceNumber?: number | null
  isMovie?: boolean
  thumbnail: string | null
  thumbnailFile?: string | null
  bifFile?: string | null
  markers?: SkipMarkers | null
  durationMs: number | null
  audioLocale: string | null
  subtitleLocale: string | null
  subtitles: SavedSubtitle[]
  state: DownloadState
  stage: DownloadStage | null
  received: number
  total: number | null
  bytesPerSecond: number | null
  height: number | null
  file: string | null
  fileSize: number | null
  playhead: number
  error: string | null
  authExpired: boolean
  addedAt: number
}

export interface DownloadStartHint {
  title?: string
  seriesTitle?: string
  seriesId?: string | null
  seasonNumber?: number | null
  episodeNumber?: number | null
  thumbnail?: string | null
  durationMs?: number | null
}

export interface DownloadStartOptions {
  /** Subtitle locale to burn in ('off' or '' for raw video; undefined uses the profile preference). */
  subtitleLocale?: string | null
  /** Audio dub locale to prefer (undefined uses the profile preference unless explicitGuid is true). */
  audioLocale?: string | null
  /** True when episodeId already refers to the exact audio version guid (e.g. from the player). */
  explicitGuid?: boolean
}

/** Waiting for the user's agreement before Widevine and/or Crunchy Deck's private FFmpeg copy are installed. */
export interface ModuleConsent {
  version: string
  browserCopy: string | null
  needsWidevine: boolean
  needsFfmpeg: boolean
  ffmpegSizeMb: number | null
}

/** Live progress reported while the consent modal installs Widevine and/or FFmpeg. */
export interface SetupProgress {
  stage: 'widevine' | 'ffmpeg'
  received: number
  total: number | null
}

/** What `media-cache-helper status` says about the build and the machine. */
export interface ToolStatus {
  engines: string[]
  module: { supported: boolean; browserCopy: string | null; installed: string | null; consented: boolean }
  ffmpeg: string | null
}

export interface DownloadSettings {
  dir: string
  maxHeight: number | null // null: the tallest rung there is
}

export interface StorageLocation {
  label: string
  path: string
  freeBytes: number | null
  kind: 'internal' | 'sd' | 'external' | 'custom'
}

export interface DownloadSnapshot {
  available: boolean
  used: boolean
  tool: ToolStatus | null
  settings: DownloadSettings
  items: DownloadItem[]
  consent: ModuleConsent | null
  canInstallFfmpeg?: boolean
  setupBusy: boolean
  setupError: string | null
  setupProgress?: SetupProgress | null
  diskFreeBytes: number | null
  cacheBytes: number
  /** What a series page needs offline, per series with downloads (art as vault URLs). */
  series?: Record<string, OfflineSeriesView>
}

/** A series' text and art, saved once when its first episode is downloaded. */
interface OfflineSeries {
  id: string
  title: string
  description: string
  seasons: { number: number; title: string }[]
  posterFile: string | null
  backgroundFile: string | null
}
export type OfflineSeriesView = Omit<OfflineSeries, 'posterFile' | 'backgroundFile'> & {
  poster: string | null
  background: string | null
}

// The heights offered in Settings. Default rounds the primary screen height up to the next rung
// (e.g. Steam Deck 800p -> 1080p; 1440p/4K -> Best).
const QUALITY_PRESETS: (number | null)[] = [null, 1080, 720, 480, 360]
const ASCENDING_HEIGHTS = [360, 480, 720, 1080] as const

export function defaultMaxHeightForScreen(screenHeight: number): number | null {
  if (!Number.isFinite(screenHeight) || screenHeight <= 0) return 1080
  for (const rung of ASCENDING_HEIGHTS) {
    if (rung >= screenHeight) return rung
  }
  return null
}

function detectDefaultMaxHeight(): number | null {
  try {
    const h = screen?.getPrimaryDisplay?.()?.size?.height
    return typeof h === 'number' && h > 0 ? defaultMaxHeightForScreen(h) : 1080
  } catch {
    return 1080
  }
}

// Hardware-first encoding (`auto` tries VAAPI on Steam Deck, falling back to libx264) at CRF/QP 20
// balances visual fidelity with handheld storage and battery/thermals.
const DOWNLOAD_ENCODER_ARGS = ['--encoder', 'auto', '--crf', '20']

export interface QueueDeps {
  tool: string | null // the program; null when this build has none
  ffmpeg: string | null | (() => string | null) // bundled or app-private ffmpeg; null leaves it to the PATH
  ffmpegSizeMb?: number | null
  installFfmpeg?(onProgress: (p: FfmpegInstallProgress) => void): Promise<string>
  dataDir: string // where the program keeps the module and its licence acceptance
  resolve(episodeId: string): Promise<StreamForJob>
  release(contentId: string, videoToken: string): Promise<unknown>
  getPrefs?(): Promise<{ audioLanguage?: string; subtitleLanguage?: string; displayLanguage?: string } | null>
  saveSubtitles?(
    outPath: string,
    subs: Record<string, { url: string; language?: string; format?: string }>
  ): Promise<SavedSubtitle[]>
  saveThumbnail?(outPath: string, url: string): Promise<string | null>
  saveSeekThumbnails?(outPath: string, episodeId: string): Promise<string | null>
  loadMarkers?(episodeId: string, fallbackEpisodeId?: string): Promise<SkipMarkers | null>
  saveSeries?(seriesId: string): void
  /** 64-hex (32-byte) device wrap key passed directly to the sidecar so output is written as a
   *  sealed CDV2 container inside `.crunchy-cache/<id>.cdv` with zero clear MP4 persisted. */
  vaultKeyHex?: string
  spawn: typeof spawn
  exists(p: string): boolean
  mkdir(dir: string): void
  removeWorking(outPath: string): void
  fileSize?(p: string): number | null
  deleteFile?(p: string): void
  moveFile?(src: string, dest: string): Promise<void>
  loadLibrary?(): DownloadItem[]
  saveLibrary?(items: DownloadItem[]): void
  initialUsed?: boolean
  onUsed?(): void
  diskFree?(dir: string): number | null
  onPlayheadSaved?(episodeId: string, playhead: number): void
  /** The job built from a stream. Left out: this service's own (buildJob). A harness that runs the
   *  real program on another stream passes its own. */
  job?(stream: StreamForJob, maxHeight: number | null, outPath: string, subtitleLocale?: string | null, vaultKeyHex?: string): ReturnType<typeof buildJob>
  log?(...args: unknown[]): void
}

export interface DownloadQueue {
  start(episodeId: string, hint?: DownloadStartHint, opts?: DownloadStartOptions): string
  cancel(id: string): void
  remove(id: string, deleteFile?: boolean): void
  clearAll(): number
  migrateDir(newDir: string): Promise<{ moved: number; failed: number }>
  setPlayhead(id: string, playhead: number): void
  fileFor(id: string): string | null
  subtitleFileFor(id: string, locale: string): string | null
  thumbnailFileFor(id: string): string | null
  bifFileFor(id: string): string | null
  stopAll(): void
  setup(): Promise<void>
  accept(): Promise<void>
  decline(): void
  snapshot(): Promise<DownloadSnapshot>
  snapshotSync(): DownloadSnapshot // without asking the program what the machine can do
  onChange(listener: () => void): void
}

/** Why a download stopped, in the program's own terms (`code` is what it prints in a `failed`
 *  event, or one of this file's: `sidecar-missing`, `tool`, `stream`). */
class Failure extends Error {
  constructor(
    public code: string,
    message: string
  ) {
    super(message)
  }
}

function lastLine(text: string): string {
  const lines = text
    .split('\n')
    .map((l) => l.trim())
    .filter((l) => !!l && !l.startsWith('ERROR: ld.so:'))
  return lines[lines.length - 1] ?? ''
}

/** Strip Steam's LD_PRELOAD (gameoverlayrenderer.so) from headless sidecar/ffmpeg child processes
 *  so it neither pollutes stderr nor interferes with the seccomp-sandboxed CDM or VAAPI encoder. */
function cleanChildEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...base }
  delete env.LD_PRELOAD
  delete env.LD_AUDIT
  return env
}

function moduleReady(status: ToolStatus): boolean {
  return status.module.supported && status.module.consented && !!(status.module.installed || status.module.browserCopy)
}

function stopChild(child: ChildProcess | null): ReturnType<typeof setTimeout> | null {
  if (!child) return null
  if (process.platform !== 'win32') {
    try {
      child.kill('SIGINT')
    } catch {
      /* already exited */
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* already exited */
      }
    }, 4000)
    timer.unref?.()
    return timer
  }
  try {
    child.kill()
  } catch {
    /* already exited */
  }
  return null
}

/** The queue and nothing of Electron, so the whole flow runs in a test with a program of its own. */
export function createQueue(deps: QueueDeps, settings: () => DownloadSettings): DownloadQueue {
  const initial = (deps.loadLibrary?.() ?? []).filter((i) => i.state === 'done' && i.file && deps.exists(i.file))
  const items: DownloadItem[] = initial.map((i) => ({
    ...i,
    seriesId: i.seriesId ?? null,
    thumbnail: i.thumbnail ?? null,
    durationMs: i.durationMs ?? null,
    audioLocale: i.audioLocale ?? null,
    subtitleLocale: i.subtitleLocale ?? null,
    subtitles: Array.isArray(i.subtitles) ? i.subtitles.filter((s) => s?.locale && s?.file && deps.exists(s.file)) : [],
    stage: null,
    fileSize: i.fileSize ?? (i.file ? (deps.fileSize?.(i.file) ?? null) : null),
    playhead: typeof i.playhead === 'number' && i.playhead >= 0 ? i.playhead : 0
  }))
  const itemOptions = new Map<string, DownloadStartOptions>()
  const working = new Map<string, string>() // id -> the output path of a download in progress
  const cancels = new Map<string, () => void>()
  const listeners = new Set<() => void>()
  let consent: ModuleConsent | null = null
  let lastStatus: ToolStatus | null = null
  let installedFfmpeg: string | null = null
  let setupBusy = false
  let setupError: string | null = null
  let setupProgress: SetupProgress | null = null
  let used = !!deps.initialUsed || items.length > 0
  let pumping = false
  let seq = 0
  const log = deps.log ?? (() => {})

  const persist = () => {
    try {
      deps.saveLibrary?.(items.filter((i) => i.state === 'done' && i.file))
    } catch {
      /* ignore */
    }
  }

  const push = () => listeners.forEach((l) => l())

  const resolveFfmpeg = (): string | null =>
    (typeof deps.ffmpeg === 'function' ? deps.ffmpeg() : deps.ffmpeg) ?? installedFfmpeg

  const args = (extra: string[]) => {
    const ffmpegBin = resolveFfmpeg()
    return ['--data-dir', deps.dataDir, ...(ffmpegBin ? ['--ffmpeg', ffmpegBin] : []), ...extra]
  }

  /** Runs one command of the program to its end and answers what it printed. */
  function run(extra: string[]): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = deps.spawn(deps.tool!, args(extra), { windowsHide: true, env: cleanChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      child.stdout!.setEncoding('utf8')
      child.stdout!.on('data', (d: string) => (out += d))
      child.stderr!.setEncoding('utf8')
      child.stderr!.on('data', (d: string) => (err = (err + d).slice(-4000)))
      child.on('error', (e) => reject(new Failure('tool', String(e?.message ?? e))))
      child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Failure('tool', lastLine(err) || `exit ${code}`))))
    })
  }

  async function refreshStatus(): Promise<ToolStatus | null> {
    if (!deps.tool) return null
    try {
      lastStatus = JSON.parse(await run(['status'])) as ToolStatus
    } catch {
      /* keep last known status */
    }
    return lastStatus
  }

  /** Makes sure the program can download here. Resolves when it can, and leaves `consent` set
   *  when the user has not yet agreed to install Widevine and/or Crunchy Deck's private FFmpeg
   *  (nothing is downloaded beforehand). */
  async function ensureModule(): Promise<void> {
    if (!deps.tool) throw new Failure('sidecar-missing', '')
    const status = JSON.parse(await run(['status'])) as ToolStatus
    lastStatus = status
    if (!status.module?.supported) throw new Failure('unsupported-platform', '')
    const needsWidevine = !moduleReady(status)
    const needsFfmpeg = !status.ffmpeg && !resolveFfmpeg()
    if (needsFfmpeg && !deps.installFfmpeg) throw new Failure('ffmpeg', '')
    if (!needsWidevine && !needsFfmpeg) return
    if (consent) return
    consent = {
      version: needsWidevine ? (status.module.browserCopy ?? '') : '',
      browserCopy: needsWidevine ? status.module.browserCopy : null,
      needsWidevine,
      needsFfmpeg,
      ffmpegSizeMb: needsFfmpeg ? (deps.ffmpegSizeMb ?? null) : null
    }
  }

  const next = () => items.find((i) => i.state === 'queued')

  /** One download at a time, in the order they were asked for: the service counts open streams,
   *  and the video is encoded on the machine's own cores. */
  async function pump(): Promise<void> {
    if (pumping) return
    pumping = true
    try {
      for (let item = next(); item; item = next()) {
        if (consent) return
        await runItem(item)
      }
    } finally {
      pumping = false
    }
  }

  async function runItem(item: DownloadItem): Promise<void> {
    let stream: StreamForJob | null = null
    let tokenReleased = false
    let child: ChildProcess | null = null
    let killTimer: ReturnType<typeof setTimeout> | null = null
    let outPath = ''
    let cancelRequested = false
    const opts = itemOptions.get(item.id) ?? {}

    const releaseOnce = async () => {
      if (!stream || tokenReleased) return
      tokenReleased = true
      await Promise.resolve(deps.release(stream.contentId, stream.videoToken)).catch(() => {})
    }

    cancels.set(item.id, () => {
      cancelRequested = true
      if (!killTimer) killTimer = stopChild(child)
    })
    item.state = 'preparing'
    item.stage = null
    push()
    try {
      await ensureModule()
      if (consent) {
        item.state = 'queued' // back in line for after the licence is answered
        return
      }
      const prefs = await Promise.resolve(deps.getPrefs?.()).catch(() => null)
      stream = await deps.resolve(item.episodeId)

      // Match the requested or preferred audio dub when the caller passed a generic episode guid.
      const wantAudio = opts.audioLocale ?? (!opts.explicitGuid ? prefs?.audioLanguage : undefined)
      if (wantAudio && stream.versions?.length) {
        const match = stream.versions.find((v) => v.audio_locale === wantAudio)
        if (match && match.guid !== stream.contentId) {
          await releaseOnce()
          stream = await deps.resolve(match.guid)
          tokenReleased = false
        }
      }

      item.title ||= stream.meta.title
      item.description ||= stream.meta.description || null
      item.seriesId ||= stream.meta.seriesId ?? null
      if (item.seriesId) deps.saveSeries?.(item.seriesId)
      item.seriesTitle ||= stream.meta.seriesTitle
      item.seasonId ??= stream.meta.seasonId ?? null
      item.seasonTitle ||= stream.meta.seasonTitle ?? null
      item.seasonNumber ??= stream.meta.seasonNumber
      item.seasonSequenceNumber ??= stream.meta.seasonSequenceNumber ?? null
      item.episodeNumber ??= stream.meta.episodeNumber
      item.episodeRaw ??= stream.meta.episodeRaw ?? null
      item.sequenceNumber ??= stream.meta.sequenceNumber ?? null
      item.isMovie ??= stream.meta.isMovie ?? false
      item.thumbnail ||= stream.meta.thumbnail ?? null
      item.durationMs ??= stream.meta.durationMs ?? null
      item.audioLocale = stream.audioLocale ?? null

      // Prefer saving all soft subtitle tracks beside a clean video so offline playback has a live
      // Subtitles menu (Off + every language). Fall back to burned-in hardSubs only when no soft
      // subtitle tracks exist on the stream.
      const hasSoftSubs = !!deps.saveSubtitles && !!stream.subtitles && Object.keys(stream.subtitles).length > 0
      const wantSub =
        opts.subtitleLocale !== undefined
          ? opts.subtitleLocale
          : (prefs?.subtitleLanguage || (stream.audioLocale && stream.audioLocale !== 'en-US' ? prefs?.displayLanguage || 'en-US' : null))
      const selected = hasSoftSubs ? { manifestUrl: stream.manifestUrl, subtitleLocale: null } : selectManifest(stream, wantSub)
      item.subtitleLocale = selected.subtitleLocale

      if (cancelRequested) {
        item.state = 'cancelled'
        return
      }
      const { dir, maxHeight } = settings()
      if (deps.vaultKeyHex) {
        const vaultDir = path.join(dir, '.crunchy-cache')
        deps.mkdir(vaultDir)
        outPath = path.join(vaultDir, `${item.id}${VAULT_EXT}`)
      } else {
        deps.mkdir(dir)
        outPath = uniquePath(dir, fileNameFor(stream.meta), deps.exists)
      }
      working.set(item.id, outPath)
      item.state = 'downloading'
      item.stage = 'manifest'
      push()
      const savedSubsPromise = hasSoftSubs
        ? deps.saveSubtitles!(outPath, stream.subtitles!).catch(() => [] as SavedSubtitle[])
        : Promise.resolve([] as SavedSubtitle[])
      const savedThumbPromise =
        deps.saveThumbnail && item.thumbnail && /^https?:\/\//i.test(item.thumbnail)
          ? deps.saveThumbnail(outPath, item.thumbnail).catch(() => null)
          : Promise.resolve(null)
      const savedBifPromise = deps.saveSeekThumbnails
        ? deps.saveSeekThumbnails(outPath, stream.contentId).catch(() => null)
        : Promise.resolve(null)
      const savedMarkersPromise = deps.loadMarkers
        ? deps.loadMarkers(stream.contentId, item.episodeId).catch(() => null)
        : Promise.resolve(null)
      const job = (deps.job ?? buildJob)(stream, maxHeight, outPath, selected.subtitleLocale, deps.vaultKeyHex ?? '')
      const failure = await download(
        job,
        item,
        (c) => {
          child = c
          if (cancelRequested && !killTimer) killTimer = stopChild(child)
        },
        () => {
          // Once the download stage starts, every CDM lane has its licence and segments are signed
          // CDN URLs — free the account's concurrent-stream slot immediately instead of holding it
          // for the whole re-encode.
          void releaseOnce()
        }
      )
      const [savedSubs, savedThumb, savedBif, savedMarkers] = await Promise.all([
        savedSubsPromise,
        savedThumbPromise,
        savedBifPromise,
        savedMarkersPromise
      ])
      if (cancelRequested) {
        item.state = 'cancelled'
        if (outPath) {
          deps.removeWorking(outPath)
          deps.deleteFile?.(outPath)
        }
        for (const s of savedSubs) deps.deleteFile?.(s.file)
        if (savedThumb) deps.deleteFile?.(savedThumb)
        if (savedBif) deps.deleteFile?.(savedBif)
      } else if (failure) {
        item.state = 'failed'
        item.error = describeFailure(failure.code, failure.message)
        if (outPath) deps.deleteFile?.(outPath)
        for (const s of savedSubs) deps.deleteFile?.(s.file)
        if (savedThumb) deps.deleteFile?.(savedThumb)
        if (savedBif) deps.deleteFile?.(savedBif)
      } else {
        item.state = 'done'
        item.stage = null
        item.file = outPath
        item.fileSize = deps.fileSize?.(outPath) ?? item.total
        item.subtitles = savedSubs
        if (savedThumb) item.thumbnailFile = savedThumb
        if (savedBif) item.bifFile = savedBif
        if (savedMarkers) item.markers = savedMarkers
        persist()
      }
    } catch (e) {
      if (outPath) {
        deps.removeWorking(outPath)
        deps.deleteFile?.(outPath)
      }
      item.state = cancelRequested ? 'cancelled' : 'failed'
      item.stage = null
      if (e instanceof Failure) item.error = describeFailure(e.code, e.message)
      else {
        // The stream could not be opened. The service's own words go to the log, not the screen.
        item.authExpired = (e as any)?.status === 401 || /not_authenticated|invalid_grant|unauthorized/i.test(String(e))
        item.error = describeFailure('stream', null)
        log('[downloads] stream failed:', (e as any)?.status ?? '', String((e as any)?.message ?? e).slice(0, 200))
      }
    } finally {
      if (killTimer) clearTimeout(killTimer)
      cancels.delete(item.id)
      working.delete(item.id)
      itemOptions.delete(item.id)
      // The service counts open streams, so the token is given back whatever happened.
      await releaseOnce()
      push()
    }
  }

  /** Runs the job. Answers why it failed, or null when the stream was saved. */
  function download(
    job: ReturnType<typeof buildJob>,
    item: DownloadItem,
    onChild: (c: ChildProcess) => void,
    onLicensed: () => void
  ): Promise<Failure | null> {
    return new Promise((resolve) => {
      const child = deps.spawn(deps.tool!, [...args([...DOWNLOAD_ENCODER_ARGS, 'download', '--job', '-', '--format', 'ndjson'])], {
        windowsHide: true,
        env: cleanChildEnv(),
        stdio: ['pipe', 'pipe', 'pipe']
      })
      onChild(child)
      let failure: Failure | null = null
      let doneSeen = false
      let err = ''
      let waiting = ''
      let licensedNotified = false
      child.stdout!.setEncoding('utf8')
      child.stdout!.on('data', (d: string) => {
        waiting += d // an event can arrive in pieces, so what is not a whole line yet waits
        const lines = waiting.split('\n')
        waiting = lines.pop() ?? ''
        for (const line of lines) {
          let event: any
          try {
            event = JSON.parse(line)
          } catch {
            continue
          }
          if (event?.event === 'failed') failure = new Failure(String(event.code ?? 'internal'), String(event.message ?? ''))
          else if (event?.event === 'stage') {
            const st = String(event.stage ?? '') as DownloadStage
            if (st === 'manifest' || st === 'keys' || st === 'download' || st === 'mux') {
              item.stage = st
              if (st === 'download' && !licensedNotified) {
                licensedNotified = true
                onLicensed()
              }
              push()
            }
          } else if (event?.event === 'progress') {
            item.received = Number(event.received) || 0
            item.total = event.total ? Number(event.total) : null
            item.bytesPerSecond = event.bytesPerSecond ?? null
            push()
          } else if (event?.event === 'done') {
            doneSeen = true
            const bytes = Number(event.saved?.bytes)
            if (bytes > 0) {
              item.received = bytes
              item.total = bytes
            }
          } else if (event?.event === 'track' && event.track?.kind === 'video') {
            item.height = event.track.height ?? null
          } else if (event?.event === 'warning') log('[downloads] warning:', event.code)
        }
      })
      child.stderr!.setEncoding('utf8')
      child.stderr!.on('data', (d: string) => (err = (err + d).slice(-4000)))
      child.on('error', (e) => resolve(new Failure('tool', String(e?.message ?? e))))
      child.on('close', (code) => {
        // 130 is the program's own "stopped": it has already removed what it had written.
        // If Event::Done already arrived, the final MP4 is safely in place; ignore any late
        // native-module teardown signal on exit.
        if (code === 0 || (doneSeen && !failure)) resolve(null)
        else resolve(failure ?? new Failure(code === 130 ? 'cancelled' : 'internal', lastLine(err)))
      })
      child.stdin!.on('error', () => {}) // it closes its input as soon as it has the job
      child.stdin!.end(JSON.stringify(job))
    })
  }

  const copy = (i: DownloadItem): DownloadItem => ({ ...i })

  let freeCache: { dir: string; at: number; bytes: number | null } | null = null
  const getDiskFree = (dir: string, force = false): number | null => {
    if (!deps.diskFree || !dir) return null
    const t = Date.now()
    if (!force && freeCache && freeCache.dir === dir && t - freeCache.at < 5000) return freeCache.bytes
    let bytes: number | null = null
    try {
      bytes = deps.diskFree(dir)
    } catch {
      bytes = null
    }
    freeCache = { dir, at: t, bytes }
    return bytes
  }

  const now = (forceDisk = false): DownloadSnapshot => {
    const s = { ...settings() }
    const cacheBytes = items.reduce((sum, i) => sum + (i.state === 'done' && i.fileSize ? i.fileSize : 0), 0)
    return {
      available: !!deps.tool,
      used,
      tool: lastStatus,
      settings: s,
      items: items.map(copy),
      consent: consent ? { ...consent } : null,
      canInstallFfmpeg: !!deps.installFfmpeg,
      setupBusy,
      setupError,
      setupProgress: setupProgress ? { ...setupProgress } : null,
      diskFreeBytes: getDiskFree(s.dir, forceDisk),
      cacheBytes
    }
  }

  return {
    start(episodeId, hint = {}, opts = {}) {
      if (!used) {
        used = true
        deps.onUsed?.()
      }
      // Avoid duplicate active or already-saved downloads for the same episode.
      const existing = items.find(
        (i) => i.episodeId === episodeId && ['queued', 'preparing', 'downloading', 'done'].includes(i.state)
      )
      if (existing) return existing.id

      // Drop an older failed/cancelled row for the same episode when retrying it.
      const oldIdx = items.findIndex((i) => i.episodeId === episodeId && (i.state === 'failed' || i.state === 'cancelled'))
      if (oldIdx >= 0) items.splice(oldIdx, 1)

      const id = `${Date.now().toString(36)}-${(seq++).toString(36)}`
      itemOptions.set(id, opts)
      items.push({
        id,
        episodeId,
        seriesId: hint.seriesId ?? null,
        title: hint.title ?? '',
        seriesTitle: hint.seriesTitle ?? '',
        seasonNumber: hint.seasonNumber ?? null,
        episodeNumber: hint.episodeNumber ?? null,
        thumbnail: hint.thumbnail ?? null,
        durationMs: hint.durationMs ?? null,
        audioLocale: null,
        subtitleLocale: null,
        subtitles: [],
        state: 'queued',
        stage: null,
        received: 0,
        total: null,
        bytesPerSecond: null,
        height: null,
        file: null,
        fileSize: null,
        playhead: 0,
        error: null,
        authExpired: false,
        addedAt: Date.now()
      })
      push()
      void pump()
      return id
    },
    cancel(id) {
      const item = items.find((i) => i.id === id)
      if (!item) return
      if (item.state === 'queued') {
        item.state = 'cancelled'
        itemOptions.delete(id)
        push()
      } else cancels.get(id)?.()
    },
    remove(id, deleteFile = false) {
      const at = items.findIndex((i) => i.id === id && !['queued', 'preparing', 'downloading'].includes(i.state))
      if (at < 0) return
      const [removed] = items.splice(at, 1)
      if (deleteFile) {
        if (removed.file) {
          try {
            deps.deleteFile?.(removed.file)
          } catch {
            /* file may already be gone */
          }
        }
        for (const sub of removed.subtitles ?? []) {
          try {
            deps.deleteFile?.(sub.file)
          } catch {
            /* subtitle may already be gone */
          }
        }
        if (removed.thumbnailFile) {
          try {
            deps.deleteFile?.(removed.thumbnailFile)
          } catch {
            /* thumbnail may already be gone */
          }
        }
        if (removed.bifFile) {
          try {
            deps.deleteFile?.(removed.bifFile)
          } catch {
            /* seek thumbnails may already be gone */
          }
        }
      }
      if (removed.state === 'done') persist()
      push()
    },
    clearAll() {
      let cleared = 0
      for (let i = items.length - 1; i >= 0; i--) {
        const item = items[i]
        if (['queued', 'preparing', 'downloading'].includes(item.state)) continue
        items.splice(i, 1)
        if (item.file) {
          try {
            deps.deleteFile?.(item.file)
          } catch {
            /* file may already be gone */
          }
        }
        for (const sub of item.subtitles ?? []) {
          try {
            deps.deleteFile?.(sub.file)
          } catch {
            /* subtitle may already be gone */
          }
        }
        if (item.thumbnailFile) {
          try {
            deps.deleteFile?.(item.thumbnailFile)
          } catch {
            /* thumbnail may already be gone */
          }
        }
        if (item.bifFile) {
          try {
            deps.deleteFile?.(item.bifFile)
          } catch {
            /* seek thumbnails may already be gone */
          }
        }
        if (item.state === 'done') cleared++
      }
      persist()
      push()
      return cleared
    },
    async migrateDir(newDir: string) {
      if (!deps.moveFile || !newDir) return { moved: 0, failed: 0 }
      const targetCacheDir = path.join(newDir, '.crunchy-cache')
      deps.mkdir(targetCacheDir)
      let moved = 0
      let failed = 0
      const resolvedTarget = path.resolve(targetCacheDir)
      for (const item of items) {
        if (item.state !== 'done' || !item.file) continue
        if (path.resolve(path.dirname(item.file)) === resolvedTarget) continue
        try {
          const nextFile = path.join(targetCacheDir, path.basename(item.file))
          await deps.moveFile(item.file, nextFile)
          item.file = nextFile
          for (const sub of item.subtitles ?? []) {
            if (!sub.file) continue
            const nextSub = path.join(targetCacheDir, path.basename(sub.file))
            try {
              await deps.moveFile(sub.file, nextSub)
              sub.file = nextSub
            } catch {
              /* best effort for sidecar subtitle */
            }
          }
          if (item.thumbnailFile) {
            const nextThumb = path.join(targetCacheDir, path.basename(item.thumbnailFile))
            try {
              await deps.moveFile(item.thumbnailFile, nextThumb)
              item.thumbnailFile = nextThumb
            } catch {
              /* best effort for sidecar thumbnail */
            }
          }
          if (item.bifFile) {
            const nextBif = path.join(targetCacheDir, path.basename(item.bifFile))
            try {
              await deps.moveFile(item.bifFile, nextBif)
              item.bifFile = nextBif
            } catch {
              /* best effort for sidecar seek thumbnails */
            }
          }
          moved++
        } catch {
          failed++
        }
      }
      if (moved > 0) {
        persist()
        push()
      }
      return { moved, failed }
    },
    setPlayhead(id, playhead) {
      const item = items.find((i) => i.id === id && i.state === 'done')
      if (!item || !(playhead >= 0)) return
      item.playhead = Math.floor(playhead)
      persist()
      push()
      deps.onPlayheadSaved?.(item.episodeId, item.playhead)
    },
    fileFor(id) {
      const item = items.find((i) => i.id === id && i.state === 'done' && i.file)
      return item?.file ?? null
    },
    subtitleFileFor(id, locale) {
      const item = items.find((i) => i.id === id && i.state === 'done')
      return item?.subtitles?.find((s) => s.locale === locale)?.file ?? null
    },
    thumbnailFileFor(id) {
      const item = items.find((i) => i.id === id && i.state === 'done')
      return item?.thumbnailFile ?? null
    },
    bifFileFor(id) {
      const item = items.find((i) => i.id === id && i.state === 'done')
      return item?.bifFile ?? null
    },
    stopAll() {
      // Called on the way out: a killed program leaves its working files, so they are removed here,
      // at once, rather than when its exit is noticed.
      for (const cancel of cancels.values()) cancel()
      for (const item of items) {
        if (item.state !== 'done' && item.state !== 'failed') item.state = 'cancelled'
      }
      for (const outPath of working.values()) {
        if (outPath) deps.removeWorking(outPath)
      }
    },
    async setup() {
      if (!deps.tool || consent || setupBusy) return
      setupBusy = true
      setupError = null
      push()
      try {
        await ensureModule()
      } catch (e) {
        setupError = e instanceof Failure ? describeFailure(e.code, e.message) : String((e as any)?.message ?? e)
      } finally {
        setupBusy = false
        push()
      }
    },
    async accept() {
      if (!consent || !deps.tool) return
      try {
        if (consent.needsWidevine) {
          setupProgress = { stage: 'widevine', received: 0, total: null }
          push()
          const staged = JSON.parse(await run(['module', 'stage']))
          const version = String(staged.version ?? consent.version ?? '')
          await run(['module', 'accept', ...(version ? ['--module-version', version] : [])])
          consent = { ...consent, needsWidevine: false }
        }
        if (consent.needsFfmpeg) {
          if (!deps.installFfmpeg) throw new Failure('ffmpeg', '')
          setupProgress = { stage: 'ffmpeg', received: 0, total: null }
          push()
          installedFfmpeg = await deps.installFfmpeg((p) => {
            setupProgress = { stage: 'ffmpeg', received: p.received, total: p.total }
            push()
          })
          consent = { ...consent, needsFfmpeg: false }
        }
        consent = null
        setupError = null
        await refreshStatus()
        void pump()
      } finally {
        setupProgress = null
        push()
      }
    },
    decline() {
      if (!consent) return
      const code = consent.needsWidevine ? 'module-missing' : 'ffmpeg-missing'
      consent = null
      for (const item of items) {
        if (item.state === 'queued') {
          item.state = 'failed'
          item.error = describeFailure(code, null)
        }
      }
      push()
    },
    async snapshot(): Promise<DownloadSnapshot> {
      if (deps.tool) await refreshStatus()
      return now()
    },
    snapshotSync: now,
    onChange(listener) {
      listeners.add(listener)
    }
  }
}

// ---- Electron: where the program is, what the user chose, and the bridge to the renderer ----

/** Verifies a helper binary's SHA-256 digest before spawning it with account tokens or vault keys. */
export function verifyToolIntegrity(toolPath: string, expectedSha256: string | null | undefined): boolean {
  if (!expectedSha256) return true
  try {
    const actual = crypto.createHash('sha256').update(readFileSync(toolPath)).digest('hex')
    const exp = expectedSha256.trim().toLowerCase()
    if (actual.length !== exp.length) return false
    return crypto.timingSafeEqual(Buffer.from(actual, 'utf8'), Buffer.from(exp, 'utf8'))
  } catch {
    return false
  }
}

function readHelperManifest(): { hashes: Record<string, string> } {
  try {
    const manifest = JSON.parse(readFileSync(path.join(__dirname, 'helper-integrity.json'), 'utf8'))
    if (manifest && typeof manifest === 'object') {
      const hashes =
        manifest.hashes && typeof manifest.hashes === 'object'
          ? (manifest.hashes as Record<string, string>)
          : (manifest as Record<string, string>)
      return { hashes }
    }
  } catch {
    /* missing or unreadable manifest */
  }
  return { hashes: {} }
}

function expectedHelperHash(platformKey: string): string | null {
  const h = readHelperManifest().hashes[platformKey]
  return typeof h === 'string' && /^[0-9a-f]{64}$/i.test(h) ? h : null
}

/** The optional cache helper, beside the app when packaged (electron-builder's extraResources) or
 *  in `resources/sidecar/<platform>-<arch>/` during development. `CR_CACHE_HELPER_BIN` overrides
 *  for local development. In packaged builds the helper's SHA-256 is verified against the digest
 *  recorded inside app.asar before spawning. */
function findTool(): string | null {
  if (!app.isPackaged && process.env.CR_CACHE_HELPER_BIN && existsSync(process.env.CR_CACHE_HELPER_BIN)) {
    return process.env.CR_CACHE_HELPER_BIN
  }
  const exe = process.platform === 'win32' ? 'media-cache-helper.exe' : 'media-cache-helper'
  const key = `${process.platform}-${process.arch}`
  const candidates = app.isPackaged
    ? [path.join(process.resourcesPath, 'sidecar', exe), path.join(process.resourcesPath, 'sidecar', key, exe)]
    : [path.join(app.getAppPath(), 'resources', 'sidecar', key, exe)]
  const expected = app.isPackaged ? expectedHelperHash(key) : null
  if (app.isPackaged && !expected) {
    console.error('[downloads] helper integrity manifest missing — disabling offline cache')
    return null
  }
  for (const p of candidates) {
    if (!existsSync(p)) continue
    if (expected && !verifyToolIntegrity(p, expected)) {
      console.error('[downloads] helper integrity check failed — disabling offline cache')
      return null
    }
    return p
  }
  return null
}

/** ffmpeg, when a copy is shipped beside the program. Without one the program looks on the PATH. */
function findFfmpeg(tool: string): string | null {
  const p = path.join(path.dirname(tool), process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
  return existsSync(p) ? p : null
}

/** Inspects the top-level MP4 boxes in an initial buffer slice to detect whether a vault episode
 *  is already an MSE-ready fragmented MP4 (`ftyp` + `moov` containing `mvex`) and locate the byte
 *  offset where media fragments (`moof`) begin and the primary video track's `mdhd` timescale. */
export function inspectFmp4Init(head: Buffer): { initEnd: number; videoTrackId: number; videoTimescale: number } | null {
  let off = 0
  let seenFtyp = false
  let moovStart = -1
  let moovEnd = -1
  while (off + 8 <= head.length) {
    let size = head.readUInt32BE(off)
    const type = head.toString('ascii', off + 4, off + 8)
    let hdrSize = 8
    if (size === 1) {
      if (off + 16 > head.length) break
      const hi = head.readUInt32BE(off + 8)
      const lo = head.readUInt32BE(off + 12)
      size = hi * 0x100000000 + lo
      hdrSize = 16
    } else if (size === 0) {
      break
    }
    if (size < hdrSize || off + size > head.length) break
    if (type === 'ftyp') seenFtyp = true
    else if (type === 'moov') {
      moovStart = off + hdrSize
      moovEnd = off + size
      break
    }
    off += size
  }
  if (!seenFtyp || moovStart < 0 || moovEnd < 0) return null

  let hasMvex = false
  let videoTrackId = 1
  let videoTimescale = 1_000_000

  let pos = moovStart
  while (pos + 8 <= moovEnd) {
    const size = head.readUInt32BE(pos)
    const type = head.toString('ascii', pos + 4, pos + 8)
    if (size < 8 || pos + size > moovEnd) break
    if (type === 'mvex') {
      hasMvex = true
    } else if (type === 'trak') {
      const trakEnd = pos + size
      let tPos = pos + 8
      let trackId = 0
      let timescale = 0
      let isVideo = false
      while (tPos + 8 <= trakEnd) {
        const tSize = head.readUInt32BE(tPos)
        const tType = head.toString('ascii', tPos + 4, tPos + 8)
        if (tSize < 8 || tPos + tSize > trakEnd) break
        if (tType === 'tkhd' && tPos + 24 <= trakEnd) {
          const ver = head[tPos + 8]
          trackId = ver === 1 && tPos + 32 <= trakEnd ? head.readUInt32BE(tPos + 28) : head.readUInt32BE(tPos + 20)
        } else if (tType === 'mdia') {
          const mdiaEnd = tPos + tSize
          let mPos = tPos + 8
          while (mPos + 8 <= mdiaEnd) {
            const mSize = head.readUInt32BE(mPos)
            const mType = head.toString('ascii', mPos + 4, mPos + 8)
            if (mSize < 8 || mPos + mSize > mdiaEnd) break
            if (mType === 'mdhd' && mPos + 24 <= mdiaEnd) {
              const ver = head[mPos + 8]
              timescale = ver === 1 && mPos + 32 <= mdiaEnd ? head.readUInt32BE(mPos + 28) : head.readUInt32BE(mPos + 20)
            } else if (mType === 'hdlr' && mPos + 20 <= mdiaEnd) {
              if (head.toString('ascii', mPos + 16, mPos + 20) === 'vide') isVideo = true
            }
            mPos += mSize
          }
        }
        tPos += tSize
      }
      if (isVideo && trackId > 0 && timescale > 0) {
        videoTrackId = trackId
        videoTimescale = timescale
      }
    }
    pos += size
  }

  return hasMvex ? { initEnd: moovEnd, videoTrackId, videoTimescale } : null
}

/** Parses an ISO-BMFF `mfra` box to find the largest `moof` byte offset for `trackId` whose
 *  presentation time is `<= targetSecs`. */
export function findFmp4SeekPoint(
  mfraBuf: Buffer,
  trackId: number,
  timescale: number,
  targetSecs: number
): { moofOffset: number; baseSecs: number } | null {
  if (mfraBuf.length < 16 || mfraBuf.toString('ascii', 4, 8) !== 'mfra' || timescale <= 0) return null
  let pos = 8
  while (pos + 8 <= mfraBuf.length) {
    const size = mfraBuf.readUInt32BE(pos)
    const type = mfraBuf.toString('ascii', pos + 4, pos + 8)
    if (size < 8 || pos + size > mfraBuf.length) break
    if (type === 'tfra' && size >= 24) {
      const version = mfraBuf[pos + 8]
      const tfraTrackId = mfraBuf.readUInt32BE(pos + 12)
      if (tfraTrackId === trackId) {
        const packed = mfraBuf.readUInt32BE(pos + 16)
        const lenTraf = ((packed >> 4) & 3) + 1
        const lenTrun = ((packed >> 2) & 3) + 1
        const lenSample = (packed & 3) + 1
        const count = mfraBuf.readUInt32BE(pos + 20)
        const timeBytes = version === 1 ? 8 : 4
        const entrySize = timeBytes * 2 + lenTraf + lenTrun + lenSample
        let cur = pos + 24
        let best: { moofOffset: number; baseSecs: number } | null = null
        for (let i = 0; i < count && cur + entrySize <= pos + size; i++) {
          const time =
            version === 1 ? Number(mfraBuf.readBigUInt64BE(cur)) : mfraBuf.readUInt32BE(cur)
          const moofOffset =
            version === 1 ? Number(mfraBuf.readBigUInt64BE(cur + 8)) : mfraBuf.readUInt32BE(cur + 4)
          const secs = time / timescale
          if (secs <= targetSecs + 0.05) {
            best = { moofOffset, baseSecs: secs }
          } else {
            break
          }
          cur += entrySize
        }
        return best
      }
    }
    pos += size
  }
  return null
}

/** Fetches soft subtitle tracks from the stream, converts them to WebVTT with FFmpeg, and seals
 *  them as encrypted WebVTT beside `outPath`. */
async function fetchAndSaveSubtitles(
  outPath: string,
  subs: Record<string, { url: string; language?: string; format?: string }>,
  ffmpegBin: string | null,
  masterKey: Buffer,
  nativeVault: NativeVaultClient | null
): Promise<SavedSubtitle[]> {
  const base = outPath.replace(/\.(mp4|cdv)$/i, '')
  const wrapKeyHex = deriveDeviceWrapKey(masterKey).toString('hex')
  const seal = async (vttBuf: Buffer, sealedPath: string): Promise<void> => {
    if (nativeVault) {
      try {
        await nativeVault.sealBuffer(vttBuf, sealedPath, wrapKeyHex)
        return
      } catch {
        /* fall back to JS vault sealer */
      }
    }
    sealBufferToVault(vttBuf, sealedPath, masterKey)
  }
  const entries = Object.entries(subs).filter(([loc, v]) => !!loc && !!v?.url)
  const results = await Promise.all(
    entries.map(async ([rawLocale, info]): Promise<SavedSubtitle | null> => {
      const locale = info.language || rawLocale
      const safeLoc = locale.replace(/[^a-zA-Z0-9_-]/g, '')
      if (!safeLoc) return null
      const sealedPath = `${base}.${safeLoc}.cdv-sub`
      try {
        const res = await fetch(info.url, { headers: cdnHeaders(), signal: AbortSignal.timeout(15_000) })
        if (!res.ok) return null
        const text = await res.text()
        if (!text.trim()) return null
        if (/^\s*WEBVTT/i.test(text)) {
          await seal(Buffer.from(text, 'utf8'), sealedPath)
          return { locale, file: sealedPath }
        }
        if (!ffmpegBin) return null
        const ext = (info.format || 'ass').replace(/[^a-z0-9]/gi, '') || 'ass'
        const tmpIn = `${base}.${safeLoc}.${ext}.tmp`
        const tmpVtt = `${base}.${safeLoc}.vtt.tmp`
        try {
          writeFileSync(tmpIn, text, 'utf8')
          const ok = await new Promise<boolean>((resolve) => {
            const child = spawn(ffmpegBin, ['-hide_banner', '-loglevel', 'error', '-y', '-i', tmpIn, '-f', 'webvtt', tmpVtt], {
              windowsHide: true,
              env: cleanChildEnv(),
              stdio: 'ignore'
            })
            child.on('error', () => resolve(false))
            child.on('close', (code) => resolve(code === 0))
          })
          if (!ok || !existsSync(tmpVtt)) return null
          await seal(readFileSync(tmpVtt), sealedPath)
          return { locale, file: sealedPath }
        } finally {
          rmSync(tmpIn, { force: true })
          rmSync(tmpVtt, { force: true })
        }
      } catch {
        return null
      }
    })
  )
  return results.filter((r): r is SavedSubtitle => r !== null).sort((a, b) => a.locale.localeCompare(b.locale))
}

async function fetchAndSaveThumbnail(outPath: string, url: string, masterKey: Buffer): Promise<string | null> {
  try {
    const res = await fetch(url, { headers: cdnHeaders(), signal: AbortSignal.timeout(15_000) })
    if (!res.ok) return null
    const ct = (res.headers.get('content-type') || '').toLowerCase()
    const ext = ct.includes('png') ? 'png' : ct.includes('webp') ? 'webp' : 'jpg'
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length === 0 || buf.length > 5 * 1024 * 1024) return null
    const base = outPath.replace(/\.(mp4|cdv)$/i, '')
    const thumbPath = `${base}.thumb.${ext}.cdv-img`
    sealBufferToVault(buf, thumbPath, masterKey)
    return thumbPath
  } catch {
    return null
  }
}

async function fetchAndSaveSeekThumbnails(outPath: string, episodeId: string, masterKey: Buffer): Promise<string | null> {
  try {
    const bytes = await loadThumbnails(episodeId)
    if (!bytes || bytes.byteLength === 0) return null
    const base = outPath.replace(/\.(mp4|cdv)$/i, '')
    const bifPath = `${base}.bif.cdv-bif`
    sealBufferToVault(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength), bifPath, masterKey)
    return bifPath
  } catch {
    return null
  }
}

export type OfflineTokenValidator = (kind: 'media' | 'sub' | 'thumb' | 'live', token: string, id: string) => boolean

function destAllowed(request: Request, allowed: readonly string[]): boolean {
  const dest = request.headers.get('sec-fetch-dest')?.toLowerCase()
  if (!dest) return true
  return allowed.includes(dest)
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (process.platform !== 'win32') {
    try {
      chmodSync(dir, 0o700)
    } catch {
      /* non-POSIX filesystems (e.g. exFAT SD card) ignore chmod */
    }
  }
}

/** Loads a CDV2-sealed JSON catalog file, migrating a legacy plaintext JSON file once if present. */
export function loadSealedJson<T>(vaultFile: string, legacyJsonFile: string, masterKey: Buffer, fallback: T): T {
  if (existsSync(vaultFile)) {
    try {
      return JSON.parse(openVaultBuffer(vaultFile, masterKey).toString('utf8')) as T
    } catch {
      return fallback
    }
  }
  if (existsSync(legacyJsonFile)) {
    try {
      const parsed = JSON.parse(readFileSync(legacyJsonFile, 'utf8')) as T
      saveSealedJson(vaultFile, parsed, masterKey)
      rmSync(legacyJsonFile, { force: true })
      return parsed
    } catch {
      return fallback
    }
  }
  return fallback
}

export function saveSealedJson(vaultFile: string, value: unknown, masterKey: Buffer): void {
  try {
    sealBufferToVault(Buffer.from(JSON.stringify(value), 'utf8'), vaultFile, masterKey)
  } catch {
    /* ignore */
  }
}

/** In-process Electron protocol handler (`crunchy-offline://vault/<token>/...`) with strict
 *  vault-only playback, per-playback scoped tokens, Sec-Fetch-Dest checks, and O(1) random-access
 *  CDV2 AES-256-GCM Range streaming — zero listening TCP ports. */
export function createOfflineProtocolHandler(
  fileFor: (id: string) => string | null,
  subtitleFileFor: (id: string, locale: string) => string | null,
  thumbnailFileFor: (id: string) => string | null,
  masterKey: Buffer,
  tokenCheck: string | OfflineTokenValidator,
  liveStreamFor?: (id: string) => Readable | null
): (request: Request) => Response
export function createOfflineProtocolHandler(
  fileFor: (id: string) => string | null,
  subtitleFileFor: (id: string, locale: string) => string | null,
  thumbnailFileFor: (id: string) => string | null,
  masterKey: Buffer,
  tokenCheck: string | OfflineTokenValidator,
  liveStreamFor: ((id: string) => Readable | null) | undefined,
  nativeVault: NativeVaultClient | null | undefined
): (request: Request) => Response | Promise<Response>
export function createOfflineProtocolHandler(
  fileFor: (id: string) => string | null,
  subtitleFileFor: (id: string, locale: string) => string | null,
  thumbnailFileFor: (id: string) => string | null,
  masterKey: Buffer,
  tokenCheck: string | OfflineTokenValidator,
  liveStreamFor?: (id: string) => Readable | null,
  nativeVault?: NativeVaultClient | null
): (request: Request) => Response | Promise<Response> {
  const validateToken: OfflineTokenValidator =
    typeof tokenCheck === 'string' ? (_kind, tok) => tok === tokenCheck : tokenCheck
  const corsHeaders = { 'Access-Control-Allow-Origin': '*' }
  const wrapKeyHex = deriveDeviceWrapKey(masterKey).toString('hex')

  return (request: Request): Response | Promise<Response> => {
    let url: URL
    try {
      url = new URL(request.url)
    } catch {
      return new Response('bad request', { status: 400 })
    }
    if (url.protocol !== `${OFFLINE_PROTOCOL}:` || url.hostname !== 'vault') {
      return new Response('forbidden', { status: 403 })
    }
    let rawPath: string
    try {
      rawPath = decodeURIComponent(url.pathname)
    } catch {
      return new Response('bad request', { status: 400 })
    }
    const tokenMatch = /^\/([^/]+)(\/.*)$/.exec(rawPath)
    if (!tokenMatch) {
      return new Response('forbidden', { status: 403 })
    }
    const [, token, pathname] = tokenMatch
    const isHead = request.method.toUpperCase() === 'HEAD'

    const thumbMatch = /^\/thumb\/([a-z0-9-]+)$/i.exec(pathname)
    if (thumbMatch) {
      if (!validateToken('thumb', token, thumbMatch[1]) || !destAllowed(request, ['image'])) {
        return new Response('forbidden', { status: 403 })
      }
      const thumbFile = thumbnailFileFor(thumbMatch[1])
      if (!thumbFile || !existsSync(thumbFile)) return new Response('not found', { status: 404 })
      if (!isVaultFile(thumbFile)) return new Response('forbidden', { status: 403 })
      try {
        const data = openVaultBuffer(thumbFile, masterKey)
        const cleanName = thumbFile.replace(/\.cdv-img$/i, '')
        const ext = path.extname(cleanName).toLowerCase()
        const mime = ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg'
        return new Response(isHead ? null : new Uint8Array(data), {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': mime,
            'Content-Length': String(data.length),
            'Cache-Control': 'no-store'
          }
        })
      } catch {
        return new Response('forbidden', { status: 403 })
      }
    }

    const subMatch = /^\/sub\/([a-z0-9-]+)\/([^/]+)$/i.exec(pathname)
    if (subMatch) {
      if (!validateToken('sub', token, subMatch[1]) || !destAllowed(request, ['track'])) {
        return new Response('forbidden', { status: 403 })
      }
      const subFile = subtitleFileFor(subMatch[1], subMatch[2])
      if (!subFile || !existsSync(subFile)) return new Response('not found', { status: 404 })
      if (!isVaultFile(subFile)) return new Response('forbidden', { status: 403 })
      try {
        const data = openVaultBuffer(subFile, masterKey)
        return new Response(isHead ? null : new Uint8Array(data), {
          status: 200,
          headers: {
            ...corsHeaders,
            'Content-Type': 'text/vtt; charset=utf-8',
            'Content-Length': String(data.length),
            'Cache-Control': 'no-store'
          }
        })
      } catch {
        return new Response('forbidden', { status: 403 })
      }
    }

    const liveMatch = /^\/live\/([a-z0-9-]+)$/i.exec(pathname)
    if (liveMatch) {
      if (!validateToken('live', token, liveMatch[1]) || !destAllowed(request, ['empty', 'video', 'audio'])) {
        return new Response('forbidden', { status: 403 })
      }
      const liveNode = liveStreamFor?.(liveMatch[1])
      if (!liveNode) return new Response('not found', { status: 404 })
      liveNode.on('error', () => {
        /* client aborted */
      })
      return new Response(isHead ? null : (Readable.toWeb(liveNode) as unknown as ReadableStream), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'video/mp4',
          'Cache-Control': 'no-store'
        }
      })
    }

    const match = /^\/media\/([a-z0-9-]+)$/i.exec(pathname)
    if (!match) return new Response('not found', { status: 404 })
    if (!validateToken('media', token, match[1]) || !destAllowed(request, ['video', 'audio'])) {
      return new Response('forbidden', { status: 403 })
    }
    const file = fileFor(match[1])
    if (!file || !existsSync(file)) return new Response('not found', { status: 404 })
    if (!isVaultFile(file)) return new Response('forbidden', { status: 403 })

    const rangeHeader = request.headers.get('range')
    const buildMediaResponse = (
      size: number,
      toBody: (range?: { start: number; end: number }) => ReadableStream | null
    ): Response => {
      if (rangeHeader) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
        if (!m || (!m[1] && !m[2])) {
          return new Response(null, { status: 416, headers: { ...corsHeaders, 'Content-Range': `bytes */${size}` } })
        }
        let start: number
        let end: number
        if (!m[1] && m[2]) {
          const suffix = parseInt(m[2], 10)
          if (!Number.isFinite(suffix) || suffix <= 0) {
            return new Response(null, { status: 416, headers: { ...corsHeaders, 'Content-Range': `bytes */${size}` } })
          }
          start = Math.max(0, size - suffix)
          end = size - 1
        } else {
          start = parseInt(m[1], 10)
          end = m[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1
        }
        if (start >= size || start > end) {
          return new Response(null, { status: 416, headers: { ...corsHeaders, 'Content-Range': `bytes */${size}` } })
        }
        return new Response(toBody({ start, end }), {
          status: 206,
          headers: {
            ...corsHeaders,
            'Content-Type': 'video/mp4',
            'Content-Length': String(end - start + 1),
            'Content-Range': `bytes ${start}-${end}/${size}`,
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store'
          }
        })
      }
      return new Response(toBody(), {
        status: 200,
        headers: {
          ...corsHeaders,
          'Content-Type': 'video/mp4',
          'Content-Length': String(size),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store'
        }
      })
    }

    if (nativeVault) {
      return (async (): Promise<Response> => {
        let size: number
        let useNative = true
        try {
          size = await nativeVault.stat(file, wrapKeyHex)
        } catch {
          // Legacy CDV1 fallback only; CDV2 containers sealed with native app-salt require vault-agent.
          try {
            size = vaultPlaintextSize(file, masterKey)
            useNative = false
          } catch {
            return new Response('forbidden', { status: 403 })
          }
        }
        if (!useNative) {
          return buildMediaResponse(size, (r) => {
            if (isHead) return null
            const nodeStream = createVaultReadStream(file, masterKey, r).stream
            nodeStream.on('error', () => {
              /* client aborted seek */
            })
            return Readable.toWeb(nodeStream) as unknown as ReadableStream
          })
        }
        // Compute validated range upfront so we can open the native stream cleanly.
        let reqRange: { start: number; end: number } | undefined
        if (rangeHeader) {
          const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
          if (!m || (!m[1] && !m[2])) {
            return new Response(null, { status: 416, headers: { ...corsHeaders, 'Content-Range': `bytes */${size}` } })
          }
          let start: number
          let end: number
          if (!m[1] && m[2]) {
            const suffix = parseInt(m[2], 10)
            if (!Number.isFinite(suffix) || suffix <= 0) {
              return new Response(null, { status: 416, headers: { ...corsHeaders, 'Content-Range': `bytes */${size}` } })
            }
            start = Math.max(0, size - suffix)
            end = size - 1
          } else {
            start = parseInt(m[1], 10)
            end = m[2] ? Math.min(parseInt(m[2], 10), size - 1) : size - 1
          }
          if (start >= size || start > end) {
            return new Response(null, { status: 416, headers: { ...corsHeaders, 'Content-Range': `bytes */${size}` } })
          }
          reqRange = { start, end }
        }
        let body: ReadableStream | null = null
        if (!isHead) {
          try {
            const opened = await nativeVault.createWebReadStream(file, wrapKeyHex, reqRange, size)
            body = opened.stream
          } catch {
            return new Response('forbidden', { status: 403 })
          }
        }
        return buildMediaResponse(size, () => body)
      })()
    }

    let size: number
    try {
      size = vaultPlaintextSize(file, masterKey)
    } catch {
      return new Response('forbidden', { status: 403 })
    }

    return buildMediaResponse(size, (r) => {
      if (isHead) return null
      const nodeStream = createVaultReadStream(file, masterKey, r).stream
      nodeStream.on('error', () => {
        /* client aborted seek */
      })
      return Readable.toWeb(nodeStream) as unknown as ReadableStream
    })
  }
}

function unescapeMountPath(raw: string): string {
  return raw.replace(/\\([0-7]{3})/g, (_m, oct) => String.fromCharCode(parseInt(oct, 8)))
}

const VIRTUAL_FS_TYPES = new Set(['tmpfs', 'devtmpfs', 'squashfs', 'overlay', 'proc', 'sysfs', 'fuse.portal', 'autofs'])

/** Parses Linux `/proc/mounts` lines for writable mounted removable/external storage (microSD, USB). */
export function parseLinuxMounts(procMounts: string): { device: string; mountPoint: string; kind: 'sd' | 'external'; name: string }[] {
  const seen = new Set<string>()
  const out: { device: string; mountPoint: string; kind: 'sd' | 'external'; name: string }[] = []
  for (const line of procMounts.split(/\r?\n/)) {
    const parts = line.split(' ')
    if (parts.length < 4) continue
    const [device, rawMount, fsType, opts] = parts
    if (VIRTUAL_FS_TYPES.has(fsType)) continue
    if (!opts.split(',').includes('rw')) continue
    const mountPoint = unescapeMountPath(rawMount)
    if (!mountPoint.startsWith('/run/media/') && !mountPoint.startsWith('/media/')) continue
    const key = path.resolve(mountPoint)
    if (seen.has(key)) continue
    seen.add(key)
    const name = path.basename(mountPoint) || 'External'
    const kind: 'sd' | 'external' = /mmcblk/i.test(device) || /mmcblk/i.test(name) ? 'sd' : 'external'
    out.push({ device, mountPoint, kind, name })
  }
  return out
}

function statFreeBytes(dir: string): number | null {
  let cur = dir
  for (let i = 0; i < 6 && cur; i++) {
    if (existsSync(cur)) {
      try {
        const st = statfsSync(cur)
        const avail = Number(st.bavail) * Number(st.bsize)
        return Number.isFinite(avail) && avail >= 0 ? avail : null
      } catch {
        return null
      }
    }
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return null
}

function detectStorageLocations(defaultDir: string, currentDir: string): StorageLocation[] {
  const locations: StorageLocation[] = [
    {
      label: 'Internal storage',
      path: defaultDir,
      freeBytes: statFreeBytes(defaultDir),
      kind: 'internal'
    }
  ]
  const seen = new Set<string>([path.resolve(defaultDir)])

  if (process.platform === 'linux') {
    try {
      const mounts = parseLinuxMounts(readFileSync('/proc/mounts', 'utf8'))
      for (const m of mounts) {
        const candidate = path.join(m.mountPoint, 'CrunchyDeck')
        const resolved = path.resolve(candidate)
        if (seen.has(resolved)) continue
        seen.add(resolved)
        locations.push({
          label: m.kind === 'sd' ? `microSD · ${m.name}` : `External · ${m.name}`,
          path: candidate,
          freeBytes: statFreeBytes(m.mountPoint),
          kind: m.kind
        })
      }
    } catch {
      /* /proc/mounts unavailable */
    }
  } else if (process.platform === 'darwin') {
    try {
      for (const name of readdirSync('/Volumes')) {
        const vol = path.join('/Volumes', name)
        if (path.resolve(vol) === '/') continue
        const candidate = path.join(vol, 'CrunchyDeck')
        const resolved = path.resolve(candidate)
        if (seen.has(resolved)) continue
        seen.add(resolved)
        locations.push({ label: `External · ${name}`, path: candidate, freeBytes: statFreeBytes(vol), kind: 'external' })
      }
    } catch {
      /* ignore */
    }
  } else if (process.platform === 'win32') {
    const defaultRoot = path.parse(defaultDir).root.toUpperCase()
    for (let code = 67; code <= 90; code++) {
      const drive = `${String.fromCharCode(code)}:\\`
      if (drive === defaultRoot || !existsSync(drive)) continue
      const candidate = path.join(drive, 'CrunchyDeck')
      const resolved = path.resolve(candidate)
      if (seen.has(resolved)) continue
      seen.add(resolved)
      locations.push({
        label: `Drive ${drive.slice(0, 2)}`,
        path: candidate,
        freeBytes: statFreeBytes(drive),
        kind: 'external'
      })
    }
  }

  const resolvedCur = path.resolve(currentDir)
  if (currentDir && !seen.has(resolvedCur)) {
    locations.push({
      label: 'Custom folder',
      path: currentDir,
      freeBytes: statFreeBytes(currentDir),
      kind: 'custom'
    })
  }
  return locations
}

async function moveFileAcrossDevices(src: string, dest: string): Promise<void> {
  if (path.resolve(src) === path.resolve(dest)) return
  ensurePrivateDir(path.dirname(dest))
  try {
    await renameFile(src, dest)
  } catch (err: any) {
    if (err?.code === 'EXDEV') {
      const tmp = `${dest}.move-tmp`
      try {
        await copyFile(src, tmp)
        await renameFile(tmp, dest)
        await unlinkFile(src)
      } catch (copyErr) {
        await unlinkFile(tmp).catch(() => {})
        throw copyErr
      }
      return
    }
    throw err
  }
}

function sweepStaleTempFiles(dir: string) {
  const vaultDir = path.join(dir, '.crunchy-cache')
  if (!existsSync(vaultDir)) return
  try {
    for (const name of readdirSync(vaultDir)) {
      if (
        (name.startsWith('.tmp-') && name.endsWith('.mp4')) ||
        name.endsWith('.seal-tmp') ||
        name.endsWith('.move-tmp') ||
        name.endsWith('.wdv-tmp')
      ) {
        rmSync(path.join(vaultDir, name), { force: true })
      }
    }
  } catch {
    /* ignore */
  }
}

let resetCleanupHook: (() => void) | null = null
export function resetDownloadsState(): void {
  resetCleanupHook?.()
}

export function initDownloads() {
  const tool = findTool()
  const nativeVault = tool ? new NativeVaultClient(tool) : null
  const defaultDir = () => path.join(app.getPath('userData'), 'offline')
  const settingsFile = path.join(app.getPath('userData'), 'downloads.json')
  const libraryVaultFile = path.join(app.getPath('userData'), 'downloads-library.cdv')
  const legacyLibraryFile = path.join(app.getPath('userData'), 'downloads-library.json')
  const masterKey = loadOrCreateDeviceKey(path.join(app.getPath('userData'), 'offline-vault.key'), safeStorage)
  const defaultMaxHeight = detectDefaultMaxHeight()
  let persistedUsed = false
  const readSettings = (): DownloadSettings => {
    try {
      const j = JSON.parse(readFileSync(settingsFile, 'utf8'))
      persistedUsed = !!j.used
      return {
        dir: typeof j.dir === 'string' && j.dir ? j.dir : defaultDir(),
        maxHeight: QUALITY_PRESETS.includes(j.maxHeight) ? j.maxHeight : defaultMaxHeight
      }
    } catch {
      return { dir: defaultDir(), maxHeight: defaultMaxHeight }
    }
  }
  let settings = readSettings()
  const saveSettings = () => {
    try {
      writeFileSync(settingsFile, JSON.stringify({ ...settings, used: persistedUsed }), { mode: 0o600 })
    } catch {
      /* ignore */
    }
  }
  const loadLibrary = (): DownloadItem[] => {
    const parsed = loadSealedJson<unknown>(libraryVaultFile, legacyLibraryFile, masterKey, [])
    return Array.isArray(parsed) ? (parsed as DownloadItem[]) : []
  }
  const saveLibrary = (doneItems: DownloadItem[]) => {
    saveSealedJson(libraryVaultFile, doneItems, masterKey)
  }

  // Series pages offline: each series' text and art, sealed beside the library (not in the
  // downloads folder, so a folder move leaves it be).
  const seriesVaultFile = path.join(app.getPath('userData'), 'downloads-series.cdv')
  const legacySeriesFile = path.join(app.getPath('userData'), 'downloads-series.json')
  const seriesDir = path.join(app.getPath('userData'), 'offline-series')
  const seriesStore: Record<string, OfflineSeries> = (() => {
    const j = loadSealedJson<unknown>(seriesVaultFile, legacySeriesFile, masterKey, {})
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, OfflineSeries>) : {}
  })()
  const saveSeriesStore = () => {
    saveSealedJson(seriesVaultFile, seriesStore, masterKey)
  }
  const savingSeries = new Set<string>()
  const saveSeries = (id: string) => {
    if (seriesStore[id] || savingSeries.has(id)) return
    savingSeries.add(id)
    void (async () => {
      const locale = (await getProfilePrefs().catch(() => null))?.displayLanguage || 'en-US' // as the online page shows it
      const { series, seasons } = await loadSeries(id, locale)
      if (!series) return
      // The same variants the online series page and cards use (map.ts).
      const pick = (sets: any, i: number): string | null => {
        const v = sets?.[0]
        return Array.isArray(v) ? (v[i]?.source ?? v[v.length - 1]?.source ?? null) : null
      }
      const art = (kind: string, url: string | null) =>
        url ? fetchAndSaveThumbnail(path.join(seriesDir, `${id}.${kind}`), url, masterKey) : Promise.resolve(null)
      ensurePrivateDir(seriesDir)
      const [posterFile, backgroundFile] = await Promise.all([
        art('poster', pick(series.images?.poster_tall, 2)),
        art('background', pick(series.images?.poster_wide, 4))
      ])
      const seen = new Set<number>()
      seriesStore[id] = {
        id,
        title: series.title ?? '',
        description: series.description ?? '',
        seasons: (seasons as any[]).flatMap((s) => {
          const number = s.season_number ?? 0
          if (seen.has(number)) return [] // one entry per dub; keep the first
          seen.add(number)
          return [{ number, title: s.title ?? `Season ${number}` }]
        }),
        posterFile,
        backgroundFile
      }
      saveSeriesStore()
      send()
    })()
      .catch(() => {
        /* offline or signed out: tried again on the next download or Downloads visit */
      })
      .finally(() => savingSeries.delete(id))
  }
  // A series goes once none of its episodes are left in the list.
  const pruneSeries = () => {
    const used = new Set(queue.snapshotSync().items.map((i) => i.seriesId))
    let changed = false
    for (const s of Object.values(seriesStore)) {
      if (used.has(s.id)) continue
      for (const f of [s.posterFile, s.backgroundFile]) if (f) rmSync(f, { force: true })
      delete seriesStore[s.id]
      changed = true
    }
    if (changed) saveSeriesStore()
  }
  const seriesArtFor = (key: string): string | null => {
    const m = /^series-(.+)-(poster|background)$/.exec(key)
    const s = m ? seriesStore[m[1]] : undefined
    return (m?.[2] === 'poster' ? s?.posterFile : s?.backgroundFile) ?? null
  }

  const bundledFfmpeg = tool ? findFfmpeg(tool) : null
  const ffmpegBinDir = path.join(app.getPath('userData'), 'bin')
  const managedSpec = managedFfmpegSpec()
  // Priority: bundled sidecar copy -> fixed root-owned OS ffmpeg -> SHA-256 verified app-private copy.
  // Untrusted PATH lookup is allowed only in unpackaged dev builds.
  const resolveFfmpeg = (): string | null => {
    if (bundledFfmpeg) return bundledFfmpeg
    const trusted = findTrustedSystemFfmpeg(process.platform)
    if (trusted) return trusted
    const verifiedManaged = verifyManagedFfmpegIntegrity(ffmpegBinDir)
    if (verifiedManaged) return verifiedManaged
    if (!app.isPackaged) {
      const rawManaged = findManagedFfmpeg(ffmpegBinDir)
      if (findSystemFfmpeg(process.env.PATH, process.platform, rawManaged)) return null
    }
    return null
  }
  const resolveFfmpegExecutable = (): string | null => {
    if (bundledFfmpeg) return bundledFfmpeg
    const trusted = findTrustedSystemFfmpeg(process.platform)
    if (trusted) return trusted
    const verifiedManaged = verifyManagedFfmpegIntegrity(ffmpegBinDir)
    if (verifiedManaged) return verifiedManaged
    if (!app.isPackaged) {
      const rawManaged = findManagedFfmpeg(ffmpegBinDir)
      return findSystemFfmpeg(process.env.PATH, process.platform, rawManaged)
    }
    return null
  }
  const queue = createQueue(
    {
      tool,
      ffmpeg: resolveFfmpeg,
      ffmpegSizeMb: managedSpec?.approxSizeMb ?? null,
      installFfmpeg: managedSpec
        ? async (onProgress) => {
            const res = await installManagedFfmpeg(ffmpegBinDir, { onProgress })
            return res.path
          }
        : undefined,
      dataDir: path.join(app.getPath('userData'), 'wdv-cdm'),
      resolve: (episodeId) => resolveStream(episodeId, { fetchSoftSubtitles: true }),
      release: releaseStream,
      getPrefs: () => getProfilePrefs().catch(() => null),
      saveSubtitles: (outPath, subs) => fetchAndSaveSubtitles(outPath, subs, resolveFfmpegExecutable(), masterKey, nativeVault),
      saveThumbnail: (outPath, url) => fetchAndSaveThumbnail(outPath, url, masterKey),
      saveSeekThumbnails: (outPath, episodeId) => fetchAndSaveSeekThumbnails(outPath, episodeId, masterKey),
      loadMarkers: async (contentId, fallbackId) => {
        const hasAny = (m: SkipMarkers) => !!(m.intro || m.credits || m.recap || m.preview)
        const primary = await skipMarkers(contentId)
        if (hasAny(primary)) return primary
        if (fallbackId && fallbackId !== contentId) {
          const fallback = await skipMarkers(fallbackId)
          if (hasAny(fallback)) return fallback
        }
        return null
      },
      saveSeries,
      vaultKeyHex: deriveDeviceWrapKey(masterKey).toString('hex'),
      spawn: ((cmd: string, args?: readonly string[], opts?: any) => {
        const env = cleanChildEnv(opts?.env ?? process.env)
        return spawn(cmd, args ?? [], { ...opts, env })
      }) as typeof spawn,
      exists: existsSync,
      mkdir: ensurePrivateDir,
      removeWorking: (outPath) => removeWorkingFiles(outPath, readdirSync, rmSync),
      fileSize: (p) => {
        try {
          return statSync(p).size
        } catch {
          return null
        }
      },
      deleteFile: (p) => rmSync(p, { force: true }),
      moveFile: moveFileAcrossDevices,
      loadLibrary,
      saveLibrary,
      initialUsed: persistedUsed,
      onUsed: () => {
        persistedUsed = true
        saveSettings()
      },
      diskFree: statFreeBytes,
      onPlayheadSaved: (episodeId, playhead) => {
        // Best-effort sync to Crunchyroll (queues locally if offline and flushes on reconnect).
        void syncRemotePlayhead(episodeId, playhead)
      },
      log: (...a) => console.log(...a)
    },
    () => settings
  )

  sweepStaleTempFiles(settings.dir)

  const liveRegistry = initWatchTogetherLiveStream({
    tool,
    resolveFfmpeg: resolveFfmpegExecutable,
    dataDir: path.join(app.getPath('userData'), 'wdv-cdm'),
    defaultMaxHeight: () => settings.maxHeight ?? defaultMaxHeight
  })

  // LAN-only Watch Together HTTP fan-out: shares either the active live fMP4 broadcaster (online
  // episodes encoded once) or a zero-reencode remuxed fMP4 broadcaster (offline vault episodes)
  // sealed in per-connection CDVS AES-256-GCM frames over the existing LAN WebSocket server.
  // Strictly gated by private LAN IP + active joined WebSocket peer IP + active LAN host +
  // X-Crunchy-WT header + connection caps + per-share 192-bit token. Zero plaintext MP4 crosses Wi-Fi.
  interface ActiveOfflineLanShare {
    token: string
    id: string
    lanStreamKey: Buffer
    broadcaster: LiveFmp4Broadcaster
    stop: () => void
  }
  let activeLanOfflineShare: ActiveOfflineLanShare | null = null
  const stopOfflineLanShare = () => {
    const cur = activeLanOfflineShare
    activeLanOfflineShare = null
    if (cur) cur.stop()
  }
  const tokensEqual = (a: string, b: string): boolean => {
    if (!a || !b || a.length !== b.length) return false
    try {
      return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
    } catch {
      return false
    }
  }
  const activeHttpByIp = new Map<string, number>()
  let activeHttpTotal = 0
  const MAX_STREAMS_PER_IP = 2
  const MAX_STREAMS_TOTAL = 10

  onWatchTogetherLanHostStop(() => {
    stopOfflineLanShare()
    liveRegistry.stopAll()
  })
  setWatchTogetherLanStreamHandler((req, res) => {
    if (!req.url || (req.method !== 'GET' && req.method !== 'HEAD')) return false
    let pathname = ''
    try {
      pathname = decodeURIComponent(new URL(req.url, 'http://localhost').pathname)
    } catch {
      return false
    }
    const m = /^\/stream\/([a-f0-9]{48})\/(live|offline)\/([a-z0-9-]+)$/i.exec(pathname)
    if (!m) return false
    const [, token, kind, id] = m
    const isHead = req.method === 'HEAD'
    const origin = allowedLanAppOrigin(typeof req.headers.origin === 'string' ? req.headers.origin : undefined)
    const baseHeaders: Record<string, string> = {
      ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
      'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
      'Access-Control-Allow-Headers': 'X-Crunchy-WT',
      'Content-Type': 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store'
    }
    const remoteIp = normalizeLanIp(req.socket.remoteAddress)
    if (
      !isWatchTogetherLanHosting() ||
      !isActiveWatchTogetherLanPeerIp(remoteIp) ||
      req.headers['x-crunchy-wt'] !== '1'
    ) {
      res.writeHead(403, baseHeaders)
      res.end('Forbidden')
      return true
    }

    const perIpCount = activeHttpByIp.get(remoteIp) ?? 0
    if (!isHead && (perIpCount >= MAX_STREAMS_PER_IP || activeHttpTotal >= MAX_STREAMS_TOTAL)) {
      res.writeHead(429, baseHeaders)
      res.end('Too many active streams')
      return true
    }

    let encryptedStream: Readable | null = null
    if (kind === 'live') {
      encryptedStream = liveRegistry.subscribeLanStream(token, id)
    } else if (
      activeLanOfflineShare &&
      activeLanOfflineShare.id === id &&
      tokensEqual(activeLanOfflineShare.token, token)
    ) {
      encryptedStream = activeLanOfflineShare.broadcaster.subscribeEncrypted(activeLanOfflineShare.lanStreamKey)
    }

    if (!encryptedStream) {
      res.writeHead(403, baseHeaders)
      res.end('Forbidden')
      return true
    }
    if (isHead) {
      res.writeHead(200, baseHeaders)
      res.end()
      encryptedStream.destroy()
      return true
    }

    activeHttpTotal++
    activeHttpByIp.set(remoteIp, perIpCount + 1)
    let released = false
    const releaseSlot = () => {
      if (released) return
      released = true
      activeHttpTotal = Math.max(0, activeHttpTotal - 1)
      const n = (activeHttpByIp.get(remoteIp) ?? 1) - 1
      if (n <= 0) activeHttpByIp.delete(remoteIp)
      else activeHttpByIp.set(remoteIp, n)
      try {
        encryptedStream?.destroy()
      } catch {
        /* ignore */
      }
    }

    ;(res.socket as any)?.setNoDelay?.(true)
    res.writeHead(200, baseHeaders)
    encryptedStream.on('error', () => {
      releaseSlot()
      if (!res.writableEnded) res.end()
    })
    encryptedStream.once('end', releaseSlot)
    req.once('close', releaseSlot)
    res.once('close', releaseSlot)
    encryptedStream.pipe(res)
    return true
  })

  ipcMain.handle('wt:offlineShareStart', (_e, { id, startSecs }: { id: string; startSecs?: number }) =>
    wrap(async () => {
      if (!isWatchTogetherLanHosting() || !hasActiveWatchTogetherLanPeer()) {
        throw new Error('LAN video streaming requires an active local Wi-Fi viewer in your room.')
      }
      const file = queue.fileFor(id)
      if (!file || !existsSync(file) || !isVaultFile(file)) {
        throw new Error('Downloaded episode file not found.')
      }
      stopOfflineLanShare()

      const cleanStart = typeof startSecs === 'number' && Number.isFinite(startSecs) && startSecs > 0 ? startSecs : 0
      const wrapKeyHex = deriveDeviceWrapKey(masterKey).toString('hex')
      const openVaultRange = async (range?: { start: number; end: number }): Promise<{ stream: Readable; plaintextSize: number }> => {
        if (nativeVault) {
          try {
            return await nativeVault.createReadStream(file, wrapKeyHex, range)
          } catch {
            /* fall back to JS reader for legacy dev vaults */
          }
        }
        return createVaultReadStream(file, masterKey, range)
      }
      const readVaultSlice = async (start: number, end: number): Promise<{ data: Buffer; size: number }> => {
        if (nativeVault) {
          try {
            return await nativeVault.readRange(file, wrapKeyHex, start, end)
          } catch {
            /* fall back to JS reader */
          }
        }
        const { stream, plaintextSize } = createVaultReadStream(file, masterKey, { start, end })
        const chunks: Buffer[] = []
        for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
        return { data: Buffer.concat(chunks), size: plaintextSize }
      }

      // Fast, zero-FFmpeg path for already-fragmented MP4 vault downloads (all current downloads):
      // read ftyp+moov + optional mfra seek index and stream fragments straight into the encrypted broadcaster.
      let fmp4Layout: ReturnType<typeof inspectFmp4Init> = null
      let fileSize = 0
      let initBuf: Buffer | null = null
      try {
        const head = await readVaultSlice(0, 256 * 1024 - 1)
        fileSize = head.size
        fmp4Layout = inspectFmp4Init(head.data)
        if (fmp4Layout) {
          initBuf = head.data.subarray(0, fmp4Layout.initEnd)
        }
      } catch {
        fmp4Layout = null
      }

      if (fmp4Layout && initBuf && fileSize > fmp4Layout.initEnd) {
        let startOffset = fmp4Layout.initEnd
        let endOffset = fileSize - 1
        let actualBaseSecs = 0

        // Parse trailing `mfro` + `mfra` box for instant seeking and to exclude `mfra` from MSE segments.
        if (fileSize >= 32) {
          try {
            const tail = await readVaultSlice(fileSize - 16, fileSize - 1)
            if (tail.data.length === 16 && tail.data.toString('ascii', 4, 8) === 'mfro') {
              const mfraSize = tail.data.readUInt32BE(12)
              if (mfraSize >= 16 && mfraSize < fileSize - fmp4Layout.initEnd && mfraSize <= 4 * 1024 * 1024) {
                const mfraStart = fileSize - mfraSize
                endOffset = mfraStart - 1
                if (cleanStart > 0) {
                  const mfra = await readVaultSlice(mfraStart, fileSize - 1)
                  const hit = findFmp4SeekPoint(mfra.data, fmp4Layout.videoTrackId, fmp4Layout.videoTimescale, cleanStart)
                  if (hit && hit.moofOffset >= fmp4Layout.initEnd && hit.moofOffset < mfraStart) {
                    startOffset = hit.moofOffset
                    actualBaseSecs = hit.baseSecs
                  }
                }
              }
            }
          } catch {
            /* stream from startOffset if mfra is unavailable */
          }
        }

        const { stream: mediaStream } = await openVaultRange({ start: startOffset, end: endOffset })
        const lanToken = crypto.randomBytes(24).toString('hex')
        const lanStreamKey = crypto.randomBytes(32)
        const broadcaster = new LiveFmp4Broadcaster({
          onPauseSource: () => {
            try {
              mediaStream.pause()
            } catch {
              /* ignore */
            }
          },
          onResumeSource: () => {
            try {
              mediaStream.resume()
            } catch {
              /* ignore */
            }
          }
        })

        // Push ftyp+moov init segment immediately before streaming fragments.
        broadcaster.push(initBuf)

        const BURST_BYTES = 24 * 1024 * 1024
        const SUSTAINED_BPS = 2.5 * 1024 * 1024
        const startedAt = Date.now()
        let emittedBytes = initBuf.length
        let paceTimer: ReturnType<typeof setTimeout> | null = null
        let stopped = false

        mediaStream.on('data', (chunk: Buffer) => {
          if (stopped) return
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          broadcaster.push(buf)
          emittedBytes += buf.length
          if (emittedBytes > BURST_BYTES) {
            const targetMs = ((emittedBytes - BURST_BYTES) / SUSTAINED_BPS) * 1000
            const elapsedMs = Date.now() - startedAt
            if (targetMs > elapsedMs) {
              mediaStream.pause()
              if (paceTimer) clearTimeout(paceTimer)
              paceTimer = setTimeout(() => {
                paceTimer = null
                if (!stopped) mediaStream.resume()
              }, Math.min(1000, Math.ceil(targetMs - elapsedMs)))
            }
          }
        })
        mediaStream.on('end', () => broadcaster.end())
        mediaStream.on('error', () => {
          if (activeLanOfflineShare === share) activeLanOfflineShare = null
          stop()
        })

        const stop = () => {
          if (stopped) return
          stopped = true
          if (paceTimer) {
            clearTimeout(paceTimer)
            paceTimer = null
          }
          mediaStream.destroy()
          lanStreamKey.fill(0)
          broadcaster.end()
        }

        const share: ActiveOfflineLanShare = { token: lanToken, id, lanStreamKey, broadcaster, stop }
        activeLanOfflineShare = share
        return { downloadId: id, lanToken, lanStreamKey: lanStreamKey.toString('hex'), baseSecs: actualBaseSecs }
      }

      // Legacy non-fragmented MP4 fallback (requires FFmpeg to fragment on the fly).
      const ff = resolveFfmpegExecutable()
      if (!ff) {
        throw new Error('This older download needs to be re-downloaded for local Wi-Fi sharing without FFmpeg.')
      }

      const ffArgs = [
        '-hide_banner',
        '-loglevel',
        'error',
        '-re',
        '-i',
        'pipe:0',
        ...(cleanStart > 0 ? ['-ss', cleanStart.toFixed(3)] : []),
        '-map',
        '0:v:0',
        '-map',
        '0:a:0?',
        '-c',
        'copy',
        '-movflags',
        'frag_keyframe+empty_moov+default_base_moof',
        '-frag_duration',
        '500000',
        '-f',
        'mp4',
        'pipe:1'
      ]
      const child = spawn(ff, ffArgs, {
        windowsHide: true,
        env: cleanChildEnv(),
        stdio: ['pipe', 'pipe', 'ignore']
      })
      const { stream: vaultIn } = await openVaultRange()
      vaultIn.on('error', () => {
        try {
          child.kill('SIGTERM')
        } catch {
          /* ignore */
        }
      })
      child.stdin!.on('error', () => {
        vaultIn.destroy()
      })
      vaultIn.pipe(child.stdin!)

      const lanToken = crypto.randomBytes(24).toString('hex')
      const lanStreamKey = crypto.randomBytes(32)
      const broadcaster = new LiveFmp4Broadcaster({
        onPauseSource: () => {
          try {
            child.stdout?.pause()
          } catch {
            /* ignore */
          }
        },
        onResumeSource: () => {
          try {
            child.stdout?.resume()
          } catch {
            /* ignore */
          }
        }
      })

      // Pace offline remux output to real-time playback rate (24 MiB initial burst + 2.5 MiB/s)
      // so the sealed vault file can never be bulk-extracted over Wi-Fi.
      const BURST_BYTES = 24 * 1024 * 1024
      const SUSTAINED_BPS = 2.5 * 1024 * 1024
      const startedAt = Date.now()
      let emittedBytes = 0
      let paceTimer: ReturnType<typeof setTimeout> | null = null
      let stopped = false

      child.stdout!.on('data', (chunk: Buffer) => {
        if (stopped) return
        broadcaster.push(chunk)
        emittedBytes += chunk.length
        if (emittedBytes > BURST_BYTES) {
          const targetMs = ((emittedBytes - BURST_BYTES) / SUSTAINED_BPS) * 1000
          const elapsedMs = Date.now() - startedAt
          if (targetMs > elapsedMs) {
            child.stdout?.pause()
            if (paceTimer) clearTimeout(paceTimer)
            paceTimer = setTimeout(() => {
              paceTimer = null
              if (!stopped) child.stdout?.resume()
            }, Math.min(1000, Math.ceil(targetMs - elapsedMs)))
          }
        }
      })
      child.stdout!.on('end', () => broadcaster.end())

      const stop = () => {
        if (stopped) return
        stopped = true
        if (paceTimer) {
          clearTimeout(paceTimer)
          paceTimer = null
        }
        vaultIn.destroy()
        try {
          child.kill('SIGTERM')
        } catch {
          /* ignore */
        }
        lanStreamKey.fill(0)
        broadcaster.end()
      }

      const share: ActiveOfflineLanShare = { token: lanToken, id, lanStreamKey, broadcaster, stop }
      activeLanOfflineShare = share
      child.once('close', () => {
        if (activeLanOfflineShare === share) activeLanOfflineShare = null
        stop()
      })
      return { downloadId: id, lanToken, lanStreamKey: lanStreamKey.toString('hex'), baseSecs: cleanStart }
    })
  )
  ipcMain.handle('wt:offlineShareStop', () =>
    wrap(async () => {
      stopOfflineLanShare()
    })
  )
  ipcMain.handle('wt:wrapStreamKey', (_e, { keyHex, context }: { keyHex: string; context: string }) =>
    wrap(async () => {
      if (!isWatchTogetherLanHosting()) {
        throw new Error('LAN stream key wrapping requires an active local Wi-Fi room.')
      }
      if (!nativeVault) {
        throw new Error('Local media helper is not available in this build.')
      }
      const wrapped = await nativeVault.wrapStreamKey(keyHex, context)
      return { wrapped }
    })
  )
  ipcMain.handle('wt:unwrapStreamKey', (_e, { wrapped, context }: { wrapped: string; context: string }) =>
    wrap(async () => {
      if (!nativeVault) {
        throw new Error('Local media helper is not available in this build.')
      }
      const key = await nativeVault.unwrapStreamKey(wrapped, context)
      const keyB64 = key.toString('base64')
      key.fill(0)
      return { keyB64 }
    })
  )

  // Separate thumbnail token (valid only for /thumb/*) and per-playback single-episode token
  // minted on each `downloads:mediaUrl(id)` call (immediately revoking the previous episode's token).
  const thumbToken = crypto.randomBytes(24).toString('hex')
  const thumbBase = `${OFFLINE_PROTOCOL}://vault/${thumbToken}`
  let activePlayback: { token: string; id: string } | null = null
  const validateOfflineToken: OfflineTokenValidator = (kind, token, id) => {
    if (kind === 'thumb') return token === thumbToken
    if (kind === 'live') return liveRegistry.validateToken(token, id)
    return activePlayback !== null && activePlayback.token === token && activePlayback.id === id
  }
  protocol.handle(
    OFFLINE_PROTOCOL,
    createOfflineProtocolHandler(
      (id) => queue.fileFor(id),
      (id, locale) => queue.subtitleFileFor(id, locale),
      (id) => queue.thumbnailFileFor(id) ?? seriesArtFor(id),
      masterKey,
      validateOfflineToken,
      (id) => liveRegistry.takeStream(id),
      nativeVault
    )
  )

  const artUrl = (s: OfflineSeries, kind: 'poster' | 'background') => {
    const f = kind === 'poster' ? s.posterFile : s.backgroundFile
    return f && existsSync(f) ? `${thumbBase}/thumb/${encodeURIComponent(`series-${s.id}-${kind}`)}` : null
  }
  const decorate = (snap: DownloadSnapshot): DownloadSnapshot => ({
    ...snap,
    items: snap.items.map((item) =>
      item.thumbnailFile && existsSync(item.thumbnailFile)
        ? { ...item, thumbnail: `${thumbBase}/thumb/${encodeURIComponent(item.id)}` }
        : item
    ),
    series: Object.fromEntries(
      Object.values(seriesStore)
        .filter((s) => snap.items.some((i) => i.seriesId === s.id))
        .map((s) => [
          s.id,
          { id: s.id, title: s.title, description: s.description, seasons: s.seasons, poster: artUrl(s, 'poster'), background: artUrl(s, 'background') }
        ])
    )
  })

  // Progress goes out as it happens, without asking the program anything each time.
  const send = () => {
    const snap = decorate(queue.snapshotSync())
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send('downloads:changed', snap)
    }
  }
  queue.onChange(send)

  ipcMain.handle('downloads:snapshot', () =>
    wrap(async () => {
      const snap = await queue.snapshot()
      for (const i of snap.items) if (i.seriesId) saveSeries(i.seriesId) // backfills downloads saved before series data was
      return decorate(snap)
    })
  )
  ipcMain.handle(
    'downloads:start',
    (_e, { episodeId, hint, opts }: { episodeId: string; hint?: DownloadStartHint; opts?: DownloadStartOptions }) =>
      wrap(async () => queue.start(episodeId, hint, opts))
  )
  ipcMain.handle('downloads:cancel', (_e, { id }: { id: string }) => wrap(async () => queue.cancel(id)))
  ipcMain.handle('downloads:remove', (_e, { id, deleteFile }: { id: string; deleteFile?: boolean }) =>
    wrap(async () => {
      queue.remove(id, !!deleteFile)
      pruneSeries()
    })
  )
  ipcMain.handle('downloads:clearAll', () =>
    wrap(async () => {
      const n = queue.clearAll()
      pruneSeries()
      return n
    })
  )
  ipcMain.handle('downloads:setPlayhead', (_e, { id, playhead }: { id: string; playhead: number }) =>
    wrap(async () => queue.setPlayhead(id, playhead))
  )
  const wrapKeyHex = deriveDeviceWrapKey(masterKey).toString('hex')
  const indexCache = new Map<
    string,
    { diskSize: number; mtimeMs: number; meta: OfflineFmp4IndexMeta | null; useNative: boolean; syncCache: Map<number, boolean> }
  >()

  const statVault = async (file: string): Promise<{ size: number; useNative: boolean }> => {
    if (nativeVault) {
      try {
        return { size: await nativeVault.stat(file, wrapKeyHex), useNative: true }
      } catch {
        /* fall back to legacy Node vault */
      }
    }
    return { size: vaultPlaintextSize(file, masterKey), useNative: false }
  }

  const readVaultSlice = async (file: string, start: number, end: number, preferNative = true): Promise<Buffer> => {
    if (nativeVault && preferNative) {
      try {
        const { data } = await nativeVault.readRange(file, wrapKeyHex, start, end)
        return data
      } catch {
        /* fall back to legacy Node vault */
      }
    }
    const { stream } = createVaultReadStream(file, masterKey, { start, end })
    const chunks: Buffer[] = []
    for await (const c of stream) {
      chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    }
    return Buffer.concat(chunks)
  }

  // Pre-warm vault-agent in the background when cached episodes exist so first playback never
  // pays cold process spawn + host archive verification latency.
  if (nativeVault && queue.snapshotSync().items.some((i) => i.state === 'done')) {
    nativeVault.warm()
  }

  ipcMain.handle('downloads:mediaUrl', (_e, { id }: { id: string }) =>
    wrap(async () => {
      if (!queue.fileFor(id)) throw new Error('Downloaded file not found')
      const playToken = crypto.randomBytes(24).toString('hex')
      activePlayback = { token: playToken, id }
      return `${OFFLINE_PROTOCOL}://vault/${playToken}/media/${encodeURIComponent(id)}`
    })
  )
  const loadIndexEntry = async (id: string, file: string) => {
    const st = statSync(file)
    const hit = indexCache.get(file)
    if (hit && hit.diskSize === st.size && hit.mtimeMs === st.mtimeMs) return hit
    const t0 = Date.now()
    const { size, useNative } = await statVault(file)
    const meta = await readOfflineFmp4IndexWithMeta(size, (s, e) => readVaultSlice(file, s, e, useNative))
    const entry = { diskSize: st.size, mtimeMs: st.mtimeMs, meta, useNative, syncCache: new Map<number, boolean>() }
    indexCache.set(file, entry)
    if (indexCache.size > 16) {
      const oldest = indexCache.keys().next().value
      if (oldest !== undefined) indexCache.delete(oldest)
    }
    if (meta) {
      console.log(
        `[offline-mse] indexed ${id}: ${meta.index.fragments.length} frags, ${meta.index.duration.toFixed(1)}s in ${Date.now() - t0}ms`
      )
    }
    return entry
  }

  ipcMain.handle('downloads:mediaIndex', (_e, { id }: { id: string }) =>
    wrap(async () => {
      if (!activePlayback || activePlayback.id !== id) throw new Error('Playback session not active')
      const file = queue.fileFor(id)
      if (!file || !existsSync(file) || !isVaultFile(file)) return null
      const entry = await loadIndexEntry(id, file)
      return entry.meta ? entry.meta.index : null
    })
  )
  ipcMain.handle('downloads:mediaKeyframe', (_e, { id, index }: { id: string; index: number }) =>
    wrap(async () => {
      if (!activePlayback || activePlayback.id !== id) throw new Error('Playback session not active')
      const file = queue.fileFor(id)
      if (!file || !existsSync(file) || !isVaultFile(file)) throw new Error('Downloaded file not found')
      const entry = await loadIndexEntry(id, file)
      if (!entry.meta) return Math.max(0, Math.floor(Number(index) || 0))
      return findKeyframeFragmentIndex(
        entry.meta,
        index,
        (s, e) => readVaultSlice(file, s, e, entry.useNative),
        entry.syncCache
      )
    })
  )
  ipcMain.handle('downloads:mediaRange', (_e, { id, start, end }: { id: string; start: number; end: number }) =>
    wrap(async () => {
      if (!activePlayback || activePlayback.id !== id) throw new Error('Playback session not active')
      const file = queue.fileFor(id)
      if (!file || !existsSync(file) || !isVaultFile(file)) throw new Error('Downloaded file not found')
      const s = Math.floor(Number(start))
      const e = Math.floor(Number(end))
      const MAX_CHUNK = 4 * 1024 * 1024
      if (!Number.isSafeInteger(s) || !Number.isSafeInteger(e) || s < 0 || e < s || e - s + 1 > MAX_CHUNK) {
        throw new Error('Invalid media range')
      }
      const data = await readVaultSlice(file, s, e)
      return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
    })
  )
  ipcMain.handle('downloads:thumbnails', (_e, { id }: { id: string }) =>
    wrap(async () => {
      const bifFile = queue.bifFileFor(id)
      if (!bifFile || !existsSync(bifFile) || !isVaultFile(bifFile)) return null
      try {
        return new Uint8Array(openVaultBuffer(bifFile, masterKey))
      } catch {
        return null
      }
    })
  )
  ipcMain.handle('downloads:setup', () => wrap(() => queue.setup()))
  ipcMain.handle('downloads:acceptModule', () => wrap(() => queue.accept()))
  ipcMain.handle('downloads:declineModule', () => wrap(async () => queue.decline()))
  ipcMain.handle('downloads:storageLocations', () =>
    wrap(async () => detectStorageLocations(defaultDir(), settings.dir))
  )
  ipcMain.handle('downloads:setSettings', (_e, { patch }: { patch: Partial<DownloadSettings> }) =>
    wrap(async () => {
      const prevDir = settings.dir
      if (typeof patch.dir === 'string' && patch.dir) settings.dir = patch.dir
      if (patch.maxHeight !== undefined && QUALITY_PRESETS.includes(patch.maxHeight)) settings.maxHeight = patch.maxHeight
      saveSettings()
      const changed = path.resolve(settings.dir) !== path.resolve(prevDir)
      const migration = changed ? await queue.migrateDir(settings.dir) : { moved: 0, failed: 0 }
      send()
      return { ...settings, ...migration }
    })
  )
  ipcMain.handle('downloads:chooseFolder', () =>
    wrap(async () => {
      const win = BrowserWindow.getAllWindows()[0]
      const picked = win
        ? await dialog.showOpenDialog(win, { title: 'Offline storage location', defaultPath: settings.dir, properties: ['openDirectory', 'createDirectory'] })
        : { canceled: true, filePaths: [] as string[] }
      if (picked.canceled || !picked.filePaths[0]) return { ...settings, moved: 0, failed: 0 }
      const nextDir = picked.filePaths[0]
      const changed = path.resolve(nextDir) !== path.resolve(settings.dir)
      settings = { ...settings, dir: nextDir }
      saveSettings()
      const migration = changed ? await queue.migrateDir(nextDir) : { moved: 0, failed: 0 }
      send()
      return { ...settings, ...migration }
    })
  )

  resetCleanupHook = () => {
    try {
      liveRegistry.stopAll()
    } catch {
      /* ignore */
    }
    try {
      queue.stopAll()
    } catch {
      /* ignore */
    }
    try {
      queue.clearAll()
    } catch {
      /* ignore */
    }
    try {
      pruneSeries()
    } catch {
      /* ignore */
    }
    try {
      nativeVault?.close()
    } catch {
      /* ignore */
    }
  }

  app.on('before-quit', () => {
    liveRegistry.stopAll()
    queue.stopAll()
    nativeVault?.close()
    sweepStaleTempFiles(settings.dir)
  })
}
