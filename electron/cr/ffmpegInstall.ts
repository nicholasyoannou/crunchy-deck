import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import {
  accessSync,
  chmodSync,
  closeSync,
  constants as fsConstants,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { createGunzip } from 'node:zlib'

// App-private FFmpeg installer used when the user's system does not already provide `ffmpeg`.
// Installed strictly under Crunchy Deck's userData directory (`<userData>/bin/ffmpeg[.exe]`) so
// Crunchy Deck controls updates and never modifies the host OS.
//
// Linux uses FFmpeg-Builds GPL builds (includes VAAPI + libx264 for Steam Deck hardware
// encoding), verified against FFmpeg-Builds' published `checksums.sha256`. Windows and macOS use
// pinned single-binary `.gz` builds from `eugeneware/ffmpeg-static` with hardcoded SHA-256 digests.

export interface ManagedFfmpegSpec {
  platformKey: string
  source: 'ffmpeg-builds' | 'ffmpeg-static'
  url: string
  checksumUrl?: string
  checksumAssetName?: string
  expectedSha256?: string
  archive: 'tar.xz' | 'gz'
  approxSizeMb: number
  binaryName: 'ffmpeg' | 'ffmpeg.exe'
  licenseName: string
  licenseUrl: string
}

export interface ManagedFfmpegMeta {
  source: 'ffmpeg-builds' | 'ffmpeg-static'
  version: string
  /** SHA-256 of the downloaded archive (`.tar.xz` or `.gz`) verified at install time. */
  sha256: string
  /** SHA-256 of the extracted executable binary on disk, re-verified before spawning. */
  binarySha256: string
  installedAt: number
}

export interface FfmpegInstallProgress {
  received: number
  total: number | null
}

const FFMPEG_BUILDS_BASE = 'https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest'
const FFMPEG_BUILDS_CHECKSUMS = `${FFMPEG_BUILDS_BASE}/checksums.sha256`
const FFMPEG_STATIC_BASE = 'https://github.com/eugeneware/ffmpeg-static/releases/download/b6.1.1'
const GPL3_URL = 'https://www.gnu.org/licenses/gpl-3.0.html'

const SPECS: Record<string, ManagedFfmpegSpec> = {
  'linux-x64': {
    platformKey: 'linux-x64',
    source: 'ffmpeg-builds',
    url: `${FFMPEG_BUILDS_BASE}/ffmpeg-master-latest-linux64-gpl.tar.xz`,
    checksumUrl: FFMPEG_BUILDS_CHECKSUMS,
    checksumAssetName: 'ffmpeg-master-latest-linux64-gpl.tar.xz',
    archive: 'tar.xz',
    approxSizeMb: 62,
    binaryName: 'ffmpeg',
    licenseName: 'GNU GPL v3',
    licenseUrl: GPL3_URL
  },
  'linux-arm64': {
    platformKey: 'linux-arm64',
    source: 'ffmpeg-builds',
    url: `${FFMPEG_BUILDS_BASE}/ffmpeg-master-latest-linuxarm64-gpl.tar.xz`,
    checksumUrl: FFMPEG_BUILDS_CHECKSUMS,
    checksumAssetName: 'ffmpeg-master-latest-linuxarm64-gpl.tar.xz',
    archive: 'tar.xz',
    approxSizeMb: 52,
    binaryName: 'ffmpeg',
    licenseName: 'GNU GPL v3',
    licenseUrl: GPL3_URL
  },
  'win32-x64': {
    platformKey: 'win32-x64',
    source: 'ffmpeg-static',
    url: `${FFMPEG_STATIC_BASE}/ffmpeg-win32-x64.gz`,
    expectedSha256: '8883a3dffbd0a16cf4ef95206ea05283f78908dbfb118f73c83f4951dcc06d77',
    archive: 'gz',
    approxSizeMb: 28,
    binaryName: 'ffmpeg.exe',
    licenseName: 'GNU GPL v3',
    licenseUrl: GPL3_URL
  },
  'darwin-arm64': {
    platformKey: 'darwin-arm64',
    source: 'ffmpeg-static',
    url: `${FFMPEG_STATIC_BASE}/ffmpeg-darwin-arm64.gz`,
    expectedSha256: '8923876afa8db5585022d7860ec7e589af192f441c56793971276d450ed3bbfa',
    archive: 'gz',
    approxSizeMb: 18,
    binaryName: 'ffmpeg',
    licenseName: 'GNU GPL v3',
    licenseUrl: GPL3_URL
  },
  'darwin-x64': {
    platformKey: 'darwin-x64',
    source: 'ffmpeg-static',
    url: `${FFMPEG_STATIC_BASE}/ffmpeg-darwin-x64.gz`,
    expectedSha256: '929b375c1182d956c51f7ac25e0b2b0411fb01f6f407aa15c9758efeb4242106',
    archive: 'gz',
    approxSizeMb: 24,
    binaryName: 'ffmpeg',
    licenseName: 'GNU GPL v3',
    licenseUrl: GPL3_URL
  }
}

export function managedFfmpegSpec(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): ManagedFfmpegSpec | null {
  return SPECS[`${platform}-${arch}`] ?? null
}

export function managedFfmpegPath(binDir: string, platform: NodeJS.Platform = process.platform): string {
  return path.join(binDir, platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')
}

export function managedFfmpegMetaPath(binDir: string): string {
  return path.join(binDir, 'ffmpeg.json')
}

/** Returns the app-private FFmpeg binary path if already installed and non-empty. */
export function findManagedFfmpeg(binDir: string, platform: NodeJS.Platform = process.platform): string | null {
  const bin = managedFfmpegPath(binDir, platform)
  try {
    const st = statSync(bin)
    if (!st.isFile() || st.size === 0) return null
    if (platform !== 'win32') accessSync(bin, fsConstants.X_OK)
    return bin
  } catch {
    return null
  }
}

let verifiedManagedCache: { bin: string; mtimeMs: number; ctimeMs: number; size: number; expected: string } | null = null

/** Re-verifies Crunchy Deck's app-private FFmpeg against its install-time extracted binary SHA-256
 *  recorded in `ffmpeg.json` before spawning, caching by `(path, mtimeMs, ctimeMs, size)`. */
export function verifyManagedFfmpegIntegrity(
  binDir: string,
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch
): string | null {
  const bin = findManagedFfmpeg(binDir, platform)
  if (!bin) return null
  if (!isNativeBinary(bin, platform)) return null
  const meta = readManagedFfmpegMeta(binDir)
  // Always compare against the extracted binary digest (not `spec.expectedSha256`, which is the
  // compressed `.gz` download archive digest).
  const expected = (meta?.binarySha256 || '').trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(expected)) return null
  try {
    const st = statSync(bin)
    const settled = Math.abs(Date.now() - st.mtimeMs) > 2000 && Math.abs(Date.now() - st.ctimeMs) > 2000
    if (
      settled &&
      verifiedManagedCache &&
      verifiedManagedCache.bin === bin &&
      verifiedManagedCache.mtimeMs === st.mtimeMs &&
      verifiedManagedCache.ctimeMs === st.ctimeMs &&
      verifiedManagedCache.size === st.size &&
      verifiedManagedCache.expected === expected
    ) {
      return bin
    }
    const actual = crypto.createHash('sha256').update(readFileSync(bin)).digest('hex')
    if (actual.length !== expected.length) return null
    if (!crypto.timingSafeEqual(Buffer.from(actual, 'utf8'), Buffer.from(expected, 'utf8'))) {
      verifiedManagedCache = null
      return null
    }
    verifiedManagedCache = settled ? { bin, mtimeMs: st.mtimeMs, ctimeMs: st.ctimeMs, size: st.size, expected } : null
    return bin
  } catch {
    return null
  }
}

export function readManagedFfmpegMeta(binDir: string): ManagedFfmpegMeta | null {
  try {
    const parsed = JSON.parse(readFileSync(managedFfmpegMetaPath(binDir), 'utf8'))
    if (parsed && typeof parsed.version === 'string' && typeof parsed.sha256 === 'string') {
      return parsed as ManagedFfmpegMeta
    }
  } catch {
    /* missing or corrupt metadata */
  }
  return null
}

function isNativeBinary(filePath: string, platform: NodeJS.Platform): boolean {
  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    const head = Buffer.alloc(4)
    if (readSync(fd, head, 0, 4, 0) < 4) return false
    if (platform === 'linux') {
      // ELF magic: 0x7f 'E' 'L' 'F' (rejects `#!` wrapper scripts).
      return head[0] === 0x7f && head[1] === 0x45 && head[2] === 0x4c && head[3] === 0x46
    }
    if (platform === 'darwin') {
      const magic = head.readUInt32BE(0)
      return (
        magic === 0xfeedface ||
        magic === 0xcefaedfe ||
        magic === 0xfeedfacf ||
        magic === 0xcffaedfe ||
        magic === 0xcafebabe ||
        magic === 0xbebafeca
      )
    }
    if (platform === 'win32') {
      // PE/MZ header: 'M' 'Z'
      return head[0] === 0x4d && head[1] === 0x5a
    }
    return true
  } catch {
    return false
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd)
      } catch {
        /* ignore */
      }
    }
  }
}

const TRUSTED_SYSTEM_FFMPEG_PATHS: Partial<Record<NodeJS.Platform, readonly string[]>> = {
  linux: ['/usr/bin/ffmpeg', '/usr/local/bin/ffmpeg'],
  darwin: ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']
}

/** Checks fixed root-owned system locations first so an unprivileged `PATH=~/fake:$PATH` wrapper
 *  cannot shadow the OS-installed FFmpeg (e.g. SteamOS read-only `/usr/bin/ffmpeg`). */
export function findTrustedSystemFfmpeg(platform: NodeJS.Platform = process.platform): string | null {
  const candidates = TRUSTED_SYSTEM_FFMPEG_PATHS[platform] ?? []
  for (const candidate of candidates) {
    try {
      const st = statSync(candidate)
      if (!st.isFile() || st.size === 0) continue
      if (platform !== 'win32') accessSync(candidate, fsConstants.X_OK)
      if (!isNativeBinary(candidate, platform)) continue
      return candidate
    } catch {
      /* try next */
    }
  }
  return null
}

/** Checks whether a usable `ffmpeg` binary is already installed on the system `PATH`,
 *  excluding Crunchy Deck's own managed copy if `excludePath` is provided. */
export function findSystemFfmpeg(
  envPath: string | undefined = process.env.PATH,
  platform: NodeJS.Platform = process.platform,
  excludePath?: string | null
): string | null {
  if (!envPath) return null
  const names = platform === 'win32' ? ['ffmpeg.exe'] : ['ffmpeg']
  const excluded = excludePath ? path.resolve(excludePath).toLowerCase() : null
  for (const rawDir of envPath.split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1')
    if (!dir) continue
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (excluded && path.resolve(candidate).toLowerCase() === excluded) continue
      try {
        const st = statSync(candidate)
        if (!st.isFile() || st.size === 0) continue
        if (platform !== 'win32') accessSync(candidate, fsConstants.X_OK)
        if (!isNativeBinary(candidate, platform)) continue
        return candidate
      } catch {
        /* not present or not executable */
      }
    }
  }
  return null
}

/** Parses a `sha256sum`-format file (`<hex>  <filename>`) and returns the digest for `assetName`. */
export function parseSha256File(text: string, assetName: string): string | null {
  const want = assetName.trim()
  for (const raw of text.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(raw.trim())
    if (!m) continue
    const file = m[2].trim()
    if (file === want || path.posix.basename(file) === want) {
      return m[1].toLowerCase()
    }
  }
  return null
}

function timingSafeHexEqual(actual: string, expected: string): boolean {
  const a = actual.trim().toLowerCase()
  const b = expected.trim().toLowerCase()
  if (a.length !== b.length || a.length !== 64) return false
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'))
}

function cleanChildEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.LD_PRELOAD
  delete env.LD_AUDIT
  return env
}

function runCommand(cmd: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true, env: cleanChildEnv(), stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (d: string) => (stdout += d))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (d: string) => (stderr = (stderr + d).slice(-4000)))
    child.on('error', reject)
    child.on('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
  })
}

function locateExtractedBinary(dir: string, binaryName: string, depth = 0): string | null {
  if (depth > 5) return null
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isFile() && entry.name === binaryName) return full
    if (entry.isDirectory()) {
      const nested = locateExtractedBinary(full, binaryName, depth + 1)
      if (nested) return nested
    }
  }
  return null
}

async function extractTarXzBinary(archivePath: string, extractDir: string, binaryName: string): Promise<string> {
  mkdirSync(extractDir, { recursive: true })
  // Try extracting only `*/bin/ffmpeg` first (GNU tar on SteamOS/Linux avoids unpacking ffprobe/ffplay).
  const targeted = await runCommand('tar', ['-xJf', archivePath, '-C', extractDir, '--wildcards', `*/bin/${binaryName}`])
  let found = targeted.code === 0 ? locateExtractedBinary(extractDir, binaryName) : null
  if (!found) {
    // Fallback for bsdtar / non-GNU tar that doesn't accept `--wildcards`.
    const full = await runCommand('tar', ['-xJf', archivePath, '-C', extractDir])
    if (full.code !== 0) {
      throw new Error(`Could not extract FFmpeg archive: ${full.stderr.trim() || `tar exited ${full.code}`}`)
    }
    found = locateExtractedBinary(extractDir, binaryName)
  }
  if (!found) throw new Error(`FFmpeg binary (${binaryName}) was not found inside the downloaded archive.`)
  return found
}

async function verifyExecutable(binPath: string): Promise<string> {
  const res = await runCommand(binPath, ['-version'])
  if (res.code !== 0) {
    throw new Error(`Downloaded FFmpeg failed to start: ${res.stderr.trim() || `exit ${res.code}`}`)
  }
  const firstLine = res.stdout.split(/\r?\n/)[0]?.trim() || 'ffmpeg'
  return firstLine
}

export interface InstallFfmpegDeps {
  fetch?: typeof fetch
  extractTarXz?: (archivePath: string, extractDir: string, binaryName: string) => Promise<string>
  verify?: (binPath: string) => Promise<string>
  onProgress?: (p: FfmpegInstallProgress) => void
  platform?: NodeJS.Platform
  arch?: string
}

/** Downloads, SHA-256 verifies, extracts, and verifies an app-private FFmpeg binary inside `binDir`. */
export async function installManagedFfmpeg(
  binDir: string,
  deps: InstallFfmpegDeps = {}
): Promise<{ path: string; meta: ManagedFfmpegMeta }> {
  const platform = deps.platform ?? process.platform
  const arch = deps.arch ?? process.arch
  const spec = managedFfmpegSpec(platform, arch)
  if (!spec) {
    throw new Error(`Automatic FFmpeg download is not available for ${platform}-${arch}.`)
  }
  const fetchFn = deps.fetch ?? globalThis.fetch

  // 1. Resolve expected SHA-256 before downloading the binary.
  let expectedSha256 = spec.expectedSha256 ?? null
  if (!expectedSha256 && spec.checksumUrl && spec.checksumAssetName) {
    const sumRes = await fetchFn(spec.checksumUrl, { signal: AbortSignal.timeout(30_000) })
    if (!sumRes.ok) throw new Error(`Could not fetch FFmpeg checksums (HTTP ${sumRes.status}).`)
    expectedSha256 = parseSha256File(await sumRes.text(), spec.checksumAssetName)
    if (!expectedSha256) {
      throw new Error(`Checksum entry for ${spec.checksumAssetName} was not found.`)
    }
  }

  mkdirSync(binDir, { recursive: true, mode: 0o700 })
  const token = crypto.randomBytes(6).toString('hex')
  const archiveTmp = path.join(binDir, `.ffmpeg-${token}.${spec.archive}`)
  const extractTmp = path.join(binDir, `.ffmpeg-extract-${token}`)
  const stagedBin = path.join(binDir, `.ffmpeg-staged-${token}${platform === 'win32' ? '.exe' : ''}`)
  const targetBin = managedFfmpegPath(binDir, platform)

  try {
    // 2. Download archive while computing its SHA-256 and reporting progress.
    const res = await fetchFn(spec.url, { signal: AbortSignal.timeout(10 * 60_000) })
    if (!res.ok || !res.body) throw new Error(`Could not download FFmpeg (HTTP ${res.status}).`)
    const totalHeader = Number(res.headers.get('content-length'))
    const total = Number.isFinite(totalHeader) && totalHeader > 0 ? totalHeader : null
    let received = 0
    let lastReport = 0
    const hash = crypto.createHash('sha256')
    const meter = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        hash.update(chunk)
        received += chunk.length
        const now = Date.now()
        if (deps.onProgress && (now - lastReport >= 150 || (total !== null && received >= total))) {
          lastReport = now
          deps.onProgress({ received, total })
        }
        cb(null, chunk)
      }
    })
    deps.onProgress?.({ received: 0, total })

    if (spec.archive === 'gz') {
      // Stream download -> hash/meter -> gunzip -> staged binary (pure Node, zero extra disk copy).
      await pipeline(Readable.fromWeb(res.body as any), meter, createGunzip(), createWriteStream(stagedBin))
    } else {
      await pipeline(Readable.fromWeb(res.body as any), meter, createWriteStream(archiveTmp))
    }

    const actualSha256 = hash.digest('hex')
    if (expectedSha256 && !timingSafeHexEqual(actualSha256, expectedSha256)) {
      throw new Error('FFmpeg download failed integrity verification (SHA-256 mismatch).')
    }

    // 3. Extract the single binary (for .tar.xz archives) and verify it executes cleanly.
    let readyBin = stagedBin
    if (spec.archive === 'tar.xz') {
      const extracted = await (deps.extractTarXz ?? extractTarXzBinary)(archiveTmp, extractTmp, spec.binaryName)
      renameSync(extracted, stagedBin)
      readyBin = stagedBin
    }

    if (platform !== 'win32') chmodSync(readyBin, 0o755)
    const version = await (deps.verify ?? verifyExecutable)(readyBin)

    // 4. Hash the extracted executable, atomically move into place, and record metadata.
    const binarySha256 = crypto.createHash('sha256').update(readFileSync(readyBin)).digest('hex')
    if (platform === 'win32' && existsSync(targetBin)) {
      rmSync(targetBin, { force: true })
    }
    renameSync(readyBin, targetBin)
    const meta: ManagedFfmpegMeta = {
      source: spec.source,
      version,
      sha256: actualSha256,
      binarySha256,
      installedAt: Date.now()
    }
    writeFileSync(managedFfmpegMetaPath(binDir), JSON.stringify(meta, null, 2), { mode: 0o600 })
    return { path: targetBin, meta }
  } finally {
    rmSync(archiveTmp, { force: true })
    rmSync(extractTmp, { recursive: true, force: true })
    rmSync(stagedBin, { force: true })
  }
}
