import path from 'node:path'
import { CR, WIDEVINE_CERT, cdnHeaders, isCdnUrl } from './client.js'

// The job the media cache helper takes (`media-cache-helper download`), built from a resolved
// stream. Nothing here talks to the network or to the helper, so it is tested on plain objects
// (downloadJob.test.ts); downloads.ts runs the job.

export interface StreamForJob {
  accessToken: string
  contentId: string
  manifestUrl: string
  licenseUrl: string
  videoToken: string
  audioLocale?: string
  subtitles?: Record<string, { url: string; language?: string; format?: string }>
  hardSubs?: Record<string, { url: string }>
  versions?: { audio_locale: string; guid: string; original?: boolean }[]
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
    durationMs?: number | null
    description?: string
  }
}

export interface LiveStreamJob {
  manifest: string
  headers: Record<string, string>
  mediaHeaders: Record<string, string>
  licence: { url: string; headers: Record<string, string>; serverCertificate: string; reply: 'json' }
  output: { kind: 'live'; startMs?: number; key: string }
  keys: { engine: 'module' }
  video?: { maxHeight: number }
}

export interface DownloadJob {
  manifest: string
  headers: Record<string, string>
  mediaHeaders: Record<string, string>
  licence: { url: string; headers: Record<string, string>; serverCertificate: string; reply: 'json' }
  output: { kind: 'sealed'; path: string; key: string }
  keys: { engine: 'module' }
  video?: { maxHeight: number }
  overwrite: boolean
}

/** The headers the TV client sends, without the `Accept-Encoding` crHeaders() adds. The downloader
 *  brings its own HTTP client and cannot read brotli back, so it names what it can decode itself. */
export function tvHeaders(): Record<string, string> {
  return {
    'User-Agent': CR.UA,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'en-US,en;q=0.9'
  }
}

/** Picks the burned-in subtitle manifest when a requested locale is offered, else the raw manifest. */
export function selectManifest(stream: StreamForJob, subtitleLocale?: string | null): { manifestUrl: string; subtitleLocale: string | null } {
  if (subtitleLocale && subtitleLocale !== 'off' && stream.hardSubs?.[subtitleLocale]?.url) {
    return { manifestUrl: stream.hardSubs[subtitleLocale].url, subtitleLocale }
  }
  return { manifestUrl: stream.manifestUrl, subtitleLocale: null }
}

export function buildJob(
  stream: StreamForJob,
  maxHeight: number | null,
  outPath: string,
  subtitleLocale?: string | null,
  vaultKeyHex = ''
): DownloadJob {
  const bearer = { Authorization: `Bearer ${stream.accessToken}` }
  const { manifestUrl } = selectManifest(stream, subtitleLocale)
  return {
    manifest: manifestUrl,
    // The manifest is asked for with the account's token, unless it sits on a media CDN: those
    // addresses are signed and refuse that token. The media always comes from a CDN, so it never
    // carries one.
    headers: isCdnUrl(manifestUrl) ? cdnHeaders() : { ...tvHeaders(), ...bearer },
    mediaHeaders: cdnHeaders(),
    licence: {
      url: stream.licenseUrl,
      headers: {
        ...tvHeaders(),
        Accept: 'application/json, application/octet-stream, */*',
        Origin: CR.STATIC,
        Referer: `${CR.STATIC}/`,
        ...bearer,
        'X-Cr-Content-Id': stream.contentId,
        'X-Cr-Video-Token': stream.videoToken
      },
      serverCertificate: WIDEVINE_CERT,
      reply: 'json'
    },
    output: { kind: 'sealed', path: outPath, key: vaultKeyHex },
    keys: { engine: 'module' },
    ...(maxHeight ? { video: { maxHeight } } : {}),
    overwrite: false
  }
}

/** Builds an ephemeral live-streaming job (`media-cache-helper stream`) with zero disk output. */
export function buildLiveJob(
  stream: StreamForJob,
  maxHeight: number | null,
  startMs = 0,
  subtitleLocale?: string | null,
  streamKeyHex = ''
): LiveStreamJob {
  const bearer = { Authorization: `Bearer ${stream.accessToken}` }
  const { manifestUrl } = selectManifest(stream, subtitleLocale)
  const cleanStart = Number.isFinite(startMs) && startMs > 0 ? Math.floor(startMs) : 0
  return {
    manifest: manifestUrl,
    headers: isCdnUrl(manifestUrl) ? cdnHeaders() : { ...tvHeaders(), ...bearer },
    mediaHeaders: cdnHeaders(),
    licence: {
      url: stream.licenseUrl,
      headers: {
        ...tvHeaders(),
        Accept: 'application/json, application/octet-stream, */*',
        Origin: CR.STATIC,
        Referer: `${CR.STATIC}/`,
        ...bearer,
        'X-Cr-Content-Id': stream.contentId,
        'X-Cr-Video-Token': stream.videoToken
      },
      serverCertificate: WIDEVINE_CERT,
      reply: 'json'
    },
    output: cleanStart > 0 ? { kind: 'live', startMs: cleanStart, key: streamKeyHex } : { kind: 'live', key: streamKeyHex },
    keys: { engine: 'module' },
    ...(maxHeight ? { video: { maxHeight } } : {})
  }
}

// Kept short enough for a path on every file system, with room for the folder in front of it.
const MAX_NAME = 110

function cleanName(text: string): string {
  // Line breaks and tabs are spaces; what a file system refuses in a name becomes a space too, so
  // words stay apart; runs of spaces collapse; and the dots and spaces Windows will not keep at the
  // end go.
  const cleaned = text
    .replace(/\s+/g, ' ')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[. ]+$/, '')
  return Array.from(cleaned).slice(0, MAX_NAME).join('').trim()
}

/** `<series> - S1E2 - <title>.mp4`, the title alone for a film, and never a name a file system
 *  refuses. */
export function fileNameFor(meta: StreamForJob['meta']): string {
  const numbering = [meta.seasonNumber ? `S${meta.seasonNumber}` : '', meta.episodeNumber ? `E${meta.episodeNumber}` : ''].join('')
  const episode = [meta.seriesTitle, numbering].filter(Boolean).join(' - ')
  return `${cleanName([episode, meta.title].filter(Boolean).join(' - ')) || 'Episode'}.mp4`
}

/** The path to save under: the name itself, or `<stem> (2)<ext>`, `<stem> (3)<ext>`… when earlier
 *  downloads are still there. The downloader refuses to overwrite a file, and a second download of
 *  an episode should not fail for the first one's sake. */
export function uniquePath(dir: string, name: string, exists: (p: string) => boolean): string {
  const first = path.join(dir, name)
  if (!exists(first)) return first
  const dot = name.lastIndexOf('.')
  const stem = dot > 0 ? name.slice(0, dot) : name
  const ext = dot > 0 ? name.slice(dot) : ''
  for (let n = 2; n < 1000; n++) {
    const next = path.join(dir, `${stem} (${n})${ext}`)
    if (!exists(next)) return next
  }
  return path.join(dir, `${stem} (${Date.now()})${ext}`)
}

/** The downloader's working files, `<output>.<tag>.wdv-tmp`: it removes them itself when a job fails
 *  or is stopped with its interrupt, but not when the process is killed outright. */
export function removeWorkingFiles(outPath: string, readdir: (dir: string) => string[], remove: (p: string) => void): void {
  const dir = path.dirname(outPath)
  let entries: string[]
  try {
    entries = readdir(dir)
  } catch {
    return // no folder, nothing half-written
  }
  for (const entry of entries) {
    if (entry.startsWith(`${path.basename(outPath)}.`) && entry.endsWith('.wdv-tmp')) {
      try {
        remove(path.join(dir, entry))
      } catch {
        /* a file still held by the program goes with the next clean-up */
      }
    }
  }
}

/** Words for a failure. The downloader's own message is safe to show (it never quotes an address),
 *  but a code says more plainly what to do about it. */
export function describeFailure(code: string | null, message: string | null): string {
  switch (code) {
    case 'sidecar-missing':
      return 'This build does not include the downloader.'
    case 'unsupported-platform':
      return 'Offline downloads are not supported on this system.'
    case 'module-missing':
      return 'The Widevine module was not set up, or its licence was not accepted.'
    case 'module':
      return 'The Widevine module could not be loaded.'
    case 'licence-refused':
    case 'licence-unavailable':
      return 'The service would not provide a licence for this episode.'
    case 'no-keys':
    case 'decrypt-refused':
      return 'The episode could not be decrypted.'
    case 'unsupported':
      return 'This stream is laid out in a way the downloader does not read.'
    case 'manifest':
      return "The stream's manifest could not be read."
    case 'media':
      return 'A part of the stream could not be fetched.'
    case 'network':
      return 'A request failed on the network. Check the connection and try again.'
    case 'ffmpeg':
      return 'Downloads need ffmpeg, and none was found. Install it, or put it beside the application.'
    case 'ffmpeg-missing':
      return 'FFmpeg was not installed. Downloads need FFmpeg to save episodes.'
    case 'io':
      return 'The file could not be written. Check the free space in the downloads folder.'
    case 'invalid-input':
      return 'The download was set up wrongly. This is a bug.'
    case 'cancelled':
      return 'Cancelled.'
    case 'stream':
      return 'The stream for this episode could not be opened.'
    default:
      return message || 'The download failed.'
  }
}
