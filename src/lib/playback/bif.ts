// Crunchyroll's seek-preview thumbnails come as a BIF (Roku's trick-play file): a 64-byte header, an index of
// (frame number, byte offset) pairs and the JPEGs back to back. All numbers are little-endian uint32s.

export interface BifIndex {
  /** One entry per picture: when it starts (seconds) and where its JPEG sits in the file. */
  frames: { at: number; start: number; end: number }[]
}

const MAGIC = [0x89, 0x42, 0x49, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]

/** Reads a BIF's index; null for anything that isn't a well-formed one (it comes over the network). */
export function parseBif(bytes: Uint8Array): BifIndex | null {
  if (bytes.byteLength < 72 || MAGIC.some((b, i) => bytes[i] !== b)) return null
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = view.getUint32(12, true)
  const unitMs = view.getUint32(16, true) || 1000 // 0 means the spec's default of one second
  const dataStart = 64 + (count + 1) * 8
  if (count === 0 || count > 100_000 || dataStart > bytes.byteLength) return null
  const frames: BifIndex['frames'] = []
  for (let i = 0; i < count; i++) {
    const at = (view.getUint32(64 + i * 8, true) * unitMs) / 1000
    const start = view.getUint32(68 + i * 8, true)
    const end = view.getUint32(76 + i * 8, true) // the next entry's offset (the last entry marks the file's end)
    if (start < dataStart || end <= start || end > bytes.byteLength) return null
    if (i > 0 && at < frames[i - 1].at) return null
    frames.push({ at, start, end })
  }
  return { frames }
}

/** The picture to show at `seconds`: the last one starting at or before it. */
export function frameAt(index: BifIndex, seconds: number): number {
  const f = index.frames
  let lo = 0
  let hi = f.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (f[mid].at <= seconds) lo = mid
    else hi = mid - 1
  }
  return lo
}
