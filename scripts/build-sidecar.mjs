// Optional build step for the on-device offline media cache helper (`media-cache-helper`).
// Places the binary in `resources/sidecar/<platform>-<arch>/` for development runs and beside the
// packaged app via electron-builder's `extraResources`.
//
// When building from source without access to the helper repository, this script exits cleanly
// and Crunchy Deck builds with all online streaming features intact (offline caching is simply
// disabled).
//
//   CR_CACHE_HELPER_BIN=<path>        use a prebuilt helper binary directly (nothing is compiled)
//   CR_CACHE_HELPER_REPO=<git-url>    private git repository URL to fetch and build with Cargo
//   CR_CACHE_HELPER_TOKEN=<token>     optional HTTPS token injected for private CI fetches
//   CR_CACHE_HELPER_REF=<sha|tag>     revision override (defaults to PIN below)
//   CR_FFMPEG=<path>                  optional ffmpeg binary to bundle alongside the helper
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import { chmodSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PIN = '2fe12b0536b109c2d83b645f99fa1acd6cb43559'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const key = `${process.platform}-${process.arch}`
const outDir = path.join(root, 'resources', 'sidecar', key)
const exe = process.platform === 'win32' ? 'media-cache-helper.exe' : 'media-cache-helper'
const out = path.join(outDir, exe)
const stamp = path.join(outDir, '.revision')
const ffmpegOut = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg'
const mode = process.platform === 'win32' ? undefined : 0o755

function readDotEnv(file) {
  const env = {}
  if (!existsSync(file)) return env
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const k = trimmed.slice(0, eq).trim()
    const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
    if (k) env[k] = v
  }
  return env
}

const localEnv = { ...readDotEnv(path.join(root, '.env')), ...readDotEnv(path.join(root, '.env.local')) }
const env = (name) => (process.env[name] || localEnv[name] || '').trim()

const verbose = env('CR_CACHE_HELPER_VERBOSE') === '1'

function run(cmd, args, opts = {}) {
  // Capture child output by default so CI logs never expose private repo URLs, crate names, or paths.
  // Set CR_CACHE_HELPER_VERBOSE=1 locally to stream git/cargo output for debugging.
  const res = spawnSync(cmd, args, { stdio: verbose ? 'inherit' : 'pipe', ...opts })
  if (res.error) throw new Error(`${cmd} could not be started`)
  if (res.status !== 0) throw new Error(`${cmd} exited with ${res.status ?? 'signal'}`)
}

function ship(from, to, fileMode) {
  mkdirSync(path.dirname(to), { recursive: true })
  copyFileSync(from, to)
  if (fileMode !== undefined) chmodSync(to, fileMode)
}

function authUrl(repoUrl, token) {
  if (!token || !/^https:\/\//i.test(repoUrl)) return repoUrl
  const u = new URL(repoUrl)
  u.username = 'x-access-token'
  u.password = token
  return u.toString()
}

function findBuiltBinary(releaseDir) {
  const isWin = process.platform === 'win32'
  for (const name of readdirSync(releaseDir)) {
    const full = path.join(releaseDir, name)
    let st
    try {
      st = statSync(full)
    } catch {
      continue
    }
    if (!st.isFile()) continue
    if (isWin) {
      if (name.endsWith('.exe')) return full
    } else if (!name.includes('.') && (st.mode & 0o111) !== 0) {
      return full
    }
  }
  return null
}

function skipOptional(reason) {
  // Ensure the extraResources directory exists so electron-builder packages cleanly without a helper.
  mkdirSync(outDir, { recursive: true })
  console.log(`[helper] ${reason} — building without offline cache support`)
}

try {
  const binPath = env('CR_CACHE_HELPER_BIN')
  const repoUrl = env('CR_CACHE_HELPER_REPO')
  const token = env('CR_CACHE_HELPER_TOKEN')
  const ref = env('CR_CACHE_HELPER_REF') || PIN
  const appSecret = env('CR_VAULT_APP_SECRET')
  const asarPubKey = env('CR_ASAR_VERIFY_PUBKEY')
  const pinnedFfmpeg = env('CR_PINNED_FFMPEG_SHA256')
  if (process.env.CR_REQUIRE_VAULT_SECRET === '1' && !appSecret) {
    throw new Error('CR_VAULT_APP_SECRET is required when CR_REQUIRE_VAULT_SECRET=1')
  }
  const stampFingerprint = [appSecret, asarPubKey, pinnedFfmpeg].filter(Boolean).join('|')
  const stampId = stampFingerprint
    ? `${ref}:${crypto.createHash('sha256').update(stampFingerprint).digest('hex').slice(0, 12)}`
    : ref

  if (binPath) {
    ship(binPath, out, mode)
    writeFileSync(stamp, 'prebuilt\n')
    console.log(`[helper] ready (${key})`)
  } else if (existsSync(out) && existsSync(stamp) && readFileSync(stamp, 'utf8').trim() === stampId) {
    console.log(`[helper] ${key} up to date`)
  } else if (!repoUrl) {
    if (existsSync(out)) {
      console.log(`[helper] using existing ${path.relative(root, out)}`)
    } else {
      skipOptional('optional media cache helper not configured')
    }
  } else {
    const cache = path.join(root, '.sidecar-build')
    const src = path.join(cache, 'helper')
    console.log(`[helper] preparing ${key}`)
    try {
      if (!existsSync(path.join(src, '.git'))) {
        mkdirSync(cache, { recursive: true })
        run('git', ['init', '--quiet', src])
        run('git', ['-C', src, 'remote', 'add', 'origin', repoUrl])
      } else {
        run('git', ['-C', src, 'remote', 'set-url', 'origin', repoUrl])
      }
      run('git', ['-C', src, 'fetch', '--quiet', '--depth', '1', authUrl(repoUrl, token), ref])
      run('git', ['-C', src, 'checkout', '--quiet', '--detach', 'FETCH_HEAD'])
      const targetDir = path.join(cache, 'target')
      const rustFlags = [process.env.RUSTFLAGS, `--remap-path-prefix=${src}=.`].filter(Boolean).join(' ')
      run('cargo', ['build', '--quiet', '--release', '--locked', '--bins', '--target-dir', targetDir], {
        cwd: src,
        env: {
          ...process.env,
          CARGO_TERM_PROGRESS_WHEN: 'never',
          RUSTFLAGS: rustFlags,
          ...(appSecret ? { CD_APP_KEY_SALT: appSecret } : {}),
          ...(asarPubKey ? { CD_ASAR_VERIFY_PUBKEY: asarPubKey } : {}),
          ...(pinnedFfmpeg ? { CD_PINNED_FFMPEG_SHA256: pinnedFfmpeg } : {})
        }
      })
      const built = findBuiltBinary(path.join(targetDir, 'release'))
      if (!built) throw new Error('compiled helper binary not found in target/release')
      ship(built, out, mode)
      writeFileSync(stamp, `${stampId}\n`)
      console.log(`[helper] ready (${key})`)
    } catch (err) {
      if (process.env.CR_CACHE_HELPER_REQUIRED === '1') throw err
      skipOptional('optional media cache helper could not be fetched/built')
    }
  }

  const ffmpegPath = env('CR_FFMPEG')
  if (ffmpegPath) {
    ship(ffmpegPath, path.join(outDir, ffmpegOut), mode)
    console.log('[helper] ffmpeg shipped beside it')
  }
} catch (e) {
  console.error(`[helper] ${e.message}`)
  process.exit(1)
}
