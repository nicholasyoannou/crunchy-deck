// Ephemeral MSE player for LAN-only Watch Together streaming.
// Host consumes in-process `crunchy-offline://vault/<token>/live/<id>`; LAN guests consume
// CDVS AES-256-GCM encrypted streams decrypted in memory via hardware WebCrypto (`crypto.subtle`).

import { decryptCdvsFrame, isCdvsHeader } from './lanCrypto'

const CODEC_CANDIDATES = [
  'video/mp4; codecs="avc1.640028, mp4a.40.2"',
  'video/mp4; codecs="avc1.4D4028, mp4a.40.2"',
  'video/mp4; codecs="avc1.42E01E, mp4a.40.2"',
  'video/mp4; codecs="avc1.640028"'
]

function pickMimeCodec(): string {
  if (typeof MediaSource === 'undefined') throw new Error('MediaSource is unavailable')
  for (const c of CODEC_CANDIDATES) {
    if (MediaSource.isTypeSupported(c)) return c
  }
  throw new Error('No supported MP4 MediaSource codec available')
}

export interface LiveMseSessionDescriptor {
  sessionId: string
  lanToken: string
  lanStreamKey: string
  baseSecs: number
  durationSecs: number
}

export interface LiveMseStartOpts {
  episodeId: string
  subtitleLocale?: string | null
  startSecs?: number
  maxHeight?: number | null
  autoplay?: boolean
  /** Called only after `wt:liveStart` succeeds, right before attaching MSE to `<video>` (e.g. to unload Shaka EME). */
  beforeAttach?: () => Promise<void>
  /** Called on every fresh live helper session (initial start and unbuffered seeks) so LAN guests receive the updated stream token. */
  onSessionStarted?: (info: LiveMseSessionDescriptor) => void
}

export interface LiveMseDirectOpts {
  streamUrl: string
  /** Non-extractable AES-256-GCM key for decrypting CDVS-framed LAN HTTP streams in memory. */
  streamKey?: CryptoKey
  headers?: Record<string, string>
  baseSecs: number
  durationSecs: number
  startSecs?: number
  autoplay?: boolean
  readAheadMaxSec?: number
}

export class LiveMsePlayer {
  private video: HTMLVideoElement | null = null
  private ms: MediaSource | null = null
  private sb: SourceBuffer | null = null
  private objectUrl: string | null = null
  private abort: AbortController | null = null
  private sessionId: string | null = null
  private lanToken: string | null = null
  private lanStreamKey: string | null = null
  private _baseSecs = 0
  private epoch = 0
  private lastOpts: LiveMseStartOpts | null = null
  private _active = false
  private _pending = false
  private pendingReady: Promise<boolean> | null = null
  private desiredAutoplay = true
  private _duration = 0

  get active(): boolean {
    return this._active
  }

  /** True while actively streaming OR while a start/unbuffered seek is still opening. */
  get busy(): boolean {
    return this._active || this._pending
  }

  /** Resolves once an in-flight start/seek completes (true if descriptor is ready, false otherwise). */
  async waitPending(): Promise<boolean> {
    if (this.pendingReady) return this.pendingReady
    return !!this.currentDescriptor
  }

  get duration(): number {
    return this._duration
  }

  get currentDescriptor(): LiveMseSessionDescriptor | null {
    if ((!this._active && !this._pending) || !this.sessionId || !this.lanToken || !this.lanStreamKey) return null
    return {
      sessionId: this.sessionId,
      lanToken: this.lanToken,
      lanStreamKey: this.lanStreamKey,
      baseSecs: this._baseSecs,
      durationSecs: this._duration
    }
  }

  isBuffered(timeSec: number): boolean {
    const v = this.video
    if (!v || !this._active) return false
    const b = v.buffered
    for (let i = 0; i < b.length; i++) {
      if (b.start(i) - 0.5 <= timeSec && timeSec <= b.end(i) + 0.5) return true
    }
    return false
  }

  async start(video: HTMLVideoElement, opts: LiveMseStartOpts): Promise<LiveMseSessionDescriptor> {
    const myEpoch = ++this.epoch
    this.teardownCurrent()
    this._pending = true
    this.desiredAutoplay = opts.autoplay !== false
    this.video = video
    this.lastOpts = { ...opts }

    let resolvePending!: (ok: boolean) => void
    const pendingGate = new Promise<boolean>((resolve) => {
      resolvePending = resolve
    })
    this.pendingReady = pendingGate
    let pendingSettled = false
    const settlePending = (ok: boolean) => {
      if (pendingSettled) return
      pendingSettled = true
      resolvePending(ok)
    }

    try {
      if (!window.cr?.watchTogether?.liveStart) {
        throw new Error('Local Wi-Fi live streaming is unavailable in this build.')
      }

      const startMs = opts.startSecs && opts.startSecs > 0 ? Math.round(opts.startSecs * 1000) : 0
      const res = await window.cr.watchTogether.liveStart({
        episodeId: opts.episodeId,
        subtitleLocale: opts.subtitleLocale,
        startMs,
        maxHeight: opts.maxHeight
      })
      if (myEpoch !== this.epoch) {
        if (res.ok) void window.cr.watchTogether.liveStop(res.data.sessionId)
        throw new Error('Superseded')
      }
      if (!res.ok) throw new Error(res.error)

      const info = res.data
      this.sessionId = info.sessionId
      this.lanToken = info.lanToken
      this.lanStreamKey = info.lanStreamKey
      this._baseSecs = info.baseSecs || 0
      this._duration = info.durationSecs || 0

      if (opts.beforeAttach) {
        await opts.beforeAttach()
        if (myEpoch !== this.epoch) {
          this.teardownCurrent()
          throw new Error('Superseded')
        }
      }

      const descriptor: LiveMseSessionDescriptor = {
        sessionId: info.sessionId,
        lanToken: info.lanToken,
        lanStreamKey: info.lanStreamKey,
        baseSecs: info.baseSecs,
        durationSecs: info.durationSecs
      }

      // Descriptor is now populated; unblock any waiters before MSE attach finishes.
      settlePending(true)
      // Notify LAN guests as soon as the session is live so they connect in parallel with the host's first frame!
      opts.onSessionStarted?.(descriptor)

      await this.attachAndPump(
        video,
        {
          streamUrl: info.streamUrl,
          baseSecs: info.baseSecs,
          durationSecs: info.durationSecs,
          startSecs: opts.startSecs,
          autoplay: opts.autoplay,
          readAheadMaxSec: 18
        },
        myEpoch
      )

      return descriptor
    } finally {
      settlePending(false)
      if (this.pendingReady === pendingGate) {
        this.pendingReady = null
      }
      if (myEpoch === this.epoch) {
        this._pending = false
      }
    }
  }

  /** Consumes a LAN host's HTTP fMP4 fan-out URL directly on a guest device (no local helper process). */
  async startFromUrl(video: HTMLVideoElement, opts: LiveMseDirectOpts): Promise<void> {
    const myEpoch = ++this.epoch
    this.teardownCurrent()
    this.video = video
    this.lastOpts = null
    this.sessionId = null
    this.lanToken = null
    this.lanStreamKey = null
    this._baseSecs = opts.baseSecs || 0
    this._duration = opts.durationSecs || 0

    await this.attachAndPump(
      video,
      {
        ...opts,
        readAheadMaxSec: opts.readAheadMaxSec ?? 45
      },
      myEpoch
    )
  }

  private async attachAndPump(
    video: HTMLVideoElement,
    opts: LiveMseDirectOpts & { readAheadMaxSec: number },
    myEpoch: number
  ): Promise<void> {
    const mime = pickMimeCodec()

    const ms = new MediaSource()
    this.ms = ms
    const url = URL.createObjectURL(ms)
    this.objectUrl = url
    const abort = new AbortController()
    this.abort = abort

    video.srcObject = null
    video.src = url

    await new Promise<void>((resolve, reject) => {
      const onOpen = () => {
        ms.removeEventListener('sourceopen', onOpen)
        resolve()
      }
      const onAbort = () => reject(new Error('Aborted'))
      if (ms.readyState === 'open') resolve()
      else {
        ms.addEventListener('sourceopen', onOpen, { once: true })
        abort.signal.addEventListener('abort', onAbort, { once: true })
      }
    })

    if (myEpoch !== this.epoch || ms.readyState !== 'open') {
      this.teardownCurrent()
      throw new Error('Superseded')
    }

    const sb = ms.addSourceBuffer(mime)
    this.sb = sb
    if (opts.durationSecs > 0 && Number.isFinite(opts.durationSecs)) {
      try {
        ms.duration = opts.durationSecs
      } catch {
        /* ignore if duration cannot be set yet */
      }
    }
    if (opts.baseSecs > 0) {
      try {
        sb.timestampOffset = opts.baseSecs
      } catch {
        /* ignore */
      }
    }

    this._active = true
    const targetTime = Math.max(opts.baseSecs, opts.startSecs ?? opts.baseSecs)

    // Start streaming fMP4 chunks into MSE with natural backpressure.
    const firstFrameReady = new Promise<void>((resolve, reject) => {
      let resolved = false
      const done = () => {
        if (resolved) return
        resolved = true
        video.removeEventListener('loadeddata', done)
        video.removeEventListener('canplay', done)
        resolve()
      }
      video.addEventListener('loadeddata', done)
      video.addEventListener('canplay', done)
      abort.signal.addEventListener(
        'abort',
        () => {
          if (!resolved) {
            resolved = true
            reject(new Error('Stream aborted before first frame'))
          }
        },
        { once: true }
      )

      void this.pumpStream(
        opts.streamUrl,
        ms,
        sb,
        video,
        targetTime,
        opts.autoplay !== false,
        opts.readAheadMaxSec,
        opts.streamKey,
        opts.headers,
        myEpoch,
        abort.signal
      ).catch((err) => {
        if (!resolved) {
          resolved = true
          reject(err)
        }
      })
    })

    await firstFrameReady
  }

  private async pumpStream(
    streamUrl: string,
    ms: MediaSource,
    sb: SourceBuffer,
    video: HTMLVideoElement,
    targetTime: number,
    autoplay: boolean,
    readAheadMaxSec: number,
    streamKey: CryptoKey | undefined,
    headers: Record<string, string> | undefined,
    myEpoch: number,
    signal: AbortSignal
  ): Promise<void> {
    const resp = await fetch(streamUrl, { signal, headers })
    if (!resp.ok || !resp.body) {
      throw new Error(`Live stream HTTP ${resp.status}`)
    }
    const reader = resp.body.getReader()
    let positioned = false
    let jumpedToTarget = false
    const resumeThreshold = Math.max(8, readAheadMaxSec - 8)
    let cdvsBaseNonce: Uint8Array | null = null
    let cdvsFrameIdx = 0n
    let cdvsCarry: Uint8Array = new Uint8Array(0)

    const waitUpdateEnd = () =>
      new Promise<void>((resolve, reject) => {
        if (!sb.updating) {
          resolve()
          return
        }
        const onEnd = () => {
          sb.removeEventListener('updateend', onEnd)
          sb.removeEventListener('error', onErr)
          resolve()
        }
        const onErr = () => {
          sb.removeEventListener('updateend', onEnd)
          sb.removeEventListener('error', onErr)
          reject(new Error('SourceBuffer error'))
        }
        sb.addEventListener('updateend', onEnd, { once: true })
        sb.addEventListener('error', onErr, { once: true })
      })

    const appendChunk = async (chunk: Uint8Array) => {
      await waitUpdateEnd()
      if (myEpoch !== this.epoch || ms.readyState !== 'open') return
      // Keep behind-playhead buffer trimmed to <= 60s so long episodes stay light on RAM.
      try {
        if (sb.buffered.length > 0 && video.currentTime > sb.buffered.start(0) + 75) {
          const removeEnd = Math.max(sb.buffered.start(0), video.currentTime - 45)
          if (removeEnd > sb.buffered.start(0) + 5) {
            sb.remove(sb.buffered.start(0), removeEnd)
            await waitUpdateEnd()
          }
        }
      } catch {
        /* ignore trim errors */
      }
      if (myEpoch !== this.epoch || ms.readyState !== 'open') return
      const copy = new Uint8Array(chunk.byteLength)
      copy.set(chunk)
      try {
        sb.appendBuffer(copy)
        await waitUpdateEnd()
      } catch (e: any) {
        if (e?.name === 'QuotaExceededError' && sb.buffered.length > 0) {
          const start = sb.buffered.start(0)
          const cut = Math.max(start + 10, video.currentTime - 10)
          if (cut > start && cut < sb.buffered.end(0)) {
            sb.remove(start, cut)
            await waitUpdateEnd()
            sb.appendBuffer(copy)
            await waitUpdateEnd()
          }
        } else {
          throw e
        }
      }

      if (!positioned && sb.buffered.length > 0) {
        positioned = true
        const bStart = sb.buffered.start(0)
        const bEnd = sb.buffered.end(sb.buffered.length - 1)
        const inRange = targetTime >= bStart && targetTime <= bEnd
        const seekTo = inRange ? targetTime : bStart
        if (inRange) jumpedToTarget = true
        // Always advance out of any sub-250ms leading gap before bStart (B-frame CTO offset),
        // otherwise Chromium MSE can stall at 0fps waiting for media at t=0 that never arrives.
        if (video.currentTime < bStart || Math.abs(video.currentTime - seekTo) > 0.25) {
          video.currentTime = seekTo + (seekTo === bStart ? 0.01 : 0)
        }
        if (autoplay && video.paused) {
          void video.play().catch(() => {})
        }
      } else if (positioned && !jumpedToTarget && targetTime > 0 && sb.buffered.length > 0) {
        const bStart = sb.buffered.start(0)
        const bEnd = sb.buffered.end(sb.buffered.length - 1)
        if (targetTime >= bStart && targetTime <= bEnd) {
          jumpedToTarget = true
          if (Math.abs(video.currentTime - targetTime) > 0.35) {
            video.currentTime = targetTime
          }
          if (autoplay && video.paused) {
            void video.play().catch(() => {})
          }
        }
      } else if (positioned && sb.buffered.length > 0 && video.currentTime < sb.buffered.start(0) - 0.005) {
        video.currentTime = sb.buffered.start(0) + 0.01
      }
    }

    const consumeCdvsBytes = async (incoming: Uint8Array) => {
      if (!streamKey) {
        await appendChunk(incoming)
        return
      }
      if (cdvsCarry.byteLength > 0) {
        const merged = new Uint8Array(cdvsCarry.byteLength + incoming.byteLength)
        merged.set(cdvsCarry, 0)
        merged.set(incoming, cdvsCarry.byteLength)
        cdvsCarry = merged
      } else {
        cdvsCarry = incoming
      }

      if (!cdvsBaseNonce) {
        if (cdvsCarry.byteLength < 16) return
        if (!isCdvsHeader(cdvsCarry)) {
          throw new Error('Invalid CDVS encrypted stream header')
        }
        cdvsBaseNonce = cdvsCarry.slice(4, 16)
        cdvsCarry = cdvsCarry.subarray(16)
      }

      while (cdvsCarry.byteLength >= 4) {
        const view = new DataView(cdvsCarry.buffer, cdvsCarry.byteOffset, 4)
        const plainLen = view.getUint32(0, false)
        if (plainLen === 0 || plainLen > 16 * 1024 * 1024) {
          throw new Error(`Invalid CDVS frame length (${plainLen})`)
        }
        const total = 4 + plainLen + 16
        if (cdvsCarry.byteLength < total) break
        const ctWithTag = cdvsCarry.subarray(4, total)
        const idx = cdvsFrameIdx++
        const plain = await decryptCdvsFrame(streamKey, cdvsBaseNonce, idx, ctWithTag)
        if (myEpoch !== this.epoch) return
        cdvsCarry = cdvsCarry.byteLength === total ? new Uint8Array(0) : cdvsCarry.subarray(total)
        await appendChunk(plain)
      }
      // Detach compact remainder so large fetch slabs are freed promptly.
      if (cdvsCarry.byteLength > 0 && cdvsCarry.byteOffset > 64 * 1024) {
        cdvsCarry = cdvsCarry.slice()
      }
    }

    try {
      while (myEpoch === this.epoch) {
        // Hysteresis read-ahead throttle so the host helper runs in calm stretches while LAN
        // guests drain fast enough to stay near the live edge.
        if (sb.buffered.length > 0 && sb.buffered.end(sb.buffered.length - 1) - video.currentTime > readAheadMaxSec) {
          while (
            myEpoch === this.epoch &&
            sb.buffered.length > 0 &&
            sb.buffered.end(sb.buffered.length - 1) - video.currentTime > resumeThreshold
          ) {
            await new Promise((r) => setTimeout(r, 400))
          }
        }
        if (myEpoch !== this.epoch) break
        const { done, value } = await reader.read()
        if (done) break
        if (value && value.byteLength > 0) {
          await consumeCdvsBytes(value)
        }
      }
      if (myEpoch === this.epoch && ms.readyState === 'open') {
        await waitUpdateEnd()
        if (ms.readyState === 'open') ms.endOfStream()
      }
    } catch (e: any) {
      if (signal.aborted || myEpoch !== this.epoch) return
      window.cr?.log(`[wt] live MSE pump ended: ${String(e?.message ?? e)}`)
      throw e
    } finally {
      try {
        reader.releaseLock()
      } catch {
        /* ignore */
      }
    }
  }

  async seek(timeSec: number): Promise<void> {
    const v = this.video
    if (!v || !this.lastOpts || (!this._active && !this._pending)) return
    if (this._active && !this._pending && this.isBuffered(timeSec)) {
      v.currentTime = timeSec
      return
    }
    // Preserve play/pause intent across rapid superseded seeks (v.paused may be true mid-reload).
    if (this._active && !this._pending) {
      this.desiredAutoplay = !v.paused
    }
    await this.start(v, {
      ...this.lastOpts,
      beforeAttach: undefined,
      startSecs: Math.max(0, timeSec),
      autoplay: this.desiredAutoplay
    })
  }

  private teardownCurrent(): void {
    this._active = false
    if (this.abort) {
      this.abort.abort()
      this.abort = null
    }
    if (this.sessionId) {
      const id = this.sessionId
      this.sessionId = null
      void window.cr?.watchTogether?.liveStop(id)
    }
    this.lanToken = null
    this.lanStreamKey = null
    this._baseSecs = 0
    this.sb = null
    this.ms = null
    if (this.objectUrl) {
      try {
        URL.revokeObjectURL(this.objectUrl)
      } catch {
        /* ignore */
      }
      this.objectUrl = null
    }
  }

  stop(): void {
    this.epoch++
    this._pending = false
    this.teardownCurrent()
    this.lastOpts = null
    this.video = null
  }
}
