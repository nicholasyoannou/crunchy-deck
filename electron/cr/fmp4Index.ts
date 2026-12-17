// Fast O(1) index extractor for fragmented MP4 (`frag_keyframe+empty_moov+default_base_moof`)
// containers stored in the offline vault. Reads only `ftyp`+`moov` (~2 KiB), `mfro` (16 B),
// `mfra` (~30 KiB), and the final `moof` header (~8 KiB) so the offline player can boot via MSE
// in <50ms without Chromium's FFmpegDemuxer scanning every `moof` box across a 500+ MiB file.

export interface OfflineFmp4Fragment {
  /** Fragment start time in seconds (from `tfra` / video track timescale). */
  t: number
  /** Inclusive start byte offset in the decrypted MP4. */
  s: number
  /** Inclusive end byte offset in the decrypted MP4. */
  e: number
}

export interface OfflineFmp4Index {
  /** Full MSE MIME string, e.g. `video/mp4; codecs="avc1.640028, mp4a.40.2"`. */
  mime: string
  /** Exclusive end byte offset of the `ftyp`+`moov` init segment (start of first `moof`). */
  initEnd: number
  /** Total duration in seconds. */
  duration: number
  /** Ordered fragment byte ranges covering `[initEnd, mfraStart - 1]`. */
  fragments: OfflineFmp4Fragment[]
}

interface Mp4Box {
  type: string
  start: number
  headerSize: number
  end: number
}

const MAX_INIT_READ = 256 * 1024
const MAX_MFRA_SIZE = 8 * 1024 * 1024
const MAX_LAST_MOOF_READ = 64 * 1024

function readType(buf: Buffer, offset: number): string {
  return buf.toString('latin1', offset, offset + 4)
}

function readU64(buf: Buffer, offset: number): number {
  const hi = buf.readUInt32BE(offset)
  const lo = buf.readUInt32BE(offset + 4)
  return hi * 0x100000000 + lo
}

function iterBoxes(buf: Buffer, start: number, end: number): Mp4Box[] {
  const out: Mp4Box[] = []
  let pos = start
  while (pos + 8 <= end) {
    let size = buf.readUInt32BE(pos)
    const type = readType(buf, pos + 4)
    let headerSize = 8
    if (size === 1) {
      if (pos + 16 > end) break
      size = readU64(buf, pos + 8)
      headerSize = 16
    } else if (size === 0) {
      size = end - pos
    }
    if (size < headerSize || pos + size > end) break
    out.push({ type, start: pos, headerSize, end: pos + size })
    pos += size
  }
  return out
}

function findBox(buf: Buffer, start: number, end: number, type: string): Mp4Box | null {
  for (const b of iterBoxes(buf, start, end)) {
    if (b.type === type) return b
  }
  return null
}

function hex2(n: number): string {
  return (n & 0xff).toString(16).padStart(2, '0')
}

function parseAvcCodec(buf: Buffer, stsdEntry: Mp4Box): string | null {
  // VisualSampleEntry has 78 bytes of fixed fields after its 8-byte header before child boxes.
  const childStart = stsdEntry.start + stsdEntry.headerSize + 78
  if (childStart >= stsdEntry.end) return null
  const avcc = findBox(buf, childStart, stsdEntry.end, 'avcC')
  if (!avcc) return null
  const p = avcc.start + avcc.headerSize
  if (p + 4 > avcc.end) return null
  const profile = buf[p + 1]
  const compat = buf[p + 2]
  const level = buf[p + 3]
  return `${stsdEntry.type}.${hex2(profile)}${hex2(compat)}${hex2(level)}`
}

function parseMp4aCodec(buf: Buffer, stsdEntry: Mp4Box): string {
  // AudioSampleEntry has 28 bytes of fixed fields after its 8-byte header before child boxes (`esds`).
  const childStart = stsdEntry.start + stsdEntry.headerSize + 28
  if (childStart < stsdEntry.end) {
    const esds = findBox(buf, childStart, stsdEntry.end, 'esds')
    if (esds) {
      // Look for DecoderSpecificInfo tag (0x05) inside esds payload to extract 5-bit AudioObjectType.
      const p = esds.start + esds.headerSize + 4 // skip version+flags
      for (let i = p; i + 3 < esds.end; i++) {
        if (buf[i] === 0x05) {
          let j = i + 1
          // Skip expandable ISO 14496-1 length bytes (up to 4 bytes with MSB=1).
          let count = 0
          while (j < esds.end && (buf[j] & 0x80) !== 0 && count < 3) {
            j++
            count++
          }
          j++ // final length byte
          if (j < esds.end) {
            const aot = (buf[j] >> 3) & 0x1f
            if (aot > 0 && aot < 31) return `mp4a.40.${aot}`
          }
          break
        }
      }
    }
  }
  return 'mp4a.40.2'
}

interface ParsedMoov {
  initEnd: number
  mime: string
  videoTrackId: number
  videoTimescale: number
  defaultSampleDuration: number
  defaultSampleFlags: number
}

export function parseMoovInit(buf: Buffer): ParsedMoov | null {
  const top = iterBoxes(buf, 0, buf.length)
  const ftyp = top.find((b) => b.type === 'ftyp')
  const moov = top.find((b) => b.type === 'moov')
  if (!ftyp || !moov) return null

  const moovChildren = iterBoxes(buf, moov.start + moov.headerSize, moov.end)
  const mvex = moovChildren.find((b) => b.type === 'mvex')
  // Only fragmented MP4s carry `mvex`; non-fragmented MP4s should use native `<video src>` directly.
  if (!mvex) return null

  const trexDefaultDur = new Map<number, number>()
  const trexDefaultFlags = new Map<number, number>()
  for (const b of iterBoxes(buf, mvex.start + mvex.headerSize, mvex.end)) {
    if (b.type === 'trex') {
      const p = b.start + b.headerSize
      if (p + 20 <= b.end) {
        const trackId = buf.readUInt32BE(p + 4)
        const defDur = buf.readUInt32BE(p + 12)
        trexDefaultDur.set(trackId, defDur)
        if (p + 24 <= b.end) {
          trexDefaultFlags.set(trackId, buf.readUInt32BE(p + 20))
        }
      }
    }
  }

  let videoTrackId = 0
  let videoTimescale = 0
  const codecs: string[] = []

  for (const trak of moovChildren) {
    if (trak.type !== 'trak') continue
    const tStart = trak.start + trak.headerSize
    const tkhd = findBox(buf, tStart, trak.end, 'tkhd')
    const mdia = findBox(buf, tStart, trak.end, 'mdia')
    if (!tkhd || !mdia) continue

    const tkP = tkhd.start + tkhd.headerSize
    const tkVer = buf[tkP]
    const trackIdOff = tkVer === 1 ? tkP + 20 : tkP + 12
    if (trackIdOff + 4 > tkhd.end) continue
    const trackId = buf.readUInt32BE(trackIdOff)

    const mStart = mdia.start + mdia.headerSize
    const mdhd = findBox(buf, mStart, mdia.end, 'mdhd')
    const hdlr = findBox(buf, mStart, mdia.end, 'hdlr')
    const minf = findBox(buf, mStart, mdia.end, 'minf')
    if (!mdhd || !hdlr || !minf) continue

    const mdP = mdhd.start + mdhd.headerSize
    const mdVer = buf[mdP]
    const tsOff = mdVer === 1 ? mdP + 20 : mdP + 12
    if (tsOff + 4 > mdhd.end) continue
    const timescale = buf.readUInt32BE(tsOff)

    const hP = hdlr.start + hdlr.headerSize
    if (hP + 12 > hdlr.end) continue
    const handler = readType(buf, hP + 8)

    const stbl = findBox(buf, minf.start + minf.headerSize, minf.end, 'stbl')
    const stsd = stbl ? findBox(buf, stbl.start + stbl.headerSize, stbl.end, 'stsd') : null
    if (!stsd) continue
    const stsdEntries = iterBoxes(buf, stsd.start + stsd.headerSize + 8, stsd.end)
    const entry = stsdEntries[0]
    if (!entry) continue

    if (handler === 'vide') {
      const vc = entry.type === 'avc1' || entry.type === 'avc3' ? parseAvcCodec(buf, entry) : null
      if (!vc) return null // unsupported video codec for MSE fast-path -> fall back to native <video src>
      videoTrackId = trackId
      videoTimescale = timescale
      codecs.unshift(vc)
    } else if (handler === 'soun') {
      if (entry.type === 'mp4a') {
        codecs.push(parseMp4aCodec(buf, entry))
      } else {
        return null // unknown audio codec -> fall back to native <video src>
      }
    }
  }

  if (!videoTrackId || !videoTimescale || codecs.length === 0) return null

  return {
    initEnd: moov.end,
    mime: `video/mp4; codecs="${codecs.join(', ')}"`,
    videoTrackId,
    videoTimescale,
    defaultSampleDuration: trexDefaultDur.get(videoTrackId) ?? 0,
    defaultSampleFlags: trexDefaultFlags.get(videoTrackId) ?? 0
  }
}

export function parseMfroSize(tail16: Buffer): number | null {
  if (tail16.length < 16) return null
  const off = tail16.length - 16
  const size = tail16.readUInt32BE(off)
  const type = readType(tail16, off + 4)
  if (size !== 16 || type !== 'mfro') return null
  const mfraSize = tail16.readUInt32BE(off + 12)
  if (mfraSize < 24 || mfraSize > MAX_MFRA_SIZE) return null
  return mfraSize
}

export function parseTfraEntries(mfraBuf: Buffer, videoTrackId: number): Array<{ timeTicks: number; offset: number }> | null {
  const mfra = findBox(mfraBuf, 0, mfraBuf.length, 'mfra')
  if (!mfra) return null

  for (const b of iterBoxes(mfraBuf, mfra.start + mfra.headerSize, mfra.end)) {
    if (b.type !== 'tfra') continue
    const p = b.start + b.headerSize
    if (p + 16 > b.end) continue
    const version = mfraBuf[p]
    const trackId = mfraBuf.readUInt32BE(p + 4)
    if (trackId !== videoTrackId) continue
    const lengths = mfraBuf.readUInt32BE(p + 8)
    const count = mfraBuf.readUInt32BE(p + 12)
    if (count === 0) return null

    const lenTraf = ((lengths >> 4) & 3) + 1
    const lenTrun = ((lengths >> 2) & 3) + 1
    const lenSample = (lengths & 3) + 1
    const skipTail = lenTraf + lenTrun + lenSample
    const entrySize = (version === 1 ? 16 : 8) + skipTail
    let pos = p + 16
    if (pos + count * entrySize > b.end) return null

    const entries: Array<{ timeTicks: number; offset: number }> = []
    for (let i = 0; i < count; i++) {
      const timeTicks = version === 1 ? readU64(mfraBuf, pos) : mfraBuf.readUInt32BE(pos)
      const offset = version === 1 ? readU64(mfraBuf, pos + 8) : mfraBuf.readUInt32BE(pos + 4)
      entries.push({ timeTicks, offset })
      pos += entrySize
    }
    return entries
  }
  return null
}

/** Extracts the total duration (in video track ticks) of the `videoTrackId` samples inside one `moof`. */
export function parseMoofDurationTicks(
  moofSlice: Buffer,
  videoTrackId: number,
  trexDefaultDuration: number
): number {
  const moof = findBox(moofSlice, 0, moofSlice.length, 'moof')
  if (!moof) return 0

  let total = 0
  for (const traf of iterBoxes(moofSlice, moof.start + moof.headerSize, moof.end)) {
    if (traf.type !== 'traf') continue
    const tStart = traf.start + traf.headerSize
    const tfhd = findBox(moofSlice, tStart, traf.end, 'tfhd')
    if (!tfhd) continue

    const fP = tfhd.start + tfhd.headerSize
    if (fP + 8 > tfhd.end) continue
    const tfFlags = (moofSlice[fP + 1] << 16) | (moofSlice[fP + 2] << 8) | moofSlice[fP + 3]
    const trackId = moofSlice.readUInt32BE(fP + 4)
    if (trackId !== videoTrackId) continue

    let cur = fP + 8
    if (tfFlags & 0x000001) cur += 8 // base-data-offset
    if (tfFlags & 0x000002) cur += 4 // sample-description-index
    let defDur = trexDefaultDuration
    if (tfFlags & 0x000008) {
      if (cur + 4 <= tfhd.end) defDur = moofSlice.readUInt32BE(cur)
      cur += 4
    }

    for (const trun of iterBoxes(moofSlice, tStart, traf.end)) {
      if (trun.type !== 'trun') continue
      const rP = trun.start + trun.headerSize
      if (rP + 8 > trun.end) continue
      const trFlags = (moofSlice[rP + 1] << 16) | (moofSlice[rP + 2] << 8) | moofSlice[rP + 3]
      const sampleCount = moofSlice.readUInt32BE(rP + 4)
      let pos = rP + 8
      if (trFlags & 0x000001) pos += 4 // data-offset
      if (trFlags & 0x000004) pos += 4 // first-sample-flags
      const hasDur = (trFlags & 0x000100) !== 0
      const hasSize = (trFlags & 0x000200) !== 0
      const hasFlags = (trFlags & 0x000400) !== 0
      const hasCto = (trFlags & 0x000800) !== 0

      if (!hasDur) {
        total += sampleCount * defDur
        continue
      }
      const stride = (hasDur ? 4 : 0) + (hasSize ? 4 : 0) + (hasFlags ? 4 : 0) + (hasCto ? 4 : 0)
      if (pos + sampleCount * stride > trun.end) continue
      for (let i = 0; i < sampleCount; i++) {
        total += moofSlice.readUInt32BE(pos)
        pos += stride
      }
    }
  }
  return total
}

/**
 * Inspects a `moof` box slice to determine whether the first video sample of `videoTrackId`
 * is a random-access sync sample (IDR keyframe, ISO/IEC 14496-12 `sample_is_non_sync_sample == 0`).
 * Returns `null` if the `moof` header or video `traf` is incomplete/unparseable.
 */
export function isMoofVideoKeyframe(
  moofSlice: Buffer,
  videoTrackId: number,
  trexDefaultSampleFlags: number
): boolean | null {
  const moof = findBox(moofSlice, 0, moofSlice.length, 'moof')
  if (!moof) return null

  for (const traf of iterBoxes(moofSlice, moof.start + moof.headerSize, moof.end)) {
    if (traf.type !== 'traf') continue
    const tStart = traf.start + traf.headerSize
    const tfhd = findBox(moofSlice, tStart, traf.end, 'tfhd')
    if (!tfhd) continue

    const fP = tfhd.start + tfhd.headerSize
    if (fP + 8 > tfhd.end) continue
    const tfFlags = (moofSlice[fP + 1] << 16) | (moofSlice[fP + 2] << 8) | moofSlice[fP + 3]
    const trackId = moofSlice.readUInt32BE(fP + 4)
    if (trackId !== videoTrackId) continue

    let cur = fP + 8
    if (tfFlags & 0x000001) cur += 8 // base-data-offset
    if (tfFlags & 0x000002) cur += 4 // sample-description-index
    if (tfFlags & 0x000008) cur += 4 // default-sample-duration
    if (tfFlags & 0x000010) cur += 4 // default-sample-size
    let defaultFlags = trexDefaultSampleFlags
    if (tfFlags & 0x000020) {
      if (cur + 4 <= tfhd.end) defaultFlags = moofSlice.readUInt32BE(cur)
      cur += 4
    }

    const trun = findBox(moofSlice, tStart, traf.end, 'trun')
    if (!trun) return null
    const rP = trun.start + trun.headerSize
    if (rP + 8 > trun.end) return null
    const trFlags = (moofSlice[rP + 1] << 16) | (moofSlice[rP + 2] << 8) | moofSlice[rP + 3]
    const sampleCount = moofSlice.readUInt32BE(rP + 4)
    if (sampleCount === 0) return false

    let pos = rP + 8
    if (trFlags & 0x000001) pos += 4 // data-offset
    let firstFlags = defaultFlags
    if (trFlags & 0x000004) {
      // first-sample-flags-present
      if (pos + 4 > trun.end) return null
      firstFlags = moofSlice.readUInt32BE(pos)
    } else if (trFlags & 0x000400) {
      // per-sample sample-flags-present: skip optional duration & size of sample 0
      if (trFlags & 0x000100) pos += 4
      if (trFlags & 0x000200) pos += 4
      if (pos + 4 > trun.end) return null
      firstFlags = moofSlice.readUInt32BE(pos)
    }

    // ISO 14496-12 §8.8.3.1: bit 16 (0x00010000) is `sample_is_non_sync_sample`.
    return (firstFlags & 0x00010000) === 0
  }
  return null
}

export interface OfflineFmp4IndexMeta {
  index: OfflineFmp4Index
  videoTrackId: number
  trexDefaultSampleFlags: number
}

const MAX_KEYFRAME_LOOKBACK = 20
const KEYFRAME_MOOF_READ = 8 * 1024

/**
 * Walks backwards from `targetIdx` reading only the tiny `moof` header of each fragment until
 * it finds the nearest preceding IDR keyframe fragment, so MSE resume/seek never starts mid-GOP.
 */
export async function findKeyframeFragmentIndex(
  meta: OfflineFmp4IndexMeta,
  targetIdx: number,
  readRange: (start: number, end: number) => Promise<Buffer>,
  syncCache?: Map<number, boolean>
): Promise<number> {
  const frags = meta.index.fragments
  if (frags.length === 0) return 0
  const clamped = Math.max(0, Math.min(frags.length - 1, Math.floor(targetIdx)))
  if (clamped === 0) return 0

  const floor = Math.max(0, clamped - MAX_KEYFRAME_LOOKBACK)
  for (let i = clamped; i >= floor; i--) {
    let isKf = syncCache?.get(i)
    if (isKf === undefined) {
      const f = frags[i]
      const sliceEnd = Math.min(f.e, f.s + KEYFRAME_MOOF_READ - 1)
      const hdr = await readRange(f.s, sliceEnd)
      const parsed = isMoofVideoKeyframe(hdr, meta.videoTrackId, meta.trexDefaultSampleFlags)
      if (parsed === null) continue
      isKf = parsed
      syncCache?.set(i, isKf)
    }
    if (isKf) return i
  }
  return clamped
}

export async function readOfflineFmp4IndexWithMeta(
  plaintextSize: number,
  readRange: (start: number, end: number) => Promise<Buffer>
): Promise<OfflineFmp4IndexMeta | null> {
  if (plaintextSize < 64) return null

  const initBuf = await readRange(0, Math.min(plaintextSize - 1, MAX_INIT_READ - 1))
  const moov = parseMoovInit(initBuf)
  if (!moov || moov.initEnd >= plaintextSize) return null

  const tail16 = await readRange(plaintextSize - 16, plaintextSize - 1)
  const mfraSize = parseMfroSize(tail16)
  if (!mfraSize || mfraSize >= plaintextSize - moov.initEnd) return null

  const mfraStart = plaintextSize - mfraSize
  const mfraBuf = await readRange(mfraStart, plaintextSize - 1)
  const entries = parseTfraEntries(mfraBuf, moov.videoTrackId)
  if (!entries || entries.length === 0) return null

  // Deduplicate identical offsets and ensure strictly monotonic fragment byte ranges.
  const fragments: OfflineFmp4Fragment[] = []
  for (let i = 0; i < entries.length; i++) {
    const cur = entries[i]
    if (cur.offset < moov.initEnd || cur.offset >= mfraStart) return null
    if (fragments.length > 0) {
      const prev = fragments[fragments.length - 1]
      if (cur.offset === prev.s) continue
      if (cur.offset < prev.s) return null
      prev.e = cur.offset - 1
    }
    fragments.push({
      t: cur.timeTicks / moov.videoTimescale,
      s: cur.offset,
      e: mfraStart - 1
    })
  }
  if (fragments.length === 0) return null
  // Include any leading audio-only moof placed between moov.end and the first video moof.
  if (fragments[0].s > moov.initEnd) {
    fragments[0].s = moov.initEnd
  }

  const last = fragments[fragments.length - 1]
  const lastMoofSlice = await readRange(last.s, Math.min(last.e, last.s + MAX_LAST_MOOF_READ - 1))
  const lastDurTicks = parseMoofDurationTicks(lastMoofSlice, moov.videoTrackId, moov.defaultSampleDuration)
  const lastDurSec =
    lastDurTicks > 0
      ? lastDurTicks / moov.videoTimescale
      : fragments.length >= 2
        ? Math.max(0.5, last.t - fragments[fragments.length - 2].t)
        : 1

  const duration = last.t + lastDurSec
  if (!Number.isFinite(duration) || duration <= 0) return null

  return {
    index: {
      mime: moov.mime,
      initEnd: moov.initEnd,
      duration,
      fragments
    },
    videoTrackId: moov.videoTrackId,
    trexDefaultSampleFlags: moov.defaultSampleFlags
  }
}

export async function readOfflineFmp4Index(
  plaintextSize: number,
  readRange: (start: number, end: number) => Promise<Buffer>
): Promise<OfflineFmp4Index | null> {
  const res = await readOfflineFmp4IndexWithMeta(plaintextSize, readRange)
  return res ? res.index : null
}
