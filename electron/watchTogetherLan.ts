import { app, BrowserWindow, ipcMain } from 'electron'
import crypto from 'node:crypto'
import dgram from 'node:dgram'
import http from 'node:http'
import type { Duplex } from 'node:stream'
import os from 'node:os'
import { wrap } from './ipc.js'
import { getVaultAppSalt } from './cr/offlineVault.js'
import {
  computePakeCommitment,
  cpaceFinish,
  cpaceStart,
  NodeLanChannelCipher,
  timingSafeHex64Equal
} from './lanPake.js'
import {
  computeEcdhCommitment,
  computeLanVerifyCode,
  computeRoomCodeSecretHex,
  computeRoomTag,
  deriveLanHandshakeKey,
  deriveProximityCredentials
} from './proximityWifi.js'

// Local LAN Watch Together transport (zero external dependencies):
// - UDP broadcast discovery on port 47832 so nearby Decks auto-discover rooms with zero internet.
// - Minimal RFC 6455 WebSocket server restricted strictly to private/LAN IP ranges, carrying
//   tiny JSON sync messages, subtitle cues, and LAN-only WebRTC SDP/ICE signaling.

export const LAN_DISCOVERY_PORT = 47832
const BEACON_MAGIC = 'crunchy-deck-wt-v1'
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const MAX_FRAME_BYTES = 256 * 1024 // plenty for SDP + sync JSON

export type LanRoomSecurity = 'open' | 'code' | 'approval' | 'code-approval'
export type LanAdmissionMethod = 'approved' | 'code' | 'open'

export interface LanRoomInfo {
  roomCode: string
  /** Opaque 8-hex-char scrypt-stretched tag of roomCode (broadcast in UDP instead of plaintext roomCode). */
  roomTag?: string
  /** Per-room random salt paired with `roomTag` so UDP beacons cannot be brute-forced offline. */
  beaconSalt?: string
  hostId: string
  hostName: string
  hostAvatar: string
  title: string
  episodeLabel: string
  videoShare: boolean
  peers: number
  /** Room security level (`approval` by default on home Wi-Fi, `code-approval` on public/open Wi-Fi). */
  security?: LanRoomSecurity
  /** True for offline proximity rooms (hidden direct Wi-Fi + 6-digit PIN + Host Accept). */
  proximity?: boolean
  /** True when Host must explicitly click Accept before admitting a guest. */
  requireApproval?: boolean
  /** True when Host has locked the room against new joins. */
  locked?: boolean
}

export interface PendingLanPeer {
  peerId: string
  ip: string
  name: string
  avatar: string | null
  requestedAt: number
  /** 4-digit SAS verification code derived from `(nonce, guestEcdhPub)` to defeat active Wi-Fi MITM. */
  verifyCode: string
}

export const OPEN_ROOM_WINDOW_MS = 10 * 60 * 1000
const MAX_COMMITS_PER_MINUTE = 30

export interface LanHostOptions {
  security?: LanRoomSecurity
  requireApproval?: boolean
  authSecretHex?: string
  /** Override build-time app secret (defaults to `getVaultAppSalt()`). */
  appSalt?: string
  approvalTimeoutMs?: number
  /** Auto-revert window when Host switches to `'open'` (defaults to 10 minutes). */
  openWindowMs?: number
  /** Override max key-commits per minute across all IPs (defaults to 30). */
  maxCommitsPerMinute?: number
}

export interface NearbyLanRoom extends LanRoomInfo {
  ip: string
  port: number
  lastSeen: number
}

export function normalizeLanIp(raw: string | undefined): string {
  return (raw ?? '').replace(/^::ffff:/i, '').trim().toLowerCase()
}

/** Reflects CORS strictly for Crunchy Deck's own local renderer origin (never wildcard `*`). */
export function allowedLanAppOrigin(origin: string | undefined): string | null {
  if (!origin) return null
  return /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(origin) ? origin : null
}

/** Returns true only for loopback, link-local, and RFC1918/ULA private LAN addresses. */
export function isPrivateLanAddress(raw: string | undefined): boolean {
  if (!raw) return false
  const addr = normalizeLanIp(raw)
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

function getLanBroadcastTargets(): { ips: string[]; broadcasts: string[] } {
  const ips: string[] = []
  const broadcasts = new Set<string>(['255.255.255.255'])
  const ifaces = os.networkInterfaces()
  for (const entries of Object.values(ifaces)) {
    for (const info of entries ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue
      ips.push(info.address)
      const ipParts = info.address.split('.').map(Number)
      const maskParts = info.netmask.split('.').map(Number)
      if (ipParts.length === 4 && maskParts.length === 4) {
        const bcast = ipParts.map((p, i) => (p | (~maskParts[i] & 0xff)) & 0xff).join('.')
        broadcasts.add(bcast)
      }
    }
  }
  return { ips, broadcasts: [...broadcasts] }
}

export function encodeWsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length
  let header: Buffer
  if (len < 126) {
    header = Buffer.allocUnsafe(2)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = len
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 126
    header.writeUInt16BE(len, 2)
  } else {
    header = Buffer.allocUnsafe(10)
    header[0] = 0x80 | (opcode & 0x0f)
    header[1] = 127
    header.writeBigUInt64BE(BigInt(len), 2)
  }
  return Buffer.concat([header, payload])
}

export function decodeWsFrames(
  buf: Buffer
): { frames: { opcode: number; payload: Buffer }[]; remaining: Buffer; error?: string } {
  const frames: { opcode: number; payload: Buffer }[] = []
  let offset = 0
  while (offset + 2 <= buf.length) {
    const b0 = buf[offset]
    const b1 = buf[offset + 1]
    const opcode = b0 & 0x0f
    const masked = (b1 & 0x80) !== 0
    let len = b1 & 0x7f
    let headerLen = 2
    if (len === 126) {
      if (offset + 4 > buf.length) break
      len = buf.readUInt16BE(offset + 2)
      headerLen = 4
    } else if (len === 127) {
      if (offset + 10 > buf.length) break
      const big = buf.readBigUInt64BE(offset + 2)
      if (big > BigInt(MAX_FRAME_BYTES)) return { frames, remaining: Buffer.alloc(0), error: 'frame too large' }
      len = Number(big)
      headerLen = 10
    }
    if (len > MAX_FRAME_BYTES) return { frames, remaining: Buffer.alloc(0), error: 'frame too large' }
    const maskLen = masked ? 4 : 0
    const total = headerLen + maskLen + len
    if (offset + total > buf.length) break
    const payload = Buffer.allocUnsafe(len)
    const dataStart = offset + headerLen + maskLen
    if (masked) {
      const maskStart = offset + headerLen
      for (let i = 0; i < len; i++) {
        payload[i] = buf[dataStart + i] ^ buf[maskStart + (i & 3)]
      }
    } else {
      buf.copy(payload, 0, dataStart, dataStart + len)
    }
    frames.push({ opcode, payload })
    offset += total
  }
  return { frames, remaining: offset > 0 ? buf.subarray(offset) : buf }
}

export type LanHttpStreamHandler = (req: http.IncomingMessage, res: http.ServerResponse) => boolean | Promise<boolean>

export interface LanHostServer {
  port: number
  ips: string[]
  hasActivePeers(): boolean
  hasActivePeerIp(ip: string | undefined): boolean
  hasPendingPeer(peerId: string): boolean
  approvePeer(peerId: string, approve: boolean): boolean
  setSecurity(security: LanRoomSecurity): void
  getSecurity(): LanRoomSecurity
  getOpenUntil(): number | null
  kickAll(reason?: string): number
  setLocked(locked: boolean): void
  isLocked(): boolean
  updateMeta(meta: Partial<LanRoomInfo>): void
  send(peerId: string | null, text: string): void
  close(): void
}

export function createLanHostServer(
  initialMeta: LanRoomInfo,
  handlers: {
    onJoin(peerId: string, ip: string, admittedVia: LanAdmissionMethod): void
    onMessage(peerId: string, text: string): void
    onLeave(peerId: string): void
    onPendingJoin?(req: PendingLanPeer): void
    onPendingClear?(peerId: string): void
    onSecurityChange?(security: LanRoomSecurity, openUntil: number | null): void
    onHttpRequest?: LanHttpStreamHandler
  },
  options: LanHostOptions = {}
): Promise<LanHostServer> {
  return new Promise((resolve, reject) => {
    const isProximity = !!initialMeta.proximity || !!options.authSecretHex
    let security: LanRoomSecurity =
      options.security ?? (options.requireApproval || isProximity ? 'approval' : initialMeta.security ?? 'approval')
    const beaconSalt = !isProximity && initialMeta.roomCode ? crypto.randomBytes(12).toString('hex') : ''
    const roomTag = !isProximity && initialMeta.roomCode ? computeRoomTag(initialMeta.roomCode, beaconSalt) : ''
    let meta: LanRoomInfo = {
      ...initialMeta,
      beaconSalt: beaconSalt || initialMeta.beaconSalt,
      roomTag: roomTag || initialMeta.roomTag,
      security,
      requireApproval: isProximity || security === 'approval' || security === 'code-approval'
    }
    const proximityAuthSecretHex = options.authSecretHex?.trim() || ''
    const appSalt = (options.appSalt !== undefined ? options.appSalt : getVaultAppSalt()).trim()
    const approvalTimeoutMs = options.approvalTimeoutMs ?? 45_000
    const openWindowMs = options.openWindowMs ?? OPEN_ROOM_WINDOW_MS
    const maxCommitsPerMinute = options.maxCommitsPerMinute ?? MAX_COMMITS_PER_MINUTE
    let openTimer: ReturnType<typeof setTimeout> | null = null
    let openUntil: number | null = null
    let locked = !!initialMeta.locked

    // Admitted peers ONLY — `peerIps` drives `hasActivePeerIp` for media stream authorization.
    const clients = new Map<string, Duplex>()
    const peerIps = new Map<string, string>()
    const peerAuthState = new Map<
      string,
      {
        admittedVia: LanAdmissionMethod
        channelCipher: NodeLanChannelCipher
      }
    >()

    interface PendingEntry {
      socket: Duplex
      ip: string
      ecdhHash: string
      pakeHash: string
      hostPakeScalar: bigint
      hostPakePub: string
      nonce: string
      handshakeKey: Buffer
      requireApproval: boolean
      codeRequired: boolean
      pinRequired: boolean
      helloText: string | null
      guestEcdhPub: string
      channelCipher: NodeLanChannelCipher | null
      awaitingHost: boolean
      timer: ReturnType<typeof setTimeout> | null
    }
    const pendingClients = new Map<string, PendingEntry>()
    const declinedCooldown = new Map<string, number>()
    const pinFailCounts = new Map<string, { count: number; resetAt: number }>()
    const commitTimestamps: number[] = []
    let seq = 0

    const recordIpFailure = (ip: string) => {
      const cur = pinFailCounts.get(ip)
      const ts = Date.now()
      if (!cur || cur.resetAt <= ts) {
        pinFailCounts.set(ip, { count: 1, resetAt: ts + 60_000 })
      } else {
        cur.count++
      }
    }

    const resolveCurrentHandshakeAuth = (): {
      handshakeKey: Buffer
      pinRequired: boolean
      codeRequired: boolean
      requireApproval: boolean
    } => {
      let roomSecretHex = ''
      const pinRequired = isProximity && !!proximityAuthSecretHex
      const codeRequired = !isProximity && (security === 'code' || security === 'code-approval')
      const requireApproval = isProximity || security === 'approval' || security === 'code-approval'
      if (pinRequired) {
        roomSecretHex = proximityAuthSecretHex
      } else if (codeRequired && meta.roomCode) {
        try {
          roomSecretHex = computeRoomCodeSecretHex(meta.roomCode)
        } catch {
          roomSecretHex = ''
        }
      }
      const handshakeKey = deriveLanHandshakeKey(appSalt, roomSecretHex)
      return { handshakeKey, pinRequired, codeRequired, requireApproval }
    }

    const sendEndAndClose = (socket: Duplex, reason: string, cipher?: NodeLanChannelCipher | null) => {
      try {
        const plain = JSON.stringify({ t: 'end', reason })
        const wire = cipher ? cipher.encrypt(plain) : plain
        socket.write(encodeWsFrame(0x01, Buffer.from(wire, 'utf8')))
        socket.write(encodeWsFrame(0x08, Buffer.alloc(0)))
      } catch {
        /* ignore */
      }
      try {
        cipher?.zeroize()
      } catch {
        /* ignore */
      }
      try {
        socket.end()
      } catch {
        /* ignore */
      }
      setTimeout(() => {
        try {
          if (!socket.destroyed) socket.destroy()
        } catch {
          /* ignore */
        }
      }, 250).unref?.()
    }

    const server = http.createServer((req, res) => {
      const ip = req.socket.remoteAddress ?? ''
      if (!isPrivateLanAddress(ip)) {
        res.writeHead(403, { 'Content-Type': 'text/plain' })
        res.end('Forbidden')
        return
      }
      if (req.method === 'OPTIONS') {
        const origin = allowedLanAppOrigin(typeof req.headers.origin === 'string' ? req.headers.origin : undefined)
        res.writeHead(204, {
          ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': 'X-Crunchy-WT',
          'Cache-Control': 'no-store'
        })
        res.end()
        return
      }
      if (handlers.onHttpRequest) {
        void Promise.resolve(handlers.onHttpRequest(req, res))
          .then((handled) => {
            if (!handled && !res.writableEnded) {
              res.writeHead(426, { 'Content-Type': 'text/plain' })
              res.end('WebSocket required')
            }
          })
          .catch(() => {
            if (!res.writableEnded) {
              res.writeHead(500, { 'Content-Type': 'text/plain' })
              res.end('Stream error')
            }
          })
        return
      }
      res.writeHead(426, { 'Content-Type': 'text/plain' })
      res.end('WebSocket required')
    })

    server.on('upgrade', (req, socket, head) => {
      const ip = req.socket.remoteAddress ?? ''
      if (!isPrivateLanAddress(ip)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
        socket.destroy()
        return
      }
      const reqOrigin = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : ''
      if (reqOrigin && !allowedLanAppOrigin(reqOrigin)) {
        socket.write('HTTP/1.1 403 Forbidden\r\n\r\n')
        socket.destroy()
        return
      }
      if (clients.size >= 8 || pendingClients.size >= 12) {
        socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n')
        socket.destroy()
        return
      }
      const key = req.headers['sec-websocket-key']
      if (!key || typeof key !== 'string') {
        socket.write('HTTP/1.1 400 Bad Request\r\n\r\n')
        socket.destroy()
        return
      }
      const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64')
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      )

      const peerId = `lan-${++seq}-${crypto.randomBytes(3).toString('hex')}`
      const normIp = normalizeLanIp(ip)
      if (typeof (socket as any).setNoDelay === 'function') (socket as any).setNoDelay(true)

      if (locked) {
        sendEndAndClose(socket, 'Room is locked by host')
        return
      }
      const now = Date.now()
      const blockedUntil = declinedCooldown.get(normIp) ?? 0
      if (blockedUntil > now) {
        sendEndAndClose(socket, 'Declined by host')
        return
      }
      const fails = pinFailCounts.get(normIp)
      if (fails && fails.resetAt > now && fails.count >= 5) {
        sendEndAndClose(socket, 'Too many wrong attempts. Wait a minute and try again.')
        return
      }

      const authCfg = resolveCurrentHandshakeAuth()
      let admitted = false

      const handshakeTimer = setTimeout(() => {
        const entry = pendingClients.get(peerId)
        if (!entry || entry.awaitingHost) return
        pendingClients.delete(peerId)
        sendEndAndClose(socket, 'Handshake timed out')
      }, 12_000)
      handshakeTimer.unref?.()
      // Commit-before-nonce: do NOT generate or send `nonce` or `hostPakePub` until the guest
      // commits to SHA-256(guestEcdhPub) + SHA-256(guestPakePub) via `{ t: 'key-commit' }`.
      pendingClients.set(peerId, {
        socket,
        ip: normIp,
        ecdhHash: '',
        pakeHash: '',
        hostPakeScalar: 0n,
        hostPakePub: '',
        nonce: '',
        handshakeKey: authCfg.handshakeKey,
        requireApproval: authCfg.requireApproval,
        codeRequired: authCfg.codeRequired,
        pinRequired: authCfg.pinRequired,
        helloText: null,
        guestEcdhPub: '',
        channelCipher: null,
        awaitingHost: false,
        timer: handshakeTimer
      })

      let carry: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0)
      let closed = false
      let lastSeen = Date.now()

      const heartbeat = setInterval(() => {
        if (closed) return
        if (Date.now() - lastSeen > 8000) {
          try {
            socket.destroy()
          } catch {
            /* ignore */
          }
          cleanup()
          return
        }
        try {
          socket.write(encodeWsFrame(0x09, Buffer.alloc(0)))
        } catch {
          cleanup()
        }
      }, 3000)
      heartbeat.unref?.()

      const cleanup = () => {
        if (closed) return
        closed = true
        clearInterval(heartbeat)
        const pend = pendingClients.get(peerId)
        if (pend) {
          if (pend.timer) clearTimeout(pend.timer)
          pendingClients.delete(peerId)
          pend.channelCipher?.zeroize()
          if (pend.awaitingHost) {
            handlers.onPendingClear?.(peerId)
          } else if (pend.ecdhHash) {
            // Reconnect-and-drop after receiving a nonce counts against the per-IP failure cap
            // so a MITM cannot re-roll the 6-digit SAS by repeatedly opening and aborting sockets.
            recordIpFailure(normIp)
          }
        }
        const existingAuth = peerAuthState.get(peerId)
        existingAuth?.channelCipher.zeroize()
        peerAuthState.delete(peerId)
        if (admitted) {
          clients.delete(peerId)
          peerIps.delete(peerId)
          handlers.onLeave(peerId)
        }
      }

      const handlePendingText = (text: string) => {
        const pend = pendingClients.get(peerId)
        if (!pend || pend.awaitingHost) return // ignore any non-handshake traffic while waiting for approval
        let parsed: any
        try {
          parsed = JSON.parse(text)
        } catch {
          return
        }

        // Step 1 (commit-before-nonce): guest commits SHA-256(guestEcdhPub) + SHA-256(guestPakePub)
        // before host generates `nonce` or `hostPakePub`.
        if (parsed?.t === 'key-commit') {
          if (pend.ecdhHash) return // one commitment per connection
          const ecdhHash = typeof parsed.ecdhHash === 'string' ? parsed.ecdhHash.trim().toLowerCase() : ''
          const pakeHash = typeof parsed.pakeHash === 'string' ? parsed.pakeHash.trim().toLowerCase() : ''
          if (!/^[0-9a-f]{64}$/.test(ecdhHash) || !/^[0-9a-f]{64}$/.test(pakeHash)) {
            if (pend.timer) clearTimeout(pend.timer)
            pendingClients.delete(peerId)
            recordIpFailure(normIp)
            sendEndAndClose(socket, 'Invalid key commitment')
            return
          }
          // Global rolling 60-second cap prevents distributed or multi-socket SAS re-rolling.
          const commitNow = Date.now()
          while (commitTimestamps.length > 0 && commitNow - commitTimestamps[0] > 60_000) {
            commitTimestamps.shift()
          }
          if (commitTimestamps.length >= maxCommitsPerMinute) {
            if (pend.timer) clearTimeout(pend.timer)
            pendingClients.delete(peerId)
            sendEndAndClose(socket, 'Too many join attempts. Wait a minute and try again.')
            return
          }
          commitTimestamps.push(commitNow)
          const hostPake = cpaceStart(pend.handshakeKey)
          pend.ecdhHash = ecdhHash
          pend.pakeHash = pakeHash
          pend.hostPakeScalar = hostPake.scalar
          pend.hostPakePub = hostPake.pubHex
          pend.nonce = crypto.randomBytes(16).toString('hex')
          try {
            socket.write(
              encodeWsFrame(
                0x01,
                Buffer.from(
                  JSON.stringify({
                    t: 'auth-challenge',
                    nonce: pend.nonce,
                    hostPakePub: pend.hostPakePub,
                    pinRequired: pend.pinRequired,
                    codeRequired: pend.codeRequired,
                    requireApproval: pend.requireApproval
                  }),
                  'utf8'
                )
              )
            )
          } catch {
            /* ignore */
          }
          return
        }

        // Step 2 (CPace PAKE finish + encrypted hello): zero offline-crackable proof, encrypted channel starts here.
        if (parsed?.t !== 'hello-pake') return
        if (!pend.ecdhHash || !pend.pakeHash || !pend.nonce || !pend.hostPakePub) {
          if (pend.timer) clearTimeout(pend.timer)
          pendingClients.delete(peerId)
          sendEndAndClose(socket, 'Key commitment required')
          return
        }

        const pakePub = typeof parsed.pakePub === 'string' ? parsed.pakePub.trim().toLowerCase() : ''
        const authGuest = typeof parsed.authGuest === 'string' ? parsed.authGuest.trim().toLowerCase() : ''
        if (!timingSafeHex64Equal(computePakeCommitment(pakePub), pend.pakeHash)) {
          if (pend.timer) clearTimeout(pend.timer)
          pendingClients.delete(peerId)
          recordIpFailure(normIp)
          sendEndAndClose(socket, 'Key commitment mismatch')
          return
        }

        let keys: ReturnType<typeof cpaceFinish>
        try {
          keys = cpaceFinish({
            role: 'host',
            scalar: pend.hostPakeScalar,
            ownPubHex: pend.hostPakePub,
            peerPubHex: pakePub,
            nonce: pend.nonce,
            ecdhHash: pend.ecdhHash
          })
        } catch {
          if (pend.timer) clearTimeout(pend.timer)
          pendingClients.delete(peerId)
          recordIpFailure(normIp)
          sendEndAndClose(socket, 'Client authentication failed')
          return
        } finally {
          pend.hostPakeScalar = 0n
        }

        if (!timingSafeHex64Equal(keys.authGuest, authGuest)) {
          recordIpFailure(normIp)
          if (pend.timer) clearTimeout(pend.timer)
          pendingClients.delete(peerId)
          const reason = pend.pinRequired
            ? 'Wrong 6-digit PIN'
            : pend.codeRequired
              ? 'Wrong room code'
              : 'Client authentication failed'
          sendEndAndClose(socket, reason)
          return
        }

        const channelCipher = new NodeLanChannelCipher('host', keys.c2sKey, keys.s2cKey)
        const helloText = channelCipher.decryptEnvelope(parsed.enc)
        let helloParsed: any
        try {
          helloParsed = helloText ? JSON.parse(helloText) : null
        } catch {
          helloParsed = null
        }
        if (!helloText || helloParsed?.t !== 'hello') {
          channelCipher.zeroize()
          if (pend.timer) clearTimeout(pend.timer)
          pendingClients.delete(peerId)
          recordIpFailure(normIp)
          sendEndAndClose(socket, 'Encrypted handshake failed')
          return
        }

        const guestEcdhPub = typeof helloParsed.ecdhPub === 'string' ? helloParsed.ecdhPub.trim() : ''
        if (!timingSafeHex64Equal(computeEcdhCommitment(guestEcdhPub), pend.ecdhHash)) {
          channelCipher.zeroize()
          if (pend.timer) clearTimeout(pend.timer)
          pendingClients.delete(peerId)
          recordIpFailure(normIp)
          sendEndAndClose(socket, 'Key commitment mismatch')
          return
        }

        if (pend.timer) clearTimeout(pend.timer)
        pend.helloText = helloText
        pend.guestEcdhPub = guestEcdhPub
        pend.channelCipher = channelCipher

        // Send mutual PAKE host confirmation (`authHost`) inside the encrypted channel before any
        // subsequent frame so guests reject decoy/spoofed hosts that do not hold the room secret.
        try {
          const pakeOkWire = channelCipher.encrypt(JSON.stringify({ t: 'pake-ok', authHost: keys.authHost }))
          socket.write(encodeWsFrame(0x01, Buffer.from(pakeOkWire, 'utf8')))
        } catch {
          /* ignore */
        }

        if (!pend.requireApproval) {
          pendingClients.delete(peerId)
          admitted = true
          const admittedVia: LanAdmissionMethod = pend.codeRequired ? 'code' : 'open'
          clients.set(peerId, socket)
          peerIps.set(peerId, normIp)
          peerAuthState.set(peerId, {
            admittedVia,
            channelCipher
          })
          handlers.onJoin(peerId, normIp, admittedVia)
          handlers.onMessage(peerId, helloText)
          return
        }

        pend.awaitingHost = true
        pend.timer = setTimeout(() => {
          const cur = pendingClients.get(peerId)
          if (!cur) return
          pendingClients.delete(peerId)
          handlers.onPendingClear?.(peerId)
          sendEndAndClose(socket, 'Host did not respond in time', cur.channelCipher)
        }, approvalTimeoutMs)
        pend.timer.unref?.()

        const guestName = String(helloParsed.name ?? 'Guest').trim().slice(0, 40) || 'Guest'
        const guestAvatar = typeof helloParsed.avatar === 'string' && helloParsed.avatar.length <= 200 ? helloParsed.avatar : null
        const verifyCode = computeLanVerifyCode(pend.nonce, guestEcdhPub)
        try {
          const awaitingWire = channelCipher.encrypt(
            JSON.stringify({ t: 'awaiting-approval', hostName: meta.hostName, verifyCode })
          )
          socket.write(encodeWsFrame(0x01, Buffer.from(awaitingWire, 'utf8')))
        } catch {
          /* ignore */
        }
        handlers.onPendingJoin?.({
          peerId,
          ip: normIp,
          name: guestName,
          avatar: guestAvatar,
          requestedAt: Date.now(),
          verifyCode
        })
      }

      const processBuffer = () => {
        const { frames, remaining, error } = decodeWsFrames(carry)
        if (error) {
          socket.destroy()
          cleanup()
          return
        }
        carry = Buffer.from(remaining)
        for (const f of frames) {
          if (f.opcode === 0x08) {
            try {
              socket.write(encodeWsFrame(0x08, Buffer.alloc(0)))
            } catch {
              /* ignore */
            }
            socket.end()
            cleanup()
            return
          } else if (f.opcode === 0x09) {
            try {
              socket.write(encodeWsFrame(0x0a, f.payload))
            } catch {
              /* ignore */
            }
          } else if (f.opcode === 0x0a) {
            lastSeen = Date.now()
          } else if (f.opcode === 0x01) {
            const text = f.payload.toString('utf8')
            if (admitted) {
              const auth = peerAuthState.get(peerId)
              const plain = auth?.channelCipher.decrypt(text) ?? null
              if (plain === null) {
                socket.destroy()
                cleanup()
                return
              }
              handlers.onMessage(peerId, plain)
            } else {
              handlePendingText(text)
            }
          }
        }
      }

      socket.on('data', (chunk: Buffer) => {
        lastSeen = Date.now()
        carry = carry.length ? Buffer.concat([carry, chunk]) : chunk
        processBuffer()
      })
      socket.once('cd:admitted', () => {
        admitted = true
      })
      socket.on('close', cleanup)
      socket.on('error', cleanup)

      if (admitted) {
        handlers.onJoin(peerId, normIp, 'open')
      }
      if (carry.length) processBuffer()
    })

    let beaconSock: dgram.Socket | null = null
    let beaconTimer: ReturnType<typeof setInterval> | null = null

    server.on('error', reject)
    server.listen(0, '0.0.0.0', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      const { ips } = getLanBroadcastTargets()

      const broadcastBeacon = () => {
        if (!beaconSock || locked) return
        const { broadcasts } = getLanBroadcastTargets()
        // For offline proximity rooms, restrict UDP beacons strictly to the direct AP subnet
        // (169.254.255.255 link-local on SteamOS/Linux, 192.168.137/173.255 on Windows) when present.
        const apBroadcasts = isProximity
          ? broadcasts.filter((b) => b === '169.254.255.255' || b === '192.168.137.255' || b === '192.168.173.255')
          : []
        const targets = apBroadcasts.length > 0 ? apBroadcasts : broadcasts
        // Never leak plaintext roomCode over UDP broadcast.
        const { roomCode: _redacted, ...safeMeta } = meta
        const pkt = Buffer.from(
          JSON.stringify({
            magic: BEACON_MAGIC,
            ...safeMeta,
            roomCode: '',
            roomTag: meta.roomTag || '',
            beaconSalt: meta.beaconSalt || '',
            security,
            requireApproval: isProximity || security === 'approval' || security === 'code-approval',
            locked,
            port,
            sentAt: Date.now()
          })
        )
        for (const target of targets) {
          try {
            beaconSock.send(pkt, 0, pkt.length, LAN_DISCOVERY_PORT, target)
          } catch {
            /* ignore single interface failure */
          }
        }
      }

      const scheduleOpenAutoRevert = () => {
        if (openTimer) {
          clearTimeout(openTimer)
          openTimer = null
        }
        openUntil = null
        if (!isProximity && security === 'open' && openWindowMs > 0) {
          openUntil = Date.now() + openWindowMs
          openTimer = setTimeout(() => {
            openTimer = null
            if (security !== 'open') return
            security = 'approval'
            openUntil = null
            meta = { ...meta, security, requireApproval: true }
            broadcastBeacon()
            handlers.onSecurityChange?.('approval', null)
          }, openWindowMs)
          openTimer.unref?.()
        }
      }
      scheduleOpenAutoRevert()

      try {
        beaconSock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
        beaconSock.on('error', () => {
          /* non-fatal: direct IP join still works */
        })
        beaconSock.bind(0, () => {
          try {
            beaconSock?.setBroadcast(true)
            broadcastBeacon()
            beaconTimer = setInterval(broadcastBeacon, 1500)
          } catch {
            /* ignore */
          }
        })
      } catch {
        beaconSock = null
      }

      resolve({
        port,
        ips,
        hasActivePeers() {
          return clients.size > 0
        },
        hasActivePeerIp(rawIp) {
          const norm = normalizeLanIp(rawIp)
          if (!norm) return false
          for (const activeIp of peerIps.values()) {
            if (activeIp === norm) return true
          }
          return false
        },
        hasPendingPeer(peerId) {
          return pendingClients.has(peerId)
        },
        approvePeer(peerId, approve) {
          const pend = pendingClients.get(peerId)
          if (!pend || !pend.awaitingHost || pend.socket.destroyed) return false
          if (pend.timer) clearTimeout(pend.timer)
          pendingClients.delete(peerId)
          handlers.onPendingClear?.(peerId)

          if (!approve) {
            declinedCooldown.set(pend.ip, Date.now() + 15_000)
            sendEndAndClose(pend.socket, 'Declined by host', pend.channelCipher)
            return true
          }
          if (!pend.channelCipher) {
            sendEndAndClose(pend.socket, 'Encrypted session missing')
            return false
          }

          // Mark admitted: promote socket to live peers so `hasActivePeerIp` & `send` include it.
          clients.set(peerId, pend.socket)
          peerIps.set(peerId, pend.ip)
          peerAuthState.set(peerId, {
            admittedVia: 'approved',
            channelCipher: pend.channelCipher
          })
          // Flip closure flag via a synthetic event so subsequent frames route to `onMessage`.
          pend.socket.emit('cd:admitted')
          handlers.onJoin(peerId, pend.ip, 'approved')
          if (pend.helloText) handlers.onMessage(peerId, pend.helloText)
          return true
        },
        setSecurity(nextSecurity) {
          if (isProximity) return // offline proximity always enforces 6-digit PIN + Host Accept
          security = nextSecurity
          meta = { ...meta, security, requireApproval: security === 'approval' || security === 'code-approval' }
          scheduleOpenAutoRevert()
          broadcastBeacon()
        },
        getSecurity() {
          return security
        },
        getOpenUntil() {
          return openUntil
        },
        kickAll(reason = 'Removed by host') {
          let kicked = 0
          for (const [pid, p] of [...pendingClients.entries()]) {
            if (p.timer) clearTimeout(p.timer)
            pendingClients.delete(pid)
            if (p.awaitingHost) handlers.onPendingClear?.(pid)
            sendEndAndClose(p.socket, reason, p.channelCipher)
            kicked++
          }
          for (const [pid, sock] of [...clients.entries()]) {
            const auth = peerAuthState.get(pid)
            clients.delete(pid)
            peerIps.delete(pid)
            peerAuthState.delete(pid)
            sendEndAndClose(sock, reason, auth?.channelCipher)
            handlers.onLeave(pid)
            kicked++
          }
          return kicked
        },
        setLocked(nextLocked) {
          locked = !!nextLocked
          meta = { ...meta, locked }
          if (!locked) broadcastBeacon()
        },
        isLocked() {
          return locked
        },
        updateMeta(patch) {
          meta = { ...meta, ...patch }
          broadcastBeacon()
        },
        send(peerId, text) {
          const writePeer = (pid: string, sock: Duplex) => {
            if (sock.destroyed) return
            const auth = peerAuthState.get(pid)
            if (!auth) return
            try {
              const wire = auth.channelCipher.encrypt(text)
              sock.write(encodeWsFrame(0x01, Buffer.from(wire, 'utf8')))
            } catch {
              /* ignore */
            }
          }
          if (peerId) {
            const s = clients.get(peerId)
            if (s) writePeer(peerId, s)
          } else {
            for (const [pid, s] of clients.entries()) {
              writePeer(pid, s)
            }
          }
        },
        close() {
          if (openTimer) {
            clearTimeout(openTimer)
            openTimer = null
          }
          openUntil = null
          if (beaconTimer) clearInterval(beaconTimer)
          beaconTimer = null
          try {
            beaconSock?.close()
          } catch {
            /* ignore */
          }
          beaconSock = null
          for (const p of pendingClients.values()) {
            if (p.timer) clearTimeout(p.timer)
            p.channelCipher?.zeroize()
            try {
              p.socket.write(encodeWsFrame(0x08, Buffer.alloc(0)))
              p.socket.destroy()
            } catch {
              /* ignore */
            }
          }
          pendingClients.clear()
          for (const auth of peerAuthState.values()) {
            auth.channelCipher.zeroize()
          }
          for (const s of clients.values()) {
            try {
              s.write(encodeWsFrame(0x08, Buffer.alloc(0)))
              s.destroy()
            } catch {
              /* ignore */
            }
          }
          clients.clear()
          peerIps.clear()
          peerAuthState.clear()
          try {
            ;(server as any).closeAllConnections?.()
            server.close()
          } catch {
            /* ignore */
          }
        }
      })
    })
  })
}

let activeLanHosting = false
let currentLanHostServer: LanHostServer | null = null
let lanHttpStreamHandler: LanHttpStreamHandler | null = null
const lanHostStopListeners = new Set<() => void>()

/** True strictly while this process is actively hosting a local-LAN Watch Together server. */
export function isWatchTogetherLanHosting(): boolean {
  return activeLanHosting
}

/** True only when this process is hosting a local-LAN room with at least one admitted LAN peer. */
export function hasActiveWatchTogetherLanPeer(): boolean {
  return activeLanHosting && !!currentLanHostServer?.hasActivePeers()
}

/** True only when `rawIp` matches an actively joined LAN WebSocket peer in this room. */
export function isActiveWatchTogetherLanPeerIp(rawIp: string | undefined): boolean {
  return activeLanHosting && !!currentLanHostServer?.hasActivePeerIp(rawIp)
}

/** Registers the in-process LAN-only media stream handler (live fMP4 fan-out & offline vault Range). */
export function setWatchTogetherLanStreamHandler(handler: LanHttpStreamHandler | null): void {
  lanHttpStreamHandler = handler
}

/** Invoked immediately whenever LAN hosting stops so ephemeral stream tokens/processes are revoked. */
export function onWatchTogetherLanHostStop(cb: () => void): () => void {
  lanHostStopListeners.add(cb)
  return () => lanHostStopListeners.delete(cb)
}

function notifyLanHostStopped(): void {
  for (const cb of lanHostStopListeners) {
    try {
      cb()
    } catch {
      /* ignore */
    }
  }
}

export function initWatchTogetherLan(): void {
  let hostServer: LanHostServer | null = null
  let ownHostId: string | null = null
  let scanSock: dgram.Socket | null = null
  let pruneTimer: ReturnType<typeof setInterval> | null = null
  const nearby = new Map<string, NearbyLanRoom>()

  const broadcastToWindows = (channel: string, payload: unknown) => {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) win.webContents.send(channel, payload)
    }
  }

  const emitNearby = () => {
    const list = [...nearby.values()].sort((a, b) => b.lastSeen - a.lastSeen)
    broadcastToWindows('wt:nearby', list)
  }

  const stopScan = () => {
    if (pruneTimer) clearInterval(pruneTimer)
    pruneTimer = null
    try {
      scanSock?.close()
    } catch {
      /* ignore */
    }
    scanSock = null
    nearby.clear()
  }

  const startScan = () => {
    if (scanSock) {
      emitNearby()
      return
    }
    try {
      const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
      sock.on('error', () => {
        /* ignore if UDP port unavailable */
      })
      sock.on('message', (msg, rinfo) => {
        if (!isPrivateLanAddress(rinfo.address)) return
        let parsed: any
        try {
          parsed = JSON.parse(msg.toString('utf8'))
        } catch {
          return
        }
        if (parsed?.magic !== BEACON_MAGIC || typeof parsed.port !== 'number' || (!parsed.roomTag && !parsed.proximity)) return
        if (ownHostId && parsed.hostId === ownHostId) return
        const key = `${rinfo.address}:${parsed.port}`
        const sec: LanRoomSecurity =
          parsed.security === 'code' ||
          parsed.security === 'approval' ||
          parsed.security === 'code-approval' ||
          parsed.security === 'open'
            ? parsed.security
            : 'approval'
        nearby.set(key, {
          roomCode: '',
          roomTag: typeof parsed.roomTag === 'string' ? parsed.roomTag.slice(0, 16) : undefined,
          beaconSalt: typeof parsed.beaconSalt === 'string' ? parsed.beaconSalt.slice(0, 32) : undefined,
          hostId: String(parsed.hostId ?? ''),
          hostName: String(parsed.hostName ?? 'Host'),
          hostAvatar: String(parsed.hostAvatar ?? '').slice(0, 120),
          title: String(parsed.title ?? ''),
          episodeLabel: String(parsed.episodeLabel ?? ''),
          videoShare: !!parsed.videoShare,
          peers: Number(parsed.peers) || 1,
          security: sec,
          proximity: !!parsed.proximity,
          requireApproval: !!parsed.requireApproval,
          locked: !!parsed.locked,
          ip: rinfo.address,
          port: parsed.port,
          lastSeen: Date.now()
        })
        emitNearby()
      })
      sock.bind(LAN_DISCOVERY_PORT, '0.0.0.0', () => {
        try {
          sock.setBroadcast(true)
        } catch {
          /* ignore */
        }
      })
      scanSock = sock
      pruneTimer = setInterval(() => {
        const cutoff = Date.now() - 5500
        let changed = false
        for (const [k, room] of nearby) {
          if (room.lastSeen < cutoff) {
            nearby.delete(k)
            changed = true
          }
        }
        if (changed) emitNearby()
      }, 2000)
    } catch {
      /* ignore */
    }
  }

  ipcMain.handle(
    'wt:hostStart',
    (
      _e,
      {
        meta,
        security,
        requireApproval,
        proximityPin
      }: { meta: LanRoomInfo; security?: LanRoomSecurity; requireApproval?: boolean; proximityPin?: string }
    ) =>
      wrap(async () => {
        hostServer?.close()
        ownHostId = meta.hostId
        let authSecretHex: string | undefined
        const fullMeta: LanRoomInfo = { ...meta }
        if (proximityPin) {
          const creds = deriveProximityCredentials(proximityPin)
          authSecretHex = creds.authSecretHex
          fullMeta.proximity = true
          fullMeta.requireApproval = true
          fullMeta.security = 'approval'
        }
        hostServer = await createLanHostServer(
          fullMeta,
          {
            onJoin: (peerId, ip, admittedVia) => broadcastToWindows('wt:lanPeerJoin', { peerId, ip, admittedVia }),
            onMessage: (peerId, text) => broadcastToWindows('wt:lanMsg', { peerId, text }),
            onLeave: (peerId) => broadcastToWindows('wt:lanPeerLeave', { peerId }),
            onPendingJoin: (req) => broadcastToWindows('wt:lanPendingJoin', req),
            onPendingClear: (peerId) => broadcastToWindows('wt:lanPendingClear', { peerId }),
            onSecurityChange: (nextSec, openUntil) =>
              broadcastToWindows('wt:lanSecurityChanged', { security: nextSec, openUntil }),
            onHttpRequest: (req, res) => (activeLanHosting && lanHttpStreamHandler ? lanHttpStreamHandler(req, res) : false)
          },
          {
            security: security ?? 'approval',
            requireApproval: !!(requireApproval || proximityPin || !security || security === 'approval' || security === 'code-approval'),
            authSecretHex
          }
        )
        currentLanHostServer = hostServer
        activeLanHosting = true
        return { port: hostServer.port, ips: hostServer.ips }
      })
  )

  ipcMain.handle('wt:hostApprovePeer', (_e, { peerId, approve }: { peerId: string; approve: boolean }) =>
    wrap(async () => ({ ok: !!hostServer?.approvePeer(peerId, !!approve) }))
  )

  ipcMain.handle('wt:hostSetSecurity', (_e, { security }: { security: LanRoomSecurity }) =>
    wrap(async () => {
      if (security !== 'open' && security !== 'code' && security !== 'approval' && security !== 'code-approval') {
        throw new Error('Invalid room security mode')
      }
      hostServer?.setSecurity(security)
      return {
        security: hostServer?.getSecurity() ?? security,
        openUntil: hostServer?.getOpenUntil() ?? null
      }
    })
  )

  ipcMain.handle('wt:hostKickAll', (_e, { reason }: { reason?: string } = {}) =>
    wrap(async () => {
      const kicked = hostServer?.kickAll(reason || 'Removed by host') ?? 0
      // Immediately terminate any open /stream/... HTTP pipes and rotate stream tokens.
      notifyLanHostStopped()
      return { kicked }
    })
  )

  ipcMain.handle('wt:computeRoomTag', (_e, { roomCode, beaconSalt }: { roomCode: string; beaconSalt?: string }) =>
    wrap(async () => ({ roomTag: computeRoomTag(roomCode, beaconSalt) }))
  )

  const pendingGuestPake = new Map<string, { scalar: bigint; pubHex: string; createdAt: number }>()

  ipcMain.handle('wt:pakeInit', (_e, { pin, roomCode }: { pin?: string; roomCode?: string } = {}) =>
    wrap(async () => {
      const now = Date.now()
      for (const [id, entry] of pendingGuestPake.entries()) {
        if (now - entry.createdAt > 60_000) pendingGuestPake.delete(id)
      }
      if (pendingGuestPake.size >= 16) pendingGuestPake.clear()
      let roomSecretHex = ''
      if (pin) roomSecretHex = deriveProximityCredentials(pin).authSecretHex
      else if (roomCode) roomSecretHex = computeRoomCodeSecretHex(roomCode)
      const key = deriveLanHandshakeKey(getVaultAppSalt(), roomSecretHex)
      const started = cpaceStart(key)
      const sessionId = crypto.randomBytes(12).toString('hex')
      pendingGuestPake.set(sessionId, { scalar: started.scalar, pubHex: started.pubHex, createdAt: now })
      return { sessionId, pakePub: started.pubHex, pakeHash: started.pakeHash }
    })
  )

  ipcMain.handle(
    'wt:pakeFinish',
    (
      _e,
      {
        sessionId,
        hostPakePub,
        nonce,
        ecdhHash
      }: { sessionId: string; hostPakePub: string; nonce: string; ecdhHash: string }
    ) =>
      wrap(async () => {
        const entry = pendingGuestPake.get(sessionId)
        pendingGuestPake.delete(sessionId) // strictly single-use
        if (!entry) throw new Error('PAKE session expired')
        const keys = cpaceFinish({
          role: 'guest',
          scalar: entry.scalar,
          ownPubHex: entry.pubHex,
          peerPubHex: hostPakePub,
          nonce,
          ecdhHash
        })
        return {
          pakePub: entry.pubHex,
          authGuest: keys.authGuest,
          authHost: keys.authHost,
          c2sKeyHex: keys.c2sKey.toString('hex'),
          s2cKeyHex: keys.s2cKey.toString('hex')
        }
      })
  )

  ipcMain.handle('wt:hostSetLocked', (_e, { locked }: { locked: boolean }) =>
    wrap(async () => {
      hostServer?.setLocked(!!locked)
      return { locked: !!hostServer?.isLocked() }
    })
  )

  ipcMain.handle('wt:hostUpdate', (_e, { patch }: { patch: Partial<LanRoomInfo> }) =>
    wrap(async () => {
      hostServer?.updateMeta(patch)
    })
  )

  ipcMain.handle('wt:hostSend', (_e, { peerId, text }: { peerId: string | null; text: string }) =>
    wrap(async () => {
      hostServer?.send(peerId, text)
    })
  )

  ipcMain.handle('wt:hostStop', () =>
    wrap(async () => {
      activeLanHosting = false
      currentLanHostServer = null
      notifyLanHostStopped()
      hostServer?.close()
      hostServer = null
      ownHostId = null
    })
  )

  ipcMain.handle('wt:scanStart', () =>
    wrap(async () => {
      startScan()
      return [...nearby.values()]
    })
  )

  ipcMain.handle('wt:scanStop', () =>
    wrap(async () => {
      stopScan()
    })
  )

  ipcMain.handle('wt:lanAddresses', () =>
    wrap(async () => getLanBroadcastTargets().ips)
  )

  app.on('before-quit', () => {
    activeLanHosting = false
    currentLanHostServer = null
    notifyLanHostStopped()
    hostServer?.close()
    hostServer = null
    stopScan()
  })
}
