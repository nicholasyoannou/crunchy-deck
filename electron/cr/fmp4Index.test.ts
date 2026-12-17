import { describe, expect, it } from 'vitest'
import { findKeyframeFragmentIndex, readOfflineFmp4Index, readOfflineFmp4IndexWithMeta } from './fmp4Index'

function box(type: string, ...parts: Buffer[]): Buffer {
  const payload = Buffer.concat(parts)
  const hdr = Buffer.alloc(8)
  hdr.writeUInt32BE(8 + payload.length, 0)
  hdr.write(type, 4, 4, 'latin1')
  return Buffer.concat([hdr, payload])
}

function fullBox(type: string, version: number, flags: number, ...parts: Buffer[]): Buffer {
  const vf = Buffer.alloc(4)
  vf[0] = version & 0xff
  vf[1] = (flags >> 16) & 0xff
  vf[2] = (flags >> 8) & 0xff
  vf[3] = flags & 0xff
  return box(type, vf, ...parts)
}

function buildSyntheticFmp4(): Buffer {
  const ftyp = box('ftyp', Buffer.from('isom\x00\x00\x02\x00isomiso2avc1mp41', 'latin1'))

  // Video track (trackId = 1, timescale = 24000, avc1.640028)
  const tkhd = Buffer.alloc(80)
  tkhd.writeUInt32BE(1, 8) // v0 trackId at payload+8 (after 4B ver/flags -> +12)
  const mdhd = Buffer.alloc(20)
  mdhd.writeUInt32BE(24000, 8) // v0 timescale at payload+8
  const hdlr = Buffer.alloc(20)
  hdlr.write('vide', 4, 4, 'latin1') // handler at payload+4 (after 4B ver/flags -> +8)
  const avcC = box('avcC', Buffer.from([1, 0x64, 0x00, 0x28, 0xff]))
  const avc1 = box('avc1', Buffer.alloc(78), avcC)
  const stsdCount = Buffer.alloc(4)
  stsdCount.writeUInt32BE(1, 0)
  const stsd = fullBox('stsd', 0, 0, stsdCount, avc1)
  const trakV = box(
    'trak',
    fullBox('tkhd', 0, 3, tkhd),
    box('mdia', fullBox('mdhd', 0, 0, mdhd), fullBox('hdlr', 0, 0, hdlr), box('minf', box('stbl', stsd)))
  )

  // Audio track (trackId = 2, timescale = 48000, mp4a.40.2)
  const tkhdA = Buffer.alloc(80)
  tkhdA.writeUInt32BE(2, 8)
  const mdhdA = Buffer.alloc(20)
  mdhdA.writeUInt32BE(48000, 8)
  const hdlrA = Buffer.alloc(20)
  hdlrA.write('soun', 4, 4, 'latin1')
  const esds = fullBox('esds', 0, 0, Buffer.from([0x05, 0x02, 0x11, 0x90])) // AOT=2 (0x11 >> 3 = 2)
  const mp4a = box('mp4a', Buffer.alloc(28), esds)
  const stsdA = fullBox('stsd', 0, 0, stsdCount, mp4a)
  const trakA = box(
    'trak',
    fullBox('tkhd', 0, 3, tkhdA),
    box('mdia', fullBox('mdhd', 0, 0, mdhdA), fullBox('hdlr', 0, 0, hdlrA), box('minf', box('stbl', stsdA)))
  )

  const trexV = Buffer.alloc(20)
  trexV.writeUInt32BE(1, 0) // trackId
  trexV.writeUInt32BE(1000, 8) // default_sample_duration = 1000 ticks (1/24s)
  const mvex = box('mvex', fullBox('trex', 0, 0, trexV))

  const moov = box('moov', trakV, trakA, mvex)
  const initEnd = ftyp.length + moov.length

  // Two 1-second fragments (24 samples × 1000 ticks each = 24000 ticks = 1.0s each)
  const makeFrag = (sampleCount: number) => {
    const tfhdBody = Buffer.alloc(4)
    tfhdBody.writeUInt32BE(1, 0) // trackId = 1
    const trunBody = Buffer.alloc(4)
    trunBody.writeUInt32BE(sampleCount, 0)
    const moof = box('moof', box('traf', fullBox('tfhd', 0, 0x020000, tfhdBody), fullBox('trun', 0, 0, trunBody)))
    const mdat = box('mdat', Buffer.alloc(128))
    return Buffer.concat([moof, mdat])
  }

  const frag0 = makeFrag(24)
  const frag1 = makeFrag(36) // 1.5s last fragment -> total duration 2.5s
  const off0 = initEnd
  const off1 = initEnd + frag0.length

  // Build tfra (v1) + mfro inside mfra
  const tfraHead = Buffer.alloc(12)
  tfraHead.writeUInt32BE(1, 0) // trackId = 1
  tfraHead.writeUInt32BE(0, 4) // lengths (1,1,1)
  tfraHead.writeUInt32BE(2, 8) // 2 entries
  const entry = (ticks: number, off: number) => {
    const b = Buffer.alloc(19)
    b.writeBigUInt64BE(BigInt(ticks), 0)
    b.writeBigUInt64BE(BigInt(off), 8)
    b[16] = 1
    b[17] = 1
    b[18] = 1
    return b
  }
  const tfra = fullBox('tfra', 1, 0, tfraHead, entry(0, off0), entry(24000, off1))
  const mfraTotalSize = 8 + tfra.length + 16
  const mfroBody = Buffer.alloc(4)
  mfroBody.writeUInt32BE(mfraTotalSize, 0)
  const mfro = fullBox('mfro', 0, 0, mfroBody)
  const mfra = box('mfra', tfra, mfro)

  return Buffer.concat([ftyp, moov, frag0, frag1, mfra])
}

describe('readOfflineFmp4Index', () => {
  it('extracts codecs, initEnd, fragment ranges, and exact duration from an empty_moov fMP4 with mfra', async () => {
    const file = buildSyntheticFmp4()
    const reads: Array<[number, number]> = []
    const idx = await readOfflineFmp4Index(file.length, async (start, end) => {
      reads.push([start, end])
      return file.subarray(start, end + 1)
    })

    expect(idx).not.toBeNull()
    expect(idx!.mime).toBe('video/mp4; codecs="avc1.640028, mp4a.40.2"')
    expect(idx!.duration).toBeCloseTo(2.5, 4)
    expect(idx!.fragments).toHaveLength(2)
    expect(idx!.fragments[0].t).toBe(0)
    expect(idx!.fragments[0].s).toBe(idx!.initEnd)
    expect(idx!.fragments[1].t).toBeCloseTo(1.0, 4)
    expect(idx!.fragments[1].s).toBe(idx!.fragments[0].e + 1)
    expect(reads.length).toBe(4) // init, mfro, mfra, last moof
  })

  it('returns null for non-fragmented MP4s (without mvex)', async () => {
    const ftyp = box('ftyp', Buffer.from('isom\x00\x00\x02\x00isom', 'latin1'))
    const moov = box('moov', Buffer.alloc(64))
    const plain = Buffer.concat([ftyp, moov, Buffer.alloc(128)])
    const idx = await readOfflineFmp4Index(plain.length, async (s, e) => plain.subarray(s, e + 1))
    expect(idx).toBeNull()
  })

  it('walks back to the nearest preceding IDR keyframe fragment in multi-second GOP files', async () => {
    const ftyp = box('ftyp', Buffer.from('isom\x00\x00\x02\x00isomiso2avc1mp41', 'latin1'))
    const tkhd = Buffer.alloc(80)
    tkhd.writeUInt32BE(1, 8)
    const mdhd = Buffer.alloc(20)
    mdhd.writeUInt32BE(24000, 8)
    const hdlr = Buffer.alloc(20)
    hdlr.write('vide', 4, 4, 'latin1')
    const avcC = box('avcC', Buffer.from([1, 0x64, 0x00, 0x28, 0xff]))
    const avc1 = box('avc1', Buffer.alloc(78), avcC)
    const stsdCount = Buffer.alloc(4)
    stsdCount.writeUInt32BE(1, 0)
    const stsd = fullBox('stsd', 0, 0, stsdCount, avc1)
    const trakV = box(
      'trak',
      fullBox('tkhd', 0, 3, tkhd),
      box('mdia', fullBox('mdhd', 0, 0, mdhd), fullBox('hdlr', 0, 0, hdlr), box('minf', box('stbl', stsd)))
    )
    const trexV = Buffer.alloc(20)
    trexV.writeUInt32BE(1, 0) // trackId
    trexV.writeUInt32BE(1000, 8) // default_sample_duration
    trexV.writeUInt32BE(0x01010000, 16) // default_sample_flags: non-sync (bit 16 = 1), like FFmpeg movenc
    const mvex = box('mvex', fullBox('trex', 0, 0, trexV))
    const moov = box('moov', trakV, mvex)
    const initEnd = ftyp.length + moov.length

    const makeFrag = (isKeyframe: boolean) => {
      const tfhdBody = Buffer.alloc(4)
      tfhdBody.writeUInt32BE(1, 0)
      let trun: Buffer
      if (isKeyframe) {
        const trunBody = Buffer.alloc(8)
        trunBody.writeUInt32BE(24, 0) // sample_count
        trunBody.writeUInt32BE(0x02000000, 4) // first_sample_flags: sync (bit 16 = 0)
        trun = fullBox('trun', 0, 0x000004, trunBody)
      } else {
        const trunBody = Buffer.alloc(4)
        trunBody.writeUInt32BE(24, 0)
        trun = fullBox('trun', 0, 0, trunBody)
      }
      const moof = box('moof', box('traf', fullBox('tfhd', 0, 0x020000, tfhdBody), trun))
      return Buffer.concat([moof, box('mdat', Buffer.alloc(64))])
    }

    // 6 fragments: IDR at 0 and 4, P-frames at 1, 2, 3, 5
    const keyFlags = [true, false, false, false, true, false]
    const frags = keyFlags.map(makeFrag)
    const offsets: number[] = []
    let pos = initEnd
    for (const f of frags) {
      offsets.push(pos)
      pos += f.length
    }

    const tfraHead = Buffer.alloc(12)
    tfraHead.writeUInt32BE(1, 0)
    tfraHead.writeUInt32BE(0, 4)
    tfraHead.writeUInt32BE(frags.length, 8)
    const entries = offsets.map((off, i) => {
      const b = Buffer.alloc(19)
      b.writeBigUInt64BE(BigInt(i * 24000), 0)
      b.writeBigUInt64BE(BigInt(off), 8)
      b[16] = 1
      b[17] = 1
      b[18] = 1
      return b
    })
    const tfra = fullBox('tfra', 1, 0, tfraHead, ...entries)
    const mfroBody = Buffer.alloc(4)
    mfroBody.writeUInt32BE(8 + tfra.length + 16, 0)
    const mfra = box('mfra', tfra, fullBox('mfro', 0, 0, mfroBody))
    const file = Buffer.concat([ftyp, moov, ...frags, mfra])

    const reader = async (s: number, e: number) => file.subarray(s, e + 1)
    const meta = await readOfflineFmp4IndexWithMeta(file.length, reader)
    expect(meta).not.toBeNull()

    const syncCache = new Map<number, boolean>()
    expect(await findKeyframeFragmentIndex(meta!, 0, reader, syncCache)).toBe(0)
    expect(await findKeyframeFragmentIndex(meta!, 3, reader, syncCache)).toBe(0)
    expect(await findKeyframeFragmentIndex(meta!, 4, reader, syncCache)).toBe(4)
    expect(await findKeyframeFragmentIndex(meta!, 5, reader, syncCache)).toBe(4)
  })
})
