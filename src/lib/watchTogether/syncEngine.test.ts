import { describe, expect, it } from 'vitest'
import {
  ClockSync,
  computeSyncAction,
  extraMediaId,
  formatProximityPin,
  generateRoomCode,
  isCrAvatarFile,
  isPrivateLanHost,
  normalizeProximityPin,
  normalizeRoomCode,
  parseExtraMedia,
  parseJoinTarget
} from './syncEngine'

describe('Watch Together room codes', () => {
  it('generates formatted 6-char codes with at least one letter and normalizes user input', () => {
    for (let i = 0; i < 30; i++) {
      const code = generateRoomCode()
      expect(code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{3}-[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{3}$/)
      expect(code).toMatch(/[A-Z]/)
    }
    expect(normalizeRoomCode('k7m2p9')).toBe('K7M-2P9')
    expect(normalizeRoomCode(' k7m - 2p9 ')).toBe('K7M-2P9')
  })

  it('reads the join box as a 6-digit offline PIN, an alphanumeric room code, or a LAN address', () => {
    expect(parseJoinTarget('482917')).toEqual({ kind: 'pin', pin: '482917' })
    expect(parseJoinTarget(' 482 - 917 ')).toEqual({ kind: 'pin', pin: '482917' })
    expect(parseJoinTarget('012345')).toEqual({ kind: 'pin', pin: '012345' })
    expect(parseJoinTarget(' k7m2p9 ')).toEqual({ kind: 'code', code: 'K7M-2P9' })
    expect(parseJoinTarget('K7M:2P9')).toEqual({ kind: 'code', code: 'K7M-2P9' })
    expect(parseJoinTarget('192.168.1.42:48123')).toEqual({ kind: 'lan', ip: '192.168.1.42', port: 48123 })
    expect(parseJoinTarget('K7M')).toBeNull()
    expect(parseJoinTarget('')).toBeNull()
  })

  it('normalizes and formats 6-digit offline proximity PINs', () => {
    expect(normalizeProximityPin('482-917')).toBe('482917')
    expect(normalizeProximityPin('ab48 29 17 99')).toBe('482917')
    expect(formatProximityPin('482917')).toBe('482-917')
    expect(formatProximityPin('482')).toBe('482')
  })

  it('accepts only bare CR avatar filenames from other devices', () => {
    expect(isCrAvatarFile('0001-cr-white-orange.png')).toBe(true)
    expect(isCrAvatarFile('dandadan-okarun')).toBe(true)
    expect(isCrAvatarFile('https://static.crunchyroll.com/assets/avatar/170x170/x.png')).toBe(true)
    expect(isCrAvatarFile('https://static.crunchyroll.com.evil.example/x.png')).toBe(false)
    expect(isCrAvatarFile('https://evil.example/pixel.png')).toBe(false)
    expect(isCrAvatarFile('../x.png')).toBe(false)
    expect(isCrAvatarFile(null)).toBe(false)
  })
})

describe('ClockSync', () => {
  it('estimates rolling median clock offset and RTT', () => {
    const cs = new ClockSync(5)
    // Host clock is +250ms ahead of local clock, 20ms RTT
    cs.record(1000, 1260, 1260, 1020)
    cs.record(2000, 2262, 2262, 2022)
    // Outlier spike (network jitter)
    cs.record(3000, 3400, 3400, 3200)
    cs.record(4000, 4259, 4259, 4018)
    expect(Math.abs(cs.offsetMs - 250)).toBeLessThanOrEqual(3)
    expect(cs.rttMs).toBeLessThanOrEqual(25)
  })

  it('rejects asymmetric high-RTT downlink queueing spikes during LAN video streaming', () => {
    const cs = new ClockSync(9)
    // Clean low-RTT samples: true offset = +100ms, RTT = 4ms
    cs.record(1000, 1102, 1102, 1004)
    cs.record(2000, 2102, 2102, 2004)
    cs.record(3000, 3102, 3102, 3004)
    // Asymmetric downlink congestion spikes: uplink 2ms, downlink 82ms -> naive offset = +60ms
    cs.record(4000, 4102, 4102, 4084)
    cs.record(5000, 5102, 5102, 5084)
    cs.record(6000, 6102, 6102, 6084)
    // Best-RTT half keeps the 4ms samples, staying locked at +100ms instead of drifting -40ms
    expect(Math.abs(cs.offsetMs - 100)).toBeLessThanOrEqual(2)
  })
})

describe('computeSyncAction', () => {
  const base = { playing: true, position: 100, duration: 1440, sentAt: 10_000 }

  it('ignores sub-150ms drift and keeps playbackRate at 1', () => {
    const a = computeSyncAction(base, 100.95, false, 11_000, 0) // expected 101.0, drift +0.05s
    expect(a.play).toBeUndefined()
    expect(a.seekTo).toBeUndefined()
    expect(a.playbackRate).toBe(1)
  })

  it('nudges playbackRate smoothly for 150ms..1.5s drift without hard seeking', () => {
    const behind = computeSyncAction(base, 100.4, false, 11_000, 0) // expected 101.0, drift +0.6s
    expect(behind.seekTo).toBeUndefined()
    expect(behind.playbackRate).toBe(1.05)

    const ahead = computeSyncAction(base, 101.6, false, 11_000, 0) // drift -0.6s
    expect(ahead.seekTo).toBeUndefined()
    expect(ahead.playbackRate).toBe(0.95)
  })

  it('hard-seeks for >= 1.5s drift or explicit forceSeek', () => {
    const far = computeSyncAction(base, 95, false, 11_000, 0)
    expect(far.seekTo).toBeCloseTo(101, 2)
    expect(far.playbackRate).toBe(1)

    const forced = computeSyncAction({ ...base, forceSeek: true }, 100.95, false, 11_000, 0)
    expect(forced.seekTo).toBeCloseTo(101, 2)
  })

  it('toggles play/pause when paused state diverges', () => {
    const shouldPlay = computeSyncAction(base, 101, true, 11_000, 0)
    expect(shouldPlay.play).toBe(true)

    const shouldPause = computeSyncAction({ ...base, playing: false }, 100, false, 11_000, 0)
    expect(shouldPause.play).toBe(false)
    expect(shouldPause.seekTo).toBeUndefined()

    const pausedOffFrame = computeSyncAction({ ...base, playing: false }, 100.15, false, 11_000, 0)
    expect(pausedOffFrame.play).toBe(false)
    expect(pausedOffFrame.seekTo).toBeCloseTo(100, 2)
  })

  it('accepts only private LAN hosts for same-Wi-Fi room-code upgrade', () => {
    expect(isPrivateLanHost('192.168.1.50')).toBe(true)
    expect(isPrivateLanHost('10.0.0.12')).toBe(true)
    expect(isPrivateLanHost('172.20.10.4')).toBe(true)
    expect(isPrivateLanHost('169.254.1.2')).toBe(true)
    expect(isPrivateLanHost('127.0.0.1')).toBe(true)
    expect(isPrivateLanHost('fe80::1')).toBe(true)
    expect(isPrivateLanHost('8.8.8.8')).toBe(false)
    expect(isPrivateLanHost('172.32.0.1')).toBe(false)
    expect(isPrivateLanHost('example.com')).toBe(false)
    expect(isPrivateLanHost('')).toBe(false)
  })
})

describe('openings and trailers shared by the host', () => {
  it('accepts AnimeThemes and kara.moe videos and YouTube trailer ids', () => {
    const theme = parseExtraMedia({
      kind: 'theme',
      src: 'https://v.animethemes.moe/Frieren-OP1.webm',
      eyebrow: 'Opening 1',
      title: 'Yuusha',
      subtitle: 'YOASOBI'
    })
    expect(theme).toEqual({ kind: 'theme', src: 'https://v.animethemes.moe/Frieren-OP1.webm', eyebrow: 'Opening 1', title: 'Yuusha', subtitle: 'YOASOBI' })
    expect(extraMediaId(theme!)).toBe('theme:https://v.animethemes.moe/Frieren-OP1.webm')
    expect(parseExtraMedia({ kind: 'theme', src: 'https://kara.moe/hardsubs/abc-123.mp4' })).not.toBeNull()
    const trailer = parseExtraMedia({ kind: 'trailer', videoId: 'dQw4w9WgXcQ', title: 'PV', channel: 'Aniplex' })
    expect(trailer).toEqual({ kind: 'trailer', videoId: 'dQw4w9WgXcQ', title: 'PV', channel: 'Aniplex' })
    expect(extraMediaId(trailer!)).toBe('trailer:dQw4w9WgXcQ')
  })

  it('refuses untrusted hosts, traversal, wrong extensions, query/hash, or malformed ids, and sanitizes text', () => {
    expect(parseExtraMedia({ kind: 'theme', src: 'https://evil.example/x.webm' })).toBeNull()
    expect(parseExtraMedia({ kind: 'theme', src: 'http://v.animethemes.moe/x.webm' })).toBeNull()
    expect(parseExtraMedia({ kind: 'theme', src: 'https://v.animethemes.moe.evil.example/x.webm' })).toBeNull()
    expect(parseExtraMedia({ kind: 'theme', src: 'https://v.animethemes.moe/../x.webm' })).toBeNull()
    expect(parseExtraMedia({ kind: 'theme', src: 'https://kara.moe/hardsubs/../other/x.mp4' })).toBeNull()
    expect(parseExtraMedia({ kind: 'theme', src: 'https://kara.moe/hardsubs/%2e%2e/x.mp4' })).toBeNull()
    expect(parseExtraMedia({ kind: 'theme', src: 'https://v.animethemes.moe/x.webm?y=1' })).toBeNull()
    expect(parseExtraMedia({ kind: 'theme', src: 'https://v.animethemes.moe/x.webm#frag' })).toBeNull()
    expect(parseExtraMedia({ kind: 'theme', src: 'https://v.animethemes.moe:8443/x.webm' })).toBeNull()
    expect(parseExtraMedia({ kind: 'theme', src: 'https://user@v.animethemes.moe/x.webm' })).toBeNull()
    expect(parseExtraMedia({ kind: 'theme', src: 'https://v.animethemes.moe/sub/x.webm' })).toBeNull()
    expect(parseExtraMedia({ kind: 'theme', src: 'https://v.animethemes.moe/x.mp4' })).toBeNull()
    expect(parseExtraMedia({ kind: 'theme', src: 'https://kara.moe/other/x.mp4' })).toBeNull()
    expect(parseExtraMedia({ kind: 'theme', src: 'https://kara.moe/hardsubs/x.webm' })).toBeNull()
    expect(parseExtraMedia({ kind: 'trailer', videoId: 'abc"<script>' })).toBeNull()
    expect(parseExtraMedia({ kind: 'trailer', videoId: 'x'.repeat(40) })).toBeNull()
    expect(parseExtraMedia({ kind: 'episode' })).toBeNull()
    expect(parseExtraMedia('theme')).toBeNull()
    const clean = parseExtraMedia({
      kind: 'trailer',
      videoId: 'dQw4w9WgXcQ',
      title: `  \u202eFrieren\nPV\t${'x'.repeat(500)}`,
      channel: '  Aniplex\r\n '
    })
    expect(clean?.kind).toBe('trailer')
    if (clean?.kind === 'trailer') {
      expect(clean.title).toHaveLength(200)
      expect(clean.title.startsWith('FrierenPV')).toBe(true)
      expect(clean.channel).toBe('Aniplex')
    }
  })
})
