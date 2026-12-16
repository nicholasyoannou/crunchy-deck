// Pure Watch Together sync protocol, room-code helpers, NTP-style clock offset estimation,
// and soft-drift playback synchronization (zero DOM/Electron dependencies for easy testing).

const CODE_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'
const CODE_LETTERS = 'ABCDEFGHJKMNPQRSTUVWXYZ'

export function generateRoomCode(): string {
  const bytes = new Uint8Array(7)
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes)
  } else {
    for (let i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256)
  }
  const chars: string[] = []
  for (let i = 0; i < 6; i++) chars.push(CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length])
  // Guarantee at least one letter so online room codes never collide with 6-digit offline PINs.
  if (!chars.some((c) => /[A-Z]/.test(c))) {
    chars[bytes[6] % 6] = CODE_LETTERS[bytes[6] % CODE_LETTERS.length]
  }
  const out = chars.join('')
  return `${out.slice(0, 3)}-${out.slice(3)}`
}

export function normalizeRoomCode(raw: string): string {
  const clean = raw
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1')
    .slice(0, 6)
  return clean.length > 3 ? `${clean.slice(0, 3)}-${clean.slice(3)}` : clean
}

export function normalizeProximityPin(raw: string): string {
  return raw.replace(/\D/g, '').slice(0, 6)
}

export function formatProximityPin(raw: string): string {
  const digits = normalizeProximityPin(raw)
  return digits.length > 3 ? `${digits.slice(0, 3)}-${digits.slice(3)}` : digits
}

/** Avatars from other devices are untrusted: accept a bare CR avatar id or a URL on CR's own CDN, never another host. */
export const isCrAvatarFile = (a: unknown): a is string =>
  typeof a === 'string' && /^(?:[\w.-]{1,100}|https:\/\/static\.crunchyroll\.com\/[\w./-]{1,200})$/i.test(a)

/** The one Join box: a 6-digit offline PIN (all digits), an alphanumeric room code (≥1 letter), or a LAN ip:port. */
export function parseJoinTarget(
  raw: string
): { kind: 'pin'; pin: string } | { kind: 'code'; code: string } | { kind: 'lan'; ip: string; port: number } | null {
  const lan = /^\s*([^:\s]+\.[^:\s]+):(\d{2,5})\s*$/.exec(raw)
  if (lan) return { kind: 'lan', ip: lan[1], port: Number(lan[2]) }
  const stripped = raw.replace(/[\s-]/g, '')
  if (/^\d{6}$/.test(stripped)) {
    return { kind: 'pin', pin: stripped }
  }
  const code = normalizeRoomCode(raw)
  if (code.length !== 7) return null
  const clean = code.replace(/-/g, '')
  if (/^\d{6}$/.test(clean)) return { kind: 'pin', pin: clean }
  return { kind: 'code', code }
}

/** True only for RFC1918/link-local/loopback private LAN IPv4/IPv6 hosts (never public internet IPs). */
export function isPrivateLanHost(raw: string | undefined): boolean {
  if (!raw) return false
  const addr = raw.replace(/^::ffff:/i, '').trim().toLowerCase()
  if (addr === '::1' || addr === 'localhost') return true
  if (addr.startsWith('fe80:') || addr.startsWith('fc') || addr.startsWith('fd')) return true
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr)
  if (!m) return false
  const [a, b] = [Number(m[1]), Number(m[2])]
  if (a === 127 || a === 10) return true
  if (a === 192 && b === 168) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 169 && b === 254) return true
  return false
}

/** An opening/ending or trailer the host is playing instead of an episode; guests open the same one. */
export type ExtraMedia =
  | { kind: 'theme'; src: string; eyebrow: string; title: string; subtitle: string }
  | { kind: 'trailer'; videoId: string; title: string; channel: string }

const ANIMETHEMES_FILE = /^\/[\w.-]+\.webm$/
const KARA_FILE = /^\/hardsubs\/[\w.-]+\.mp4$/
const TRAILER_ID = /^[A-Za-z0-9_-]{6,20}$/

function sanitizeText(v: unknown, max: number): string {
  if (typeof v !== 'string') return ''
  // Strip ASCII control chars and Unicode bidi overrides before trimming and capping length.
  return v.replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '').trim().slice(0, max)
}

function parseTrustedThemeSrc(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length > 300) return null
  let u: URL
  try {
    u = new URL(raw)
  } catch {
    return null
  }
  if (u.protocol !== 'https:' || u.username || u.password || u.port || u.search || u.hash) return null
  if (raw.includes('..') || raw.includes('%')) return null
  if (u.hostname === 'v.animethemes.moe' && ANIMETHEMES_FILE.test(u.pathname)) {
    return `https://v.animethemes.moe${u.pathname}`
  }
  if (u.hostname === 'kara.moe' && KARA_FILE.test(u.pathname)) {
    return `https://kara.moe${u.pathname}`
  }
  return null
}

/** Extras come from another device, so they are untrusted: only AnimeThemes WebM / kara.moe hardsub MP4
 *  files and well-formed YouTube ids are accepted (the trailer view checks the id again), and texts are sanitized. */
export function parseExtraMedia(raw: unknown): ExtraMedia | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  if (r.kind === 'theme') {
    const src = parseTrustedThemeSrc(r.src)
    if (!src) return null
    return {
      kind: 'theme',
      src,
      eyebrow: sanitizeText(r.eyebrow, 60),
      title: sanitizeText(r.title, 200),
      subtitle: sanitizeText(r.subtitle, 300)
    }
  }
  if (r.kind === 'trailer' && typeof r.videoId === 'string' && TRAILER_ID.test(r.videoId)) {
    return {
      kind: 'trailer',
      videoId: r.videoId,
      title: sanitizeText(r.title, 200),
      channel: sanitizeText(r.channel, 100)
    }
  }
  return null
}

/** The room id for an extra, so guests match it to their open player the same way as an episode id. */
export const extraMediaId = (e: ExtraMedia): string => (e.kind === 'theme' ? `theme:${e.src}` : `trailer:${e.videoId}`)

export interface PlaybackStatePayload {
  seq: number
  episodeId: string
  seriesId: string | null
  title: string
  seriesTitle: string
  seasonNumber: number | null
  episodeNumber: number | null
  playing: boolean
  position: number
  duration: number
  sentAt: number
  hostOnly: boolean
  videoShareAvailable: boolean
  forceSeek?: boolean
  /** Set while the host plays an opening/ending or trailer; `episodeId` is then `extraMediaId(extra)`. */
  extra?: ExtraMedia
}

export type WatchMsg =
  | {
      t: 'hello'
      peerId: string
      name: string
      avatar: string | null
      isHost: boolean
      lan: boolean
      ecdhPub?: string
      lanIps?: string[]
      lanPort?: number
      lanCodeRequired?: boolean
    }
  | {
      t: 'auth-challenge'
      nonce: string
      hostPakePub?: string
      pinRequired: boolean
      codeRequired?: boolean
      requireApproval: boolean
    }
  | { t: 'pake-ok'; authHost: string }
  | { t: 'awaiting-approval'; hostName?: string; verifyCode?: string }
  | { t: 'ping'; id: number; t0: number }
  | { t: 'pong'; id: number; t0: number; t1: number; t2: number }
  | ({ t: 'state' } & PlaybackStatePayload)
  | { t: 'control'; action: 'play' | 'pause' | 'seek'; position?: number; by: string }
  | { t: 'buffer'; buffering: boolean; by: string }
  | { t: 'subtitles'; lines: string[] }
  | { t: 'idle' } // the host closed its player and isn't playing anything
  | { t: 'mode'; mode: 'sync' | 'lan-video' }
  | {
      t: 'lan-stream'
      kind: 'live' | 'offline' | 'none'
      sessionId: string
      sealed?: { ecdhPub: string; iv: string; ct: string }
      episodeId: string
      baseSecs: number
      durationSecs: number
    }
  | { t: 'rtc-request' }
  | { t: 'rtc-unavailable'; reason?: string }
  | { t: 'rtc-offer'; sdp: string }
  | { t: 'rtc-answer'; sdp: string }
  | { t: 'rtc-ice'; candidate: RTCIceCandidateInit }
  | { t: 'rtc-latency'; audioJbMs: number; videoJbMs: number; rttMs: number }
  | { t: 'rtc-audio-sync'; enabled?: boolean; deltaMs?: number; reset?: boolean }
  | { t: 'rtc-audio-status'; enabled: boolean; delayMs: number; offsetMs: number }
  | { t: 'end'; reason: string }

/** Rolling lowest-RTT median NTP clock offset estimator: `hostTime ≈ localTime + offsetMs`.
 *  Using the lowest-RTT half of recent samples rejects asymmetric Wi-Fi queueing spikes during video streaming. */
export class ClockSync {
  private samples: { offset: number; rtt: number }[] = []
  private readonly maxSamples: number

  constructor(maxSamples = 9) {
    this.maxSamples = maxSamples
  }

  /** Records a completed ping/pong exchange:
   *  t0 = client send, t1 = host receive, t2 = host reply, t3 = client receive. */
  record(t0: number, t1: number, t2: number, t3: number): { offsetMs: number; rttMs: number } {
    const rtt = Math.max(0, t3 - t0 - Math.max(0, t2 - t1))
    const offset = (t1 - t0 + (t2 - t3)) / 2
    this.samples.push({ offset, rtt })
    if (this.samples.length > this.maxSamples) this.samples.shift()
    return { offsetMs: this.offsetMs, rttMs: this.rttMs }
  }

  get offsetMs(): number {
    if (!this.samples.length) return 0
    const byRtt = [...this.samples].sort((a, b) => a.rtt - b.rtt)
    const bestCount = Math.max(1, Math.ceil(byRtt.length / 2))
    const offsets = byRtt
      .slice(0, bestCount)
      .map((s) => s.offset)
      .sort((a, b) => a - b)
    return offsets[Math.floor(offsets.length / 2)]
  }

  get rttMs(): number {
    if (!this.samples.length) return 0
    const sorted = this.samples.map((s) => s.rtt).sort((a, b) => a - b)
    return Math.round(sorted[Math.floor(sorted.length / 2)])
  }

  reset(): void {
    this.samples = []
  }
}

export interface SyncAction {
  expectedPosition: number
  driftSec: number
  play?: boolean
  seekTo?: number
  playbackRate: number
}

/** Projects the host's live playback position onto the local clock and chooses between ignoring
 *  tiny jitter (< 150ms), smooth playbackRate nudging (150ms–1.5s), or a hard seek (>= 1.5s). */
export function computeSyncAction(
  state: Pick<PlaybackStatePayload, 'playing' | 'position' | 'duration' | 'sentAt' | 'forceSeek'>,
  localPosition: number,
  localPaused: boolean,
  localNowMs: number,
  clockOffsetMs: number
): SyncAction {
  const elapsedSec = state.playing ? Math.max(-0.5, (localNowMs + clockOffsetMs - state.sentAt) / 1000) : 0
  let expected = Math.max(0, state.position + elapsedSec)
  if (state.duration > 0) expected = Math.min(state.duration, expected)

  const driftSec = expected - localPosition
  const absDrift = Math.abs(driftSec)

  const action: SyncAction = {
    expectedPosition: expected,
    driftSec,
    playbackRate: 1
  }

  if (state.playing === localPaused) {
    action.play = state.playing
  }

  if (!state.playing) {
    if (state.forceSeek || absDrift > 0.08) action.seekTo = expected
    return action
  }

  if (state.forceSeek || absDrift >= 1.5) {
    action.seekTo = expected
    action.playbackRate = 1
  } else if (absDrift >= 0.15) {
    action.playbackRate = driftSec > 0 ? 1.05 : 0.95
  } else {
    action.playbackRate = 1
  }
  return action
}
