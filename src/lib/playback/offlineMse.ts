// Instant MSE playback controller for fragmented MP4 (`empty_moov` + `mfra`) cached episodes.
// Instead of letting Chromium's FFmpegDemuxer scan all ~1,000 `moof` fragments across a 500+ MiB
// file on open, feeds `ftyp`+`moov` and an initial ~3s burst in a single read overlapped with
// MediaSource open, then streams keyframe-aligned batches on demand.

const BUFFER_AHEAD_SECS = 24
const BUFFER_BEHIND_KEEP_SECS = 30
const BUFFER_BEHIND_EVICT_TRIGGER_SECS = 45
const STARTUP_BURST_SECS = 3
const STARTUP_BURST_MAX_BYTES = 2 * 1024 * 1024
const SEEK_AHEAD_SECS = 3
const BATCH_MAX_BYTES = 2 * 1024 * 1024
const BATCH_MAX_SECS = 4
const MAX_IPC_SLICE_BYTES = 3 * 1024 * 1024

export type MediaRangeReader = (start: number, end: number) => Promise<Uint8Array>
export type KeyframeResolver = (fragIdx: number) => Promise<number>

/** Binary search for the last fragment whose start time is `<= timeSec`. */
export function findFragmentIndex(fragments: OfflineFmp4Fragment[], timeSec: number): number {
  if (fragments.length <= 1 || !Number.isFinite(timeSec) || timeSec <= fragments[0].t) return 0
  let lo = 0
  let hi = fragments.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (fragments[mid].t <= timeSec + 0.05) lo = mid
    else hi = mid - 1
  }
  return lo
}

/**
 * Picks an inclusive batch end index starting at `startIdx`, always covering at least
 * `minTargetIdx` (e.g. a full GOP from keyframe through seek target) and then extending up to
 * `aheadSecs` past `minTargetIdx` while staying within `maxBytes`.
 */
export function selectBatchEnd(
  fragments: OfflineFmp4Fragment[],
  startIdx: number,
  minTargetIdx: number,
  aheadSecs: number,
  maxBytes: number
): number {
  if (fragments.length === 0) return 0
  const start = Math.max(0, Math.min(fragments.length - 1, startIdx))
  const minEnd = Math.max(start, Math.min(fragments.length - 1, minTargetIdx))
  let end = minEnd
  const anchorT = fragments[minEnd].t
  let bytes = fragments[end].e - fragments[start].s + 1

  while (end + 1 < fragments.length) {
    const cand = fragments[end + 1]
    const nextBytes = cand.e - fragments[start].s + 1
    if (nextBytes > maxBytes && end >= minEnd) break
    if (cand.t - anchorT >= aheadSecs) break
    bytes = nextBytes
    end++
    if (bytes >= maxBytes) break
  }
  return end
}

function isTimeBuffered(sb: SourceBuffer, t: number): boolean {
  try {
    const b = sb.buffered
    for (let i = 0; i < b.length; i++) {
      if (t >= b.start(i) - 0.15 && t <= b.end(i) - 0.05) return true
    }
  } catch {
    /* ignore */
  }
  return false
}

function bufferedAheadOf(sb: SourceBuffer, t: number): number {
  try {
    const b = sb.buffered
    for (let i = 0; i < b.length; i++) {
      if (t >= b.start(i) - 0.5 && t <= b.end(i) + 0.5) {
        return Math.max(0, b.end(i) - t)
      }
    }
  } catch {
    /* ignore */
  }
  return 0
}

function findNearestBufferedStart(sb: SourceBuffer, t: number): number | null {
  try {
    const b = sb.buffered
    let best: number | null = null
    for (let i = 0; i < b.length; i++) {
      const s = b.start(i)
      const e = b.end(i)
      if (t >= s - 0.05 && t <= e + 0.05) return s
      if (s > t && (best === null || s < best)) best = s
    }
    return best
  } catch {
    return null
  }
}

function waitSourceBuffer(sb: SourceBuffer): Promise<void> {
  if (!sb.updating) return Promise.resolve()
  return new Promise((resolve) => {
    sb.addEventListener('updateend', () => resolve(), { once: true })
  })
}

export class OfflineMsePlayer {
  private video: HTMLVideoElement | null = null
  private ms: MediaSource | null = null
  private sb: SourceBuffer | null = null
  private objectUrl = ''
  private index: OfflineFmp4Index | null = null
  private readRange: MediaRangeReader | null = null
  private resolveKeyframe: KeyframeResolver | null = null
  private onErrorCb: ((err: Error) => void) | undefined = undefined
  private nextIdx = 0
  private seekMinTargetIdx = -1
  private pumping = false
  private pumpAgain = false
  private sessionSeq = 0
  private seekEpoch = 0
  private pollTimer: ReturnType<typeof setInterval> | null = null
  private cleanupListeners: (() => void) | null = null

  static isSupported(mime: string): boolean {
    return typeof MediaSource !== 'undefined' && typeof MediaSource.isTypeSupported === 'function' && MediaSource.isTypeSupported(mime)
  }

  async attach(
    video: HTMLVideoElement,
    index: OfflineFmp4Index,
    readRange: MediaRangeReader,
    opts?: { resumeAt?: number; resolveKeyframe?: KeyframeResolver; onError?: (err: Error) => void }
  ): Promise<boolean> {
    if (!OfflineMsePlayer.isSupported(index.mime) || index.fragments.length === 0) return false
    this.detach()

    const seq = ++this.sessionSeq
    this.video = video
    this.index = index
    this.readRange = readRange
    this.resolveKeyframe = opts?.resolveKeyframe ?? null
    this.onErrorCb = opts?.onError
    this.seekEpoch = 0
    this.seekMinTargetIdx = -1

    const resumeAt =
      opts?.resumeAt && opts.resumeAt > 5 && opts.resumeAt < index.duration - 15 ? opts.resumeAt : 0
    const targetIdx = resumeAt > 0 ? findFragmentIndex(index.fragments, resumeAt) : 0

    // Overlap MediaSource open with initial vault decryption so bytes are ready the moment
    // `sourceopen` fires. At t=0 with contiguous init+frags, fetch `ftyp+moov` + first ~3s
    // in one single IPC + appendBuffer call so Chromium exits preroll immediately.
    const contiguousFromStart = targetIdx === 0 && index.fragments[0].s === index.initEnd
    const startBurstEnd = contiguousFromStart
      ? selectBatchEnd(index.fragments, 0, 0, STARTUP_BURST_SECS, STARTUP_BURST_MAX_BYTES)
      : 0
    const combinedPromise = contiguousFromStart
      ? this.readSlice(0, index.fragments[startBurstEnd].e).catch((err) => ({ err }))
      : null
    const initPromise = !contiguousFromStart
      ? this.readSlice(0, index.initEnd - 1).catch((err) => ({ err }))
      : null
    const kfPromise =
      !contiguousFromStart && targetIdx > 0 && this.resolveKeyframe
        ? this.resolveKeyframe(targetIdx).catch(() => targetIdx)
        : Promise.resolve(targetIdx)

    const ms = new MediaSource()
    this.ms = ms
    const url = URL.createObjectURL(ms)
    this.objectUrl = url

    const opened = await new Promise<boolean>((resolve) => {
      const onOpen = () => resolve(true)
      const onErr = () => resolve(false)
      ms.addEventListener('sourceopen', onOpen, { once: true })
      video.addEventListener('error', onErr, { once: true })
      video.src = url
    })

    if (!opened || seq !== this.sessionSeq || ms.readyState !== 'open') {
      if (seq === this.sessionSeq) this.detach()
      return false
    }

    let sb: SourceBuffer
    try {
      sb = ms.addSourceBuffer(index.mime)
      ms.duration = index.duration
    } catch {
      this.detach()
      return false
    }
    this.sb = sb

    try {
      if (combinedPromise) {
        const res = await combinedPromise
        if (seq !== this.sessionSeq) return false
        if (!(res instanceof Uint8Array)) throw res.err
        await this.appendBytes(sb, res, seq)
        if (seq !== this.sessionSeq) return false
        this.nextIdx = startBurstEnd + 1
      } else {
        const [initRes, kfIdx] = await Promise.all([initPromise!, kfPromise])
        if (seq !== this.sessionSeq) return false
        if (!(initRes instanceof Uint8Array)) throw initRes.err
        await this.appendBytes(sb, initRes, seq)
        if (seq !== this.sessionSeq) return false

        const burstEnd = selectBatchEnd(index.fragments, kfIdx, targetIdx, STARTUP_BURST_SECS, MAX_IPC_SLICE_BYTES)
        await this.appendRange(sb, index.fragments[kfIdx].s, index.fragments[burstEnd].e, seq)
        if (seq !== this.sessionSeq) return false
        this.nextIdx = burstEnd + 1
      }

      // Align currentTime using Chromium's actual post-edit-list buffered range rather than raw
      // tfra decode/PTS ticks (avoids a redundant seek at t=0 and prevents stalling on leading gaps).
      if (resumeAt > 0) {
        const nearStart = findNearestBufferedStart(sb, resumeAt)
        video.currentTime = nearStart !== null && nearStart > resumeAt ? nearStart : resumeAt
      } else if (sb.buffered.length > 0 && sb.buffered.start(0) > 0.05) {
        video.currentTime = sb.buffered.start(0)
      }

      const onSeek = () => this.handleSeeking(seq)
      const onTick = () => void this.pump(seq, opts?.onError)
      video.addEventListener('seeking', onSeek)
      video.addEventListener('timeupdate', onTick)
      video.addEventListener('waiting', onTick)
      this.cleanupListeners = () => {
        video.removeEventListener('seeking', onSeek)
        video.removeEventListener('timeupdate', onTick)
        video.removeEventListener('waiting', onTick)
      }
      this.pollTimer = setInterval(onTick, 500)

      void video.play().catch(() => {})
      void this.pump(seq, opts?.onError)
      return true
    } catch (err) {
      if (seq === this.sessionSeq) {
        this.detach()
        opts?.onError?.(err instanceof Error ? err : new Error(String(err)))
      }
      return false
    }
  }

  private async readSlice(start: number, end: number): Promise<Uint8Array> {
    if (!this.readRange) throw new Error('Offline MSE reader detached')
    return this.readRange(start, end)
  }

  private isClosed(seq: number): boolean {
    return seq !== this.sessionSeq || !this.ms || this.ms.readyState === 'closed'
  }

  private async appendBytes(sb: SourceBuffer, bytes: Uint8Array, seq: number): Promise<void> {
    if (this.isClosed(seq)) return
    await waitSourceBuffer(sb)
    if (this.isClosed(seq)) return
    try {
      sb.appendBuffer(bytes as Uint8Array<ArrayBuffer>)
      await waitSourceBuffer(sb)
    } catch (err: any) {
      if (err?.name === 'QuotaExceededError') {
        await this.evict(sb, seq, true)
        if (this.isClosed(seq)) return
        sb.appendBuffer(bytes as Uint8Array<ArrayBuffer>)
        await waitSourceBuffer(sb)
      } else {
        throw err
      }
    }
  }

  private async appendRange(sb: SourceBuffer, start: number, end: number, seq: number): Promise<void> {
    let pos = start
    while (pos <= end) {
      if (seq !== this.sessionSeq) return
      const sliceEnd = Math.min(end, pos + MAX_IPC_SLICE_BYTES - 1)
      const data = await this.readSlice(pos, sliceEnd)
      if (seq !== this.sessionSeq) return
      await this.appendBytes(sb, data, seq)
      pos = sliceEnd + 1
    }
  }

  private async evict(sb: SourceBuffer, seq: number, aggressive = false): Promise<void> {
    const video = this.video
    if (!video || seq !== this.sessionSeq) return
    const cur = video.currentTime || 0
    const keepBehind = aggressive ? 8 : BUFFER_BEHIND_KEEP_SECS
    const triggerBehind = aggressive ? 10 : BUFFER_BEHIND_EVICT_TRIGGER_SECS
    try {
      if (sb.buffered.length === 0) return
      const bStart = sb.buffered.start(0)
      if (cur - bStart > triggerBehind) {
        const removeEnd = Math.max(bStart, cur - keepBehind)
        if (removeEnd > bStart + 1) {
          await waitSourceBuffer(sb)
          if (this.isClosed(seq)) return
          sb.remove(bStart, removeEnd)
          await waitSourceBuffer(sb)
        }
      }
    } catch {
      /* ignore eviction errors */
    }
  }

  private handleSeeking(seq: number): void {
    const video = this.video
    const sb = this.sb
    const index = this.index
    if (!video || !sb || !index || seq !== this.sessionSeq) return
    const target = video.currentTime
    if (isTimeBuffered(sb, target)) {
      // Already buffered — just ensure nextIdx continues from the end of this buffered range.
      let rangeEnd = target
      try {
        for (let i = 0; i < sb.buffered.length; i++) {
          if (target >= sb.buffered.start(i) - 0.15 && target <= sb.buffered.end(i) + 0.15) {
            rangeEnd = sb.buffered.end(i)
            break
          }
        }
      } catch {
        /* ignore */
      }
      const nextAfter = findFragmentIndex(index.fragments, rangeEnd)
      if (nextAfter + 1 < index.fragments.length && index.fragments[nextAfter].t <= rangeEnd) {
        this.nextIdx = Math.max(nextAfter + 1, findFragmentIndex(index.fragments, target))
      } else {
        this.nextIdx = nextAfter
      }
      this.seekMinTargetIdx = -1
      void this.pump(seq, this.onErrorCb)
      return
    }
    const myEpoch = ++this.seekEpoch
    void this.resolveSeekAndPump(seq, myEpoch, target)
  }

  private async resolveSeekAndPump(seq: number, myEpoch: number, target: number): Promise<void> {
    const index = this.index
    if (!index || seq !== this.sessionSeq) return
    const targetIdx = findFragmentIndex(index.fragments, target)
    const kfIdx = this.resolveKeyframe
      ? await this.resolveKeyframe(targetIdx).catch(() => targetIdx)
      : targetIdx
    if (seq !== this.sessionSeq || myEpoch !== this.seekEpoch) return
    this.nextIdx = kfIdx
    this.seekMinTargetIdx = targetIdx
    void this.pump(seq, this.onErrorCb)
  }

  private async pump(seq: number, onError?: (err: Error) => void): Promise<void> {
    if (seq !== this.sessionSeq) return
    if (this.pumping) {
      this.pumpAgain = true
      return
    }
    this.pumping = true
    try {
      while (seq === this.sessionSeq) {
        this.pumpAgain = false
        const video = this.video
        const sb = this.sb
        const ms = this.ms
        const index = this.index
        if (!video || !sb || !ms || !index || ms.readyState === 'closed') break

        await this.evict(sb, seq, false)
        if (seq !== this.sessionSeq) break

        const cur = video.currentTime || 0
        const isSeekBurst = this.seekMinTargetIdx >= this.nextIdx
        const ahead = bufferedAheadOf(sb, cur)
        if (!isSeekBurst && ahead >= BUFFER_AHEAD_SECS) break

        if (this.nextIdx >= index.fragments.length) {
          if (ms.readyState === 'open') {
            await waitSourceBuffer(sb)
            if (seq === this.sessionSeq && ms.readyState === 'open') {
              try {
                ms.endOfStream()
              } catch {
                /* ignore */
              }
            }
          }
          break
        }

        const epoch = this.seekEpoch
        const batchStartIdx = this.nextIdx
        const minTargetIdx = isSeekBurst ? this.seekMinTargetIdx : batchStartIdx
        const batchEndIdx = selectBatchEnd(
          index.fragments,
          batchStartIdx,
          minTargetIdx,
          isSeekBurst ? SEEK_AHEAD_SECS : BATCH_MAX_SECS,
          isSeekBurst ? MAX_IPC_SLICE_BYTES : BATCH_MAX_BYTES
        )

        const rangeStart = index.fragments[batchStartIdx].s
        const rangeEnd = index.fragments[batchEndIdx].e
        await this.appendRange(sb, rangeStart, rangeEnd, seq)
        if (seq !== this.sessionSeq) break
        if (epoch !== this.seekEpoch) {
          // A newer seek occurred while fetching this batch — restart from the new seek position.
          continue
        }
        this.nextIdx = batchEndIdx + 1
        if (isSeekBurst) {
          this.seekMinTargetIdx = -1
          // If the seek landed just before the newly appended keyframe range, nudge into it
          // so Chromium never stalls waiting for unbuffered samples before the GOP start.
          const curNow = video.currentTime
          if (!isTimeBuffered(sb, curNow)) {
            const nearStart = findNearestBufferedStart(sb, curNow)
            if (nearStart !== null && nearStart > curNow && nearStart - curNow < 2.0) {
              video.currentTime = nearStart
            }
          }
        }
      }
    } catch (err) {
      if (seq === this.sessionSeq) {
        onError?.(err instanceof Error ? err : new Error(String(err)))
      }
    } finally {
      this.pumping = false
      if (this.pumpAgain && seq === this.sessionSeq) {
        this.pumpAgain = false
        void this.pump(seq, onError)
      }
    }
  }

  detach(): void {
    this.sessionSeq++
    this.seekEpoch++
    this.seekMinTargetIdx = -1
    if (this.pollTimer) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    this.cleanupListeners?.()
    this.cleanupListeners = null
    if (this.ms && this.ms.readyState === 'open') {
      try {
        this.ms.endOfStream()
      } catch {
        /* ignore */
      }
    }
    if (this.video) {
      try {
        this.video.pause()
        this.video.removeAttribute('src')
        this.video.load()
      } catch {
        /* ignore */
      }
    }
    if (this.objectUrl) {
      URL.revokeObjectURL(this.objectUrl)
      this.objectUrl = ''
    }
    this.video = null
    this.ms = null
    this.sb = null
    this.index = null
    this.readRange = null
    this.resolveKeyframe = null
    this.onErrorCb = undefined
    this.pumping = false
    this.pumpAgain = false
  }
}
