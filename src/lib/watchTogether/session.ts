import { writable, get } from 'svelte/store'
import { goto } from '$app/navigation'
import { currentProfile } from '$lib/api/profileStore'
import { downloads, needsMediaSetup, refreshDownloads } from '$lib/downloads/store'
import { playSound } from './sounds'
import { themePlayer, openThemePlayer, closeThemePlayer } from '$lib/ui/themePlayer'
import { trailerOverlay, openTrailerOverlay, closeTrailerOverlay } from '$lib/ui/trailerOverlay'
import {
  ClockSync,
  computeSyncAction,
  extraMediaId,
  formatProximityPin,
  generateRoomCode,
  isPrivateLanHost,
  normalizeProximityPin,
  normalizeRoomCode,
  parseExtraMedia,
  type ExtraMedia,
  type PlaybackStatePayload,
  type SyncAction,
  type WatchMsg
} from './syncEngine'
import {
  BrowserLanChannelCipher,
  computeEcdhCommitment,
  computeLanVerifyCode,
  generateLanEcdhKeyPair,
  openLanStreamGrant,
  sealLanStreamGrant,
  type LanEcdhKeyPair
} from './lanCrypto'

export interface LanStreamDescriptor {
  kind: 'live' | 'offline'
  sessionId: string
  lanToken: string
  lanStreamKey: string
  baseSecs: number
  durationSecs: number
}

export interface LanStreamInfo {
  kind: 'live' | 'offline'
  url: string
  streamKey: CryptoKey
  sessionId: string
  episodeId: string
  baseSecs: number
  durationSecs: number
}

export interface WatchPeer {
  peerId: string
  clientId?: string
  name: string
  avatar: string | null
  transport: 'lan' | 'p2p'
  rttMs: number | null
  buffering: boolean
  watchingStream: boolean
  /** How this LAN peer was admitted (`approved` | `code` | `open`); preserved across room security changes. */
  admittedVia?: 'approved' | 'code' | 'open'
}

export interface WatchTogetherState {
  active: boolean
  role: 'host' | 'guest' | null
  mode: 'sync' | 'lan-video'
  roomCode: string
  /** Room security (`approval` by default on home Wi-Fi, `code-approval` on open/public Wi-Fi). */
  roomSecurity: LanRoomSecurity
  /** Timestamp (epoch ms) when a temporary 10-minute `'open'` window expires back to `'approval'`. */
  roomOpenUntil: number | null
  /** True when the host's current Wi-Fi has no password/encryption (café/hotel/airport). */
  publicWifi: boolean
  /** True for offline proximity rooms (hidden direct Wi-Fi + 6-digit PIN + mandatory Host Accept). */
  proximity: boolean
  proximityPin: string
  proximityHidden: boolean
  locked: boolean
  pendingRequests: PendingLanJoinRequest[]
  awaitingApproval: boolean
  joinStage: string
  lanHost: { port: number; ips: string[] } | null
  lanConnected: boolean
  onlineConnected: boolean
  hostOnly: boolean
  hostName: string
  hostAvatar: string | null
  peers: WatchPeer[]
  playback: PlaybackStatePayload | null
  remoteStream: MediaStream | null
  lanStream: LanStreamInfo | null
  remoteSubtitles: string[]
  /** Delay host local speakers to match LAN video guest audio arrival so side-by-side devices don't echo. */
  roomAudioSync: boolean
  /** Fine-tune offset in ms added on top of auto-measured LAN audio latency (persisted on host). */
  roomAudioOffsetMs: number
  /** Current host DelayNode value in ms (synced to LAN guests for display). */
  appliedHostAudioDelayMs: number
  /** Guest-side fine-tune offset in ms for direct LAN HTTP stream sync (positive advances guest). */
  lanSyncOffsetMs: number
  nearbyRooms: NearbyLanRoom[]
  connecting: boolean
  toast: { text: string; at: number } | null
  error: string | null
}

export interface MediaPlaybackSnapshot {
  currentTime: number
  duration: number
  paused: boolean
  ended: boolean
  playbackRate: number
}

export interface PlayerAdapter {
  episodeId: string
  seriesId: string | null
  title: string
  seriesTitle: string
  seasonNumber: number | null
  episodeNumber: number | null
  /** True when this player can share video to LAN guests (offline cache directly, or online via ephemeral live stream). */
  canShareVideo: boolean
  /** Optional hook called on the host when the first LAN guest requests screen-share (e.g. online -> ephemeral live MSE). */
  prepareVideoShare?: () => Promise<boolean>
  /** Optional hook returning the active single-encode LAN HTTP stream descriptor (preferred over WebRTC for 1–N guests). */
  getLanStream?: () => LanStreamDescriptor | null
  /** True while the host is already using or opening a single-encode LAN HTTP stream (prevents WebRTC canvas fallback). */
  isLanHttpPending?: () => boolean
  /** Optional hook called when the last LAN screen-share guest disconnects. */
  releaseVideoShare?: () => void
  /** Optional hook reporting an in-flight seek so broadcasts never emit stale pre-seek/0s positions. */
  getSeekState?: () => { target: number; reloading: boolean } | null
  getVideo: () => HTMLVideoElement | null
  /** Optional playback reader for non-DOM players (e.g. the YouTube trailer WebContentsView). */
  getPlayback?: () => MediaPlaybackSnapshot | null
  applySync: (opts: { play?: boolean; seekTo?: number; playbackRate?: number; forceSeek?: boolean }) => void
  /** Set by the opening/ending and trailer players; `episodeId` must then be `extraMediaId(extra)`. */
  extra?: ExtraMedia
}

const AUDIO_OFFSET_KEY = 'cd:wt:audioOffsetMs'
const LAN_SYNC_OFFSET_KEY = 'cd:wt:lanSyncOffsetMs'
function loadSavedAudioOffsetMs(): number {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(AUDIO_OFFSET_KEY) : null
    const n = raw ? Number(raw) : 0
    return Number.isFinite(n) ? Math.max(-150, Math.min(250, Math.round(n))) : 0
  } catch {
    return 0
  }
}
function loadSavedLanSyncOffsetMs(): number {
  try {
    const raw = typeof localStorage !== 'undefined' ? localStorage.getItem(LAN_SYNC_OFFSET_KEY) : null
    const n = raw ? Number(raw) : 0
    return Number.isFinite(n) ? Math.max(-250, Math.min(250, Math.round(n))) : 0
  } catch {
    return 0
  }
}

const INITIAL: WatchTogetherState = {
  active: false,
  role: null,
  mode: 'sync',
  roomCode: '',
  roomSecurity: 'approval',
  roomOpenUntil: null,
  publicWifi: false,
  proximity: false,
  proximityPin: '',
  proximityHidden: false,
  locked: false,
  pendingRequests: [],
  awaitingApproval: false,
  joinStage: '',
  lanHost: null,
  lanConnected: false,
  onlineConnected: false,
  hostOnly: false,
  hostName: '',
  hostAvatar: null,
  peers: [],
  playback: null,
  remoteStream: null,
  lanStream: null,
  remoteSubtitles: [],
  roomAudioSync: true,
  roomAudioOffsetMs: loadSavedAudioOffsetMs(),
  appliedHostAudioDelayMs: 0,
  lanSyncOffsetMs: loadSavedLanSyncOffsetMs(),
  nearbyRooms: [],
  connecting: false,
  toast: null,
  error: null
}

export const watchTogether = writable<WatchTogetherState>({ ...INITIAL })

// ---- Internal runtime state ----
const selfId = `cd-${Math.random().toString(36).slice(2, 10)}`
let activeAdapter: PlayerAdapter | null = null
// Players still mounted, newest last: an opening or trailer opened over an episode hands the room back to it on close.
const liveAdapters: PlayerAdapter[] = []
let suppressDepth = 0
let stateSeq = 0
let toastTimer: ReturnType<typeof setTimeout> | null = null
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let pingTimer: ReturnType<typeof setInterval> | null = null
let pingSeq = 0
const pendingPings = new Map<number, number>()
const clockSync = new ClockSync()

// LAN host IPC listeners
let unsubLanJoin: (() => void) | null = null
let unsubLanLeave: (() => void) | null = null
let unsubLanMsg: (() => void) | null = null
let unsubLanPendingJoin: (() => void) | null = null
let unsubLanPendingClear: (() => void) | null = null
let unsubLanSecurity: (() => void) | null = null
let unsubNearby: (() => void) | null = null
let activeGuestProximityPin = ''
let activeGuestRoomCode = ''
let activeGuestLanNonce = ''
let guestPakeSessionId = ''
let guestPakeEcdhHash = ''
let expectedGuestAuthHost = ''
let guestHostAuthenticated = false
let guestHostAuthWaiter: { resolve: () => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> } | null = null
let guestChannelCipher: BrowserLanChannelCipher | null = null
let guestTxQueue: Promise<void> = Promise.resolve()
let guestRxQueue: Promise<void> = Promise.resolve()
let activeGuestPreferVideo = false
let proximityJoinToken = 0
let guestLanGated = false

// LAN guest WebSocket
let lanWs: WebSocket | null = null

// Online serverless WebRTC P2P (trystero/nostr) — strictly Sync-only
let p2pRoom: { leave(): void } | null = null
let p2pSendMsg: ((data: WatchMsg, targetPeerId?: string) => void) | null = null

// Strictly LAN-only WebRTC MediaStream connections (`iceServers: []` -> cannot traverse WAN/internet)
const hostVideoPcs = new Map<string, RTCPeerConnection>()
const hostPcDisconnectTimers = new Map<string, ReturnType<typeof setTimeout>>()
const hostOfferingPeers = new Set<string>()
const peerEcdhPubs = new Map<string, string>()
const peerLastLanGrant = new Map<string, { sessionId: string; at: number }>()
let inFlightLanGrantKey = ''
let guestEcdhKeyPair: LanEcdhKeyPair | null = null
let guestEcdhPromise: Promise<LanEcdhKeyPair> | null = null
const peerAudioLatencies = new Map<string, number>()
const peerAudioLatencyHistory = new Map<string, number[]>()
let hostCanvasCleanup: (() => void) | null = null
let hostPushFrame: (() => void) | null = null
let hostSharedStream: MediaStream | null = null
let prepareSharePromise: Promise<boolean> | null = null
let lanUpgradeAttempted = false
let guestLanVideoBlockedForEpisode = ''
let guestSyncFailedForEpisode = ''
let guestSyncUnavailableForSession = false
let lastRtcRequestAt = 0
let lastHostActivityAt = 0
let lastLanTarget: { ip: string; port: number } | null = null
let lanReconnecting = false
let lanReconnectToken = 0
let guestVideoPc: RTCPeerConnection | null = null
let guestPcDisconnectTimer: ReturnType<typeof setTimeout> | null = null
let guestLatencyTimer: ReturnType<typeof setInterval> | null = null
let lastNavigatedEpisodeId = ''
let hostDetachIdleTimer: ReturnType<typeof setTimeout> | null = null
let hostLiveIdleReleaseTimer: ReturnType<typeof setTimeout> | null = null
let activeHostAudioTap: { ctx: AudioContext; localDelay: DelayNode } | null = null
let lastAppliedHostDelayMs = 0
let echoSyncSamplesSettled = 0

// Per-<video> Web Audio source cached for the lifetime of the DOM element (createMediaElementSource
// can only be called once per HTMLMediaElement, and source -> localDelay -> ctx.destination must
// remain wired so host speakers/headphones keep playing even after a LAN share ends).
const videoAudioTaps = new WeakMap<
  HTMLVideoElement,
  {
    ctx: AudioContext
    source: MediaElementAudioSourceNode
    localDelay: DelayNode
  }
>()

function ensureGuestEcdhKeyPair(): Promise<LanEcdhKeyPair> {
  if (guestEcdhKeyPair) return Promise.resolve(guestEcdhKeyPair)
  if (!guestEcdhPromise) {
    guestEcdhPromise = generateLanEcdhKeyPair().then((kp) => {
      guestEcdhKeyPair = kp
      guestEcdhPromise = null
      return kp
    })
  }
  return guestEcdhPromise
}

function timingSafeHex64Equal(a: string, b: string): boolean {
  const x = (a ?? '').trim().toLowerCase()
  const y = (b ?? '').trim().toLowerCase()
  if (x.length !== 64 || y.length !== 64 || !/^[0-9a-f]{64}$/.test(x) || !/^[0-9a-f]{64}$/.test(y)) return false
  let diff = 0
  for (let i = 0; i < 64; i++) diff |= x.charCodeAt(i) ^ y.charCodeAt(i)
  return diff === 0
}

function settleGuestHostAuth(ok: boolean, reason = 'Host authentication failed.'): boolean {
  const w = guestHostAuthWaiter
  if (!w) return false
  guestHostAuthWaiter = null
  clearTimeout(w.timer)
  if (ok) w.resolve()
  else w.reject(new Error(reason))
  return true
}

function isDirectApIp(ip: string): boolean {
  return ip.startsWith('169.254.') || ip.startsWith('192.168.137.') || ip.startsWith('192.168.173.')
}

function sortProximityCandidates(rooms: NearbyLanRoom[]): NearbyLanRoom[] {
  return rooms
    .filter((r) => r.proximity)
    .sort((a, b) => Number(isDirectApIp(b.ip)) - Number(isDirectApIp(a.ip)))
}

async function sendGuestLanHello(nonce: string, hostPakePub?: string): Promise<void> {
  const me = myProfile()
  const sock = lanWs
  if (!sock || sock.readyState !== WebSocket.OPEN) return
  if (!hostPakePub || !guestPakeSessionId || !guestPakeEcdhHash || !window.cr?.watchTogether?.pakeFinish) {
    if (settleGuestHostAuth(false, 'Encrypted LAN handshake unavailable.')) {
      try {
        sock.close()
      } catch {
        /* ignore */
      }
      return
    }
    watchTogether.update((st) => ({ ...st, connecting: false, error: 'Encrypted LAN handshake unavailable.' }))
    void leaveParty(false)
    return
  }
  const kp = await ensureGuestEcdhKeyPair()
  const fin = await window.cr.watchTogether.pakeFinish({
    sessionId: guestPakeSessionId,
    hostPakePub,
    nonce,
    ecdhHash: guestPakeEcdhHash
  })
  guestPakeSessionId = ''
  if (!fin.ok || sock !== lanWs || sock.readyState !== WebSocket.OPEN) {
    const errMsg = fin.ok ? 'Connection closed.' : fin.error
    if (settleGuestHostAuth(false, errMsg)) {
      try {
        sock.close()
      } catch {
        /* ignore */
      }
      return
    }
    watchTogether.update((st) => ({ ...st, connecting: false, error: errMsg }))
    void leaveParty(false)
    return
  }
  const cipher = await BrowserLanChannelCipher.create('guest', fin.data.c2sKeyHex, fin.data.s2cKeyHex)
  if (sock !== lanWs || sock.readyState !== WebSocket.OPEN) return
  expectedGuestAuthHost = fin.data.authHost
  guestHostAuthenticated = false
  guestChannelCipher = cipher
  const helloPlain = JSON.stringify({
    t: 'hello',
    peerId: selfId,
    name: me.name,
    avatar: me.avatar,
    isHost: false,
    lan: true,
    ecdhPub: kp.publicKeyB64
  })
  guestTxQueue = guestTxQueue.then(async () => {
    if (lanWs !== sock || sock.readyState !== WebSocket.OPEN || guestChannelCipher !== cipher) return
    const encStr = await cipher.encrypt(helloPlain)
    if (lanWs !== sock || sock.readyState !== WebSocket.OPEN) return
    sock.send(
      JSON.stringify({
        t: 'hello-pake',
        pakePub: fin.data.pakePub,
        authGuest: fin.data.authGuest,
        enc: JSON.parse(encStr)
      })
    )
  })
}

function myProfile() {
  const p = get(currentProfile)
  return {
    name: p?.name?.trim() || 'Viewer',
    avatar: p?.avatar ?? null
  }
}

function showToast(text: string) {
  if (toastTimer) clearTimeout(toastTimer)
  watchTogether.update((s) => ({ ...s, toast: { text, at: Date.now() } }))
  toastTimer = setTimeout(() => {
    watchTogether.update((s) => (s.toast && Date.now() - s.toast.at >= 3200 ? { ...s, toast: null } : s))
  }, 3500)
}

function setPeer(peer: WatchPeer) {
  watchTogether.update((s) => {
    // If the same client upgraded from internet P2P to local LAN, replace its old P2P seat cleanly.
    const filtered = peer.clientId
      ? s.peers.filter((p) => p.peerId === peer.peerId || p.clientId !== peer.clientId)
      : s.peers
    const idx = filtered.findIndex((p) => p.peerId === peer.peerId)
    const peers =
      idx >= 0
        ? filtered.map((p, i) => (i === idx ? { ...p, ...peer, admittedVia: peer.admittedVia ?? p.admittedVia } : p))
        : [...filtered, peer]
    return { ...s, peers }
  })
  syncLanBeacon()
}

function clearHostPcDisconnectTimer(peerId: string) {
  const t = hostPcDisconnectTimers.get(peerId)
  if (t) {
    clearTimeout(t)
    hostPcDisconnectTimers.delete(peerId)
  }
}

function removePeer(peerId: string) {
  clearHostPcDisconnectTimer(peerId)
  const pc = hostVideoPcs.get(peerId)
  const hadVideoPc = !!pc
  if (pc) {
    try {
      pc.close()
    } catch {
      /* ignore */
    }
    hostVideoPcs.delete(peerId)
  }
  peerAudioLatencies.delete(peerId)
  peerAudioLatencyHistory.delete(peerId)
  hostOfferingPeers.delete(peerId)
  peerEcdhPubs.delete(peerId)
  peerLastLanGrant.delete(peerId)
  applyHostLocalAudioDelay(true)
  const all = get(watchTogether).peers
  const prev = all.find((p) => p.peerId === peerId)
  const stillConnectedElsewhere = !!prev?.clientId && all.some((p) => p.peerId !== peerId && p.clientId === prev.clientId)
  watchTogether.update((s) => ({ ...s, peers: s.peers.filter((p) => p.peerId !== peerId) }))
  const stillHasLanViewers = get(watchTogether).peers.some((p) => p.transport === 'lan' && p.watchingStream)
  if ((hadVideoPc || prev?.watchingStream) && hostVideoPcs.size === 0 && !stillHasLanViewers && get(watchTogether).role === 'host') {
    // Grace period (8s): if the guest just had a brief Wi-Fi blip or reload and reconnects, keep
    // the host's live stream running seamlessly instead of interrupting playback to reload Shaka.
    if (hostLiveIdleReleaseTimer) clearTimeout(hostLiveIdleReleaseTimer)
    hostLiveIdleReleaseTimer = setTimeout(() => {
      hostLiveIdleReleaseTimer = null
      const curState = get(watchTogether)
      const anyLanViewers = curState.peers.some((p) => p.transport === 'lan' && p.watchingStream)
      if (curState.role === 'host' && hostVideoPcs.size === 0 && !anyLanViewers) {
        stopHostCapture(true)
        if (curState.mode === 'lan-video') {
          watchTogether.update((s) => ({ ...s, mode: 'sync' }))
        }
      }
    }, 8000)
  }
  if (prev && !stillConnectedElsewhere) showToast(`${prev.name} left`)
  syncLanBeacon()
}

function episodeLabelFromState(p: PlaybackStatePayload | null): string {
  if (!p) return ''
  const parts = [p.seasonNumber ? `S${p.seasonNumber}` : '', p.episodeNumber ? `E${p.episodeNumber}` : ''].filter(Boolean)
  return [parts.join(' '), p.title].filter(Boolean).join(' · ')
}

function syncLanBeacon() {
  const s = get(watchTogether)
  if (!s.active || s.role !== 'host' || !s.lanHost) return
  void window.cr?.watchTogether?.hostUpdate({
    roomCode: s.roomCode,
    hostId: selfId,
    hostName: s.hostName || myProfile().name,
    hostAvatar: myProfile().avatar ?? '',
    title: s.playback?.seriesTitle || s.playback?.title || 'Picking something to watch',
    episodeLabel: episodeLabelFromState(s.playback),
    videoShare: !!activeAdapter?.canShareVideo,
    peers: s.peers.length + 1
  })
}

function sendLan(peerId: string | null, msg: WatchMsg) {
  const s = get(watchTogether)
  if (s.role === 'host') {
    void window.cr?.watchTogether?.hostSend(peerId, JSON.stringify(msg))
  } else if (lanWs && lanWs.readyState === WebSocket.OPEN && guestChannelCipher) {
    const sock = lanWs
    const cipher = guestChannelCipher
    const plain = JSON.stringify(msg)
    guestTxQueue = guestTxQueue.then(async () => {
      if (lanWs !== sock || sock.readyState !== WebSocket.OPEN || guestChannelCipher !== cipher) return
      const wire = await cipher.encrypt(plain)
      if (lanWs === sock && sock.readyState === WebSocket.OPEN) sock.send(wire)
    })
  }
}

function sendP2p(peerId: string | null, msg: WatchMsg) {
  // Never transmit LAN-only video streams, WebRTC signaling, or LAN mode switches over internet relays.
  if (
    msg.t === 'mode' ||
    msg.t === 'lan-stream' ||
    msg.t === 'rtc-request' ||
    msg.t === 'rtc-unavailable' ||
    msg.t === 'rtc-offer' ||
    msg.t === 'rtc-answer' ||
    msg.t === 'rtc-ice' ||
    msg.t === 'rtc-latency' ||
    msg.t === 'rtc-audio-sync' ||
    msg.t === 'rtc-audio-status' ||
    msg.t === 'subtitles'
  ) {
    return
  }
  try {
    if (p2pSendMsg) p2pSendMsg(msg, peerId ?? undefined)
  } catch {
    /* ignore transient disconnect */
  }
}

function broadcastFromHost(msg: WatchMsg) {
  sendLan(null, msg)
  sendP2p(null, msg)
}

function sendToHost(msg: WatchMsg) {
  const s = get(watchTogether)
  if (s.lanConnected) sendLan(null, msg)
  else sendP2p(null, msg)
}

let hostFrameClock: { video: HTMLVideoElement; mediaTime: number; displayWallMs: number } | null = null
let hostFrameVideo: HTMLVideoElement | null = null
let hostFrameRvfcId = 0
let hostFrameEventCleanup: (() => void) | null = null
let hostResumeBroadcastsLeft = 0
let hostLastResumePushMs = 0

function invalidateHostFrameClock(armResumePush = false) {
  hostFrameClock = null
  if (armResumePush) {
    hostResumeBroadcastsLeft = 2
    hostLastResumePushMs = 0
  } else {
    hostResumeBroadcastsLeft = 0
  }
}

function stopHostFrameTracker() {
  if (hostFrameVideo && hostFrameRvfcId && typeof (hostFrameVideo as any).cancelVideoFrameCallback === 'function') {
    try {
      ;(hostFrameVideo as any).cancelVideoFrameCallback(hostFrameRvfcId)
    } catch {
      /* ignore */
    }
  }
  hostFrameEventCleanup?.()
  hostFrameEventCleanup = null
  hostFrameVideo = null
  hostFrameRvfcId = 0
  hostFrameClock = null
  hostResumeBroadcastsLeft = 0
  hostLastResumePushMs = 0
}

function trackHostVideoFrames(video: HTMLVideoElement | null) {
  if (!video || typeof (video as any).requestVideoFrameCallback !== 'function') return
  if (hostFrameVideo === video) return
  stopHostFrameTracker()
  hostFrameVideo = video

  // Clear stale frame timestamps immediately on pause/seek/stall so a quick resume never reuses
  // a pre-pause displayWallMs, and push settled post-resume frame clocks as soon as playback moves.
  const onStop = () => invalidateHostFrameClock(false)
  const onPlaying = () => {
    if (get(watchTogether).role === 'host') {
      invalidateHostFrameClock(true)
    }
  }
  video.addEventListener('pause', onStop)
  video.addEventListener('seeking', onStop)
  video.addEventListener('waiting', onStop)
  video.addEventListener('playing', onPlaying)
  hostFrameEventCleanup = () => {
    video.removeEventListener('pause', onStop)
    video.removeEventListener('seeking', onStop)
    video.removeEventListener('waiting', onStop)
    video.removeEventListener('playing', onPlaying)
  }

  const onFrame = (now: number, meta: { mediaTime: number; expectedDisplayTime: number }) => {
    if (hostFrameVideo !== video) return
    if (Number.isFinite(meta.mediaTime) && Number.isFinite(meta.expectedDisplayTime)) {
      hostFrameClock = {
        video,
        mediaTime: meta.mediaTime,
        displayWallMs: Date.now() + (meta.expectedDisplayTime - now)
      }
      if (hostResumeBroadcastsLeft > 0 && !video.paused && !video.ended) {
        const s = get(watchTogether)
        const nowWall = Date.now()
        if (s.active && s.role === 'host' && activeAdapter) {
          if (hostResumeBroadcastsLeft >= 2 || nowWall - hostLastResumePushMs >= 350) {
            hostResumeBroadcastsLeft--
            hostLastResumePushMs = nowWall
            pushHostState(false)
          }
        } else {
          hostResumeBroadcastsLeft = 0
        }
      }
    }
    try {
      hostFrameRvfcId = (video as any).requestVideoFrameCallback(onFrame)
    } catch {
      hostFrameRvfcId = 0
    }
  }
  try {
    hostFrameRvfcId = (video as any).requestVideoFrameCallback(onFrame)
  } catch {
    hostFrameRvfcId = 0
  }
}

let cachedOutputLatencyMs: number | null = null
/** Estimates downstream display compositor latency beyond Chromium's own A/V-synced presentation
 *  time. Chromium `<video>` already compensates for OS audio output latency (PipeWire/WASAPI) in
 *  `currentTime` and `requestVideoFrameCallback`, so we must NOT add `AudioContext.outputLatency`
 *  again (which double-counts and pushes low-latency guests behind a Steam Deck host). */
export function getLocalOutputLatencyMs(): number {
  if (cachedOutputLatencyMs !== null) return cachedOutputLatencyMs
  // SteamOS Gaming Mode runs XWayland through gamescope's downstream compositor (~1 frame).
  cachedOutputLatencyMs = typeof window !== 'undefined' && window.cr?.steam ? 16 : 0
  return cachedOutputLatencyMs
}

function readAdapterPlayback(adapter: PlayerAdapter | null): MediaPlaybackSnapshot | null {
  if (!adapter) return null
  if (adapter.getPlayback) return adapter.getPlayback()
  const v = adapter.getVideo()
  if (!v) return null
  return {
    currentTime: Number.isFinite(v.currentTime) ? v.currentTime : 0,
    duration: Number.isFinite(v.duration) ? v.duration : 0,
    paused: v.paused,
    ended: v.ended,
    playbackRate: Number.isFinite(v.playbackRate) ? v.playbackRate : 1
  }
}

function resolveActiveAdapter(): PlayerAdapter | null {
  const s = get(watchTogether)
  if (s.active && s.role === 'guest') {
    const wanted = s.playback?.episodeId
    if (wanted) {
      for (let i = liveAdapters.length - 1; i >= 0; i--) {
        if (liveAdapters[i].episodeId === wanted) return liveAdapters[i]
      }
    }
    for (let i = liveAdapters.length - 1; i >= 0; i--) {
      if (!liveAdapters[i].extra) return liveAdapters[i]
    }
    return null
  }
  return liveAdapters[liveAdapters.length - 1] ?? null
}

function buildCurrentState(forceSeek = false): PlaybackStatePayload | null {
  const s = get(watchTogether)
  if (!activeAdapter) return s.playback
  const video = activeAdapter.getVideo()
  if (video) trackHostVideoFrames(video)
  else stopHostFrameTracker()
  const snap = readAdapterPlayback(activeAdapter)
  const duration = snap && Number.isFinite(snap.duration) && snap.duration > 0 ? snap.duration : (s.playback?.duration ?? 0)
  const seekState = activeAdapter.getSeekState?.() ?? null
  const playing = seekState?.reloading ? false : snap ? !snap.paused && !snap.ended : false
  const nowMs = Date.now()
  const outLatencyMs = getLocalOutputLatencyMs()
  // When actively playing, use requestVideoFrameCallback's exact glass presentation time + local
  // audio/compositor output latency so low-latency guests don't play ahead of SteamOS hosts.
  const useFrameClock =
    !seekState &&
    playing &&
    !forceSeek &&
    !!video &&
    hostFrameClock &&
    hostFrameClock.video === video &&
    Math.abs(nowMs - hostFrameClock.displayWallMs) < 1200
  const position = seekState
    ? seekState.target
    : useFrameClock
      ? hostFrameClock!.mediaTime
      : snap && Number.isFinite(snap.currentTime)
        ? snap.currentTime
        : (s.playback?.position ?? 0)
  const sentAt = (useFrameClock ? hostFrameClock!.displayWallMs : nowMs) + outLatencyMs
  return {
    seq: ++stateSeq,
    episodeId: activeAdapter.episodeId,
    seriesId: activeAdapter.seriesId,
    title: activeAdapter.title,
    seriesTitle: activeAdapter.seriesTitle,
    seasonNumber: activeAdapter.seasonNumber,
    episodeNumber: activeAdapter.episodeNumber,
    playing,
    position,
    duration,
    sentAt,
    hostOnly: s.hostOnly,
    videoShareAvailable: activeAdapter.canShareVideo,
    forceSeek,
    ...(activeAdapter.extra ? { extra: activeAdapter.extra } : {})
  }
}

function pushHostState(forceSeek = false, target?: { peerId: string; transport: 'lan' | 'p2p' }) {
  const payload = buildCurrentState(forceSeek)
  if (!payload) return
  watchTogether.update((s) => ({ ...s, playback: payload }))
  const msg: WatchMsg = { t: 'state', ...payload }
  if (target) {
    if (target.transport === 'lan') sendLan(target.peerId, msg)
    else sendP2p(target.peerId, msg)
  } else {
    broadcastFromHost(msg)
  }
  syncLanBeacon()
}

// ---- LAN-only WebRTC MediaStream Host (offline media cache -> LAN guests) ----
// On Linux/SteamOS with software GL (`gl=none`), Chromium's direct `video.captureStream()` emits
// zeroed YUV420 frames (solid green) and its audio capture can be silent. Rasterizing each decoded
// frame 1:1 onto a desynchronized 2D canvas via `requestVideoFrameCallback` + manual `requestFrame()`
// preserves full 1080p quality with minimal latency, while a cached Web Audio API tap guarantees
// stereo PCM audio reaches both host speakers and LAN guests.
function hostAudioOutputLatencyMs(ctx: AudioContext | null | undefined): number {
  if (!ctx) return 0
  const base = Number.isFinite(ctx.baseLatency) ? ctx.baseLatency : 0
  const out = Number.isFinite((ctx as any).outputLatency) ? Number((ctx as any).outputLatency) : 0
  return Math.max(0, Math.min(120, Math.round((base + out) * 1000)))
}

function applyHostLocalAudioDelay(force = false) {
  const s = get(watchTogether)
  const tap = activeHostAudioTap
  let targetMs = 0
  if (s.active && s.role === 'host' && s.roomAudioSync && hostVideoPcs.size > 0) {
    const hostOutMs = hostAudioOutputLatencyMs(tap?.ctx)
    // Default before first guest telemetry arrives: ~90ms guest arrival minus host OS output latency.
    let guestArrivalMs = 90
    if (peerAudioLatencies.size > 0) {
      let sum = 0
      for (const v of peerAudioLatencies.values()) sum += v
      guestArrivalMs = sum / peerAudioLatencies.size
    }
    // Cap auto delay at 120ms so a transient guest jitter-buffer spike can never drag host speakers behind.
    const autoDelayMs = Math.max(0, Math.min(120, Math.round(guestArrivalMs - hostOutMs)))
    targetMs = Math.max(0, Math.min(250, autoDelayMs + s.roomAudioOffsetMs))
  }

  if (tap) {
    // Only adjust DelayNode when forced (user toggle/nudge/settle) or on a substantial (>25ms)
    // steady-state shift; frequent tiny ramps cause audible pitch-warble / zipper crackling.
    if (force || Math.abs(targetMs - lastAppliedHostDelayMs) >= 25) {
      lastAppliedHostDelayMs = targetMs
      try {
        tap.localDelay.delayTime.setTargetAtTime(targetMs / 1000, tap.ctx.currentTime, 0.12)
      } catch {
        /* ignore */
      }
      if (s.active && s.role === 'host' && hostVideoPcs.size > 0) {
        window.cr?.log(
          `[wt] echo sync: delay=${lastAppliedHostDelayMs}ms (hostOut=${hostAudioOutputLatencyMs(tap.ctx)}ms offset=${s.roomAudioOffsetMs}ms)`
        )
      }
    }
  } else {
    lastAppliedHostDelayMs = targetMs
  }

  if (s.appliedHostAudioDelayMs !== lastAppliedHostDelayMs) {
    watchTogether.update((st) => ({ ...st, appliedHostAudioDelayMs: lastAppliedHostDelayMs }))
  }
  if (s.active && s.role === 'host' && hostVideoPcs.size > 0) {
    sendLan(null, {
      t: 'rtc-audio-status',
      enabled: s.roomAudioSync,
      delayMs: lastAppliedHostDelayMs,
      offsetMs: s.roomAudioOffsetMs
    })
  }
}

function stopHostCapture(releaseSource = true) {
  hostCanvasCleanup?.()
  hostCanvasCleanup = null
  hostPushFrame = null
  if (releaseSource) prepareSharePromise = null
  if (activeHostAudioTap) {
    try {
      activeHostAudioTap.localDelay.delayTime.setTargetAtTime(0, activeHostAudioTap.ctx.currentTime, 0.03)
    } catch {
      /* ignore */
    }
    activeHostAudioTap = null
  }
  lastAppliedHostDelayMs = 0
  echoSyncSamplesSettled = 0
  watchTogether.update((st) => (st.appliedHostAudioDelayMs !== 0 ? { ...st, appliedHostAudioDelayMs: 0 } : st))
  if (hostSharedStream) {
    for (const t of hostSharedStream.getTracks()) {
      try {
        t.stop()
      } catch {
        /* ignore */
      }
    }
    hostSharedStream = null
  }
  if (releaseSource) activeAdapter?.releaseVideoShare?.()
}

function captureVideoAudioTrack(video: HTMLVideoElement): {
  track: MediaStreamTrack | null
  source: string
  resume: () => void
  cleanup: () => void
} {
  try {
    let tap = videoAudioTaps.get(video)
    if (!tap) {
      const AudioCtx = window.AudioContext || (window as any).webkitAudioContext
      if (AudioCtx) {
        // Explicit 20ms buffer: large enough to eliminate crackling under video-encode load,
        // without PipeWire's ~113ms 'playback' latency that skewed WebRTC audio vs video.
        const ctx: AudioContext = new AudioCtx({ latencyHint: 0.02 })
        const source = ctx.createMediaElementSource(video)
        // Local speaker path goes through a variable DelayNode so host speakers can align
        // with LAN video guests (eliminating side-by-side echo), while WebRTC gets aligned stereo.
        const localDelay = ctx.createDelay(1.0)
        localDelay.channelCount = 2
        localDelay.channelCountMode = 'explicit'
        localDelay.channelInterpretation = 'speakers'
        localDelay.delayTime.value = 0
        source.connect(localDelay)
        localDelay.connect(ctx.destination)
        tap = { ctx, source, localDelay }
        videoAudioTaps.set(video, tap)
      }
    }
    if (tap) {
      const { ctx, source, localDelay } = tap
      activeHostAudioTap = { ctx, localDelay }
      const dest = ctx.createMediaStreamDestination()
      dest.channelCount = 2
      dest.channelCountMode = 'explicit'
      dest.channelInterpretation = 'speakers'
      // Match the ~25ms VP8 software encode time on the video path so WebRTC audio and video
      // arrive at LAN guests tightly aligned (preventing WebRTC A/V sync from stretching aJb).
      const rtcAlign = ctx.createDelay(0.2)
      rtcAlign.channelCount = 2
      rtcAlign.channelCountMode = 'explicit'
      rtcAlign.channelInterpretation = 'speakers'
      rtcAlign.delayTime.value = 0.025
      source.connect(rtcAlign)
      rtcAlign.connect(dest)
      const resume = () => {
        if (ctx.state === 'suspended') void ctx.resume().catch(() => {})
      }
      resume()
      applyHostLocalAudioDelay(true)
      const track = dest.stream.getAudioTracks()[0] ?? null
      if (track) {
        // Switch Chromium WebRTC Opus from VOIP speech mode to full-bandwidth Hi-Fi stereo music/cinema mode.
        if ('contentHint' in track) {
          track.contentHint = 'music'
        }
        return {
          track,
          source: 'webaudio',
          resume,
          cleanup: () => {
            try {
              source.disconnect(rtcAlign)
              rtcAlign.disconnect(dest)
            } catch {
              /* ignore */
            }
          }
        }
      }
    }
  } catch (err) {
    window.cr?.log(`[wt] webaudio capture fallback: ${String(err)}`)
  }

  // Fallback to native video.captureStream() audio if Web Audio tap is unavailable.
  try {
    const captureFn = (video as any).captureStream ?? (video as any).mozCaptureStream
    if (typeof captureFn === 'function') {
      const mediaStream = captureFn.call(video) as MediaStream
      const at = mediaStream.getAudioTracks()[0]
      if (at) return { track: at, source: 'captureStream', resume: () => {}, cleanup: () => {} }
    }
  } catch {
    /* video-only fallback */
  }
  return { track: null, source: 'none', resume: () => {}, cleanup: () => {} }
}

function tuneLanMediaSdp(sdp: string): string {
  const lines = sdp.split(/\r?\n/)
  const opusPts = new Set<string>()
  const videoPts = new Set<string>()
  let section: 'none' | 'audio' | 'video' = 'none'

  for (const line of lines) {
    if (line.startsWith('m=audio ')) section = 'audio'
    else if (line.startsWith('m=video ')) section = 'video'
    else if (line.startsWith('m=')) section = 'none'
    else if (section === 'audio') {
      const m = /^a=rtpmap:(\d+)\s+opus\/48000/i.exec(line)
      if (m) opusPts.add(m[1])
    } else if (section === 'video') {
      const m = /^a=rtpmap:(\d+)\s+(H264|VP8|VP9|AV1)\//i.exec(line)
      if (m) videoPts.add(m[1])
    }
  }

  const out: string[] = []
  const seenVideoFmtp = new Set<string>()
  section = 'none'

  for (const line of lines) {
    if (line.startsWith('m=audio ')) {
      section = 'audio'
      out.push(line)
      continue
    }
    if (line.startsWith('m=video ')) {
      section = 'video'
      out.push(line)
      continue
    }
    if (line.startsWith('m=')) {
      section = 'none'
      out.push(line)
      continue
    }

    if (section === 'audio' && line.startsWith('c=IN ')) {
      out.push(line)
      out.push('b=AS:640')
      out.push('b=TIAS:640000')
      continue
    }
    if (section === 'audio' && (line.startsWith('b=AS:') || line.startsWith('b=TIAS:'))) {
      continue
    }

    // Cap LAN video bandwidth to 8 Mbps: visually transparent for 1080p24 anime while keeping
    // Steam Deck VP8 encode time ~15-20ms (solid 24fps, zero Wi-Fi burst jitter or audio crackle).
    if (section === 'video' && line.startsWith('c=IN ')) {
      out.push(line)
      out.push('b=AS:8000')
      out.push('b=TIAS:8000000')
      continue
    }
    if (section === 'video' && (line.startsWith('b=AS:') || line.startsWith('b=TIAS:'))) {
      continue
    }

    const fmtp = /^a=fmtp:(\d+)\s+(.*)$/.exec(line)
    if (fmtp) {
      const pt = fmtp[1]
      let params = fmtp[2]
      if (opusPts.has(pt)) {
        const setParam = (k: string, v: string) => {
          const re = new RegExp(`(^|;)${k}=[^;]*`)
          params = re.test(params) ? params.replace(re, `$1${k}=${v}`) : `${params}${params ? ';' : ''}${k}=${v}`
        }
        setParam('stereo', '1')
        setParam('sprop-stereo', '1')
        setParam('cbr', '1')
        setParam('maxaveragebitrate', '256000')
        setParam('maxplaybackrate', '48000')
        setParam('sprop-maxcapturerate', '48000')
        setParam('useinbandfec', '1')
        setParam('usedtx', '0')
        setParam('minptime', '20')
        out.push(`a=fmtp:${pt} ${params}`)
        out.push('a=ptime:20')
        continue
      }
      if (videoPts.has(pt)) {
        seenVideoFmtp.add(pt)
        if (!/\bx-google-start-bitrate=/.test(params)) params += ';x-google-start-bitrate=4500'
        if (!/\bx-google-min-bitrate=/.test(params)) params += ';x-google-min-bitrate=2500'
        if (!/\bx-google-max-bitrate=/.test(params)) params += ';x-google-max-bitrate=8000'
        out.push(`a=fmtp:${pt} ${params}`)
        continue
      }
    }

    out.push(line)

    // Inject fmtp bitrate hints for video codecs (like VP8) that may not have an a=fmtp line yet.
    if (section === 'video') {
      const rtpmap = /^a=rtpmap:(\d+)\s+(VP8|H264)\//i.exec(line)
      if (rtpmap && !seenVideoFmtp.has(rtpmap[1])) {
        const pt = rtpmap[1]
        const hasExisting = lines.some((l) => l.startsWith(`a=fmtp:${pt} `))
        if (!hasExisting) {
          seenVideoFmtp.add(pt)
          out.push(`a=fmtp:${pt} x-google-start-bitrate=4500;x-google-min-bitrate=2500;x-google-max-bitrate=8000`)
        }
      }
    }
  }

  return out.join('\r\n')
}

function preferFastVideoCodecs(pc: RTCPeerConnection) {
  try {
    const caps = RTCRtpSender.getCapabilities?.('video')
    if (caps?.codecs?.length) {
      // Prefer multi-threaded libvpx VP8 on Linux/Steam Deck: Electron's OpenH264 software
      // encoder throttles heavily at 1080p, whereas VP8 scales across Zen 2 cores and obeys
      // high LAN bitrates smoothly.
      const rank = (mime: string) => {
        const m = mime.toLowerCase()
        if (m === 'video/vp8') return 0
        if (m === 'video/h264') return 1
        if (m === 'video/rtx' || m === 'video/red' || m === 'video/ulpfec') return 2
        return 3
      }
      const ordered = [...caps.codecs].sort((a, b) => rank(a.mimeType) - rank(b.mimeType))
      for (const tr of pc.getTransceivers()) {
        if (tr.sender.track?.kind === 'video' && typeof tr.setCodecPreferences === 'function') {
          tr.setCodecPreferences(ordered)
        }
      }
    }
  } catch {
    /* ignore unsupported codec preference */
  }

  try {
    const acaps = RTCRtpSender.getCapabilities?.('audio')
    if (acaps?.codecs?.length) {
      // Prefer RFC 2198 audio/red (redundant Opus frames) first so a single lost Wi-Fi UDP packet
      // is recovered bit-exact with zero audio cutout/concealment, followed by stereo Opus.
      const arank = (mime: string) => {
        const m = mime.toLowerCase()
        if (m === 'audio/red') return 0
        if (m === 'audio/opus') return 1
        return 2
      }
      const orderedAudio = [...acaps.codecs].sort((a, b) => arank(a.mimeType) - arank(b.mimeType))
      for (const tr of pc.getTransceivers()) {
        if (tr.sender.track?.kind === 'audio' && typeof tr.setCodecPreferences === 'function') {
          tr.setCodecPreferences(orderedAudio)
        }
      }
    }
  } catch {
    /* ignore unsupported audio codec preference */
  }
}

async function configureHostSenderQuality(pc: RTCPeerConnection) {
  for (const sender of pc.getSenders()) {
    try {
      const params = sender.getParameters()
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}]
      if (sender.track?.kind === 'video') {
        params.encodings[0].maxBitrate = 8_000_000
        params.encodings[0].priority = 'high'
        params.encodings[0].networkPriority = 'high'
        ;(params as any).degradationPreference = 'maintain-resolution'
      } else if (sender.track?.kind === 'audio') {
        // 640 kbps ceiling leaves full headroom for 256 kbps CBR stereo Opus + RFC 2198 RED redundancy + headers.
        params.encodings[0].maxBitrate = 640_000
        params.encodings[0].priority = 'high'
        params.encodings[0].networkPriority = 'high'
      }
      await sender.setParameters(params)
    } catch {
      /* ignore browser-specific parameter rejection */
    }
  }
}

function logRtcStatsLater(pc: RTCPeerConnection, label: string, delayMs = 2000) {
  setTimeout(async () => {
    if (pc.connectionState !== 'connected') return
    try {
      const s1 = await pc.getStats()
      let b1v = 0
      let b1a = 0
      let f1v = 0
      let e1v = 0
      let lost1a = 0
      let conc1a = 0
      let t1 = Date.now()
      s1.forEach((r: any) => {
        if ((r.type === 'outbound-rtp' || r.type === 'inbound-rtp') && r.kind === 'video') {
          b1v = r.bytesSent ?? r.bytesReceived ?? 0
          f1v = r.framesEncoded ?? r.framesDecoded ?? 0
          e1v = r.totalEncodeTime ?? r.totalDecodeTime ?? 0
        } else if ((r.type === 'outbound-rtp' || r.type === 'inbound-rtp') && r.kind === 'audio') {
          b1a = r.bytesSent ?? r.bytesReceived ?? 0
          lost1a = r.packetsLost ?? 0
          conc1a = r.concealedSamples ?? 0
        }
      })
      await new Promise((r) => setTimeout(r, 2000))
      if (pc.connectionState !== 'connected') return
      const s2 = await pc.getStats()
      const dtSec = Math.max(0.1, (Date.now() - t1) / 1000)
      const parts: string[] = []
      const codecs = new Map<string, string>()
      const codecInfo = new Map<string, { mime: string; ch?: number; fmtp?: string }>()
      s2.forEach((r: any) => {
        if (r.type === 'codec' && r.id && typeof r.mimeType === 'string') {
          const mime = r.mimeType.replace(/^(video|audio)\//, '')
          codecs.set(r.id, mime)
          codecInfo.set(r.id, { mime, ch: r.channels, fmtp: r.sdpFmtpLine })
        }
      })
      s2.forEach((r: any) => {
        if (r.type === 'outbound-rtp' && r.kind === 'video') {
          const kbps = Math.round((((r.bytesSent ?? 0) - b1v) * 8) / dtSec / 1000)
          const df = (r.framesEncoded ?? 0) - f1v
          const encMs = df > 0 ? (((r.totalEncodeTime ?? 0) - e1v) / df) * 1000 : 0
          const codec = codecs.get(r.codecId) ?? '?'
          parts.push(
            `txV=${r.frameWidth ?? 0}x${r.frameHeight ?? 0}@${Math.round(r.framesPerSecond ?? 0)}fps ${kbps}kbps codec=${codec}(${r.encoderImplementation ?? '?'}) enc=${encMs.toFixed(1)}ms lim=${r.qualityLimitationReason ?? 'none'}`
          )
        } else if (r.type === 'outbound-rtp' && r.kind === 'audio') {
          const akbps = Math.round((((r.bytesSent ?? 0) - b1a) * 8) / dtSec / 1000)
          const ci = codecInfo.get(r.codecId)
          const st = ci?.fmtp && /stereo=1/.test(ci.fmtp) ? 'stereo' : 'mono?'
          parts.push(`txA=${akbps}kbps ${ci?.mime ?? '?'}/${ci?.ch ?? '?'}ch(${st})`)
        } else if (r.type === 'inbound-rtp' && r.kind === 'video') {
          const kbps = Math.round((((r.bytesReceived ?? 0) - b1v) * 8) / dtSec / 1000)
          const jb = r.jitterBufferEmittedCount ? Math.round((r.jitterBufferDelay / r.jitterBufferEmittedCount) * 1000) : 0
          const codec = codecs.get(r.codecId) ?? '?'
          parts.push(
            `rxV=${r.frameWidth ?? 0}x${r.frameHeight ?? 0}@${Math.round(r.framesPerSecond ?? 0)}fps ${kbps}kbps codec=${codec}(${r.decoderImplementation ?? '?'}) drop=${r.framesDropped ?? 0} vJb=${jb}ms`
          )
        } else if (r.type === 'inbound-rtp' && r.kind === 'audio') {
          const akbps = Math.round((((r.bytesReceived ?? 0) - b1a) * 8) / dtSec / 1000)
          const jb = r.jitterBufferEmittedCount ? Math.round((r.jitterBufferDelay / r.jitterBufferEmittedCount) * 1000) : 0
          const ci = codecInfo.get(r.codecId)
          const st = ci?.fmtp && /stereo=1/.test(ci.fmtp) ? 'stereo' : 'mono?'
          const dLost = Math.max(0, (r.packetsLost ?? 0) - lost1a)
          const dConc = Math.max(0, (r.concealedSamples ?? 0) - conc1a)
          parts.push(`rxA=${akbps}kbps ${ci?.mime ?? '?'}/${ci?.ch ?? '?'}ch(${st}) aJb=${jb}ms dLost=${dLost} dConc=${dConc}`)
        } else if (r.type === 'candidate-pair' && r.state === 'succeeded') {
          parts.push(`rtt=${Math.round((r.currentRoundTripTime ?? 0) * 1000)}ms`)
        }
      })
      if (parts.length > 0) window.cr?.log(`[wt] ${label} stats: ${parts.join(' | ')}`)
    } catch {
      /* ignore */
    }
  }, delayMs)
}

function waitForVideoReady(video: HTMLVideoElement): Promise<boolean> {
  if (video.readyState >= 2 && video.videoWidth > 0) return Promise.resolve(true)
  return new Promise((resolve) => {
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      video.removeEventListener('loadeddata', onReady)
      video.removeEventListener('canplay', onReady)
      video.removeEventListener('playing', onReady)
      resolve(ok)
    }
    const onReady = () => {
      if (video.readyState >= 2 && video.videoWidth > 0) finish(true)
    }
    const timer = setTimeout(() => finish(video.readyState >= 2 && video.videoWidth > 0), 8000)
    video.addEventListener('loadeddata', onReady)
    video.addEventListener('canplay', onReady)
    video.addEventListener('playing', onReady)
  })
}

function createHostCaptureStream(video: HTMLVideoElement): MediaStream | null {
  stopHostCapture(false)
  const vw = video.videoWidth || 1920
  const vh = video.videoHeight || 1080
  // Preserve native resolution up to 1080p (1:1 blit avoids CPU downscaling overhead on Deck).
  const scale = vh > 1080 ? 1080 / vh : 1
  const w = Math.max(2, Math.round((vw * scale) / 2) * 2)
  const h = Math.max(2, Math.round((vh * scale) / 2) * 2)

  const canvas = document.createElement('canvas')
  canvas.width = w
  canvas.height = h
  const ctx = canvas.getContext('2d', { alpha: false, desynchronized: true })
  if (!ctx) return null

  // Prefer manual-push mode (`captureStream(0)` + `requestFrame()`) so every decoded anime frame
  // is encoded immediately with zero capture-timer buffering or duplicate-frame CPU waste.
  let canvasStream = canvas.captureStream(0)
  let videoTrack = canvasStream.getVideoTracks()[0] as (MediaStreamTrack & { requestFrame?: () => void }) | undefined
  const manualPush = typeof videoTrack?.requestFrame === 'function'
  if (!manualPush) {
    for (const t of canvasStream.getTracks()) t.stop()
    canvasStream = canvas.captureStream(24)
    videoTrack = canvasStream.getVideoTracks()[0] as (MediaStreamTrack & { requestFrame?: () => void }) | undefined
  }
  // MUST be 'motion' (real-time video): 'detail' triggers WebRTC's screenshare/slideshow mode
  // which aggressively throttles bitrate and drops frames during motion.
  if (videoTrack && 'contentHint' in videoTrack) {
    videoTrack.contentHint = 'motion'
  }

  let stopped = false
  let rvfcId = 0
  let rafId = 0
  const drawFrame = () => {
    if (stopped) return
    if (video.readyState >= 2) {
      try {
        if (w === vw && h === vh) ctx.drawImage(video, 0, 0)
        else ctx.drawImage(video, 0, 0, w, h)
        if (manualPush) videoTrack?.requestFrame?.()
      } catch {
        /* ignore transient frame error */
      }
    }
  }
  drawFrame()

  const hasRvfc = typeof (video as any).requestVideoFrameCallback === 'function'
  if (hasRvfc) {
    const onVideoFrame = () => {
      if (stopped) return
      drawFrame()
      rvfcId = (video as any).requestVideoFrameCallback(onVideoFrame)
    }
    rvfcId = (video as any).requestVideoFrameCallback(onVideoFrame)
  } else {
    const onRaf = () => {
      if (stopped) return
      drawFrame()
      rafId = requestAnimationFrame(onRaf)
    }
    rafId = requestAnimationFrame(onRaf)
  }

  const audio = captureVideoAudioTrack(video)

  // Also redraw on seeked/play/pause so paused frames update immediately and Web Audio resumes.
  const onRedraw = () => {
    audio.resume()
    drawFrame()
  }
  video.addEventListener('seeked', onRedraw)
  video.addEventListener('play', onRedraw)
  video.addEventListener('pause', onRedraw)

  const combined = new MediaStream()
  if (videoTrack) combined.addTrack(videoTrack)
  if (audio.track) combined.addTrack(audio.track)

  window.cr?.log(`[wt] host capture ${w}x${h} (src ${vw}x${vh}) push=${manualPush} audio=${audio.source}`)

  hostPushFrame = drawFrame
  hostCanvasCleanup = () => {
    stopped = true
    audio.cleanup()
    video.removeEventListener('seeked', onRedraw)
    video.removeEventListener('play', onRedraw)
    video.removeEventListener('pause', onRedraw)
    if (hasRvfc && rvfcId && typeof (video as any).cancelVideoFrameCallback === 'function') {
      try {
        ;(video as any).cancelVideoFrameCallback(rvfcId)
      } catch {
        /* ignore */
      }
    }
    if (rafId) cancelAnimationFrame(rafId)
  }
  hostSharedStream = combined
  return combined
}

async function startHostVideoStreamForPeer(peerId: string, forceRestart = false): Promise<boolean> {
  if (hostLiveIdleReleaseTimer) {
    clearTimeout(hostLiveIdleReleaseTimer)
    hostLiveIdleReleaseTimer = null
  }
  const s = get(watchTogether)
  if (s.role !== 'host') return false
  // Host is currently between episodes (browsing another series or loading the next episode):
  // keep the peer marked as watchingStream so attachPlayer() immediately pushes the new episode
  // once it loads, instead of falsely telling the guest video sharing is unavailable.
  if (!activeAdapter) {
    window.cr?.log(`[wt] startHostVideoStreamForPeer(${peerId}) deferred: no active player`)
    return false
  }
  if (!activeAdapter.canShareVideo) {
    window.cr?.log(`[wt] startHostVideoStreamForPeer(${peerId}) refused: canShareVideo=false`)
    sendLan(peerId, { t: 'rtc-unavailable', reason: 'Host cannot share video for this episode right now.' })
    return false
  }
  // Ignore duplicate rtc-request messages while an offer is already in flight or connected.
  if (hostOfferingPeers.has(peerId)) return true
  const existingPc = hostVideoPcs.get(peerId)
  if (
    !forceRestart &&
    existingPc &&
    (existingPc.connectionState === 'new' ||
      existingPc.connectionState === 'connecting' ||
      existingPc.connectionState === 'connected')
  ) {
    return true
  }
  hostOfferingPeers.add(peerId)
  try {
    return await startHostVideoStreamForPeerInner(peerId)
  } finally {
    hostOfferingPeers.delete(peerId)
  }
}

async function sendLanStreamDescriptor(
  peerId: string | null,
  episodeId: string,
  desc: LanStreamDescriptor
): Promise<number> {
  const s = get(watchTogether)
  const targets = peerId
    ? [peerId]
    : s.peers.filter((p) => p.transport === 'lan' && p.watchingStream).map((p) => p.peerId)
  const grantContext = `${desc.sessionId}|${episodeId}`
  let wrappedStreamKey: string | null = null
  try {
    const wrapRes = await window.cr?.watchTogether?.wrapStreamKey?.(desc.lanStreamKey, grantContext)
    if (wrapRes?.ok && wrapRes.data?.wrapped) {
      wrappedStreamKey = wrapRes.data.wrapped
    } else if (wrapRes && !wrapRes.ok) {
      window.cr?.log(`[wt] helper wrapStreamKey rejected: ${wrapRes.error}`)
    }
  } catch (err) {
    window.cr?.log(`[wt] helper wrapStreamKey unavailable: ${String(err)}`)
  }
  if (!wrappedStreamKey) {
    window.cr?.log('[wt] refusing to send LAN stream grant without helper-wrapped key')
    return 0
  }
  let sent = 0
  const now = Date.now()
  for (const pid of targets) {
    const pub = peerEcdhPubs.get(pid)
    if (!pub) continue
    const prevGrant = peerLastLanGrant.get(pid)
    if (prevGrant && prevGrant.sessionId === desc.sessionId && now - prevGrant.at < 1500) {
      sent++
      continue
    }
    try {
      const sealed = await sealLanStreamGrant(pub, { lanToken: desc.lanToken, wrappedStreamKey })
      peerLastLanGrant.set(pid, { sessionId: desc.sessionId, at: Date.now() })
      sendLan(pid, {
        t: 'lan-stream',
        kind: desc.kind,
        sessionId: desc.sessionId,
        sealed,
        episodeId,
        baseSecs: desc.baseSecs,
        durationSecs: desc.durationSecs
      })
      sent++
    } catch (err) {
      window.cr?.log(`[wt] failed to seal LAN stream grant for ${pid}: ${String(err)}`)
    }
  }
  return sent
}

/** Called by the host player whenever a new single-encode LAN HTTP stream starts (initial start or unbuffered seek)
 *  so every watching LAN guest switches immediately to the fresh encrypted stream URL. */
export function notifyHostLanStream(desc: LanStreamDescriptor, episodeId?: string): void {
  const s = get(watchTogether)
  if (!s.active || s.role !== 'host' || !s.lanHost?.port) return
  const epId = episodeId ?? activeAdapter?.episodeId ?? s.playback?.episodeId ?? ''
  if (!epId) return
  void sendLanStreamDescriptor(null, epId, desc).then((sent) => {
    if (sent > 0) {
      window.cr?.log(`[wt] host broadcast encrypted LAN HTTP ${desc.kind} stream (${desc.sessionId}) to ${sent} guest(s)`)
      if (activeAdapter?.episodeId === epId) {
        pushHostState(true)
      }
    }
  })
}

async function startHostVideoStreamForPeerInner(peerId: string): Promise<boolean> {
  const adapter = activeAdapter
  if (!adapter) return false
  if (adapter.prepareVideoShare) {
    if (!prepareSharePromise) {
      showToast('Starting local Wi-Fi video stream…')
      prepareSharePromise = adapter
        .prepareVideoShare()
        .catch((err) => {
          window.cr?.log(`[wt] prepareVideoShare failed: ${String(err)}`)
          return false
        })
        .finally(() => {
          prepareSharePromise = null
        })
    }
    const prepared = await prepareSharePromise
    if (!prepared) {
      showToast('Could not start local Wi-Fi video share')
      watchTogether.update((st) => ({
        ...st,
        peers: st.peers.map((p) => (p.peerId === peerId ? { ...p, watchingStream: false } : p))
      }))
      sendLan(peerId, { t: 'rtc-unavailable', reason: 'Host could not start local Wi-Fi video stream.' })
      return false
    }
    if (!get(watchTogether).peers.some((p) => p.peerId === peerId)) {
      return false
    }
  }

  // Preferred single-encode path: serve CDVS AES-256-GCM encrypted fMP4 directly over the
  // LAN-only HTTP server to 1–N guests with zero WebRTC VP8 re-encoding (requires peer ECDH key).
  const lanDesc = activeAdapter?.getLanStream?.() ?? null
  const hostState = get(watchTogether)
  if (lanDesc && hostState.lanHost?.port && activeAdapter && peerEcdhPubs.has(peerId)) {
    const sent = await sendLanStreamDescriptor(peerId, activeAdapter.episodeId, lanDesc)
    if (sent > 0) {
      const oldPc = hostVideoPcs.get(peerId)
      if (oldPc) {
        try {
          oldPc.close()
        } catch {
          /* ignore */
        }
        hostVideoPcs.delete(peerId)
        peerAudioLatencies.delete(peerId)
        peerAudioLatencyHistory.delete(peerId)
        applyHostLocalAudioDelay(true)
      }
      watchTogether.update((st) => ({
        ...st,
        peers: st.peers.map((p) => (p.peerId === peerId ? { ...p, watchingStream: true } : p))
      }))
      pushHostState(true, { peerId, transport: 'lan' })
      window.cr?.log(`[wt] host sharing encrypted LAN HTTP ${lanDesc.kind} stream (${lanDesc.sessionId}) to ${peerId}`)
      return true
    }
    sendLan(peerId, { t: 'rtc-unavailable', reason: 'Host could not verify media helper for local Wi-Fi video share.' })
    return false
  }
  if (!lanDesc && activeAdapter?.isLanHttpPending?.() && peerEcdhPubs.has(peerId)) {
    // Live MSE session is mid-start or mid-seek; do NOT fall back to WebRTC canvas capture —
    // `onSessionStarted` -> `notifyHostLanStream` will push the encrypted HTTP grant as soon as it opens.
    window.cr?.log(`[wt] deferring peer ${peerId} stream grant while LAN HTTP live MSE is opening`)
    return true
  }

  const video = activeAdapter?.getVideo()
  if (!video) {
    sendLan(peerId, { t: 'rtc-unavailable', reason: 'Host video player is not ready.' })
    return false
  }

  const ready = await waitForVideoReady(video)
  if (!ready) {
    window.cr?.log('[wt] video never became ready for LAN capture')
    sendLan(peerId, { t: 'rtc-unavailable', reason: 'Host video did not become ready in time.' })
    return false
  }

  const stream = hostSharedStream && hostSharedStream.getVideoTracks().some((t) => t.readyState === 'live')
    ? hostSharedStream
    : createHostCaptureStream(video)
  if (!stream || stream.getVideoTracks().length === 0) {
    window.cr?.log('[wt] canvas captureStream returned 0 video tracks')
    sendLan(peerId, { t: 'rtc-unavailable', reason: 'Host could not capture video frames.' })
    return false
  }

  const prev = hostVideoPcs.get(peerId)
  if (prev) {
    try {
      prev.close()
    } catch {
      /* ignore */
    }
    hostVideoPcs.delete(peerId)
  }
  peerAudioLatencies.delete(peerId)
  peerAudioLatencyHistory.delete(peerId)
  applyHostLocalAudioDelay(true)

  // Strictly empty iceServers -> LAN host candidates only (never traverses WAN/internet).
  const pc = new RTCPeerConnection({ iceServers: [] })
  hostVideoPcs.set(peerId, pc)
  for (const track of stream.getTracks()) {
    pc.addTrack(track, stream)
  }
  preferFastVideoCodecs(pc)
  window.cr?.log(`[wt] host offering ${stream.getVideoTracks().length}v+${stream.getAudioTracks().length}a tracks to ${peerId}`)
  pc.onicecandidate = (e) => {
    if (e.candidate) sendLan(peerId, { t: 'rtc-ice', candidate: e.candidate.toJSON() })
  }
  pc.onconnectionstatechange = () => {
    window.cr?.log(`[wt] host pc(${peerId}) state=${pc.connectionState}`)
    const watching = pc.connectionState === 'connected'
    watchTogether.update((st) => ({
      ...st,
      peers: st.peers.map((p) => (p.peerId === peerId ? { ...p, watchingStream: watching } : p))
    }))
    if (watching) {
      clearHostPcDisconnectTimer(peerId)
      void configureHostSenderQuality(pc)
      hostPushFrame?.()
      applyHostLocalAudioDelay(true)
      logRtcStatsLater(pc, `host(${peerId})`)
    } else if (pc.connectionState === 'disconnected') {
      clearHostPcDisconnectTimer(peerId)
      hostPcDisconnectTimers.set(
        peerId,
        setTimeout(() => {
          hostPcDisconnectTimers.delete(peerId)
          if (hostVideoPcs.get(peerId) === pc && pc.connectionState !== 'connected') {
            try {
              pc.close()
            } catch {
              /* ignore */
            }
            hostVideoPcs.delete(peerId)
            peerAudioLatencies.delete(peerId)
            peerAudioLatencyHistory.delete(peerId)
            watchTogether.update((st) => ({
              ...st,
              peers: st.peers.map((p) => (p.peerId === peerId ? { ...p, watchingStream: false } : p))
            }))
            if (hostVideoPcs.size === 0) {
              stopHostCapture()
              if (get(watchTogether).mode === 'lan-video') {
                watchTogether.update((st) => ({ ...st, mode: 'sync' }))
              }
            } else {
              applyHostLocalAudioDelay(true)
            }
          }
        }, 4000)
      )
    }
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      clearHostPcDisconnectTimer(peerId)
      hostVideoPcs.delete(peerId)
      peerAudioLatencies.delete(peerId)
      peerAudioLatencyHistory.delete(peerId)
      if (hostVideoPcs.size === 0) {
        stopHostCapture()
        if (get(watchTogether).mode === 'lan-video') {
          watchTogether.update((st) => ({ ...st, mode: 'sync' }))
        }
      } else {
        applyHostLocalAudioDelay(true)
      }
    }
  }

  try {
    const offer = await pc.createOffer()
    const tunedSdp = offer.sdp ? tuneLanMediaSdp(offer.sdp) : undefined
    try {
      await pc.setLocalDescription(tunedSdp ? { type: offer.type, sdp: tunedSdp } : offer)
    } catch (err) {
      window.cr?.log(`[wt] host tuned SDP rejected, using default: ${String(err)}`)
      await pc.setLocalDescription(offer)
    }
    const localSdp = pc.localDescription?.sdp ?? offer.sdp
    if (localSdp) sendLan(peerId, { t: 'rtc-offer', sdp: localSdp })
    return true
  } catch {
    pc.close()
    hostVideoPcs.delete(peerId)
    peerAudioLatencies.delete(peerId)
    applyHostLocalAudioDelay(true)
    return false
  }
}

function stopGuestLatencyReporter() {
  if (guestLatencyTimer) {
    clearInterval(guestLatencyTimer)
    guestLatencyTimer = null
  }
}

function startGuestLatencyReporter(pc: RTCPeerConnection) {
  stopGuestLatencyReporter()
  let prevAudioDelay = 0
  let prevAudioCount = 0
  let prevVideoDelay = 0
  let prevVideoCount = 0

  const sample = async () => {
    if (guestVideoPc !== pc || pc.connectionState !== 'connected') {
      stopGuestLatencyReporter()
      return
    }
    try {
      const stats = await pc.getStats()
      let audioJbMs = 0
      let videoJbMs = 0
      let rttMs = 0
      stats.forEach((r: any) => {
        if (r.type === 'inbound-rtp' && r.kind === 'audio' && r.jitterBufferEmittedCount) {
          const dCount = r.jitterBufferEmittedCount - prevAudioCount
          const dDelay = r.jitterBufferDelay - prevAudioDelay
          audioJbMs = dCount > 0 ? Math.round((dDelay / dCount) * 1000) : Math.round((r.jitterBufferDelay / r.jitterBufferEmittedCount) * 1000)
          prevAudioCount = r.jitterBufferEmittedCount
          prevAudioDelay = r.jitterBufferDelay
        } else if (r.type === 'inbound-rtp' && r.kind === 'video' && r.jitterBufferEmittedCount) {
          const dCount = r.jitterBufferEmittedCount - prevVideoCount
          const dDelay = r.jitterBufferDelay - prevVideoDelay
          videoJbMs = dCount > 0 ? Math.round((dDelay / dCount) * 1000) : Math.round((r.jitterBufferDelay / r.jitterBufferEmittedCount) * 1000)
          prevVideoCount = r.jitterBufferEmittedCount
          prevVideoDelay = r.jitterBufferDelay
        } else if (r.type === 'candidate-pair' && r.state === 'succeeded') {
          rttMs = Math.round((r.currentRoundTripTime ?? 0) * 1000)
        }
      })
      sendLan(null, { t: 'rtc-latency', audioJbMs, videoJbMs, rttMs })
    } catch {
      /* ignore */
    }
  }

  setTimeout(() => void sample(), 1200)
  guestLatencyTimer = setInterval(() => void sample(), 2500)
}

async function handleGuestRtcOffer(sdp: string) {
  stopGuestLatencyReporter()
  if (guestVideoPc) {
    try {
      guestVideoPc.close()
    } catch {
      /* ignore */
    }
  }
  const pc = new RTCPeerConnection({ iceServers: [] })
  guestVideoPc = pc
  const remoteStream = new MediaStream()
  let publishedStream = false
  pc.ontrack = (e) => {
    // Give audio & video a matched 100ms jitter-buffer floor so NetEQ never cuts out or
    // aggressively accelerates audio during Wi-Fi bursts, while staying tightly A/V lip-synced
    // and naturally aligned with the Steam Deck's ~106ms PipeWire output.
    const receiver = e.receiver as any
    try {
      if ('playoutDelayHint' in receiver) receiver.playoutDelayHint = 0.1
      if ('jitterBufferTarget' in receiver) receiver.jitterBufferTarget = 100
    } catch {
      /* ignore */
    }
    if (!remoteStream.getTracks().some((t) => t.id === e.track.id)) {
      remoteStream.addTrack(e.track)
    }
    window.cr?.log(
      `[wt] guest ontrack kind=${e.track.kind} muted=${e.track.muted} total=[${remoteStream.getTracks().map((t) => t.kind).join(',')}]`
    )
    if (!publishedStream) {
      publishedStream = true
      watchTogether.update((s) => ({ ...s, mode: 'lan-video', lanStream: null, remoteStream, error: null }))
    }
  }
  pc.onicecandidate = (e) => {
    if (e.candidate) sendLan(null, { t: 'rtc-ice', candidate: e.candidate.toJSON() })
  }
  pc.onconnectionstatechange = () => {
    window.cr?.log(`[wt] guest pc state=${pc.connectionState}`)
    if (pc.connectionState === 'connected') {
      if (guestPcDisconnectTimer) {
        clearTimeout(guestPcDisconnectTimer)
        guestPcDisconnectTimer = null
      }
      watchTogether.update((s) => (s.error ? { ...s, error: null } : s))
      startGuestLatencyReporter(pc)
      logRtcStatsLater(pc, 'guest', 2000)
      logRtcStatsLater(pc, 'guest@10s', 10000)
    } else if (pc.connectionState === 'disconnected') {
      stopGuestLatencyReporter()
      watchTogether.update((s) => ({ ...s, error: 'Connection interrupted — reconnecting…' }))
      if (guestPcDisconnectTimer) clearTimeout(guestPcDisconnectTimer)
      guestPcDisconnectTimer = setTimeout(() => {
        guestPcDisconnectTimer = null
        if (guestVideoPc === pc && pc.connectionState !== 'connected') {
          try {
            pc.close()
          } catch {
            /* ignore */
          }
          guestVideoPc = null
          watchTogether.update((s) => ({ ...s, remoteStream: null, error: 'Local video stream disconnected.' }))
        }
      }, 4000)
    } else if (pc.connectionState === 'failed' || pc.connectionState === 'closed') {
      if (guestPcDisconnectTimer) {
        clearTimeout(guestPcDisconnectTimer)
        guestPcDisconnectTimer = null
      }
      stopGuestLatencyReporter()
      if (guestVideoPc === pc) guestVideoPc = null
      watchTogether.update((s) => ({ ...s, remoteStream: null, error: 'Local video stream interrupted.' }))
    }
  }
  await pc.setRemoteDescription({ type: 'offer', sdp })
  const answer = await pc.createAnswer()
  const tunedSdp = answer.sdp ? tuneLanMediaSdp(answer.sdp) : undefined
  try {
    await pc.setLocalDescription(tunedSdp ? { type: answer.type, sdp: tunedSdp } : answer)
  } catch {
    await pc.setLocalDescription(answer)
  }
  const localSdp = pc.localDescription?.sdp ?? answer.sdp
  if (localSdp) sendLan(null, { t: 'rtc-answer', sdp: localSdp })
}

// ---- Route guest to the synced episode (offline cache if cached/offline, else online) ----
function goToGuestPlayer(url: string): void {
  if (typeof location === 'undefined') return
  if (location.pathname === url) return
  // Replace when switching between player routes (/watch/* <-> /watch-together/stream) so
  // Back returns to the Watch Together lobby instead of a stale or subscription-blocked player.
  const onPlayer = location.pathname.startsWith('/watch/') || location.pathname === '/watch-together/stream'
  void goto(url, { replaceState: onPlayer })
}

// Openings/endings and trailers the host plays open here in the same overlay. Only the one the room opened is
// closed by the room again (the host closing it, or moving on to an episode); one the guest opened stays theirs.
let guestExtraId = ''

function closeGuestExtra(): void {
  const id = guestExtraId
  if (!id) return
  guestExtraId = ''
  if (lastNavigatedEpisodeId === id) lastNavigatedEpisodeId = ''
  const theme = get(themePlayer)
  if (theme.open && `theme:${theme.src}` === id) closeThemePlayer()
  const trailer = get(trailerOverlay)
  if (trailer.open && `trailer:${trailer.videoId}` === id) closeTrailerOverlay()
}

function pauseMountedGuestEpisodes(): void {
  const episodes = liveAdapters.filter((a) => !a.extra)
  if (!episodes.length) return
  suppressDepth++
  try {
    for (const ep of episodes) ep.applySync({ play: false })
  } finally {
    setTimeout(() => {
      suppressDepth = Math.max(0, suppressDepth - 1)
    }, 250)
  }
}

function openGuestExtra(extra: ExtraMedia, id: string): void {
  if (get(watchTogether).proximity || (typeof navigator !== 'undefined' && !navigator.onLine)) {
    showToast(extra.kind === 'theme' ? 'Openings and endings need an internet connection' : 'Trailers need an internet connection')
    return
  }
  // Quiet any episode still open underneath (and any active WebRTC stream) without telling the host to pause.
  pauseMountedGuestEpisodes()
  if (guestVideoPc) {
    stopGuestLatencyReporter()
    try {
      guestVideoPc.close()
    } catch {
      /* ignore */
    }
    guestVideoPc = null
    watchTogether.update((st) => (st.remoteStream ? { ...st, remoteStream: null } : st))
  }
  const prevTheme = get(themePlayer)
  const prevTrailer = get(trailerOverlay)
  // Preserve returnFocusId when replacing an already-open room overlay (e.g. karaoke swap Y) so it doesn't flash or lose focus.
  const inheritedFocus =
    (prevTheme.open && `theme:${prevTheme.src}` === guestExtraId ? prevTheme.returnFocusId : null) ??
    (prevTrailer.open && `trailer:${prevTrailer.videoId}` === guestExtraId ? prevTrailer.returnFocusId : null)
  const returnFocusId = inheritedFocus ?? ((typeof document !== 'undefined' && document.activeElement?.id) || null)
  guestExtraId = id
  if (extra.kind === 'theme') {
    if (prevTrailer.open) closeTrailerOverlay()
    openThemePlayer({ src: extra.src, karaoke: null, eyebrow: extra.eyebrow, title: extra.title, subtitle: extra.subtitle, returnFocusId })
  } else {
    if (prevTheme.open) closeThemePlayer()
    openTrailerOverlay({
      title: extra.title,
      channel: extra.channel,
      videoId: extra.videoId,
      url: `https://www.youtube.com/watch?v=${extra.videoId}`,
      returnFocusId
    })
  }
}

function routeGuestToEpisode(st: PlaybackStatePayload) {
  if (st.extra) {
    if (st.episodeId === lastNavigatedEpisodeId) return
    lastNavigatedEpisodeId = st.episodeId
    openGuestExtra(st.extra, st.episodeId)
    return
  }
  if (st.episodeId) closeGuestExtra() // the host went back to an episode
  const s = get(watchTogether)
  if (s.mode === 'lan-video') {
    // Only auto-open the stream view when a new episode starts, not on every 2s heartbeat while
    // the guest is intentionally looking at the Watch Together lobby.
    if (st.episodeId && st.episodeId !== lastNavigatedEpisodeId) {
      lastNavigatedEpisodeId = st.episodeId
      goToGuestPlayer('/watch-together/stream')
    }
    return
  }
  if (!st.episodeId || st.episodeId === lastNavigatedEpisodeId) return
  if (activeAdapter?.episodeId === st.episodeId) {
    lastNavigatedEpisodeId = st.episodeId
    return
  }
  lastNavigatedEpisodeId = st.episodeId
  const cached = get(downloads).items.find((i) => i.state === 'done' && i.episodeId === st.episodeId)
  if (cached) {
    goToGuestPlayer(`/watch/offline/${encodeURIComponent(cached.id)}`)
  } else if (guestSyncUnavailableForSession && s.lanConnected && st.videoShareAvailable) {
    // Guest already hit a subscription/auth/CDM error earlier in this party — jump straight to LAN stream.
    requestLanVideoStream()
  } else if (s.proximity || (typeof navigator !== 'undefined' && !navigator.onLine)) {
    if (s.lanConnected && st.videoShareAvailable) {
      // Automatically fall back to LAN video stream when in offline proximity mode without this episode cached.
      requestLanVideoStream()
    } else {
      showToast('Offline: episode not in your local cache')
    }
  } else {
    goToGuestPlayer(`/watch/${encodeURIComponent(st.episodeId)}`)
  }
}

function applyIncomingStateToPlayer(st: PlaybackStatePayload) {
  const prevEp = get(watchTogether).playback?.episodeId ?? ''
  if (st.episodeId && st.episodeId !== prevEp) {
    if (guestLanVideoBlockedForEpisode && guestLanVideoBlockedForEpisode !== st.episodeId) {
      guestLanVideoBlockedForEpisode = ''
    }
    watchTogether.update((s) => ({
      ...s,
      playback: st,
      hostOnly: st.hostOnly,
      error: null,
      lanStream: s.lanStream && s.lanStream.episodeId !== st.episodeId ? null : s.lanStream
    }))
  } else {
    watchTogether.update((s) => ({ ...s, playback: st, hostOnly: st.hostOnly }))
  }
  const s = get(watchTogether)
  // Openings and trailers stream from the web on every device, so they sync natively even in Stream over Wi-Fi rooms.
  if (s.mode === 'lan-video' && !st.extra) {
    if (!st.videoShareAvailable && st.episodeId) {
      // Host started an online (EME) stream: Chromium blocks captureStream() on EME video,
      // so seamlessly switch online guests to native Sync mode instead of stalling on a spinner.
      if (typeof navigator === 'undefined' || navigator.onLine) {
        showToast('Host started online episode — syncing natively')
        switchGuestToSyncMode()
      }
      return
    }
    const hasMatchingLanStream = !!s.lanStream && s.lanStream.episodeId === st.episodeId
    if (
      st.videoShareAvailable &&
      !s.remoteStream &&
      !hasMatchingLanStream &&
      !guestVideoPc &&
      s.lanConnected &&
      guestLanVideoBlockedForEpisode !== st.episodeId
    ) {
      const now = Date.now()
      if (now - lastRtcRequestAt > 2000) {
        lastRtcRequestAt = now
        sendLan(null, { t: 'rtc-request' })
      }
    }
    routeGuestToEpisode(st)
    return
  }
  routeGuestToEpisode(st)
  activeAdapter = resolveActiveAdapter()
  if (!activeAdapter || activeAdapter.episodeId !== st.episodeId) return
  const snap = readAdapterPlayback(activeAdapter)
  if (!snap) return
  const action = computeSyncAction(st, snap.currentTime, snap.paused, Date.now(), clockSync.offsetMs)
  if (action.play !== undefined || action.seekTo !== undefined || Math.abs((snap.playbackRate || 1) - action.playbackRate) > 0.005) {
    suppressDepth++
    try {
      activeAdapter.applySync({
        play: action.play,
        seekTo: action.seekTo,
        playbackRate: action.playbackRate,
        forceSeek: !!st.forceSeek
      })
    } finally {
      setTimeout(() => {
        suppressDepth = Math.max(0, suppressDepth - 1)
      }, 250)
    }
  }
}

// ---- Message dispatcher ----
function handleIncomingMessage(peerId: string, transport: 'lan' | 'p2p', msg: WatchMsg) {
  const s = get(watchTogether)
  if (!s.active) return
  if (s.role === 'guest' && transport === 'lan') {
    lastHostActivityAt = Date.now()
  }

  if (msg.t === 'hello') {
    if (s.role === 'host') {
      if (transport === 'lan' && typeof msg.ecdhPub === 'string' && msg.ecdhPub.length > 0 && msg.ecdhPub.length <= 512) {
        peerEcdhPubs.set(peerId, msg.ecdhPub)
      }
      const sameClientReconnect =
        transport === 'lan' &&
        !!msg.peerId &&
        s.peers.some((p) => p.clientId === msg.peerId)
      setPeer({
        peerId,
        clientId: msg.peerId,
        name: msg.name || 'Viewer',
        avatar: msg.avatar ?? null,
        transport,
        rttMs: null,
        buffering: false,
        watchingStream: transport === 'lan' && s.mode === 'lan-video'
      })
      if (!sameClientReconnect) {
        showToast(`${msg.name || 'Viewer'} joined`)
        playSound('peer')
      }
      const me = myProfile()
      const reply: WatchMsg = {
        t: 'hello',
        peerId: selfId,
        name: me.name,
        avatar: me.avatar,
        isHost: true,
        lan: transport === 'lan',
        ...(transport === 'p2p' && s.lanHost?.port && s.lanHost.ips.length
          ? {
              lanIps: s.lanHost.ips,
              lanPort: s.lanHost.port,
              lanCodeRequired: s.roomSecurity === 'code' || s.roomSecurity === 'code-approval'
            }
          : {})
      }
      if (transport === 'lan') sendLan(peerId, reply)
      else sendP2p(peerId, reply)
      pushHostState(true, { peerId, transport })
      if (s.mode === 'lan-video') {
        if (transport !== 'lan') {
          void setHostLanVideoMode(false)
          showToast('Online viewer joined — switched back to Sync mode')
        } else {
          sendLan(peerId, { t: 'mode', mode: 'lan-video' })
          if (activeAdapter?.canShareVideo) {
            void startHostVideoStreamForPeer(peerId)
          }
        }
      }
    } else if (msg.isHost) {
      const wasGated = guestLanGated
      guestLanGated = false
      watchTogether.update((st) => ({
        ...st,
        hostName: msg.name || 'Host',
        hostAvatar: msg.avatar ?? null,
        lanConnected: transport === 'lan' ? true : st.lanConnected,
        awaitingApproval: false,
        joinStage: '',
        connecting: false,
        error: null
      }))
      if (wasGated && transport === 'lan') {
        startPingLoop()
        if (activeGuestPreferVideo) {
          activeGuestPreferVideo = false
          sendLan(null, { t: 'rtc-request' })
          goToGuestPlayer('/watch-together/stream')
        }
        const curAfter = get(watchTogether)
        if (curAfter.mode === 'lan-video' && !curAfter.lanStream && (!guestVideoPc || guestVideoPc.connectionState !== 'connected')) {
          lastRtcRequestAt = Date.now()
          sendLan(null, { t: 'rtc-request' })
        }
      }
      // If we joined by room code via internet P2P, probe the host's private LAN address so
      // friends on the same Wi-Fi automatically upgrade to local LAN (never over the internet).
      if (transport === 'p2p' && !s.lanConnected && !lanUpgradeAttempted && msg.lanIps?.length && msg.lanPort) {
        lanUpgradeAttempted = true
        void tryUpgradeGuestToLan(msg.lanIps, msg.lanPort, !!msg.lanCodeRequired)
      }
    }
    return
  }

  if (msg.t === 'auth-challenge' && s.role === 'guest' && transport === 'lan') {
    guestLanGated = true
    activeGuestLanNonce = msg.nonce
    if (msg.pinRequired && !activeGuestProximityPin) {
      lastLanTarget = null
      if (settleGuestHostAuth(false, 'This nearby room requires its 6-digit PIN.')) return
      watchTogether.update((st) => ({
        ...st,
        connecting: false,
        awaitingApproval: false,
        error: 'This nearby room requires its 6-digit PIN.'
      }))
      void leaveParty(false)
      return
    }
    if (msg.codeRequired && !activeGuestRoomCode) {
      lastLanTarget = null
      if (settleGuestHostAuth(false, 'This room requires its room code.')) return
      watchTogether.update((st) => ({
        ...st,
        connecting: false,
        awaitingApproval: false,
        error: 'This room requires its room code.'
      }))
      void leaveParty(false)
      return
    }
    void sendGuestLanHello(msg.nonce, msg.hostPakePub)
    return
  }

  if (msg.t === 'awaiting-approval' && s.role === 'guest' && transport === 'lan') {
    const hostLabel = msg.hostName || s.hostName || 'the host'
    watchTogether.update((st) => ({
      ...st,
      hostName: msg.hostName || st.hostName,
      awaitingApproval: true,
      connecting: true,
      joinStage: `Waiting for ${hostLabel} to accept…`
    }))
    // Compute the 6-digit SAS verification code locally from our own ECDH public key + challenge nonce
    // so an active MITM cannot spoof the code shown on our screen.
    if (activeGuestLanNonce && guestEcdhKeyPair?.publicKeyB64) {
      void computeLanVerifyCode(activeGuestLanNonce, guestEcdhKeyPair.publicKeyB64).then((code) => {
        if (!code) return
        watchTogether.update((st) =>
          st.awaitingApproval
            ? { ...st, joinStage: `Waiting for ${hostLabel} to accept… · Match code ${code}` }
            : st
        )
      })
    }
    return
  }

  if (msg.t === 'ping') {
    const t1 = Date.now()
    const reply: WatchMsg = { t: 'pong', id: msg.id, t0: msg.t0, t1, t2: Date.now() }
    if (transport === 'lan') sendLan(s.role === 'host' ? peerId : null, reply)
    else sendP2p(peerId, reply)
    return
  }

  if (msg.t === 'pong') {
    const sent = pendingPings.get(msg.id)
    if (sent !== undefined) {
      pendingPings.delete(msg.id)
      clockSync.record(msg.t0, msg.t1, msg.t2, Date.now())
    }
    return
  }

  if (msg.t === 'state' && s.role === 'guest') {
    if (msg.extra !== undefined || /^(?:theme|trailer):/.test(String(msg.episodeId))) {
      // The host's opening or trailer: open it only if it checks out, under the id this device derives itself.
      const extra = parseExtraMedia(msg.extra)
      if (extra) applyIncomingStateToPlayer({ ...msg, extra, episodeId: extraMediaId(extra) })
      return
    }
    applyIncomingStateToPlayer(msg)
    return
  }

  if (msg.t === 'idle' && s.role === 'guest') {
    closeGuestExtra()
    lastNavigatedEpisodeId = ''
    inFlightLanGrantKey = ''
    watchTogether.update((st) => ({
      ...st,
      playback: null,
      lanStream: null,
      remoteStream: null,
      remoteSubtitles: []
    }))
    activeAdapter = resolveActiveAdapter()
    return
  }

  if (msg.t === 'control' && s.role === 'host') {
    if (s.hostOnly) return
    const peerName = msg.by || s.peers.find((p) => p.peerId === peerId)?.name || 'Guest'
    if (activeAdapter) {
      suppressDepth++
      try {
        if (msg.action === 'play') {
          invalidateHostFrameClock(true)
          activeAdapter.applySync({ play: true })
          showToast(`${peerName} resumed`)
        } else if (msg.action === 'pause') {
          invalidateHostFrameClock(false)
          activeAdapter.applySync({ play: false })
          showToast(`${peerName} paused`)
        } else if (msg.action === 'seek' && typeof msg.position === 'number') {
          invalidateHostFrameClock(false)
          activeAdapter.applySync({ seekTo: msg.position, forceSeek: true })
          showToast(`${peerName} seeked`)
        }
      } finally {
        setTimeout(() => {
          suppressDepth = Math.max(0, suppressDepth - 1)
        }, 250)
      }
      pushHostState(msg.action === 'seek')
    }
    return
  }

  if (msg.t === 'buffer' && s.role === 'host') {
    watchTogether.update((st) => ({
      ...st,
      peers: st.peers.map((p) => (p.peerId === peerId ? { ...p, buffering: msg.buffering } : p))
    }))
    if (msg.buffering) {
      showToast(`Waiting for ${msg.by || 'viewer'}…`)
      if (activeAdapter) {
        suppressDepth++
        try {
          activeAdapter.applySync({ play: false })
        } finally {
          setTimeout(() => {
            suppressDepth = Math.max(0, suppressDepth - 1)
          }, 250)
        }
        pushHostState(false)
      }
    }
    return
  }

  // Strictly LAN-only media, mode & subtitle messages
  if (transport === 'lan') {
    if (msg.t === 'mode' && s.role === 'guest') {
      if (msg.mode === 'lan-video') {
        guestLanVideoBlockedForEpisode = ''
        showToast(`${s.hostName || 'Host'} switched to Wi-Fi video stream`)
        if (s.playback?.extra) {
          // Openings/trailers stream natively over the web even in Stream over Wi-Fi rooms.
          watchTogether.update((st) => ({ ...st, mode: 'lan-video', error: null }))
        } else {
          requestLanVideoStream()
        }
      } else {
        showToast(`${s.hostName || 'Host'} switched back to Sync mode`)
        switchGuestToSyncMode()
      }
      return
    }
    if (msg.t === 'lan-stream' && s.role === 'guest') {
      if (msg.kind === 'none') {
        inFlightLanGrantKey = ''
        watchTogether.update((st) => ({
          ...st,
          lanStream: null,
          remoteStream: null,
          remoteSubtitles: [],
          error: null
        }))
        return
      }
      const kind = msg.kind
      const target = lastLanTarget
      if (!target || !isPrivateLanHost(target.ip) || !msg.sealed || !guestEcdhKeyPair) return
      const curStream = get(watchTogether).lanStream
      const grantKey = `${msg.sessionId}|${msg.episodeId}`
      if (
        (curStream && curStream.sessionId === msg.sessionId && curStream.episodeId === msg.episodeId) ||
        inFlightLanGrantKey === grantKey
      ) {
        return
      }
      inFlightLanGrantKey = grantKey
      const sealed = msg.sealed
      const kp = guestEcdhKeyPair
      const grantContext = grantKey
      const unwrapWithHelper = async (wrapped: string): Promise<Uint8Array<ArrayBuffer>> => {
        const res = await window.cr?.watchTogether?.unwrapStreamKey?.(wrapped, grantContext)
        if (!res?.ok || !res.data?.keyB64) {
          throw new Error((res && !res.ok ? res.error : null) || 'Unable to verify local media helper for LAN stream')
        }
        const bin = atob(res.data.keyB64)
        const out = new Uint8Array(new ArrayBuffer(bin.length))
        for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
        return out
      }
      void openLanStreamGrant(kp.privateKey, sealed, unwrapWithHelper)
        .then(({ lanToken, streamKey }) => {
          if (inFlightLanGrantKey === grantKey) inFlightLanGrantKey = ''
          const latest = get(watchTogether)
          if (!latest.active || latest.role !== 'guest') return
          if (
            latest.lanStream &&
            latest.lanStream.sessionId === msg.sessionId &&
            latest.lanStream.episodeId === msg.episodeId
          ) {
            return
          }
          const url = `http://${target.ip}:${target.port}/stream/${encodeURIComponent(lanToken)}/${kind}/${encodeURIComponent(msg.sessionId)}`
          stopGuestLatencyReporter()
          if (guestVideoPc) {
            try {
              guestVideoPc.close()
            } catch {
              /* ignore */
            }
            guestVideoPc = null
          }
          window.cr?.log(`[wt] guest received encrypted LAN HTTP ${kind} stream (${msg.sessionId} base=${msg.baseSecs.toFixed(1)}s)`)
          watchTogether.update((st) => ({
            ...st,
            mode: 'lan-video',
            remoteStream: null,
            lanStream: {
              kind,
              url,
              streamKey,
              sessionId: msg.sessionId,
              episodeId: msg.episodeId,
              baseSecs: msg.baseSecs,
              durationSecs: msg.durationSecs
            },
            error: null
          }))
          goToGuestPlayer('/watch-together/stream')
        })
        .catch((err) => {
          if (inFlightLanGrantKey === grantKey) inFlightLanGrantKey = ''
          window.cr?.log(`[wt] failed to open sealed LAN stream grant: ${String(err)}`)
        })
      return
    }
    if (msg.t === 'subtitles' && s.role === 'guest') {
      watchTogether.update((st) => ({ ...st, remoteSubtitles: msg.lines }))
      return
    }
    if (msg.t === 'rtc-unavailable' && s.role === 'guest') {
      guestLanVideoBlockedForEpisode = s.playback?.episodeId ?? ''
      stopGuestLatencyReporter()
      if (guestVideoPc) {
        try {
          guestVideoPc.close()
        } catch {
          /* ignore */
        }
        guestVideoPc = null
      }
      const reason = msg.reason || 'Host could not start local Wi-Fi video stream.'
      showToast(reason)
      watchTogether.update((st) => ({ ...st, remoteStream: null, lanStream: null, error: reason }))
      if (
        !guestSyncUnavailableForSession &&
        (typeof navigator === 'undefined' || navigator.onLine) &&
        guestSyncFailedForEpisode !== (s.playback?.episodeId ?? '')
      ) {
        switchGuestToSyncMode()
      }
      return
    }
    if (msg.t === 'rtc-request' && s.role === 'host') {
      window.cr?.log(`[wt] host accepted rtc-request from ${peerId} (hasAdapter=${!!activeAdapter} canShare=${!!activeAdapter?.canShareVideo})`)
      watchTogether.update((st) => ({
        ...st,
        peers: st.peers.map((p) => (p.peerId === peerId ? { ...p, watchingStream: true } : p))
      }))
      void startHostVideoStreamForPeer(peerId)
      return
    }
    if (msg.t === 'rtc-offer' && s.role === 'guest') {
      void handleGuestRtcOffer(msg.sdp)
      return
    }
    if (msg.t === 'rtc-answer' && s.role === 'host') {
      const pc = hostVideoPcs.get(peerId)
      if (pc) void pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp }).catch(() => {})
      return
    }
    if (msg.t === 'rtc-ice') {
      const pc = s.role === 'host' ? hostVideoPcs.get(peerId) : guestVideoPc
      if (pc) void pc.addIceCandidate(msg.candidate).catch(() => {})
      return
    }
    if (msg.t === 'rtc-latency' && s.role === 'host') {
      // Guest audio arrival = one-way LAN hop (capped at 15ms) + guest audio jitter buffer
      // (capped at 100ms to prevent A/V sync buffer growth from feeding back into host DelayNode)
      // + ~20ms Opus encode/decode & guest output.
      const oneWayLanMs = Math.min(15, Math.max(0, msg.rttMs / 2))
      const boundedJbMs = Math.min(100, Math.max(0, msg.audioJbMs))
      const sampleMs = Math.max(0, Math.min(160, Math.round(oneWayLanMs + boundedJbMs + 20)))
      const hist = peerAudioLatencyHistory.get(peerId) ?? []
      hist.push(sampleMs)
      if (hist.length > 5) hist.shift()
      peerAudioLatencyHistory.set(peerId, hist)
      const sorted = [...hist].sort((a, b) => a - b)
      const medianMs = sorted[Math.floor(sorted.length / 2)]
      peerAudioLatencies.set(peerId, medianMs)
      // Lock onto the steady-state value on the first two samples (ignoring initial startup burst).
      echoSyncSamplesSettled++
      applyHostLocalAudioDelay(echoSyncSamplesSettled <= 2)
      return
    }
    if (msg.t === 'rtc-audio-sync' && s.role === 'host') {
      if (typeof msg.enabled === 'boolean') setRoomAudioSync(msg.enabled)
      if (msg.reset) resetRoomAudioOffset()
      else if (typeof msg.deltaMs === 'number') nudgeRoomAudioOffset(msg.deltaMs)
      return
    }
    if (msg.t === 'rtc-audio-status' && s.role === 'guest') {
      watchTogether.update((st) => ({
        ...st,
        roomAudioSync: msg.enabled,
        appliedHostAudioDelayMs: msg.delayMs,
        roomAudioOffsetMs: msg.offsetMs
      }))
      return
    }
  }

  if (msg.t === 'end' && s.role === 'guest') {
    lastLanTarget = null
    const reason = msg.reason || 'Host ended the party'
    if (s.connecting || s.awaitingApproval) {
      watchTogether.update((st) => ({ ...st, connecting: false, awaitingApproval: false, joinStage: '', error: reason }))
    }
    showToast(reason)
    void leaveParty(false)
  }
}

function attachGuestLanSocket(ws: WebSocket, ip: string, port: number, opts: { suppressPreAuthReconnect?: boolean } = {}) {
  lanWs = ws
  lastLanTarget = { ip, port }
  guestChannelCipher = null
  guestPakeSessionId = ''
  guestPakeEcdhHash = ''
  expectedGuestAuthHost = ''
  guestHostAuthenticated = false
  guestTxQueue = Promise.resolve()
  guestRxQueue = Promise.resolve()

  ws.onmessage = (e) => {
    const rawStr = String(e.data)
    guestRxQueue = guestRxQueue.then(async () => {
      if (lanWs !== ws) return
      let raw: any
      try {
        raw = JSON.parse(rawStr)
      } catch {
        return
      }
      if (raw?.t === 'enc') {
        const cipher = guestChannelCipher
        if (!cipher) {
          settleGuestHostAuth(false, 'Encrypted channel not initialized.')
          try {
            ws.close()
          } catch {
            /* ignore */
          }
          return
        }
        const plain = await cipher.decryptEnvelope(raw)
        if (plain === null) {
          settleGuestHostAuth(false, 'Host authentication failed.')
          try {
            ws.close()
          } catch {
            /* ignore */
          }
          return
        }
        let parsed: WatchMsg
        try {
          parsed = JSON.parse(plain) as WatchMsg
        } catch {
          return
        }
        if (!guestHostAuthenticated) {
          if (parsed.t === 'end') {
            if (settleGuestHostAuth(false, parsed.reason || 'Host rejected connection')) {
              try {
                ws.close()
              } catch {
                /* ignore */
              }
              return
            }
            handleIncomingMessage('host', 'lan', parsed)
            return
          }
          if (parsed.t === 'pake-ok' && timingSafeHex64Equal(parsed.authHost, expectedGuestAuthHost)) {
            guestHostAuthenticated = true
            expectedGuestAuthHost = ''
            settleGuestHostAuth(true)
            return
          }
          window.cr?.log('[wt] rejected LAN host: invalid or missing PAKE authHost confirmation')
          if (settleGuestHostAuth(false, 'Host authentication failed.')) {
            try {
              ws.close()
            } catch {
              /* ignore */
            }
            return
          }
          watchTogether.update((st) => ({ ...st, connecting: false, awaitingApproval: false, error: 'Host authentication failed.' }))
          void leaveParty(false)
          return
        }
        handleIncomingMessage('host', 'lan', parsed)
        return
      }
      // Plaintext frames are strictly limited to `auth-challenge` (pre-cipher) or `end` (pre-admission rejection).
      if (raw?.t === 'auth-challenge' && !guestChannelCipher) {
        handleIncomingMessage('host', 'lan', raw as WatchMsg)
      } else if (raw?.t === 'end' && guestLanGated) {
        if (settleGuestHostAuth(false, String(raw.reason || 'Host rejected connection'))) {
          try {
            ws.close()
          } catch {
            /* ignore */
          }
          return
        }
        handleIncomingMessage('host', 'lan', raw as WatchMsg)
      }
    })
  }

  // Commit-before-nonce: immediately commit SHA-256(guestEcdhPub) + SHA-256(guestPakePub)
  // before the host generates `nonce` or `hostPakePub`.
  void (async () => {
    try {
      const kp = await ensureGuestEcdhKeyPair()
      const ecdhHash = await computeEcdhCommitment(kp.publicKeyB64)
      const pakeRes = await window.cr?.watchTogether?.pakeInit({
        pin: activeGuestProximityPin || undefined,
        roomCode: activeGuestRoomCode || undefined
      })
      if (!pakeRes?.ok || ws !== lanWs || ws.readyState !== WebSocket.OPEN) return
      guestPakeSessionId = pakeRes.data.sessionId
      guestPakeEcdhHash = ecdhHash
      ws.send(JSON.stringify({ t: 'key-commit', ecdhHash, pakeHash: pakeRes.data.pakeHash }))
    } catch {
      /* ignore */
    }
  })()

  ws.onclose = () => {
    if (lanWs === ws) {
      const wasAuthed = guestHostAuthenticated
      lanWs = null
      guestChannelCipher = null
      guestPakeSessionId = ''
      guestPakeEcdhHash = ''
      expectedGuestAuthHost = ''
      guestHostAuthenticated = false
      if (settleGuestHostAuth(false, 'Host closed connection before authenticating.')) {
        return
      }
      if (opts.suppressPreAuthReconnect && !wasAuthed) {
        return
      }
      const st = get(watchTogether)
      if (st.active && st.role === 'guest') {
        void attemptLanReconnect()
      }
    }
  }
}

/** Retries the same LAN host for ~6s on brief Wi-Fi blips/AP roaming before disconnecting.
 *  Skipped immediately when the host explicitly sent `end` or the guest left manually. */
async function attemptLanReconnect(): Promise<void> {
  if (lanReconnecting) return
  const target = lastLanTarget
  const cur = get(watchTogether)
  if (!target || !cur.active || cur.role !== 'guest') {
    if (cur.active && cur.role === 'guest') {
      showToast('Disconnected from Watch Together host')
      void leaveParty(false)
    }
    return
  }

  lanReconnecting = true
  const myToken = ++lanReconnectToken
  if (pingTimer) {
    clearInterval(pingTimer)
    pingTimer = null
  }
  watchTogether.update((st) => ({
    ...st,
    lanConnected: false,
    connecting: true,
    error: 'Connection lost — reconnecting…'
  }))
  showToast('Wi-Fi blip — reconnecting…')

  const delays = [400, 1400, 2200]
  try {
    for (const waitMs of delays) {
      await new Promise((r) => setTimeout(r, waitMs))
      const st = get(watchTogether)
      if (myToken !== lanReconnectToken || !st.active || st.role !== 'guest' || !lastLanTarget) return
      const sock = await new Promise<WebSocket | null>((resolve) => {
        let done = false
        let ws: WebSocket
        const finish = (s: WebSocket | null) => {
          if (done) return
          done = true
          clearTimeout(timer)
          resolve(s)
        }
        const timer = setTimeout(() => {
          try {
            ws?.close()
          } catch {
            /* ignore */
          }
          finish(null)
        }, 1600)
        try {
          ws = new WebSocket(`ws://${target.ip}:${target.port}`)
          ws.onopen = () => finish(ws)
          ws.onerror = () => finish(null)
          ws.onclose = () => finish(null)
        } catch {
          finish(null)
        }
      })
      if (myToken !== lanReconnectToken) {
        try {
          sock?.close()
        } catch {
          /* ignore */
        }
        return
      }
      if (sock) {
        guestLanGated = true
        attachGuestLanSocket(sock, target.ip, target.port)
        clockSync.reset()
        showToast('Reconnected over local Wi-Fi')
        return
      }
    }
    const finalState = get(watchTogether)
    if (myToken === lanReconnectToken && finalState.active && finalState.role === 'guest') {
      showToast('Disconnected from Watch Together host')
      void leaveParty(false)
    }
  } finally {
    if (myToken === lanReconnectToken) lanReconnecting = false
  }
}

/** Silently probes the host's private LAN IPs when a room-code guest is on the same Wi-Fi.
 *  The host WebSocket enforces `isPrivateLanAddress()`, so remote internet guests simply time out
 *  after 1.8s and stay on internet Sync-only mode. */
async function tryUpgradeGuestToLan(rawIps: string[], port: number, lanCodeRequired = false): Promise<void> {
  if (!Number.isFinite(port) || port < 1 || port > 65535) return
  const ips = [...new Set(rawIps.filter((ip) => isPrivateLanHost(ip)))]
  if (ips.length === 0) return

  const winner = await new Promise<{ ws: WebSocket; ip: string } | null>((resolve) => {
    let settled = false
    let pending = ips.length
    const sockets: WebSocket[] = []
    const finish = (hit: { ws: WebSocket; ip: string } | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      for (const s of sockets) {
        if (s !== hit?.ws) {
          try {
            s.close()
          } catch {
            /* ignore */
          }
        }
      }
      resolve(hit)
    }
    const timer = setTimeout(() => finish(null), 1800)

    for (const ip of ips) {
      try {
        const ws = new WebSocket(`ws://${ip}:${port}`)
        sockets.push(ws)
        ws.onopen = () => finish({ ws, ip })
        const failOne = () => {
          pending--
          if (pending <= 0) finish(null)
        }
        ws.onerror = failOne
        ws.onclose = failOne
      } catch {
        pending--
        if (pending <= 0) finish(null)
      }
    }
  })

  if (!winner) return
  const cur = get(watchTogether)
  if (!cur.active || cur.role !== 'guest' || cur.lanConnected) {
    try {
      winner.ws.close()
    } catch {
      /* ignore */
    }
    return
  }

  guestLanGated = true
  if (!lanCodeRequired) activeGuestRoomCode = ''
  attachGuestLanSocket(winner.ws, winner.ip, port)

  if (p2pRoom) {
    try {
      p2pRoom.leave()
    } catch {
      /* ignore */
    }
    p2pRoom = null
    p2pSendMsg = null
  }

  clockSync.reset()
  watchTogether.update((st) => ({ ...st, onlineConnected: false, error: null }))
  showToast('Connected over local Wi-Fi')
}

async function openP2pSyncRoom(roomCode: string, isHost: boolean) {
  if (typeof navigator !== 'undefined' && !navigator.onLine) return
  try {
    const { joinRoom } = await import('trystero')
    const room = joinRoom(
      { appId: 'crunchy-deck-watch-together-v1', password: roomCode },
      roomCode
    )
    const action = room.makeAction<any>('wt')
    p2pRoom = room
    p2pSendMsg = (data, target) => {
      void action.send(data, target ? { target } : undefined)
    }
    room.onPeerJoin(({ peerId }) => {
      const me = myProfile()
      const cur = get(watchTogether)
      p2pSendMsg?.(
        {
          t: 'hello',
          peerId: selfId,
          name: me.name,
          avatar: me.avatar,
          isHost,
          lan: false,
          ...(isHost && cur.lanHost?.port && cur.lanHost.ips.length
            ? { lanIps: cur.lanHost.ips, lanPort: cur.lanHost.port }
            : {})
        },
        peerId
      )
      if (!isHost) {
        const id = ++pingSeq
        pendingPings.set(id, Date.now())
        p2pSendMsg?.({ t: 'ping', id, t0: Date.now() }, peerId)
      }
    })
    room.onPeerLeave(({ peerId }) => {
      if (isHost) removePeer(peerId)
    })
    action.onMessage((data, { peerId }) => {
      if (data && typeof data === 'object' && 't' in data) {
        handleIncomingMessage(peerId, 'p2p', data as WatchMsg)
      }
    })
    watchTogether.update((s) => ({ ...s, onlineConnected: true }))
  } catch {
    /* offline or relays unreachable — LAN mode still works */
  }
}

function startPingLoop() {
  if (pingTimer) clearInterval(pingTimer)
  lastHostActivityAt = Date.now()
  const fire = () => {
    const s = get(watchTogether)
    if (!s.active || s.role !== 'guest') return
    if (s.lanConnected && lastHostActivityAt > 0 && Date.now() - lastHostActivityAt > 7500) {
      window.cr?.log('[wt] host silent for >7.5s on LAN — attempting reconnect')
      const dead = lanWs
      lanWs = null
      try {
        dead?.close()
      } catch {
        /* ignore */
      }
      void attemptLanReconnect()
      return
    }
    const id = ++pingSeq
    const t0 = Date.now()
    pendingPings.set(id, t0)
    sendToHost({ t: 'ping', id, t0 })
  }
  fire()
  const isLan = get(watchTogether).lanConnected
  if (isLan) {
    // Fast 5-ping startup burst (every 120ms) so ClockSync's median locks within <2ms before playback settles.
    for (const delay of [120, 240, 360, 480]) {
      setTimeout(() => {
        const cur = get(watchTogether)
        if (cur.active && cur.role === 'guest' && cur.lanConnected) fire()
      }, delay)
    }
  }
  const intervalMs = isLan ? 3000 : 15_000
  pingTimer = setInterval(fire, intervalMs)
}

if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', () => {
    const s = get(watchTogether)
    if (!s.active) return
    if (s.role === 'host') {
      broadcastFromHost({ t: 'end', reason: `${s.hostName || 'Host'} ended the party` })
    } else if (lanWs && lanWs.readyState === WebSocket.OPEN) {
      try {
        lanWs.close()
      } catch {
        /* ignore */
      }
    }
  })
}

// ---- Public API ----

export async function startNearbyScan(): Promise<void> {
  if (!window.cr?.watchTogether) return
  unsubNearby?.()
  unsubNearby = window.cr.watchTogether.onNearby((rooms) => {
    watchTogether.update((s) => ({ ...s, nearbyRooms: rooms }))
  })
  const res = await window.cr.watchTogether.scanStart()
  if (res.ok) watchTogether.update((s) => ({ ...s, nearbyRooms: res.data }))
}

export function stopNearbyScan(): void {
  unsubNearby?.()
  unsubNearby = null
  void window.cr?.watchTogether?.scanStop()
}

export async function hostParty(opts: { enableOnline?: boolean; proximity?: boolean } = {}): Promise<string> {
  await leaveParty(false)
  const isProximity = !!opts.proximity
  const me = myProfile()
  stateSeq = 0

  let roomCode = generateRoomCode()
  let proximityPin = ''
  let proximityHidden = false
  let isPublicWifi = false
  let initialSecurity: LanRoomSecurity = 'approval'

  if (isProximity) {
    if (!window.cr?.watchTogether) {
      throw new Error('Offline nearby rooms require the desktop / Steam Deck app.')
    }
    const proxRes = await window.cr.watchTogether.proxHostStart()
    if (!proxRes.ok) {
      throw new Error(proxRes.error || 'Could not start private nearby Wi-Fi.')
    }
    proximityPin = proxRes.data.pin
    proximityHidden = !!proxRes.data.status.hiddenSsid
    roomCode = formatProximityPin(proximityPin)
  } else if (window.cr?.watchTogether?.wifiSecurity) {
    try {
      const wifiRes = await window.cr.watchTogether.wifiSecurity()
      if (wifiRes?.ok && wifiRes.data.openWifi) {
        isPublicWifi = true
        initialSecurity = 'code-approval'
      }
    } catch {
      /* default to approval */
    }
  }

  watchTogether.set({
    ...INITIAL,
    active: true,
    role: 'host',
    mode: 'sync',
    roomCode,
    roomSecurity: initialSecurity,
    publicWifi: isPublicWifi,
    proximity: isProximity,
    proximityPin,
    proximityHidden,
    locked: false,
    pendingRequests: [],
    hostName: me.name,
    hostOnly: false
  })

  if (window.cr?.watchTogether) {
    unsubLanJoin = window.cr.watchTogether.onLanPeerJoin(({ peerId, admittedVia }) => {
      // Wait for peer's hello to populate name/avatar, but track join + admission method immediately.
      setPeer({
        peerId,
        name: 'Nearby Deck',
        avatar: null,
        transport: 'lan',
        rttMs: null,
        buffering: false,
        watchingStream: false,
        admittedVia: admittedVia ?? 'approved'
      })
    })
    unsubLanLeave = window.cr.watchTogether.onLanPeerLeave(({ peerId }) => removePeer(peerId))
    unsubLanPendingJoin = window.cr.watchTogether.onLanPendingJoin((req) => {
      watchTogether.update((st) => ({
        ...st,
        pendingRequests: [...st.pendingRequests.filter((r) => r.peerId !== req.peerId), req]
      }))
      playSound('peer')
      showToast(`${req.name} wants to join`)
    })
    unsubLanPendingClear = window.cr.watchTogether.onLanPendingClear(({ peerId }) => {
      watchTogether.update((st) => ({
        ...st,
        pendingRequests: st.pendingRequests.filter((r) => r.peerId !== peerId)
      }))
    })
    unsubLanSecurity = window.cr.watchTogether.onLanSecurityChanged?.(({ security, openUntil }) => {
      watchTogether.update((st) => ({ ...st, roomSecurity: security, roomOpenUntil: openUntil }))
      if (security === 'approval') {
        showToast('10-minute Open window ended — switched back to Ask to join')
      }
    }) ?? null
    unsubLanMsg = window.cr.watchTogether.onLanMsg(({ peerId, text }) => {
      try {
        handleIncomingMessage(peerId, 'lan', JSON.parse(text) as WatchMsg)
      } catch {
        /* ignore malformed message */
      }
    })
    const lanRes = await window.cr.watchTogether.hostStart(
      {
        roomCode,
        hostId: selfId,
        hostName: me.name,
        hostAvatar: me.avatar ?? '',
        title: activeAdapter?.seriesTitle || activeAdapter?.title || 'Picking something to watch',
        episodeLabel: '',
        videoShare: !!activeAdapter?.canShareVideo,
        peers: 1,
        ...(isProximity ? { proximity: true, requireApproval: true } : { security: initialSecurity })
      },
      isProximity ? { requireApproval: true, proximityPin } : { security: initialSecurity }
    )
    if (lanRes.ok) {
      watchTogether.update((s) => ({ ...s, lanHost: lanRes.data, lanConnected: true }))
    } else if (isProximity) {
      await window.cr.watchTogether.proxStop()
      watchTogether.set({ ...INITIAL, nearbyRooms: get(watchTogether).nearbyRooms })
      throw new Error(lanRes.error || 'Could not start local room server.')
    }
  }

  if (!isProximity && opts.enableOnline !== false) {
    void openP2pSyncRoom(roomCode, true)
  }

  if (heartbeatTimer) clearInterval(heartbeatTimer)
  heartbeatTimer = setInterval(() => {
    const s = get(watchTogether)
    if (s.active && s.role === 'host' && activeAdapter) pushHostState(false)
  }, 2000)

  if (activeAdapter) pushHostState(true)
  showToast(
    isProximity
      ? `Nearby offline room ready · PIN ${roomCode}`
      : isPublicWifi
        ? `Public Wi-Fi detected — Code + Approval enabled · ${roomCode}`
        : `Hosting Watch Together · ${roomCode}`
  )
  return roomCode
}

/** Host accepts or declines an incoming proximity join request. */
export async function approvePendingPeer(peerId: string, approve: boolean): Promise<void> {
  const s = get(watchTogether)
  if (!s.active || s.role !== 'host') return
  const req = s.pendingRequests.find((r) => r.peerId === peerId)
  watchTogether.update((st) => ({
    ...st,
    pendingRequests: st.pendingRequests.filter((r) => r.peerId !== peerId)
  }))
  await window.cr?.watchTogether?.hostApprovePeer(peerId, approve)
  if (req) showToast(approve ? `Accepted ${req.name}` : `Declined ${req.name}`)
}

/** Host locks or unlocks the room against new incoming connections. */
export async function setRoomLocked(locked: boolean): Promise<void> {
  const s = get(watchTogether)
  if (!s.active || s.role !== 'host') return
  const res = await window.cr?.watchTogether?.hostSetLocked(locked)
  const finalLocked = res?.ok ? res.data.locked : locked
  watchTogether.update((st) => ({ ...st, locked: finalLocked }))
  showToast(finalLocked ? 'Room locked — no new joins' : 'Room unlocked')
}

export function hasPendingJoinRequests(): boolean {
  const s = get(watchTogether)
  return s.active && s.role === 'host' && s.pendingRequests.length > 0
}

/** Host switches security of a normal same-Wi-Fi room (`open` | `code` | `approval`). */
export async function setRoomSecurity(security: LanRoomSecurity): Promise<void> {
  const s = get(watchTogether)
  if (!s.active || s.role !== 'host' || s.proximity) return
  const res = await window.cr?.watchTogether?.hostSetSecurity(security)
  const applied = res?.ok ? res.data.security : security
  const openUntil = res?.ok ? res.data.openUntil : applied === 'open' ? Date.now() + 10 * 60 * 1000 : null
  watchTogether.update((st) => ({ ...st, roomSecurity: applied, roomOpenUntil: openUntil }))
  const label =
    applied === 'open'
      ? 'Open on Wi-Fi for 10 min (then Ask to join)'
      : applied === 'code'
        ? 'Room code required to join'
        : applied === 'code-approval'
          ? 'Room code + Host approval required'
          : 'Host approval required to join'
  showToast(label)
}

/** Host kicks every connected and pending viewer and immediately revokes LAN stream access. */
export async function kickAllPeers(): Promise<void> {
  const s = get(watchTogether)
  if (!s.active || s.role !== 'host') return
  if (p2pSendMsg) {
    try {
      p2pSendMsg({ t: 'end', reason: 'Removed by host' })
    } catch {
      /* ignore */
    }
  }
  await window.cr?.watchTogether?.hostKickAll('Removed by host')
  for (const t of hostPcDisconnectTimers.values()) clearTimeout(t)
  hostPcDisconnectTimers.clear()
  for (const pc of hostVideoPcs.values()) {
    try {
      pc.close()
    } catch {
      /* ignore */
    }
  }
  hostVideoPcs.clear()
  hostOfferingPeers.clear()
  peerEcdhPubs.clear()
  peerAudioLatencies.clear()
  peerAudioLatencyHistory.clear()
  if (hostLiveIdleReleaseTimer) {
    clearTimeout(hostLiveIdleReleaseTimer)
    hostLiveIdleReleaseTimer = null
  }
  stopHostCapture(true)
  watchTogether.update((st) => ({
    ...st,
    mode: 'sync',
    peers: [],
    pendingRequests: []
  }))
  syncLanBeacon()
  showToast('Removed all viewers')
}

/** Matches a typed room code against nearby same-Wi-Fi beacons via scrypt-salted `roomTag` (never plaintext code). */
export async function findNearbyLanRoomByCode(rawCode: string): Promise<NearbyLanRoom | null> {
  const code = normalizeRoomCode(rawCode)
  const rooms = get(watchTogether).nearbyRooms
  if (window.cr?.watchTogether?.computeRoomTag) {
    for (const r of rooms) {
      if (!r.roomTag || !r.beaconSalt) continue
      const tagRes = await window.cr.watchTogether.computeRoomTag(code, r.beaconSalt)
      if (tagRes.ok && tagRes.data.roomTag && tagRes.data.roomTag === r.roomTag) {
        return r
      }
    }
  }
  return null
}

export async function joinLanParty(
  ip: string,
  port: number,
  preferVideo = false,
  opts: { proximityPin?: string; roomCode?: string; keepProximityWifi?: boolean; awaitHostAuth?: boolean } = {}
): Promise<void> {
  const isProximity = !!opts.proximityPin
  if (!opts.keepProximityWifi) {
    await leaveParty(false)
  }
  clockSync.reset()
  lastNavigatedEpisodeId = ''
  lanUpgradeAttempted = false
  activeGuestProximityPin = opts.proximityPin ? normalizeProximityPin(opts.proximityPin) : ''
  activeGuestRoomCode = opts.roomCode ? normalizeRoomCode(opts.roomCode) : ''
  activeGuestLanNonce = ''
  activeGuestPreferVideo = preferVideo
  guestLanGated = true

  watchTogether.update((st) => ({
    ...INITIAL,
    nearbyRooms: st.nearbyRooms,
    active: true,
    role: 'guest',
    mode: preferVideo ? 'lan-video' : 'sync',
    roomCode: activeGuestRoomCode,
    proximity: isProximity || opts.keepProximityWifi ? true : false,
    proximityPin: activeGuestProximityPin,
    connecting: true,
    joinStage: isProximity ? 'Verifying 6-digit PIN…' : activeGuestRoomCode ? 'Verifying room code…' : ''
  }))

  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://${ip}:${port}`)
    lanWs = ws
    let settled = false

    ws.onopen = () => {
      if (opts.awaitHostAuth) {
        const timer = setTimeout(() => {
          if (!settleGuestHostAuth(false, 'Host did not authenticate in time.')) return
          try {
            ws.close()
          } catch {
            /* ignore */
          }
        }, 3500)
        guestHostAuthWaiter = {
          resolve: () => {
            if (!settled) {
              settled = true
              resolve()
            }
          },
          reject: (err: Error) => {
            if (!settled) {
              settled = true
              reject(err)
            }
          },
          timer
        }
        attachGuestLanSocket(ws, ip, port, { suppressPreAuthReconnect: true })
        return
      }
      settled = true
      attachGuestLanSocket(ws, ip, port)
      resolve()
    }

    ws.onerror = () => {
      const msg = `Could not connect to ${ip}:${port}`
      if (!opts.awaitHostAuth) {
        watchTogether.update((s) => ({ ...s, connecting: false, awaitingApproval: false, joinStage: '', error: msg }))
      }
      if (!settled) {
        settled = true
        reject(new Error(msg))
      }
    }

    ws.onclose = () => {
      if (!settled) {
        settled = true
        reject(new Error(`Could not connect to ${ip}:${port}`))
      }
    }
  })
}

/** Joins an offline proximity room using only its 6-digit PIN (checks current Wi-Fi first, then hidden direct Wi-Fi).
 *  Every candidate host must prove knowledge of the PIN via mutual CPace PAKE (`authHost`) so spoofed
 *  `proximity` beacons on a shared Wi-Fi are rejected and skipped cleanly. */
export async function joinProximityParty(rawPin: string): Promise<void> {
  const pin = normalizeProximityPin(rawPin)
  if (pin.length !== 6) {
    throw new Error('Enter the 6-digit PIN shown on the host device.')
  }
  if (!window.cr?.watchTogether) {
    throw new Error('Offline nearby rooms require the desktop / Steam Deck app.')
  }
  await leaveParty(false)
  const myToken = ++proximityJoinToken
  activeGuestProximityPin = pin

  watchTogether.update((st) => ({
    ...INITIAL,
    nearbyRooms: st.nearbyRooms,
    active: true,
    role: 'guest',
    proximity: true,
    proximityPin: pin,
    connecting: true,
    joinStage: 'Checking nearby rooms…'
  }))

  const tryCandidates = async (tried: Set<string>): Promise<boolean> => {
    const candidates = sortProximityCandidates(get(watchTogether).nearbyRooms)
    for (const cand of candidates) {
      if (myToken !== proximityJoinToken) return false
      const key = `${cand.ip}:${cand.port}`
      if (tried.has(key)) continue
      tried.add(key)
      try {
        await joinLanParty(cand.ip, cand.port, false, {
          proximityPin: pin,
          keepProximityWifi: true,
          awaitHostAuth: true
        })
        return true
      } catch {
        // Decoy or different-PIN room: skip and keep searching.
      }
    }
    return false
  }

  // Fast path: if both devices are already on the same offline Wi-Fi / hotspot, join without touching Wi-Fi.
  await startNearbyScan()
  const fastTried = new Set<string>()
  if (await tryCandidates(fastTried)) return
  await new Promise((r) => setTimeout(r, 900))
  if (myToken !== proximityJoinToken) return
  if (await tryCandidates(fastTried)) return

  // Direct hidden Wi-Fi path (no router, no internet).
  watchTogether.update((st) => ({ ...st, joinStage: 'Connecting to private Wi-Fi…' }))
  const wifiRes = await window.cr.watchTogether.proxGuestJoin(pin)
  if (myToken !== proximityJoinToken) {
    void window.cr.watchTogether.proxStop()
    return
  }
  if (!wifiRes.ok) {
    throw new Error(wifiRes.error || 'Could not connect to private Wi-Fi.')
  }

  watchTogether.update((st) => ({ ...st, joinStage: 'Finding host on private Wi-Fi…' }))
  // Restart UDP scan so it listens cleanly after the Wi-Fi link changes.
  stopNearbyScan()
  await startNearbyScan()

  const directTried = new Set<string>()
  const deadline = Date.now() + 26_000
  while (Date.now() < deadline) {
    if (myToken !== proximityJoinToken) return
    if (await tryCandidates(directTried)) return
    await new Promise((r) => setTimeout(r, 450))
  }

  throw new Error('Connected to private Wi-Fi, but the host room did not respond. Check that the host room is still open.')
}

export async function joinOnlineParty(rawCode: string): Promise<void> {
  const code = normalizeRoomCode(rawCode)
  if (code.replace(/-/g, '').length !== 6) {
    watchTogether.update((s) => ({ ...s, error: 'Enter a 6-character room code (e.g. K7M-2P9).' }))
    return
  }
  await leaveParty(false)
  clockSync.reset()
  lastNavigatedEpisodeId = ''
  lanUpgradeAttempted = false
  activeGuestRoomCode = code

  watchTogether.set({
    ...INITIAL,
    active: true,
    role: 'guest',
    mode: 'sync',
    roomCode: code,
    connecting: true
  })

  await openP2pSyncRoom(code, false)
  startPingLoop()
}

export function requestLanVideoStream(forceRefresh = false): void {
  const s = get(watchTogether)
  if (!s.active || s.role !== 'guest' || !s.lanConnected) return
  guestLanVideoBlockedForEpisode = ''
  if (forceRefresh) {
    lastRtcRequestAt = 0
    watchTogether.update((st) => ({ ...st, mode: 'lan-video', lanStream: null, error: null }))
  } else {
    watchTogether.update((st) => ({ ...st, mode: 'lan-video', error: null }))
  }
  const now = Date.now()
  if ((forceRefresh || !s.lanStream) && !guestVideoPc && now - lastRtcRequestAt > 2000) {
    lastRtcRequestAt = now
    sendLan(null, { t: 'rtc-request' })
  }
  goToGuestPlayer('/watch-together/stream')
}

/** Called by the guest's online player when Sync-only playback fails (e.g. not signed in, free
 *  account, geo-block, network or Shaka/CDM error). Automatically falls back to the host's LAN
 *  video stream via the helper whenever the guest is on the same Wi-Fi. */
export function fallbackGuestSyncToLanVideo(reason?: string): boolean {
  const s = get(watchTogether)
  if (!s.active || s.role !== 'guest' || s.mode !== 'sync' || !s.lanConnected) return false
  if (!s.playback?.videoShareAvailable) return false
  if (guestLanVideoBlockedForEpisode && guestLanVideoBlockedForEpisode === s.playback.episodeId) return false
  guestSyncFailedForEpisode = s.playback.episodeId
  // Remember session-level account/CDM failures so Next Episode opens the LAN stream immediately.
  if (
    !reason ||
    /401|403|not_authenticated|unauthorized|premium|subscription|forbidden|Browser\/CDM|Shaka 600/i.test(reason)
  ) {
    guestSyncUnavailableForSession = true
  }
  window.cr?.log(`[wt] sync playback failed (${reason ?? 'unknown'}), auto-switching to LAN video`)
  showToast("Sync unavailable — switching to host's Wi-Fi stream…")
  requestLanVideoStream()
  return true
}

/** Host toggle for whether guests can pause/resume/seek playback or only the host has control. */
export function setHostOnly(enabled: boolean): void {
  const s = get(watchTogether)
  if (!s.active || s.role !== 'host') return
  watchTogether.update((st) => ({ ...st, hostOnly: enabled }))
  pushHostState(false)
  showToast(enabled ? 'Host-only controls enabled' : 'Anyone can pause & seek')
}

/** Projects the host's live playback position onto the local guest clock for scrub-bar display. */
export function getProjectedHostPosition(pb: PlaybackStatePayload | null = get(watchTogether).playback): number {
  if (!pb) return 0
  if (!pb.playing) return Math.max(0, pb.position)
  const elapsed = Math.max(0, (Date.now() + clockSync.offsetMs - pb.sentAt) / 1000)
  const projected = Math.max(0, pb.position + elapsed)
  return pb.duration > 0 ? Math.min(pb.duration, projected) : projected
}

/** Returns current clock sync diagnostics for logging / troubleshooting. */
export function getClockSyncStats(): { offsetMs: number; rttMs: number; outputLatencyMs: number } {
  return {
    offsetMs: Math.round(clockSync.offsetMs),
    rttMs: clockSync.rttMs,
    outputLatencyMs: getLocalOutputLatencyMs()
  }
}

/** Computes ClockSync playback correction for a guest watching a direct LAN HTTP stream.
 *  When `frameSample` from `requestVideoFrameCallback` is provided, compares glass-to-glass timestamps
 *  plus each side's measured audio/compositor output latency and optional user fine-tune offset. */
export function computeGuestLanStreamSync(
  video: HTMLVideoElement,
  frameSample?: { mediaTime: number; displayWallMs: number } | null
): SyncAction | null {
  const s = get(watchTogether)
  const pb = s.playback
  if (!pb) return null
  const nowMs = Date.now()
  const useSample = !video.paused && frameSample && Math.abs(nowMs - frameSample.displayWallMs) < 1200
  const localPos = useSample ? frameSample!.mediaTime : video.currentTime || 0
  const localNow = (useSample ? frameSample!.displayWallMs : nowMs) + getLocalOutputLatencyMs() + s.lanSyncOffsetMs
  return computeSyncAction(pb, localPos, video.paused, localNow, clockSync.offsetMs)
}

/** True on the host only when every connected member is on the same local Wi-Fi (never internet). */
export function areAllPeersOnLan(s: WatchTogetherState = get(watchTogether)): boolean {
  return s.active && s.role === 'host' && s.lanConnected && s.peers.length > 0 && s.peers.every((p) => p.transport === 'lan')
}

/** Host toggle between cheap Sync-only playback and LAN-only video screen-sharing.
 *  Strictly refused unless ALL connected members are over local Wi-Fi. */
export async function setHostLanVideoMode(enabled: boolean): Promise<boolean> {
  const s = get(watchTogether)
  if (!s.active || s.role !== 'host') return false

  if (!enabled) {
    sendLan(null, { t: 'mode', mode: 'sync' })
    for (const pc of hostVideoPcs.values()) {
      try {
        pc.close()
      } catch {
        /* ignore */
      }
    }
    hostVideoPcs.clear()
    peerAudioLatencies.clear()
    stopHostCapture()
    watchTogether.update((st) => ({
      ...st,
      mode: 'sync',
      peers: st.peers.map((p) => ({ ...p, watchingStream: false }))
    }))
    showToast('Switched room back to Sync mode')
    return true
  }

  if (!s.lanConnected || s.peers.some((p) => p.transport !== 'lan')) {
    showToast('All viewers must be on the same Wi-Fi to stream video')
    return false
  }
  if (activeAdapter && !activeAdapter.canShareVideo) {
    showToast('Video sharing is unavailable for this episode')
    return false
  }

  const dl = (await refreshDownloads()) ?? get(downloads)
  if (needsMediaSetup(dl)) {
    void window.cr?.downloads?.setup?.()
    return false
  }

  const hasLanPeer = s.peers.some((p) => p.transport === 'lan')
  if (activeAdapter?.prepareVideoShare && hasLanPeer) {
    if (!prepareSharePromise) {
      showToast('Starting local Wi-Fi video stream…')
      prepareSharePromise = activeAdapter
        .prepareVideoShare()
        .catch((err) => {
          window.cr?.log(`[wt] prepareVideoShare failed: ${String(err)}`)
          return false
        })
        .finally(() => {
          prepareSharePromise = null
        })
    }
    const prepared = await prepareSharePromise
    if (!prepared) {
      showToast('Could not start local Wi-Fi video share')
      return false
    }
  }

  // Re-verify no internet peer joined while we were warming up the live helper.
  const latest = get(watchTogether)
  if (!latest.lanConnected || latest.peers.some((p) => p.transport !== 'lan')) {
    stopHostCapture()
    showToast('All viewers must be on the same Wi-Fi to stream video')
    return false
  }

  watchTogether.update((st) => ({
    ...st,
    mode: 'lan-video',
    peers: st.peers.map((p) => (p.transport === 'lan' ? { ...p, watchingStream: true } : p))
  }))
  if (latest.peers.some((p) => p.transport === 'lan')) {
    sendLan(null, { t: 'mode', mode: 'lan-video' })
  }
  // Push per-peer sealed LAN HTTP stream grants immediately alongside the mode switch to skip an extra round-trip.
  const lanDesc = activeAdapter?.getLanStream?.() ?? null
  if (lanDesc && latest.lanHost?.port && activeAdapter) {
    const sent = await sendLanStreamDescriptor(null, activeAdapter.episodeId, lanDesc)
    if (sent > 0) pushHostState(true)
  }
  showToast(activeAdapter ? 'Streaming video over local Wi-Fi' : 'Stream over Wi-Fi on — pick an episode to start')
  return true
}

export function switchGuestToSyncMode(): void {
  const s = get(watchTogether)
  if (!s.active || s.role !== 'guest') return
  stopGuestLatencyReporter()
  if (guestVideoPc) {
    try {
      guestVideoPc.close()
    } catch {
      /* ignore */
    }
    guestVideoPc = null
  }
  lastRtcRequestAt = 0
  guestSyncUnavailableForSession = false
  lastNavigatedEpisodeId = ''
  watchTogether.update((st) => ({ ...st, mode: 'sync', remoteStream: null, lanStream: null, remoteSubtitles: [] }))
  if (s.playback) routeGuestToEpisode(s.playback)
}

export function setRoomAudioSync(enabled: boolean): void {
  const s = get(watchTogether)
  if (!s.active) return
  if (s.role === 'guest') {
    if (s.lanConnected) sendLan(null, { t: 'rtc-audio-sync', enabled })
    return
  }
  watchTogether.update((st) => ({ ...st, roomAudioSync: enabled }))
  applyHostLocalAudioDelay(true)
  showToast(enabled ? `Room audio sync ON (${lastAppliedHostDelayMs}ms)` : 'Room audio sync OFF')
}

export function nudgeRoomAudioOffset(deltaMs: number): void {
  const s = get(watchTogether)
  if (!s.active) return
  if (s.role === 'guest') {
    if (s.lanConnected) sendLan(null, { t: 'rtc-audio-sync', deltaMs })
    return
  }
  const next = Math.max(-150, Math.min(250, Math.round(s.roomAudioOffsetMs + deltaMs)))
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(AUDIO_OFFSET_KEY, String(next))
  } catch {
    /* ignore */
  }
  watchTogether.update((st) => ({ ...st, roomAudioSync: true, roomAudioOffsetMs: next }))
  applyHostLocalAudioDelay(true)
  showToast(`Host audio sync: ${lastAppliedHostDelayMs}ms (${next >= 0 ? '+' : ''}${next}ms)`)
}

export function resetRoomAudioOffset(): void {
  const s = get(watchTogether)
  if (!s.active) return
  if (s.role === 'guest') {
    if (s.lanConnected) sendLan(null, { t: 'rtc-audio-sync', reset: true })
    return
  }
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(AUDIO_OFFSET_KEY)
  } catch {
    /* ignore */
  }
  watchTogether.update((st) => ({ ...st, roomAudioSync: true, roomAudioOffsetMs: 0 }))
  applyHostLocalAudioDelay(true)
  showToast(`Host audio sync reset (${lastAppliedHostDelayMs}ms)`)
}

export function nudgeLanSyncOffset(deltaMs: number): void {
  const s = get(watchTogether)
  const next = Math.max(-250, Math.min(250, Math.round(s.lanSyncOffsetMs + deltaMs)))
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(LAN_SYNC_OFFSET_KEY, String(next))
  } catch {
    /* ignore */
  }
  watchTogether.update((st) => ({ ...st, lanSyncOffsetMs: next }))
  showToast(`LAN sync offset: ${next >= 0 ? '+' : ''}${next}ms`)
}

export function resetLanSyncOffset(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.removeItem(LAN_SYNC_OFFSET_KEY)
  } catch {
    /* ignore */
  }
  watchTogether.update((st) => ({ ...st, lanSyncOffsetMs: 0 }))
  showToast('LAN sync offset reset (0ms)')
}


export function sendRemoteControl(action: 'play' | 'pause' | 'seek', position?: number): void {
  const s = get(watchTogether)
  if (!s.active) return
  if (s.role === 'host') {
    if (activeAdapter) {
      if (action === 'play') {
        invalidateHostFrameClock(true)
        activeAdapter.applySync({ play: true })
      } else if (action === 'pause') {
        invalidateHostFrameClock(false)
        activeAdapter.applySync({ play: false })
      } else if (action === 'seek' && typeof position === 'number') {
        invalidateHostFrameClock(false)
        activeAdapter.applySync({ seekTo: position, forceSeek: true })
      }
      pushHostState(action === 'seek')
    }
    return
  }
  if (s.hostOnly) {
    showToast('Host-only controls enabled')
    return
  }
  sendToHost({ t: 'control', action, position, by: myProfile().name })
}

export function attachPlayer(adapter: PlayerAdapter): () => void {
  if (hostDetachIdleTimer) {
    clearTimeout(hostDetachIdleTimer)
    hostDetachIdleTimer = null
  }
  liveAdapters.push(adapter)
  const prevActive = activeAdapter
  activeAdapter = resolveActiveAdapter()
  if (activeAdapter !== prevActive) stopHostFrameTracker()
  const s = get(watchTogether)
  if (s.active && s.role === 'host') {
    pushHostState(true)
    // If any LAN guests were already waiting for a video stream (or Stream over Wi-Fi is on), re-offer now.
    if (adapter.canShareVideo) {
      for (const peer of s.peers) {
        if (peer.transport === 'lan' && (peer.watchingStream || s.mode === 'lan-video')) {
          void startHostVideoStreamForPeer(peer.peerId, true)
        }
      }
    }
  } else if (
    s.active &&
    s.role === 'guest' &&
    (s.mode === 'sync' || !!adapter.extra) &&
    s.playback?.episodeId === adapter.episodeId
  ) {
    applyIncomingStateToPlayer(s.playback)
  }

  return () => {
    const live = liveAdapters.indexOf(adapter)
    if (live >= 0) liveAdapters.splice(live, 1)
    if (adapter.episodeId === guestExtraId) {
      guestExtraId = ''
    }
    const wasActive = activeAdapter === adapter
    activeAdapter = resolveActiveAdapter()
    if (wasActive) {
      stopHostFrameTracker()
      // Do NOT call releaseVideoShare() here: the player is already unmounting or loading another
      // episode (and calling releaseVideoShare would trigger a spurious doLoad on the outgoing episode).
      if (adapter.canShareVideo) stopHostCapture(false)
      if (activeAdapter) {
        // An opening or trailer closed over a still-open episode player: hand the room back to that episode.
        const cur = get(watchTogether)
        if (cur.active && cur.role === 'host') {
          pushHostState(true)
          if (activeAdapter.canShareVideo) {
            for (const peer of cur.peers) {
              if (peer.transport === 'lan' && (peer.watchingStream || cur.mode === 'lan-video')) {
                void startHostVideoStreamForPeer(peer.peerId, true)
              }
            }
          }
        }
        syncLanBeacon()
        return
      }
      if (hostDetachIdleTimer) clearTimeout(hostDetachIdleTimer)
      hostDetachIdleTimer = setTimeout(() => {
        hostDetachIdleTimer = null
        if (!activeAdapter) {
          const cur = get(watchTogether)
          if (cur.active && cur.role === 'host') {
            watchTogether.update((st) => ({ ...st, playback: null }))
            sendLan(null, {
              t: 'lan-stream',
              kind: 'none',
              sessionId: '',
              episodeId: '',
              baseSecs: 0,
              durationSecs: 0
            })
            broadcastFromHost({ t: 'idle' }) // guests close the opening or trailer they opened with the host
            syncLanBeacon()
          }
        }
      }, 600)
      syncLanBeacon()
    }
  }
}

function adapterOwnsRoomControl(s: WatchTogetherState, episodeId?: string): boolean {
  if (!activeAdapter) return false
  if (episodeId !== undefined && activeAdapter.episodeId !== episodeId) return false
  if (s.role === 'guest') {
    if (episodeId !== undefined) return s.playback?.episodeId === episodeId
    return !activeAdapter.extra || activeAdapter.episodeId === s.playback?.episodeId
  }
  return true
}

/** True when a guest is watching the room's active item in a host-only room and cannot pause/seek it. */
export function isRoomControlsLocked(episodeId: string): boolean {
  const s = get(watchTogether)
  return s.active && s.role === 'guest' && s.hostOnly && s.playback?.episodeId === episodeId
}

export function notifyControlsLocked(): void {
  showToast('Host-only controls enabled')
}

/** False when a guest is opening a room extra while the host currently has it paused (avoids autoplay audio blips). */
export function shouldAutoplayExtra(episodeId: string): boolean {
  const s = get(watchTogether)
  if (s.active && s.role === 'guest' && s.playback?.episodeId === episodeId) {
    return s.playback.playing
  }
  return true
}

/** Called once a theme/trailer player finishes loading metadata so host publishes real duration/time and guests snap immediately. */
export function notifyPlayerReady(episodeId: string): void {
  const s = get(watchTogether)
  if (!s.active) return
  if (s.role === 'host') {
    if (activeAdapter?.episodeId === episodeId) pushHostState(true)
  } else if (s.role === 'guest' && s.playback?.episodeId === episodeId && activeAdapter?.episodeId === episodeId) {
    applyIncomingStateToPlayer(s.playback)
  }
}

export function notifyLocalPlay(episodeId?: string): void {
  if (suppressDepth > 0) return
  const s = get(watchTogether)
  if (!s.active || !adapterOwnsRoomControl(s, episodeId)) return
  if (s.role === 'host') {
    invalidateHostFrameClock(true)
    pushHostState(true)
  } else if (!s.hostOnly) sendToHost({ t: 'control', action: 'play', by: myProfile().name })
}

export function notifyLocalPause(episodeId?: string): void {
  if (suppressDepth > 0) return
  const s = get(watchTogether)
  if (!s.active || !adapterOwnsRoomControl(s, episodeId)) return
  if (s.role === 'host') {
    invalidateHostFrameClock(false)
    pushHostState(false)
  } else if (!s.hostOnly) sendToHost({ t: 'control', action: 'pause', by: myProfile().name })
}

export function notifyLocalSeek(position: number, force = false, episodeId?: string): void {
  if (!force && suppressDepth > 0) return
  const s = get(watchTogether)
  if (!s.active || !adapterOwnsRoomControl(s, episodeId)) return
  if (s.role === 'host') {
    const snap = readAdapterPlayback(activeAdapter)
    invalidateHostFrameClock(!!(snap && !snap.paused && !snap.ended))
    pushHostState(true)
  } else if (!s.hostOnly) sendToHost({ t: 'control', action: 'seek', position, by: myProfile().name })
}

export function notifyLocalBuffering(buffering: boolean): void {
  const s = get(watchTogether)
  if (!s.active || s.role !== 'guest' || s.mode !== 'sync') return
  sendToHost({ t: 'buffer', buffering, by: myProfile().name })
}

export function broadcastHostSubtitles(lines: string[]): void {
  const s = get(watchTogether)
  if (!s.active || s.role !== 'host') return
  if (hostVideoPcs.size === 0 && !s.peers.some((p) => p.transport === 'lan' && p.watchingStream)) return
  sendLan(null, { t: 'subtitles', lines })
}

export async function leaveParty(notifyPeers = true): Promise<void> {
  const s = get(watchTogether)
  if (notifyPeers && s.active && s.role === 'host') {
    broadcastFromHost({ t: 'end', reason: `${s.hostName || 'Host'} ended the party` })
  }
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  heartbeatTimer = null
  if (hostDetachIdleTimer) clearTimeout(hostDetachIdleTimer)
  hostDetachIdleTimer = null
  if (hostLiveIdleReleaseTimer) clearTimeout(hostLiveIdleReleaseTimer)
  hostLiveIdleReleaseTimer = null
  if (pingTimer) clearInterval(pingTimer)
  pingTimer = null
  stopHostFrameTracker()
  pendingPings.clear()
  lastNavigatedEpisodeId = ''
  guestExtraId = '' // an opening or trailer still open after leaving stays the guest's own
  lanUpgradeAttempted = false
  guestLanVideoBlockedForEpisode = ''
  guestSyncFailedForEpisode = ''
  guestSyncUnavailableForSession = false
  lastRtcRequestAt = 0
  lastLanTarget = null
  lanReconnecting = false
  lanReconnectToken++
  proximityJoinToken++
  activeGuestProximityPin = ''
  activeGuestRoomCode = ''
  activeGuestLanNonce = ''
  expectedGuestAuthHost = ''
  guestHostAuthenticated = false
  settleGuestHostAuth(false, 'Left party')
  activeGuestPreferVideo = false
  guestLanGated = false

  unsubLanJoin?.()
  unsubLanJoin = null
  unsubLanLeave?.()
  unsubLanLeave = null
  unsubLanMsg?.()
  unsubLanMsg = null
  unsubLanPendingJoin?.()
  unsubLanPendingJoin = null
  unsubLanPendingClear?.()
  unsubLanPendingClear = null
  unsubLanSecurity?.()
  unsubLanSecurity = null

  if (lanWs) {
    try {
      lanWs.close()
    } catch {
      /* ignore */
    }
    lanWs = null
  }
  guestChannelCipher = null
  guestPakeSessionId = ''
  guestPakeEcdhHash = ''
  guestTxQueue = Promise.resolve()
  guestRxQueue = Promise.resolve()
  for (const t of hostPcDisconnectTimers.values()) clearTimeout(t)
  hostPcDisconnectTimers.clear()
  for (const pc of hostVideoPcs.values()) {
    try {
      pc.close()
    } catch {
      /* ignore */
    }
  }
  hostVideoPcs.clear()
  hostOfferingPeers.clear()
  peerEcdhPubs.clear()
  peerLastLanGrant.clear()
  inFlightLanGrantKey = ''
  guestEcdhKeyPair = null
  guestEcdhPromise = null
  peerAudioLatencies.clear()
  peerAudioLatencyHistory.clear()
  stopHostCapture()
  stopGuestLatencyReporter()
  if (guestPcDisconnectTimer) {
    clearTimeout(guestPcDisconnectTimer)
    guestPcDisconnectTimer = null
  }
  lastHostActivityAt = 0
  if (guestVideoPc) {
    try {
      guestVideoPc.close()
    } catch {
      /* ignore */
    }
    guestVideoPc = null
  }
  if (p2pRoom) {
    try {
      p2pRoom.leave()
    } catch {
      /* ignore */
    }
    p2pRoom = null
    p2pSendMsg = null
  }
  if (s.role === 'host') {
    void window.cr?.watchTogether?.hostStop()
  }
  if (s.proximity) {
    void window.cr?.watchTogether?.proxStop()
  }

  const nearbyRooms = get(watchTogether).nearbyRooms
  watchTogether.set({ ...INITIAL, nearbyRooms })
  activeAdapter = resolveActiveAdapter()
}
