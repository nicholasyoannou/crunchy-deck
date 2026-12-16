import { describe, expect, it } from 'vitest'
import { frameAt, parseBif } from './bif'

/** A BIF with one picture per entry in `times` (in index units of `unitMs`), each picture `size` bytes. */
function makeBif(times: number[], unitMs = 2000, size = 5): Uint8Array {
  const dataStart = 64 + (times.length + 1) * 8
  const out = new Uint8Array(dataStart + times.length * size)
  out.set([0x89, 0x42, 0x49, 0x46, 0x0d, 0x0a, 0x1a, 0x0a])
  const view = new DataView(out.buffer)
  view.setUint32(12, times.length, true)
  view.setUint32(16, unitMs, true)
  times.forEach((t, i) => {
    view.setUint32(64 + i * 8, t, true)
    view.setUint32(68 + i * 8, dataStart + i * size, true)
    out.fill(i + 1, dataStart + i * size, dataStart + (i + 1) * size)
  })
  view.setUint32(64 + times.length * 8, 0xffffffff, true)
  view.setUint32(68 + times.length * 8, out.length, true)
  return out
}

describe('seek-preview thumbnails (BIF)', () => {
  it("finds each picture's time and bytes", () => {
    const bytes = makeBif([0, 1, 2])
    const index = parseBif(bytes)!
    expect(index.frames.map((f) => f.at)).toEqual([0, 2, 4])
    const second = index.frames[1]
    expect(Array.from(bytes.subarray(second.start, second.end))).toEqual([2, 2, 2, 2, 2])
  })

  it('treats a zero interval as one second per index unit', () => {
    expect(parseBif(makeBif([0, 5], 0))!.frames.map((f) => f.at)).toEqual([0, 5])
  })

  it('shows the last picture starting at or before the skim position', () => {
    const index = parseBif(makeBif([0, 1, 2, 3]))! // pictures at 0, 2, 4 and 6s
    expect(frameAt(index, 0)).toBe(0)
    expect(frameAt(index, 3.9)).toBe(1)
    expect(frameAt(index, 4)).toBe(2)
    expect(frameAt(index, 600)).toBe(3)
    expect(frameAt(index, -1)).toBe(0)
  })

  it('refuses files that are not a well-formed BIF', () => {
    const good = makeBif([0, 1])
    const badMagic = good.slice()
    badMagic[1] = 0x00
    expect(parseBif(badMagic)).toBeNull()
    expect(parseBif(good.slice(0, 70))).toBeNull()
    const pastEnd = good.slice()
    new DataView(pastEnd.buffer).setUint32(76 + 8, pastEnd.length + 100, true) // last offset beyond the file
    expect(parseBif(pastEnd)).toBeNull()
    const hugeCount = good.slice()
    new DataView(hugeCount.buffer).setUint32(12, 5_000_000, true)
    expect(parseBif(hugeCount)).toBeNull()
    expect(parseBif(makeBif([2, 1]))).toBeNull() // pictures out of order
  })
})
