import { writable, get } from 'svelte/store'
import { goto } from '$app/navigation'
import { placeholder } from '$lib/api/map'
import type { CrEpisode } from '$lib/api/types'

// Offline downloads, as the main process reports them. The layout subscribes once
// (watchDownloads) and fetches the initial snapshot so saved downloads and sidecar availability
// are known on every page (player, series, login).

export const downloads = writable<DownloadSnapshot>({
  available: true,
  used: false,
  tool: null,
  settings: { dir: '', maxHeight: 1080 },
  items: [],
  consent: null,
  setupBusy: false,
  setupError: null,
  diskFreeBytes: null,
  cacheBytes: 0
})

/** True once the user has triggered at least one download (or already has saved items). */
export const downloadsUnlocked = (s: DownloadSnapshot): boolean =>
  s.available && (!!s.used || s.items.length > 0)

/** True when the offline helper is bundled and Widevine module consent and/or FFmpeg still need setup. */
export function needsMediaSetup(s: DownloadSnapshot): boolean {
  if (!s.available || !s.tool) return false
  const mod = s.tool.module
  const widevineReady = !!(mod?.supported && mod?.consented && (mod?.installed || mod?.browserCopy))
  const ffmpegReady = !!s.tool.ffmpeg
  return !(widevineReady && ffmpegReady)
}

export const QUALITY_OPTIONS: { value: number | null; label: string }[] = [
  { value: null, label: 'Best' },
  { value: 1080, label: '1080p' },
  { value: 720, label: '720p' },
  { value: 480, label: '480p' },
  { value: 360, label: '360p' }
]

export async function refreshDownloads(): Promise<DownloadSnapshot | null> {
  const res = await window.cr?.downloads?.snapshot()
  if (res?.ok) {
    downloads.set(res.data)
    return res.data
  }
  return null
}

const redirected = new Set<string>()

export function watchDownloads(): void {
  window.cr?.downloads?.onChange((change: DownloadChange) => {
    downloads.update((s) => ({ ...s, ...change }))
    // A download that failed because the account was signed out sends the user to log in, as any
    // other call does. Once per download: the page beneath may already be gone.
    for (const item of change.items) {
      if (item.authExpired && !redirected.has(item.id)) {
        redirected.add(item.id)
        goto('/login')
      }
    }
  })
  void refreshDownloads()
}

export function moduleConsentOpen(): boolean {
  return !!get(downloads).consent
}

export function startDownload(
  episodeId: string,
  hint?: DownloadStartHint,
  opts?: DownloadStartOptions
): void {
  void window.cr?.downloads?.start(episodeId, hint, opts)
}

export function cancelDownload(id: string): void {
  void window.cr?.downloads?.cancel(id)
}

export function deleteDownload(id: string, deleteFile = true): void {
  void window.cr?.downloads?.remove(id, deleteFile)
}

export const isActive = (item: DownloadItem) =>
  item.state === 'queued' || item.state === 'preparing' || item.state === 'downloading'
export const isFinished = (item: DownloadItem) => !isActive(item)

/** The series a saved episode is grouped under: its id, or its title for one saved without an id. */
export const downloadSeriesKey = (i: DownloadItem): string => i.seriesId || i.seriesTitle || i.title

/** A saved episode in the shape episode cards and the options drawer use. */
export function episodeFromDownload(i: DownloadItem): CrEpisode {
  const secs = (i.durationMs ?? 0) / 1000
  const progress = secs && i.playhead ? Math.min(100, (i.playhead / secs) * 100) : 0
  return {
    id: i.episodeId,
    title: i.title,
    episodeNumber: i.episodeNumber ?? 0,
    seasonNumber: i.seasonNumber ?? 0,
    description: i.description ?? '',
    background: i.thumbnail || placeholder(i.episodeId),
    duration: secs ? Math.round(secs / 60) : undefined,
    premium: false,
    playhead: i.playhead || undefined,
    progress,
    watched: progress >= 95
  }
}

export function findDownloadForEpisode(items: DownloadItem[], episodeId: string): DownloadItem | null {
  return (
    items.find((i) => i.episodeId === episodeId && (isActive(i) || i.state === 'done')) ??
    items.find((i) => i.episodeId === episodeId) ??
    null
  )
}

export function stageLabel(item: DownloadItem): string {
  if (item.state === 'queued') return 'In line'
  if (item.state === 'preparing') return 'Preparing…'
  if (item.state === 'downloading') {
    if (item.stage === 'manifest') return 'Reading stream…'
    if (item.stage === 'keys') return 'Getting licence…'
    if (item.stage === 'mux') return 'Finishing file…'
    return 'Downloading…'
  }
  return ''
}

/** The series, the episode and the title, each only when there is one. */
export function itemLabel(item: Pick<DownloadItem, 'title' | 'seriesTitle' | 'seasonNumber' | 'episodeNumber'>): string {
  const numbering = [item.seasonNumber ? `S${item.seasonNumber}` : '', item.episodeNumber ? `E${item.episodeNumber}` : '']
    .filter(Boolean)
    .join('')
  return [item.seriesTitle, numbering, item.title].filter(Boolean).join(' · ') || 'Episode'
}

export function fmtBytes(bytes: number | null | undefined): string {
  if (!bytes || bytes <= 0) return '0 MB'
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(2)} GB`
  if (bytes >= 1e6) return `${(bytes / 1e6).toFixed(1)} MB`
  return `${Math.round(bytes / 1e3)} kB`
}

/** What has arrived, how fast, and what is left once video throughput has stabilized. */
export function fmtProgress(item: DownloadItem): string {
  const parts = [fmtBytes(item.received)]
  if (item.bytesPerSecond) {
    parts.push(`${fmtBytes(item.bytesPerSecond)}/s`)
    // Audio finishes quickly (~3-4% of a 1080p episode) while the video pipeline is still warming up;
    // wait until >= 6% of the total has arrived so we never flash a bogus 60-minute ETA up front.
    const warmedUp = !!item.total && item.received / item.total >= 0.06
    if (warmedUp && item.total && item.total > item.received) {
      const left = Math.round((item.total - item.received) / item.bytesPerSecond)
      const m = Math.floor(left / 60)
      const s = left % 60
      parts.push(m ? `${m}m ${s}s left` : `${s}s left`)
    }
  }
  return parts.join(' · ')
}
