// Instant MSE playback controller for fragmented MP4 (`empty_moov` + `mfra`) cached episodes.
// Instead of letting Chromium's FFmpegDemuxer scan all ~1,000 `moof` fragments across a 500+ MiB
// file on open, feeds `ftyp`+`moov` and only the fragments around the current playhead on demand.

const BUFFER_AHEAD_SECS = 24
const BUFFER_BEHIND_KEEP_SECS = 30
const BUFFER_BEHIND_EVICT_TRIGGER_SECS = 45
const BATCH_MAX_BYTES = 2 * 1024 * 1024
const BATCH_MAX_SECS = 4
const MAX_IPC_SLICE_BYTES = 3 * 1024 * 1024

export type MediaRangeReader = (start: number, end: number) => Promise<Uint8Array>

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
  private nextIdx = 0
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
    opts?: { resumeAt?: number; onError?: (err: Error) => void }
  ): Promise<boolean> {
    if (!OfflineMsePlayer.isSupported(index.mime) || index.fragments.length === 0) return false
    this.detach()

    const seq = ++this.sessionSeq
    this.video = video
    this.index = index
    this.readRange = readRange
    this.seekEpoch = 0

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
      // Append ftyp+moov init segment first.
      const initBytes = await this.readSlice(0, index.initEnd - 1)
      if (seq !== this.sessionSeq) return false
      await this.appendBytes(sb, initBytes, seq)
      if (seq !== this.sessionSeq) return false

      const resumeAt =
        opts?.resumeAt && opts.resumeAt > 5 && opts.resumeAt < index.duration - 15 ? opts.resumeAt : 0
      const startIdx = resumeAt > 0 ? findFragmentIndex(index.fragments, resumeAt) : 0
      this.nextIdx = startIdx

      // Append just the first fragment immediately so frame 1 renders in <100ms.
      const firstFrag = index.fragments[startIdx]
      await this.appendRange(sb, firstFrag.s, firstFrag.e, seq)
      if (seq !== this.sessionSeq) return false
      this.nextIdx = startIdx + 1

      if (resumeAt > 0) {
        video.currentTime = resumeAt
      } else if (firstFrag.t > 0.05) {
        video.currentTime = firstFrag.t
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
      void this.pump(seq)
      return
    }
    this.seekEpoch++
    this.nextIdx = findFragmentIndex(index.fragments, target)
    void this.pump(seq, undefined, true)
  }

  private async pump(seq: number, onError?: (err: Error) => void, singleFirst = false): Promise<void> {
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
        const ahead = bufferedAheadOf(sb, cur)
        if (ahead >= BUFFER_AHEAD_SECS) break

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
        let batchEndIdx = batchStartIdx
        const firstFrag = index.fragments[batchStartIdx]
        let batchBytes = firstFrag.e - firstFrag.s + 1

        if (!singleFirst && ahead > 2) {
          while (batchEndIdx + 1 < index.fragments.length) {
            const cand = index.fragments[batchEndIdx + 1]
            const candBytes = cand.e - cand.s + 1
            if (batchBytes + candBytes > BATCH_MAX_BYTES) break
            if (cand.t - firstFrag.t >= BATCH_MAX_SECS) break
            batchBytes += candBytes
            batchEndIdx++
          }
        }
        singleFirst = false

        const rangeStart = firstFrag.s
        const rangeEnd = index.fragments[batchEndIdx].e
        await this.appendRange(sb, rangeStart, rangeEnd, seq)
        if (seq !== this.sessionSeq) break
        if (epoch !== this.seekEpoch) {
          // A seek occurred while fetching this batch — restart from the new seek position.
          continue
        }
        this.nextIdx = batchEndIdx + 1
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
    this.pumping = false
    this.pumpAgain = false
  }
}
