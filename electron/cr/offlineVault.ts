import crypto from 'node:crypto'
import {
  closeSync,
  createReadStream,
  createWriteStream,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs'
import { open as openFileHandle } from 'node:fs/promises'
import os from 'node:os'
import { Readable, Transform } from 'node:stream'

// Device-bound encrypted offline container (.cdv) for playback strictly inside Crunchy Deck.
//
// CDV2 (current) — Chunked Authenticated Encryption (AES-256-GCM per 64 KiB chunk):
//   Header (124 bytes):
//     [0..4)     magic         = "CDV2"
//     [4..8)     version       = [2, 0, 0, 0]
//     [8..12)    chunkSize     = uint32 BE (default 65536)
//     [12..20)   plaintextSize = uint64 BE
//     [20..32)   baseNonce     = 12-byte random base GCM nonce
//     [32..44)   wrapIv        = 12-byte random IV for AES-256-GCM CEK wrapping
//     [44..60)   wrapTag       = 16-byte GCM auth tag for wrapped CEK
//     [60..92)   wrappedCek    = 32-byte wrapped per-file Content Encryption Key
//     [92..124)  headerMac     = 32-byte HMAC-SHA256(deviceWrapKey, header[0..92))
//   Body (offset 124..EOF):
//     N chunks of [ciphertext (<= chunkSize) || gcmTag (16 bytes)]
//     Each chunk uses nonce = baseNonce XOR uint64BE(chunkIndex) and AAD binding
//     (magic, baseNonce, chunkIndex, isFinal), giving O(1) random-access seeking +
//     full tamper/truncation/reorder protection at hardware AES-NI speed (>1.5 GB/s).
//
// CDV1 (legacy read-only support) — AES-256-CTR (100-byte header) so earlier files keep playing.

export const VAULT_MAGIC_V1 = Buffer.from('CDV1', 'ascii')
export const VAULT_MAGIC_V2 = Buffer.from('CDV2', 'ascii')
export const VAULT_MAGIC = VAULT_MAGIC_V2
export const VAULT_V1_HEADER_SIZE = 100
export const VAULT_HEADER_SIZE = 124
export const VAULT_CHUNK_SIZE = 64 * 1024
const GCM_TAG_SIZE = 16
export const VAULT_EXT = '.cdv'

export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

/** Unsigned 128-bit big-endian counter addition matching OpenSSL's AES-CTR block stepping (CDV1). */
export function addCounter128(iv: Buffer, blockOffset: bigint): Buffer {
  if (iv.length !== 16) throw new Error('Invalid AES-CTR IV length')
  const hi = iv.readBigUInt64BE(0)
  const lo = iv.readBigUInt64BE(8)
  const mask = (1n << 64n) - 1n
  const sum = ((hi << 64n) | lo) + blockOffset
  const out = Buffer.alloc(16)
  out.writeBigUInt64BE((sum >> 64n) & mask, 0)
  out.writeBigUInt64BE(sum & mask, 8)
  return out
}

function readFirstReadable(paths: string[]): string {
  for (const p of paths) {
    try {
      const s = readFileSync(p, 'utf8').trim()
      if (s) return s
    } catch {
      /* ignore */
    }
  }
  return ''
}

let cachedFingerprint: Buffer | null = null
function deviceFingerprint(): Buffer {
  if (cachedFingerprint) return cachedFingerprint
  const machineId = readFirstReadable(['/etc/machine-id', '/var/lib/dbus/machine-id'])
  const boardId = readFirstReadable([
    '/sys/class/dmi/id/product_uuid',
    '/sys/class/dmi/id/board_serial',
    '/sys/class/dmi/id/product_serial'
  ])
  const seed = [
    machineId,
    boardId,
    os.hostname(),
    os.userInfo().username,
    os.homedir(),
    process.platform,
    process.arch
  ].join('|')
  cachedFingerprint = crypto.createHash('sha256').update(seed, 'utf8').digest()
  return cachedFingerprint
}

let configuredVaultAppSalt = ''

/** Configures the build-time application secret mixed into CDV2/CDVS keys (matches `CD_APP_KEY_SALT`
 *  compiled into `media-cache-helper`). Empty string disables extra binding for standalone dev builds. */
export function setVaultAppSalt(salt: string | null | undefined): void {
  configuredVaultAppSalt = typeof salt === 'string' ? salt.trim() : ''
}

/** Returns the active build-time app secret (empty in standalone dev builds without `CR_VAULT_APP_SECRET`). */
export function getVaultAppSalt(): string {
  return configuredVaultAppSalt
}

/** Domain-separated HMAC-SHA256 binding matching `vault::bind_app_key_with_salt` in the helper. */
export function bindVaultAppKey(
  rawKey: Buffer,
  saltRaw: string | null | undefined,
  domain: 'cdv2-app-bind' | 'cdvs-app-bind'
): Buffer {
  const trimmed = (saltRaw ?? '').trim()
  if (!trimmed) return rawKey
  const saltBytes = /^[0-9a-f]{64}$/i.test(trimmed) ? Buffer.from(trimmed, 'hex') : Buffer.from(trimmed, 'utf8')
  return crypto.createHmac('sha256', saltBytes).update(domain, 'ascii').update(rawKey).digest()
}

/** Combines the OS-keyring master key with this device's hardware fingerprint via HKDF-SHA256,
 *  so even copying both offline-vault.key and .cdv files to another device will not decrypt. */
export function deriveDeviceWrapKey(masterKey: Buffer): Buffer {
  return Buffer.from(
    crypto.hkdfSync('sha256', masterKey, deviceFingerprint(), Buffer.from('crunchy-deck-cdv2-wrap'), 32)
  )
}

function machineWrapKey(): Buffer {
  return Buffer.from(
    crypto.hkdfSync('sha256', deviceFingerprint(), Buffer.from('crunchy-deck-vault-v1'), Buffer.from('device-wrap'), 32)
  )
}

function gcmWrap(key: Buffer, plain: Buffer): { iv: Buffer; tag: Buffer; enc: Buffer } {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv)
  const enc = Buffer.concat([cipher.update(plain), cipher.final()])
  return { iv, tag: cipher.getAuthTag(), enc }
}

function gcmUnwrap(key: Buffer, iv: Buffer, tag: Buffer, enc: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(enc), decipher.final()])
}

/** Seals a small secret payload (session token, tracker config) so it remains readable across
 *  Linux session changes (e.g. SteamOS Gaming Mode without KWallet vs Desktop Mode with KWallet).
 *  Uses OS safeStorage on Windows/macOS and device-bound AES-256-GCM (MACH:) on Linux. */
export function sealSecretString(
  plainText: string,
  storage?: SafeStorageLike,
  platform: NodeJS.Platform = process.platform
): Buffer {
  if (platform !== 'linux' && storage?.isEncryptionAvailable()) {
    return Buffer.from('SAFE:' + storage.encryptString(plainText).toString('base64'), 'utf8')
  }
  const { iv, tag, enc } = gcmWrap(machineWrapKey(), Buffer.from(plainText, 'utf8'))
  return Buffer.from('MACH:' + Buffer.concat([iv, tag, enc]).toString('base64'), 'utf8')
}

/** Reads a secret payload sealed by `sealSecretString`, or migrates legacy raw safeStorage blobs
 *  and legacy plaintext JSON files (written in Gaming Mode when safeStorage was unavailable). */
export function unsealSecretString(
  buf: Buffer,
  storage?: SafeStorageLike,
  platform: NodeJS.Platform = process.platform
): { text: string; needsReseal: boolean } | null {
  if (!buf || buf.length === 0) return null
  const asUtf8 = buf.toString('utf8').trim()

  if (asUtf8.startsWith('MACH:')) {
    try {
      const packed = Buffer.from(asUtf8.slice(5), 'base64')
      if (packed.length >= 28) {
        const plain = gcmUnwrap(
          machineWrapKey(),
          packed.subarray(0, 12),
          packed.subarray(12, 28),
          packed.subarray(28)
        )
        return { text: plain.toString('utf8'), needsReseal: false }
      }
    } catch {
      return null
    }
  }

  if (asUtf8.startsWith('SAFE:')) {
    if (!storage?.isEncryptionAvailable()) return null
    try {
      const text = storage.decryptString(Buffer.from(asUtf8.slice(5), 'base64'))
      return { text, needsReseal: platform === 'linux' }
    } catch {
      return null
    }
  }

  // Legacy unprefixed plaintext JSON (e.g. saved in SteamOS Gaming Mode where safeStorage was off).
  if (asUtf8.startsWith('{') || asUtf8.startsWith('[')) {
    try {
      JSON.parse(asUtf8)
      return { text: asUtf8, needsReseal: true }
    } catch {
      /* not valid JSON; try legacy raw safeStorage blob below */
    }
  }

  // Legacy unprefixed safeStorage blob (e.g. saved in Desktop Mode before MACH: migration).
  if (storage?.isEncryptionAvailable()) {
    try {
      const text = storage.decryptString(buf)
      return { text, needsReseal: true }
    } catch {
      return null
    }
  }

  return null
}

/** Loads or creates the 32-byte per-device master key, sealed with OS safeStorage on Windows/macOS
 *  and device-bound AES-256-GCM (MACH:) on Linux so switching between SteamOS Gaming Mode (no
 *  keyring) and Desktop Mode (KWallet) never invalidates or regenerates the vault key. */
export function loadOrCreateDeviceKey(
  keyFile: string,
  storage?: SafeStorageLike,
  platform: NodeJS.Platform = process.platform
): Buffer {
  if (existsSync(keyFile)) {
    try {
      const raw = readFileSync(keyFile, 'utf8').trim()
      if (raw.startsWith('SAFE:') && storage?.isEncryptionAvailable()) {
        const hex = storage.decryptString(Buffer.from(raw.slice(5), 'base64'))
        const buf = Buffer.from(hex, 'hex')
        if (buf.length === 32) {
          if (platform === 'linux') {
            // Migrate Linux Desktop-Mode SAFE: key to MACH: so Gaming Mode can read it too.
            const { iv, tag, enc } = gcmWrap(machineWrapKey(), buf)
            writeFileSync(keyFile, 'MACH:' + Buffer.concat([iv, tag, enc]).toString('base64'), {
              encoding: 'utf8',
              mode: 0o600
            })
          }
          return buf
        }
      } else if (raw.startsWith('MACH:')) {
        const packed = Buffer.from(raw.slice(5), 'base64')
        if (packed.length === 12 + 16 + 32) {
          return gcmUnwrap(machineWrapKey(), packed.subarray(0, 12), packed.subarray(12, 28), packed.subarray(28, 60))
        }
      }
    } catch {
      /* fall through and regenerate if corrupted */
    }
  }
  const master = crypto.randomBytes(32)
  let serialized: string
  if (platform !== 'linux' && storage?.isEncryptionAvailable()) {
    serialized = 'SAFE:' + storage.encryptString(master.toString('hex')).toString('base64')
  } else {
    const { iv, tag, enc } = gcmWrap(machineWrapKey(), master)
    serialized = 'MACH:' + Buffer.concat([iv, tag, enc]).toString('base64')
  }
  writeFileSync(keyFile, serialized, { encoding: 'utf8', mode: 0o600 })
  return master
}

/** Quick check for whether a file on disk is a sealed CDV1 or CDV2 container. */
export function isVaultFile(filePath: string): boolean {
  let fd: number | null = null
  try {
    fd = openSync(filePath, 'r')
    const head = Buffer.alloc(4)
    const n = readSync(fd, head, 0, 4, 0)
    return n === 4 && (head.equals(VAULT_MAGIC_V2) || head.equals(VAULT_MAGIC_V1))
  } catch {
    return false
  } finally {
    if (fd !== null) closeSync(fd)
  }
}

function chunkNonce(baseNonce: Buffer, chunkIndex: number): Buffer {
  const out = Buffer.from(baseNonce)
  const idxBuf = Buffer.alloc(8)
  idxBuf.writeBigUInt64BE(BigInt(chunkIndex), 0)
  for (let i = 0; i < 8; i++) out[4 + i] ^= idxBuf[i]
  return out
}

function chunkAad(baseNonce: Buffer, chunkIndex: number, isFinal: boolean): Buffer {
  const aad = Buffer.alloc(21)
  VAULT_MAGIC_V2.copy(aad, 0)
  baseNonce.copy(aad, 4)
  aad.writeUInt32BE(chunkIndex, 16)
  aad[20] = isFinal ? 1 : 0
  return aad
}

function buildHeaderV2(
  wrapKey: Buffer,
  cek: Buffer,
  baseNonce: Buffer,
  chunkSize: number,
  plaintextSize: number
): Buffer {
  const { iv: wrapIv, tag: wrapTag, enc: wrappedCek } = gcmWrap(wrapKey, cek)
  const prefix = Buffer.alloc(92)
  VAULT_MAGIC_V2.copy(prefix, 0)
  prefix[4] = 2
  prefix.writeUInt32BE(chunkSize, 8)
  prefix.writeBigUInt64BE(BigInt(plaintextSize), 12)
  baseNonce.copy(prefix, 20)
  wrapIv.copy(prefix, 32)
  wrapTag.copy(prefix, 44)
  wrappedCek.copy(prefix, 60)
  const mac = crypto.createHmac('sha256', wrapKey).update(prefix).digest()
  return Buffer.concat([prefix, mac])
}

type ParsedV1 = {
  version: 1
  cek: Buffer
  contentIv: Buffer
  plaintextSize: number
}
type ParsedV2 = {
  version: 2
  cek: Buffer
  baseNonce: Buffer
  chunkSize: number
  plaintextSize: number
  totalChunks: number
}

function parseHeader(filePath: string, masterKey: Buffer): ParsedV1 | ParsedV2 {
  const fileSize = statSync(filePath).size
  if (fileSize < VAULT_V1_HEADER_SIZE) throw new Error('Offline file is truncated')
  const fd = openSync(filePath, 'r')
  const probe = Buffer.alloc(Math.min(fileSize, VAULT_HEADER_SIZE))
  try {
    readSync(fd, probe, 0, probe.length, 0)
  } finally {
    closeSync(fd)
  }

  if (probe.subarray(0, 4).equals(VAULT_MAGIC_V2)) {
    if (probe.length < VAULT_HEADER_SIZE || probe[4] !== 2) throw new Error('Offline file header is invalid')
    const baseWrapKey = deriveDeviceWrapKey(masterKey)
    const primaryWrapKey = bindVaultAppKey(baseWrapKey, configuredVaultAppSalt, 'cdv2-app-bind')
    const prefix = probe.subarray(0, 92)
    const fileMac = probe.subarray(92, 124)
    let wrapKey: Buffer | null = null
    const primaryMac = crypto.createHmac('sha256', primaryWrapKey).update(prefix).digest()
    if (crypto.timingSafeEqual(primaryMac, fileMac)) {
      wrapKey = primaryWrapKey
    } else if (configuredVaultAppSalt) {
      // Backward compatibility for CDV2 containers sealed before CI app-salt binding was enabled.
      const legacyMac = crypto.createHmac('sha256', baseWrapKey).update(prefix).digest()
      if (crypto.timingSafeEqual(legacyMac, fileMac)) {
        wrapKey = baseWrapKey
      }
    }
    if (!wrapKey) {
      throw new Error('Offline file cannot be played on this device')
    }
    const chunkSize = probe.readUInt32BE(8)
    const plaintextSize = Number(probe.readBigUInt64BE(12))
    if (chunkSize < 1024 || chunkSize > 4 * 1024 * 1024 || !Number.isSafeInteger(plaintextSize) || plaintextSize < 0) {
      throw new Error('Offline file metadata is invalid')
    }
    const totalChunks = plaintextSize === 0 ? 0 : Math.ceil(plaintextSize / chunkSize)
    const expectedDiskSize = VAULT_HEADER_SIZE + plaintextSize + totalChunks * GCM_TAG_SIZE
    if (fileSize !== expectedDiskSize) {
      throw new Error('Offline file is corrupted or truncated')
    }
    const baseNonce = Buffer.from(probe.subarray(20, 32))
    const cek = gcmUnwrap(wrapKey, probe.subarray(32, 44), probe.subarray(44, 60), probe.subarray(60, 92))
    return { version: 2, cek, baseNonce, chunkSize, plaintextSize, totalChunks }
  }

  if (probe.subarray(0, 4).equals(VAULT_MAGIC_V1)) {
    if (probe[4] !== 1) throw new Error('Unrecognized offline file format')
    const expectedMac = crypto.createHmac('sha256', masterKey).update(probe.subarray(0, 84)).digest().subarray(0, 16)
    if (!crypto.timingSafeEqual(expectedMac, probe.subarray(84, 100))) {
      throw new Error('Offline file cannot be played on this device')
    }
    const contentIv = Buffer.from(probe.subarray(8, 24))
    const cek = gcmUnwrap(masterKey, probe.subarray(24, 36), probe.subarray(36, 52), probe.subarray(52, 84))
    return { version: 1, cek, contentIv, plaintextSize: fileSize - VAULT_V1_HEADER_SIZE }
  }

  throw new Error('Unrecognized offline file format')
}

function writeChunkChecked(out: ReturnType<typeof createWriteStream>, buf: Buffer): Promise<void> {
  if (out.write(buf)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const onDrain = () => {
      out.off('error', onErr)
      resolve()
    }
    const onErr = (err: Error) => {
      out.off('drain', onDrain)
      reject(err)
    }
    out.once('drain', onDrain)
    out.once('error', onErr)
  })
}

/** Streams a temporary clear MP4 into a CDV2 chunked AES-256-GCM sealed file atomically, then deletes the source. */
export async function sealFileToVault(
  srcPath: string,
  destPath: string,
  masterKey: Buffer,
  chunkSize = VAULT_CHUNK_SIZE
): Promise<number> {
  const plaintextSize = statSync(srcPath).size
  const totalChunks = plaintextSize === 0 ? 0 : Math.ceil(plaintextSize / chunkSize)
  const wrapKey = bindVaultAppKey(deriveDeviceWrapKey(masterKey), configuredVaultAppSalt, 'cdv2-app-bind')
  const cek = crypto.randomBytes(32)
  const baseNonce = crypto.randomBytes(12)
  const header = buildHeaderV2(wrapKey, cek, baseNonce, chunkSize, plaintextSize)
  const tmpDest = `${destPath}.seal-tmp`

  const inHandle = await openFileHandle(srcPath, 'r')
  const out = createWriteStream(tmpDest, { mode: 0o600 })
  try {
    await writeChunkChecked(out, header)
    const buf = Buffer.allocUnsafe(chunkSize)
    let offset = 0
    for (let idx = 0; idx < totalChunks; idx++) {
      const want = Math.min(chunkSize, plaintextSize - offset)
      let filled = 0
      while (filled < want) {
        const { bytesRead } = await inHandle.read(buf, filled, want - filled, offset + filled)
        if (bytesRead <= 0) throw new Error('Unexpected EOF while sealing offline file')
        filled += bytesRead
      }
      const plainSlice = buf.subarray(0, want)
      const isFinal = idx === totalChunks - 1
      const cipher = crypto.createCipheriv('aes-256-gcm', cek, chunkNonce(baseNonce, idx))
      cipher.setAAD(chunkAad(baseNonce, idx, isFinal))
      const enc = cipher.update(plainSlice)
      const fin = cipher.final()
      const tag = cipher.getAuthTag()
      await writeChunkChecked(out, fin.length ? Buffer.concat([enc, fin, tag]) : Buffer.concat([enc, tag]))
      offset += want
    }
    await new Promise<void>((resolve, reject) => {
      out.once('error', reject)
      out.end(() => resolve())
    })
    await inHandle.close()
    renameSync(tmpDest, destPath)
    rmSync(srcPath, { force: true })
    return plaintextSize
  } catch (e) {
    out.destroy()
    await inHandle.close().catch(() => {})
    rmSync(tmpDest, { force: true })
    throw e
  }
}

/** Encrypts a small in-memory buffer (subtitles, thumbnail) directly to a CDV2 file without touching clear disk. */
export function sealBufferToVault(plain: Buffer, destPath: string, masterKey: Buffer): void {
  const wrapKey = bindVaultAppKey(deriveDeviceWrapKey(masterKey), configuredVaultAppSalt, 'cdv2-app-bind')
  const cek = crypto.randomBytes(32)
  const baseNonce = crypto.randomBytes(12)
  const chunkSize = VAULT_CHUNK_SIZE
  const totalChunks = plain.length === 0 ? 0 : Math.ceil(plain.length / chunkSize)
  const parts: Buffer[] = [buildHeaderV2(wrapKey, cek, baseNonce, chunkSize, plain.length)]
  for (let idx = 0; idx < totalChunks; idx++) {
    const start = idx * chunkSize
    const slice = plain.subarray(start, Math.min(plain.length, start + chunkSize))
    const cipher = crypto.createCipheriv('aes-256-gcm', cek, chunkNonce(baseNonce, idx))
    cipher.setAAD(chunkAad(baseNonce, idx, idx === totalChunks - 1))
    parts.push(cipher.update(slice), cipher.final(), cipher.getAuthTag())
  }
  const tmpDest = `${destPath}.seal-tmp`
  try {
    writeFileSync(tmpDest, Buffer.concat(parts), { mode: 0o600 })
    renameSync(tmpDest, destPath)
  } catch (e) {
    rmSync(tmpDest, { force: true })
    throw e
  }
}

/** Decrypts and authenticates an entire small CDV2 file (subtitles, thumbnail) into memory. */
export function openVaultBuffer(filePath: string, masterKey: Buffer): Buffer {
  const meta = parseHeader(filePath, masterKey)
  if (meta.version !== 2) throw new Error('Expected CDV2 vault buffer')
  if (meta.plaintextSize === 0) return Buffer.alloc(0)
  const raw = readFileSync(filePath)
  const chunks: Buffer[] = []
  const stride = meta.chunkSize + GCM_TAG_SIZE
  for (let idx = 0; idx < meta.totalChunks; idx++) {
    const plainLen = Math.min(meta.chunkSize, meta.plaintextSize - idx * meta.chunkSize)
    const diskPos = VAULT_HEADER_SIZE + idx * stride
    const ct = raw.subarray(diskPos, diskPos + plainLen)
    const tag = raw.subarray(diskPos + plainLen, diskPos + plainLen + GCM_TAG_SIZE)
    const decipher = crypto.createDecipheriv('aes-256-gcm', meta.cek, chunkNonce(meta.baseNonce, idx))
    decipher.setAAD(chunkAad(meta.baseNonce, idx, idx === meta.totalChunks - 1))
    decipher.setAuthTag(tag)
    chunks.push(decipher.update(ct), decipher.final())
  }
  return Buffer.concat(chunks)
}

/** Returns the decrypted plaintext byte length of a sealed CDV1/CDV2 file (validated against masterKey). */
export function vaultPlaintextSize(filePath: string, masterKey: Buffer): number {
  return parseHeader(filePath, masterKey).plaintextSize
}

/** Opens a zero-copy random-access decrypted read stream over a CDV2 (or legacy CDV1) file for HTTP Range serving. */
export function createVaultReadStream(
  filePath: string,
  masterKey: Buffer,
  range?: { start: number; end: number }
): { stream: Readable; plaintextSize: number } {
  const meta = parseHeader(filePath, masterKey)
  const { plaintextSize } = meta
  const start = range ? Math.max(0, range.start) : 0
  const end = range ? Math.min(plaintextSize - 1, range.end) : plaintextSize - 1

  if (plaintextSize === 0 || start > end) {
    const empty = Readable.from([])
    return { stream: empty, plaintextSize }
  }

  if (meta.version === 2) {
    const { cek, baseNonce, chunkSize, totalChunks } = meta
    const firstChunk = Math.floor(start / chunkSize)
    const lastChunk = Math.floor(end / chunkSize)
    const stride = chunkSize + GCM_TAG_SIZE

    async function* decryptChunks() {
      const fh = await openFileHandle(filePath, 'r')
      try {
        const readBuf = Buffer.allocUnsafe(stride)
        for (let idx = firstChunk; idx <= lastChunk; idx++) {
          const plainLen = Math.min(chunkSize, plaintextSize - idx * chunkSize)
          const diskLen = plainLen + GCM_TAG_SIZE
          const diskPos = VAULT_HEADER_SIZE + idx * stride
          let filled = 0
          while (filled < diskLen) {
            const { bytesRead } = await fh.read(readBuf, filled, diskLen - filled, diskPos + filled)
            if (bytesRead <= 0) throw new Error('Unexpected EOF reading encrypted chunk')
            filled += bytesRead
          }
          const ct = readBuf.subarray(0, plainLen)
          const tag = readBuf.subarray(plainLen, diskLen)
          const decipher = crypto.createDecipheriv('aes-256-gcm', cek, chunkNonce(baseNonce, idx))
          decipher.setAAD(chunkAad(baseNonce, idx, idx === totalChunks - 1))
          decipher.setAuthTag(tag)
          const plain = Buffer.concat([decipher.update(ct), decipher.final()])
          const sliceStart = idx === firstChunk ? start - idx * chunkSize : 0
          const sliceEnd = idx === lastChunk ? end - idx * chunkSize + 1 : plainLen
          yield plain.subarray(sliceStart, sliceEnd)
        }
      } finally {
        await fh.close().catch(() => {})
      }
    }

    return { stream: Readable.from(decryptChunks()), plaintextSize }
  }

  // Legacy CDV1 (AES-256-CTR)
  const blockOffset = BigInt(Math.floor(start / 16))
  const leadSkip = start % 16
  const alignedStart = start - leadSkip
  const iv = addCounter128(meta.contentIv, blockOffset)

  const raw = createReadStream(filePath, {
    start: VAULT_V1_HEADER_SIZE + alignedStart,
    end: VAULT_V1_HEADER_SIZE + end
  })
  const decipher = crypto.createDecipheriv('aes-256-ctr', meta.cek, iv)

  let stream: Readable
  if (leadSkip > 0) {
    let remaining = leadSkip
    const trimmer = new Transform({
      transform(chunk: Buffer, _enc, cb) {
        if (remaining <= 0) {
          cb(null, chunk)
          return
        }
        if (chunk.length <= remaining) {
          remaining -= chunk.length
          cb()
          return
        }
        const sliced = chunk.subarray(remaining)
        remaining = 0
        cb(null, sliced)
      }
    })
    raw.on('error', (err) => trimmer.destroy(err))
    decipher.on('error', (err) => trimmer.destroy(err))
    raw.pipe(decipher).pipe(trimmer)
    stream = trimmer
  } else {
    raw.on('error', (err) => decipher.destroy(err))
    raw.pipe(decipher)
    stream = decipher
  }

  return { stream, plaintextSize }
}
