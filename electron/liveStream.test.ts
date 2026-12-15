import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { on: () => {} },
  ipcMain: { handle: () => {} }
}))

import crypto from 'node:crypto'
import { CdvsStreamDecrypter, CdvsStreamEncrypter, LiveFmp4Broadcaster } from './liveStream'

function mp4Box(type: string, payload: Buffer): Buffer {
  const hdr = Buffer.alloc(8)
  hdr.writeUInt32BE(8 + payload.length, 0)
  hdr.write(type, 4, 4, 'ascii')
  return Buffer.concat([hdr, payload])
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const c of stream) {
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
  }
  return Buffer.concat(chunks)
}

describe('LiveFmp4Broadcaster', () => {
  it('parses init + fragments across arbitrary chunk splits and replays ring buffer to late joiners', async () => {
    const b = new LiveFmp4Broadcaster({ maxFragments: 2, maxRingBytes: 1024 * 1024 })
    const primary = b.subscribe(true)
    const primaryDone = readAll(primary)

    const ftyp = mp4Box('ftyp', Buffer.from('isom0000'))
    const moov = mp4Box('moov', Buffer.from('init-track-data'))
    const frag1 = Buffer.concat([mp4Box('moof', Buffer.from('f1')), mp4Box('mdat', Buffer.from('AAAA'))])
    const frag2 = Buffer.concat([mp4Box('moof', Buffer.from('f2')), mp4Box('mdat', Buffer.from('BBBB'))])
    const frag3 = Buffer.concat([mp4Box('moof', Buffer.from('f3')), mp4Box('mdat', Buffer.from('CCCC'))])

    // Feed init + frag1 + frag2 in tiny 7-byte slices to stress box framing.
    const prefix = Buffer.concat([ftyp, moov, frag1, frag2])
    for (let i = 0; i < prefix.length; i += 7) {
      b.push(prefix.subarray(i, Math.min(i + 7, prefix.length)))
    }
    expect(b.hasInit).toBe(true)
    expect(b.bufferedFragments).toBe(2)

    // Feed frag3 -> frag1 evicted from ring (maxFragments = 2).
    b.push(frag3)
    expect(b.bufferedFragments).toBe(2)

    // Late LAN guest joins after frag3: should receive ftyp+moov + frag2 + frag3, plus any future frag4.
    const lateGuest = b.subscribe(false)
    const lateDone = readAll(lateGuest)

    const frag4 = Buffer.concat([mp4Box('moof', Buffer.from('f4')), mp4Box('mdat', Buffer.from('DDDD'))])
    b.push(frag4)
    b.end()

    const [pBytes, gBytes] = await Promise.all([primaryDone, lateDone])
    expect(pBytes.equals(Buffer.concat([ftyp, moov, frag1, frag2, frag3, frag4]))).toBe(true)
    expect(gBytes.equals(Buffer.concat([ftyp, moov, frag2, frag3, frag4]))).toBe(true)
  })

  it('evicts a stalled LAN guest without pausing the source or disrupting healthy subscribers', async () => {
    const paused = vi.fn()
    const b = new LiveFmp4Broadcaster({
      maxFragments: 4,
      maxRingBytes: 1024 * 1024,
      maxSubscriberBacklog: 64,
      onPauseSource: paused
    })

    const ftyp = mp4Box('ftyp', Buffer.from('iso5'))
    const moov = mp4Box('moov', Buffer.from('mv'))
    b.push(Buffer.concat([ftyp, moov]))

    // Keep `healthy` actively draining while `stalled` never reads.
    const healthy = b.subscribe(false)
    const healthyChunks: Buffer[] = []
    healthy.on('data', (c: Buffer) => healthyChunks.push(Buffer.from(c)))
    const healthyEnded = new Promise<void>((resolve) => healthy.once('end', () => resolve()))

    const stalled = b.subscribe(false)
    const stalledErr = new Promise<Error | null>((resolve) => {
      stalled.once('error', (err) => resolve(err))
      stalled.once('end', () => resolve(null))
    })

    // Never read from `stalled` so its unread backlog fills past 64 bytes while `healthy` drains between ticks.
    const bigFrag = Buffer.concat([mp4Box('moof', Buffer.alloc(16, 1)), mp4Box('mdat', Buffer.alloc(128, 2))])
    b.push(bigFrag)
    await new Promise((r) => setImmediate(r))
    b.push(bigFrag)
    b.end()

    const [err] = await Promise.all([stalledErr, healthyEnded])
    expect(err?.message).toMatch(/too slow/i)
    expect(paused).not.toHaveBeenCalled()
    expect(Buffer.concat(healthyChunks).equals(Buffer.concat([ftyp, moov, bigFrag, bigFrag]))).toBe(true)
  })

  it('encrypts and verifies CDVS frames end-to-end and rejects tampered ciphertext or wrong keys', async () => {
    const key = crypto.randomBytes(32)
    const wrongKey = crypto.randomBytes(32)
    const enc = new CdvsStreamEncrypter(key)

    const p0 = Buffer.from('ftypisom0000moovinit')
    const p1 = Buffer.from('moof0001mdatsecret-payload')
    const wire = Buffer.concat([enc.header(), enc.sealFrame(p0), enc.sealFrame(p1)])
    expect(wire.subarray(0, 4).toString('ascii')).toBe('CDVS')
    expect(wire.includes(p0)).toBe(false)
    expect(wire.includes(p1)).toBe(false)

    // Round-trip across arbitrary 5-byte chunks.
    const out: Buffer[] = []
    let decErr: Error | null = null
    const dec = new CdvsStreamDecrypter(
      key,
      (pt) => out.push(pt),
      (err) => {
        decErr = err
      }
    )
    for (let i = 0; i < wire.length; i += 5) {
      dec.push(wire.subarray(i, Math.min(i + 5, wire.length)))
    }
    expect(decErr).toBeNull()
    expect(Buffer.concat(out).equals(Buffer.concat([p0, p1]))).toBe(true)

    // Wrong key must fail authentication.
    let wrongErr: Error | null = null
    const decWrong = new CdvsStreamDecrypter(
      wrongKey,
      () => {},
      (err) => {
        wrongErr = err
      }
    )
    decWrong.push(wire)
    expect(wrongErr).not.toBeNull()

    // Single-bit flip in ciphertext must fail authentication.
    const tampered = Buffer.from(wire)
    tampered[25] ^= 0x01
    let tamperErr: Error | null = null
    const decTamper = new CdvsStreamDecrypter(
      key,
      () => {},
      (err) => {
        tamperErr = err
      }
    )
    decTamper.push(tampered)
    expect(tamperErr).not.toBeNull()
  })
})
