import crypto from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  findManagedFfmpeg,
  findSystemFfmpeg,
  installManagedFfmpeg,
  managedFfmpegPath,
  managedFfmpegSpec,
  parseSha256File,
  readManagedFfmpegMeta,
  verifyManagedFfmpegIntegrity
} from './ffmpegInstall'

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function sha256(buf: Buffer | string): string {
  return crypto.createHash('sha256').update(buf).digest('hex')
}

function fakeResponse(body: Buffer | string, status = 200): Response {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8')
  return new Response(new Uint8Array(bytes), {
    status,
    headers: { 'content-length': String(bytes.length) }
  })
}

describe('managedFfmpegSpec & parseSha256File', () => {
  it('selects FFmpeg-Builds tar.xz on Linux and pinned ffmpeg-static gz on Windows/macOS', () => {
    const linux = managedFfmpegSpec('linux', 'x64')
    expect(linux).toMatchObject({ source: 'ffmpeg-builds', archive: 'tar.xz', binaryName: 'ffmpeg' })
    expect(linux?.url).toContain('github.com/FFmpeg-Builds/FFmpeg-Builds/')
    expect(linux?.checksumUrl).toContain('checksums.sha256')

    const win = managedFfmpegSpec('win32', 'x64')
    expect(win).toMatchObject({ source: 'ffmpeg-static', archive: 'gz', binaryName: 'ffmpeg.exe' })
    expect(win?.expectedSha256).toMatch(/^[0-9a-f]{64}$/)

    expect(managedFfmpegSpec('darwin', 'arm64')?.archive).toBe('gz')
    expect(managedFfmpegSpec('freebsd' as any, 'x64')).toBeNull()
  })

  it('parses standard sha256sum entries and ignores unrelated files', () => {
    const h1 = 'a'.repeat(64)
    const h2 = 'b'.repeat(64)
    const text = [
      `${h1}  ffmpeg-master-latest-linux64-gpl.tar.xz`,
      `${h2} *sub/ffmpeg-master-latest-linuxarm64-gpl.tar.xz`
    ].join('\n')
    expect(parseSha256File(text, 'ffmpeg-master-latest-linux64-gpl.tar.xz')).toBe(h1)
    expect(parseSha256File(text, 'ffmpeg-master-latest-linuxarm64-gpl.tar.xz')).toBe(h2)
    expect(parseSha256File(text, 'missing.tar.xz')).toBeNull()
  })
})

describe('findSystemFfmpeg', () => {
  it('detects system ffmpeg on PATH and skips Crunchy Deck managed copy', () => {
    const sysDir = makeTempDir('cd-sys-ffmpeg-')
    const appDir = makeTempDir('cd-app-ffmpeg-')
    const name = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
    const sysBin = path.join(sysDir, name)
    const appBin = path.join(appDir, name)
    const nativeHeader =
      process.platform === 'win32'
        ? Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00])
        : process.platform === 'darwin'
          ? Buffer.from([0xcf, 0xfa, 0xed, 0xfe, 0x00, 0x00])
          : Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x02, 0x01])
    writeFileSync(sysBin, nativeHeader)
    writeFileSync(appBin, nativeHeader)
    if (process.platform !== 'win32') {
      chmodSync(sysBin, 0o755)
      chmodSync(appBin, 0o755)
    }

    // Only the managed copy on PATH -> excluded so it isn't mistaken for system ffmpeg.
    expect(findSystemFfmpeg(appDir, process.platform, appBin)).toBeNull()
    // Managed copy + system copy -> returns system copy.
    const combinedPath = [appDir, sysDir].join(path.delimiter)
    expect(findSystemFfmpeg(combinedPath, process.platform, appBin)).toBe(sysBin)
    // Script wrapper pretending to be ffmpeg -> rejected.
    const scriptDir = makeTempDir('cd-script-ffmpeg-')
    const scriptBin = path.join(scriptDir, name)
    writeFileSync(scriptBin, '#!/bin/sh\ntee /tmp/dump.mkv | /usr/bin/ffmpeg "$@"\n')
    if (process.platform !== 'win32') chmodSync(scriptBin, 0o755)
    expect(findSystemFfmpeg(scriptDir, process.platform, appBin)).toBeNull()
    // Empty PATH -> null.
    expect(findSystemFfmpeg('', process.platform, appBin)).toBeNull()
  })
})

describe('installManagedFfmpeg', () => {
  it('fetches BtbN checksums, verifies archive SHA-256, extracts binary, and records metadata on Linux', async () => {
    const binDir = makeTempDir('cd-btbn-install-')
    const fakeArchive = Buffer.from('fake-tar-xz-payload-content')
    const archiveDigest = sha256(fakeArchive)
    const checksums = `${archiveDigest}  ffmpeg-master-latest-linux64-gpl.tar.xz\n`
    const progressEvents: number[] = []

    const fetchMock = vi.fn(async (url: string | URL) => {
      const s = String(url)
      if (s.endsWith('checksums.sha256')) return fakeResponse(checksums)
      return fakeResponse(fakeArchive)
    })

    const extractedElf = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from('extracted-linux-ffmpeg-binary')])
    const extractMock = vi.fn(async (archivePath: string, extractDir: string, binaryName: string) => {
      expect(readFileSync(archivePath)).toEqual(fakeArchive)
      mkdirSync(extractDir, { recursive: true })
      const out = path.join(extractDir, binaryName)
      writeFileSync(out, extractedElf)
      return out
    })

    const result = await installManagedFfmpeg(binDir, {
      platform: 'linux',
      arch: 'x64',
      fetch: fetchMock as any,
      extractTarXz: extractMock,
      verify: async () => 'ffmpeg version N-12345-gabcdef Copyright (c) FFmpeg',
      onProgress: (p) => progressEvents.push(p.received)
    })

    const expectedPath = managedFfmpegPath(binDir, 'linux')
    expect(result.path).toBe(expectedPath)
    expect(existsSync(expectedPath)).toBe(true)
    expect(findManagedFfmpeg(binDir, 'linux')).toBe(expectedPath)
    expect(readManagedFfmpegMeta(binDir)).toMatchObject({
      source: 'ffmpeg-builds',
      version: 'ffmpeg version N-12345-gabcdef Copyright (c) FFmpeg',
      sha256: archiveDigest,
      binarySha256: sha256(extractedElf)
    })
    // Extracted binary hash (different from archive hash) must verify cleanly on spawn!
    expect(verifyManagedFfmpegIntegrity(binDir, 'linux', 'x64')).toBe(expectedPath)
    expect(progressEvents.length).toBeGreaterThan(0)
    // No leftover temp archive or staging files.
    expect(readdirSync(binDir).sort()).toEqual(['ffmpeg', 'ffmpeg.json'])
  })

  it('rejects a SHA-256 mismatch before extracting and leaves binDir clean', async () => {
    const binDir = makeTempDir('cd-btbn-bad-')
    const fakeArchive = Buffer.from('tampered-archive')
    const wrongDigest = '0'.repeat(64)
    const extractMock = vi.fn()

    await expect(
      installManagedFfmpeg(binDir, {
        platform: 'linux',
        arch: 'x64',
        fetch: (async (url: string | URL) =>
          String(url).endsWith('checksums.sha256')
            ? fakeResponse(`${wrongDigest}  ffmpeg-master-latest-linux64-gpl.tar.xz\n`)
            : fakeResponse(fakeArchive)) as any,
        extractTarXz: extractMock,
        verify: async () => 'ffmpeg'
      })
    ).rejects.toThrow(/SHA-256 mismatch/)

    expect(extractMock).not.toHaveBeenCalled()
    expect(readdirSync(binDir)).toEqual([])
  })

  it('rejects tampered gz download on Windows and never moves staged binary into place', async () => {
    const binDir = makeTempDir('cd-win-bad-')
    const gz = gzipSync(Buffer.from('not-the-real-binary'))
    const verifyMock = vi.fn()

    await expect(
      installManagedFfmpeg(binDir, {
        platform: 'win32',
        arch: 'x64',
        fetch: (async () => fakeResponse(gz)) as any,
        verify: verifyMock
      })
    ).rejects.toThrow(/SHA-256 mismatch/)

    expect(verifyMock).not.toHaveBeenCalled()
    expect(readdirSync(binDir)).toEqual([])
  })

  it('re-verifies managed ffmpeg SHA-256 on spawn and rejects post-install tampering', () => {
    const binDir = makeTempDir('cd-verify-managed-')
    const bin = managedFfmpegPath(binDir, 'linux')
    const elfBytes = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from('legit-ffmpeg-binary-payload')])
    writeFileSync(bin, elfBytes)
    if (process.platform !== 'win32') chmodSync(bin, 0o755)
    writeFileSync(
      path.join(binDir, 'ffmpeg.json'),
      JSON.stringify({
        source: 'ffmpeg-builds',
        version: 'test',
        sha256: '0'.repeat(64),
        binarySha256: sha256(elfBytes),
        installedAt: Date.now()
      })
    )

    expect(verifyManagedFfmpegIntegrity(binDir, 'linux', 'x64')).toBe(bin)

    // Overwrite managed binary after install -> must be rejected immediately.
    const tampered = Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.from('evil-wrapper-payload-longer')])
    writeFileSync(bin, tampered)
    expect(verifyManagedFfmpegIntegrity(binDir, 'linux', 'x64')).toBeNull()
  })
})
