// dist-electron is emitted as CommonJS, but the repo root package.json is type:module.
// Drop a package.json so Node treats the compiled Electron output as CommonJS, inject optional
// build-time OAuth client IDs from CI secrets / local .env.local without committing them, and
// record SHA-256 digests of any bundled sidecar binaries so the packaged app verifies them
// before spawning.
import crypto from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'

function readDotEnv(file) {
  const out = {}
  if (!existsSync(file)) return out
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('#')) continue
    const eq = trimmed.indexOf('=')
    if (eq <= 0) continue
    const key = trimmed.slice(0, eq).trim()
    const val = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '')
    if (key) out[key] = val
  }
  return out
}

function collectHelperHashes() {
  const hashes = {}
  const root = path.join('resources', 'sidecar')
  if (!existsSync(root)) return hashes
  for (const key of readdirSync(root)) {
    const exe = key.startsWith('win32-') ? 'media-cache-helper.exe' : 'media-cache-helper'
    const bin = path.join(root, key, exe)
    if (!existsSync(bin)) continue
    hashes[key] = crypto.createHash('sha256').update(readFileSync(bin)).digest('hex')
  }
  return hashes
}

const localEnv = { ...readDotEnv('.env'), ...readDotEnv('.env.local') }
const anilistClientId = (process.env.CR_ANILIST_CLIENT_ID || localEnv.CR_ANILIST_CLIENT_ID || '').trim()
const malClientId = (process.env.CR_MAL_CLIENT_ID || localEnv.CR_MAL_CLIENT_ID || '').trim()

mkdirSync('dist-electron', { recursive: true })
writeFileSync('dist-electron/package.json', JSON.stringify({ type: 'commonjs' }))
writeFileSync('dist-electron/tracker-keys.json', JSON.stringify({ anilistClientId, malClientId }))
// Vault binding secret (`CR_VAULT_APP_SECRET`) is compiled strictly into the native helper binary
// (XOR-obfuscated) and is NEVER written into app.asar or helper-integrity.json.
writeFileSync('dist-electron/helper-integrity.json', JSON.stringify({ hashes: collectHelperHashes() }))
