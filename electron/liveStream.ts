import { app, ipcMain } from 'electron'
import { spawn, type ChildProcess } from 'node:child_process'
import crypto from 'node:crypto'
import os from 'node:os'
import { PassThrough, type Readable } from 'node:stream'
import { buildLiveJob, selectManifest } from './cr/downloadJob.js'
import { releaseStream, resolveStream } from './cr/stream.js'
import { OFFLINE_PROTOCOL } from './downloads.js'
import { wrap } from './ipc.js'
import { hasActiveWatchTogetherLanPeer, isWatchTogetherLanHosting } from './watchTogetherLan.js'

// Ephemeral in-process live fragmented-MP4 bridge for LAN-only Watch Together screen sharing of
// online Crunchyroll episodes. Zero files touch disk, zero TCP ports are opened, and starting a
// live stream is strictly refused unless this device is actively hosting a local LAN room.

export interface LiveStreamRuntime {
  tool: string | null
  resolveFfmpeg(): string | null
  dataDir: string
  defaultMaxHeight(): number | null
}

export interface LiveStreamStartOpts {
  episodeId: string
  subtitleLocale?: string | null
  startMs?: number
  maxHeight?: number | null
}

export interface LiveStreamInfo {
  sessionId: string
  streamUrl: string
  lanToken: string
  lanStreamKey: string
  baseSecs: number
  durationSecs: number
  width: number
  height: number
  audioLocale: string | null
  subtitleLocale: string | null
}

export const CDVS_MAGIC = Buffer.from('CDVS', 'ascii')
const CDVS_HEADER_SIZE = 16
const CDVS_GCM_TAG_SIZE = 16
const CDVS_MAX_FRAME_LEN = 16 * 1024 * 1024

function cdvsFrameNonce(baseNonce: Buffer, frameIndex: bigint): Buffer {
  const out = Buffer.from(baseNonce)
  const idx = Buffer.allocUnsafe(8)
  idx.writeBigUInt64BE(frameIndex, 0)
  for (let i = 0; i < 8; i++) out[4 + i] ^= idx[i]
  return out
}

function cdvsFrameAad(baseNonce: Buffer, frameIndex: bigint): Buffer {
  const aad = Buffer.allocUnsafe(24)
  CDVS_MAGIC.copy(aad, 0)
  baseNonce.copy(aad, 4)
  aad.writeBigUInt64BE(frameIndex, 16)
  return aad
}

/** Authenticated streaming AES-256-GCM framer (`CDVS`), wire-compatible with `media-cache-helper`
 *  and WebCrypto (`crypto.subtle.decrypt`). */
export class CdvsStreamEncrypter {
  private readonly key: Buffer
  private readonly baseNonce: Buffer
  private frameIndex = 0n

  constructor(key: Buffer) {
    if (key.length !== 32) throw new Error('CDVS key must be 32 bytes')
    this.key = Buffer.from(key)
    this.baseNonce = crypto.randomBytes(12)
  }

  header(): Buffer {
    return Buffer.concat([CDVS_MAGIC, this.baseNonce])
  }

  sealFrame(plaintext: Buffer): Buffer {
    if (plaintext.length === 0 || plaintext.length > CDVS_MAX_FRAME_LEN) {
      throw new Error('Invalid CDVS plaintext frame size')
    }
    const idx = this.frameIndex++
    const nonce = cdvsFrameNonce(this.baseNonce, idx)
    const aad = cdvsFrameAad(this.baseNonce, idx)
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, nonce)
    cipher.setAAD(aad)
    const ct = Buffer.concat([cipher.update(plaintext), cipher.final()])
    const tag = cipher.getAuthTag()
    const lenHdr = Buffer.allocUnsafe(4)
    lenHdr.writeUInt32BE(plaintext.length, 0)
    return Buffer.concat([lenHdr, ct, tag])
  }
}

/** Verifies and decrypts `CDVS` AES-256-GCM framed bytes arriving from `media-cache-helper`. */
export class CdvsStreamDecrypter {
  private readonly key: Buffer
  private baseNonce: Buffer | null = null
  private frameIndex = 0n
  private carry: Buffer = Buffer.alloc(0)
  private failed = false

  constructor(
    key: Buffer,
    private readonly onPlaintext: (chunk: Buffer) => void,
    private readonly onError?: (err: Error) => void
  ) {
    if (key.length !== 32) throw new Error('CDVS key must be 32 bytes')
    this.key = Buffer.from(key)
  }

  push(chunk: Buffer): void {
    if (this.failed || chunk.length === 0) return
    this.carry = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk

    try {
      if (!this.baseNonce) {
        if (this.carry.length < CDVS_HEADER_SIZE) return
        if (!this.carry.subarray(0, 4).equals(CDVS_MAGIC)) {
          throw new Error('Invalid CDVS stream header')
        }
        this.baseNonce = Buffer.from(this.carry.subarray(4, CDVS_HEADER_SIZE))
        this.carry = this.carry.subarray(CDVS_HEADER_SIZE)
      }

      while (this.carry.length >= 4) {
        const len = this.carry.readUInt32BE(0)
        if (len === 0 || len > CDVS_MAX_FRAME_LEN) {
          throw new Error(`Invalid CDVS frame length (${len})`)
        }
        const total = 4 + len + CDVS_GCM_TAG_SIZE
        if (this.carry.length < total) break
        const ct = this.carry.subarray(4, 4 + len)
        const tag = this.carry.subarray(4 + len, total)
        const idx = this.frameIndex++
        const nonce = cdvsFrameNonce(this.baseNonce, idx)
        const aad = cdvsFrameAad(this.baseNonce, idx)
        const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, nonce)
        decipher.setAAD(aad)
        decipher.setAuthTag(tag)
        const plain = Buffer.concat([decipher.update(ct), decipher.final()])
        this.carry = this.carry.length === total ? Buffer.alloc(0) : this.carry.subarray(total)
        this.onPlaintext(plain)
      }
    } catch (err) {
      this.failed = true
      this.carry = Buffer.alloc(0)
      this.onError?.(err instanceof Error ? err : new Error(String(err)))
    }
  }

  zeroize(): void {
    this.failed = true
    this.key.fill(0)
    this.carry = Buffer.alloc(0)
  }
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
  } catch {
    return false
  }
}

interface BroadcasterSubscriber {
  stream: PassThrough
  primary: boolean
  pausedSource: boolean
  encrypter: CdvsStreamEncrypter | null
}

export interface LiveFmp4BroadcasterOpts {
  maxFragments?: number
  maxRingBytes?: number
  maxSubscriberBacklog?: number
  onPauseSource?: () => void
  onResumeSource?: () => void
  onPrimaryClosed?: () => void
}

/**
 * Splits an incoming fragmented-MP4 byte stream (`ftyp` + `moov` + repeated `moof`+`mdat`) into
 * a reusable init segment plus a rolling ring buffer of recent complete fragments, fanning out to
 * the host player (primary) and 1–N LAN HTTP subscribers without re-encoding.
 */
export class LiveFmp4Broadcaster {
  private carry: Buffer = Buffer.alloc(0)
  private initBoxes: Buffer[] = []
  private initSegment: Buffer | null = null
  private pendingFragBoxes: Buffer[] = []
  private pendingHasMoof = false
  private ring: Buffer[] = []
  private ringBytes = 0
  private ended = false
  private subscribers = new Set<BroadcasterSubscriber>()
  private readonly maxFragments: number
  private readonly maxRingBytes: number
  private readonly maxSubscriberBacklog: number
  private readonly onPauseSource?: () => void
  private readonly onResumeSource?: () => void
  private readonly onPrimaryClosed?: () => void

  constructor(opts: LiveFmp4BroadcasterOpts = {}) {
    this.maxFragments = opts.maxFragments ?? 64
    this.maxRingBytes = opts.maxRingBytes ?? 36 * 1024 * 1024
    this.maxSubscriberBacklog = opts.maxSubscriberBacklog ?? 10 * 1024 * 1024
    this.onPauseSource = opts.onPauseSource
    this.onResumeSource = opts.onResumeSource
    this.onPrimaryClosed = opts.onPrimaryClosed
  }

  get hasInit(): boolean {
    return this.initSegment !== null
  }

  get bufferedFragments(): number {
    return this.ring.length
  }

  get subscriberCount(): number {
    return this.subscribers.size
  }

  push(chunk: Buffer): void {
    if (this.ended || chunk.length === 0) return
    this.carry = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk

    while (this.carry.length >= 8) {
      let boxSize = this.carry.readUInt32BE(0)
      const boxType = this.carry.toString('ascii', 4, 8)
      if (boxSize === 1) {
        if (this.carry.length < 16) break
        const ext = this.carry.readBigUInt64BE(8)
        if (ext < 16n || ext > BigInt(64 * 1024 * 1024)) break
        boxSize = Number(ext)
      } else if (boxSize < 8) {
        break
      }
      if (this.carry.length < boxSize) break

      // Detach a tight copy so evicted ring fragments don't retain larger incoming read slabs.
      const box = Buffer.from(this.carry.subarray(0, boxSize))
      this.carry = this.carry.subarray(boxSize)

      if (!this.initSegment) {
        if (boxType === 'moof') {
          this.initSegment = this.initBoxes.length ? Buffer.concat(this.initBoxes) : Buffer.alloc(0)
          this.initBoxes = []
          if (this.initSegment.length > 0) this.broadcast(this.initSegment)
          this.pendingFragBoxes.push(box)
          this.pendingHasMoof = true
        } else if (boxType === 'moov') {
          this.initBoxes.push(box)
          this.initSegment = Buffer.concat(this.initBoxes)
          this.initBoxes = []
          this.broadcast(this.initSegment)
        } else {
          this.initBoxes.push(box)
        }
        continue
      }

      if (boxType === 'mdat') {
        this.pendingFragBoxes.push(box)
        this.commitPendingFragment()
      } else if (boxType === 'moof') {
        if (this.pendingHasMoof) this.commitPendingFragment()
        this.pendingFragBoxes.push(box)
        this.pendingHasMoof = true
      } else if (boxType === 'mfra' || boxType === 'mfro') {
        this.broadcast(box)
      } else {
        this.pendingFragBoxes.push(box)
      }
    }
  }

  private commitPendingFragment(): void {
    if (this.pendingFragBoxes.length === 0) return
    const frag = this.pendingFragBoxes.length === 1 ? this.pendingFragBoxes[0] : Buffer.concat(this.pendingFragBoxes)
    this.pendingFragBoxes = []
    this.pendingHasMoof = false
    this.ring.push(frag)
    this.ringBytes += frag.length
    while (this.ring.length > 1 && (this.ring.length > this.maxFragments || this.ringBytes > this.maxRingBytes)) {
      const evicted = this.ring.shift()!
      this.ringBytes -= evicted.length
    }
    this.broadcast(frag)
  }

  private broadcast(buf: Buffer): void {
    for (const sub of [...this.subscribers]) {
      if (sub.stream.destroyed || sub.stream.writableEnded) {
        this.removeSubscriber(sub)
        continue
      }
      if (!sub.primary && sub.stream.readableLength + sub.stream.writableLength > this.maxSubscriberBacklog) {
        this.removeSubscriber(sub)
        sub.stream.destroy(new Error('Subscriber too slow'))
        continue
      }
      const wire = sub.encrypter ? sub.encrypter.sealFrame(buf) : buf
      const ok = sub.stream.write(wire)
      if (sub.primary && !ok && !sub.pausedSource) {
        sub.pausedSource = true
        this.onPauseSource?.()
        sub.stream.once('drain', () => {
          if (sub.pausedSource) {
            sub.pausedSource = false
            this.onResumeSource?.()
          }
        })
      }
    }
  }

  private removeSubscriber(sub: BroadcasterSubscriber): void {
    if (!this.subscribers.delete(sub)) return
    if (sub.pausedSource) {
      sub.pausedSource = false
      this.onResumeSource?.()
    }
    if (sub.primary) this.onPrimaryClosed?.()
  }

  subscribe(primary = false): PassThrough {
    return this.subscribeInternal(primary, null)
  }

  /** Subscribes a LAN guest with per-connection authenticated `CDVS` AES-256-GCM encryption
   *  so zero plaintext MP4 bytes ever cross Wi-Fi. */
  subscribeEncrypted(lanStreamKey: Buffer): PassThrough {
    return this.subscribeInternal(false, new CdvsStreamEncrypter(lanStreamKey))
  }

  private subscribeInternal(primary: boolean, encrypter: CdvsStreamEncrypter | null): PassThrough {
    const stream = new PassThrough({ highWaterMark: primary ? 512 * 1024 : 2 * 1024 * 1024 })
    if (encrypter) {
      stream.write(encrypter.header())
    }
    if (this.initSegment && this.initSegment.length > 0) {
      stream.write(encrypter ? encrypter.sealFrame(this.initSegment) : this.initSegment)
    }
    for (const frag of this.ring) {
      stream.write(encrypter ? encrypter.sealFrame(frag) : frag)
    }
    if (this.ended) {
      stream.end()
      return stream
    }
    const sub: BroadcasterSubscriber = { stream, primary, pausedSource: false, encrypter }
    this.subscribers.add(sub)
    const cleanup = () => this.removeSubscriber(sub)
    stream.once('close', cleanup)
    stream.once('error', cleanup)
    return stream
  }

  end(): void {
    if (this.ended) return
    this.ended = true
    if (this.pendingFragBoxes.length > 0) {
      this.commitPendingFragment()
    }
    if (this.carry.length > 0) {
      this.broadcast(this.carry)
      this.carry = Buffer.alloc(0)
    }
    for (const sub of [...this.subscribers]) {
      this.subscribers.delete(sub)
      if (sub.pausedSource) {
        sub.pausedSource = false
        this.onResumeSource?.()
      }
      try {
        sub.stream.end()
      } catch {
        /* ignore */
      }
    }
  }
}

interface ActiveLiveSession {
  id: string
  token: string
  lanToken: string
  lanStreamKey: Buffer
  child: ChildProcess
  broadcaster: LiveFmp4Broadcaster
  primaryTaken: boolean
  stop: () => void
}

function cleanChildEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.LD_PRELOAD
  delete env.LD_AUDIT
  delete env.DYLD_INSERT_LIBRARIES
  return env
}

function stopChild(child: ChildProcess | null): void {
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  try {
    child.kill('SIGTERM')
  } catch {
    /* already exited */
  }
  const timer = setTimeout(() => {
    try {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    } catch {
      /* ignore */
    }
  }, 1500)
  timer.unref?.()
}

export interface LiveStreamRegistry {
  validateToken(token: string, sessionId: string): boolean
  takeStream(sessionId: string): Readable | null
  subscribeLanStream(lanToken: string, sessionId: string): Readable | null
  stopAll(): void
}

export function initWatchTogetherLiveStream(runtime: LiveStreamRuntime): LiveStreamRegistry {
  let active: ActiveLiveSession | null = null
  let startSeq = 0

  const stopSession = (sessionId?: string) => {
    if (!sessionId) startSeq++
    if (!active) return
    if (sessionId && active.id !== sessionId) return
    const cur = active
    active = null
    cur.stop()
  }

  ipcMain.handle('wt:liveStart', (_e, opts: LiveStreamStartOpts) =>
    wrap(async (): Promise<LiveStreamInfo> => {
      if (!isWatchTogetherLanHosting() || !hasActiveWatchTogetherLanPeer()) {
        throw new Error('LAN video streaming requires an active local Wi-Fi viewer in your room.')
      }
      if (!runtime.tool) {
        throw new Error('Offline media helper is not bundled in this build.')
      }
      const ff = runtime.resolveFfmpeg()
      if (!ff) {
        throw new Error('FFmpeg is required for local Wi-Fi video sharing. Set it up in Settings › Offline storage.')
      }
      if (!opts?.episodeId) {
        throw new Error('Episode ID is required.')
      }

      // Strictly one active ephemeral stream at a time; invalidate any in-flight start.
      stopSession()
      const myStart = ++startSeq

      const stream = await resolveStream(opts.episodeId)
      let tokenReleased = false
      const releaseOnce = async () => {
        if (tokenReleased) return
        tokenReleased = true
        await releaseStream(stream.contentId, stream.videoToken).catch(() => {})
      }
      if (myStart !== startSeq) {
        await releaseOnce()
        throw new Error('Superseded')
      }

      const maxHeight = opts.maxHeight !== undefined ? opts.maxHeight : (runtime.defaultMaxHeight() ?? 1080)
      const selected = selectManifest(stream, opts.subtitleLocale)
      const helperStreamKey = crypto.randomBytes(32)
      const lanStreamKey = crypto.randomBytes(32)
      const job = buildLiveJob(stream, maxHeight, opts.startMs ?? 0, selected.subtitleLocale, helperStreamKey.toString('hex'))

      const sessionId = `live-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`
      const token = crypto.randomBytes(24).toString('hex')
      const lanToken = crypto.randomBytes(24).toString('hex')
      const args = [
        '--data-dir',
        runtime.dataDir,
        '--ffmpeg',
        ff,
        '--encoder',
        'auto',
        '--crf',
        '20',
        '--lanes',
        '2',
        '--prefetch',
        '3',
        'stream',
        '--job',
        '-'
      ]

      const child = spawn(runtime.tool, args, {
        windowsHide: true,
        env: cleanChildEnv(),
        stdio: ['pipe', 'pipe', 'pipe']
      })
      // Keep the background decrypt/encode helper slightly below normal priority so Chromium's
      // real-time playback and audio threads never get preempted or stutter on handheld CPUs.
      if (child.pid) {
        try {
          os.setPriority(child.pid, 5)
        } catch {
          /* ignore permission error */
        }
      }

      let stopped = false
      let sessionRef: ActiveLiveSession | null = null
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
        },
        onPrimaryClosed: () => {
          if (sessionRef && active === sessionRef) {
            active = null
            stop()
          }
        }
      })

      const decrypter = new CdvsStreamDecrypter(
        helperStreamKey,
        (plain) => broadcaster.push(plain),
        (err) => {
          console.error('[wt] CDVS helper stream verification failed:', err.message)
          if (sessionRef && active === sessionRef) {
            active = null
            stop()
          }
        }
      )
      helperStreamKey.fill(0)

      const onStdoutData = (chunk: Buffer) => {
        decrypter.push(chunk)
      }
      child.stdout!.on('data', onStdoutData)
      child.stdout!.on('end', () => {
        broadcaster.end()
      })

      const stop = () => {
        if (stopped) return
        stopped = true
        child.stdout?.off('data', onStdoutData)
        void releaseOnce()
        stopChild(child)
        decrypter.zeroize()
        lanStreamKey.fill(0)
        broadcaster.end()
      }

      const session: ActiveLiveSession = {
        id: sessionId,
        token,
        lanToken,
        lanStreamKey,
        child,
        broadcaster,
        primaryTaken: false,
        stop
      }
      sessionRef = session
      if (active) {
        const prev = active
        active = null
        prev.stop()
      }
      active = session

      const ready = await new Promise<{ baseSecs: number; durationSecs: number; width: number; height: number }>(
        (resolve, reject) => {
          let settled = false
          let carry = ''
          let lastErr = ''

          const fail = (msg: string) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            if (active === session) active = null
            stop()
            reject(new Error(msg || 'Could not start local Wi-Fi video stream.'))
          }

          const succeed = (info: { baseSecs: number; durationSecs: number; width: number; height: number }) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve(info)
          }

          const timer = setTimeout(() => fail('Timed out starting local Wi-Fi video stream.'), 25_000)

          child.stderr!.setEncoding('utf8')
          child.stderr!.on('data', (chunk: string) => {
            carry += chunk
            const lines = carry.split('\n')
            carry = lines.pop() ?? ''
            for (const raw of lines) {
              const line = raw.trim()
              if (!line || line.startsWith('ERROR: ld.so:')) continue
              try {
                const ev = JSON.parse(line)
                if (ev?.event === 'stage' && ev.stage === 'download') {
                  void releaseOnce()
                } else if (ev?.event === 'liveReady') {
                  succeed({
                    baseSecs: Number(ev.baseSecs) || 0,
                    durationSecs: Number(ev.durationSecs) || 0,
                    width: Number(ev.width) || 1920,
                    height: Number(ev.height) || 1080
                  })
                } else if (ev?.event === 'failed') {
                  fail(String(ev.message || ev.code || 'Stream failed'))
                }
              } catch {
                lastErr = line
              }
            }
          })

          child.on('error', (err) => fail(String(err?.message ?? err)))
          child.on('close', (code) => {
            void releaseOnce()
            if (active === session) active = null
            if (!settled) fail(lastErr || `Live stream helper exited (${code ?? 'signal'})`)
          })

          child.stdin!.on('error', () => {})
          child.stdin!.end(JSON.stringify(job))
        }
      )

      if (myStart !== startSeq || active !== session) {
        if (active === session) active = null
        stop()
        throw new Error('Superseded')
      }

      return {
        sessionId,
        streamUrl: `${OFFLINE_PROTOCOL}://vault/${token}/live/${encodeURIComponent(sessionId)}`,
        lanToken,
        lanStreamKey: lanStreamKey.toString('hex'),
        baseSecs: ready.baseSecs,
        durationSecs: ready.durationSecs,
        width: ready.width,
        height: ready.height,
        audioLocale: stream.audioLocale ?? null,
        subtitleLocale: selected.subtitleLocale
      }
    })
  )

  ipcMain.handle('wt:liveStop', (_e, { sessionId }: { sessionId?: string } = {}) =>
    wrap(async () => {
      stopSession(sessionId)
    })
  )

  app.on('before-quit', () => stopSession())

  return {
    validateToken(token, sessionId) {
      return active !== null && active.id === sessionId && timingSafeHexEqual(active.token, token) && isWatchTogetherLanHosting()
    },
    takeStream(sessionId) {
      if (!active || active.id !== sessionId || active.primaryTaken) return null
      active.primaryTaken = true
      return active.broadcaster.subscribe(true)
    },
    subscribeLanStream(lanToken, sessionId) {
      if (!active || active.id !== sessionId || !isWatchTogetherLanHosting()) return null
      if (!timingSafeHexEqual(active.lanToken, lanToken)) return null
      return active.broadcaster.subscribeEncrypted(active.lanStreamKey)
    },
    stopAll() {
      stopSession()
    }
  }
}
