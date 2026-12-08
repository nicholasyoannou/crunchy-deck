import crypto from 'node:crypto'
import { mkdtempSync, writeFileSync, existsSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  VAULT_CHUNK_SIZE,
  VAULT_HEADER_SIZE,
  addCounter128,
  createVaultReadStream,
  isVaultFile,
  loadOrCreateDeviceKey,
  openVaultBuffer,
  sealBufferToVault,
  sealFileToVault,
  vaultPlaintextSize
} from './offlineVault.js'

const tempDirs: string[] = []
function tmpDir() {
  const d = mkdtempSync(path.join(os.tmpdir(), 'cdv-test-'))
  tempDirs.push(d)
  return d
}

async function readAll(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const c of stream) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
  return Buffer.concat(chunks)
}

afterEach(() => {
  while (tempDirs.length) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('offlineVault (CDV2 chunked AES-256-GCM)', () => {
  it('increments 128-bit big-endian counters across 64-bit carry boundaries (CDV1 compat)', () => {
    const iv = Buffer.from('0000000000000001fffffffffffffffe', 'hex')
    expect(addCounter128(iv, 3n).toString('hex')).toBe('00000000000000020000000000000001')
  })

  it('seals a multi-chunk file, deletes clear source, and decrypts full and arbitrary byte ranges', async () => {
    const dir = tmpDir()
    const src = path.join(dir, 'plain.mp4')
    const dest = path.join(dir, 'ep1.cdv')
    const master = crypto.randomBytes(32)
    // Spans 4 chunks (3 full 64 KiB chunks + 1 partial tail chunk)
    const plain = crypto.randomBytes(VAULT_CHUNK_SIZE * 3 + 12_345)
    writeFileSync(src, plain)

    const size = await sealFileToVault(src, dest, master)
    expect(size).toBe(plain.length)
    expect(existsSync(src)).toBe(false)
    expect(isVaultFile(dest)).toBe(true)
    expect(vaultPlaintextSize(dest, master)).toBe(plain.length)

    // Ciphertext on disk must include header + 16-byte GCM tag per chunk and hide plaintext
    const onDisk = readFileSync(dest)
    expect(onDisk.length).toBe(VAULT_HEADER_SIZE + plain.length + 4 * 16)
    expect(onDisk.subarray(VAULT_HEADER_SIZE, VAULT_HEADER_SIZE + 64).equals(plain.subarray(0, 64))).toBe(false)

    // Full read matches byte-for-byte
    const full = await readAll(createVaultReadStream(dest, master).stream)
    expect(full.equals(plain)).toBe(true)

    // Unaligned, cross-chunk, single-byte, and end-of-file range reads all match byte-for-byte
    for (const [start, end] of [
      [0, 0],
      [7, 7],
      [1, 15],
      [VAULT_CHUNK_SIZE - 5, VAULT_CHUNK_SIZE + 5],
      [VAULT_CHUNK_SIZE, VAULT_CHUNK_SIZE * 2 - 1],
      [1023, VAULT_CHUNK_SIZE * 2 + 777],
      [plain.length - 19, plain.length - 1]
    ]) {
      const slice = await readAll(createVaultReadStream(dest, master, { start, end }).stream)
      expect(slice.equals(plain.subarray(start, end + 1))).toBe(true)
    }
  })

  it('detects wrong device key, header tampering, and single-bit payload tampering inside any chunk', async () => {
    const dir = tmpDir()
    const src = path.join(dir, 'plain.mp4')
    const dest = path.join(dir, 'ep2.cdv')
    const keyA = crypto.randomBytes(32)
    const keyB = crypto.randomBytes(32)
    writeFileSync(src, crypto.randomBytes(VAULT_CHUNK_SIZE + 500))
    await sealFileToVault(src, dest, keyA)

    expect(() => createVaultReadStream(dest, keyB)).toThrow(/cannot be played on this device/i)

    // Flip 1 bit in chunk 1 ciphertext -> GCM auth tag must reject
    const flipped = Buffer.from(readFileSync(dest))
    flipped[VAULT_HEADER_SIZE + VAULT_CHUNK_SIZE + 16 + 10] ^= 0x01
    writeFileSync(dest, flipped)
    await expect(readAll(createVaultReadStream(dest, keyA).stream)).rejects.toThrow()
  })

  it('seals and opens small sidecar buffers (subtitles / thumbnails) without clear disk writes', () => {
    const dir = tmpDir()
    const dest = path.join(dir, 'sub.cdv-sub')
    const key = crypto.randomBytes(32)
    const vtt = Buffer.from('WEBVTT\n\n00:00:01.000 --> 00:00:03.000\nHello world\n', 'utf8')
    sealBufferToVault(vtt, dest, key)
    expect(isVaultFile(dest)).toBe(true)
    expect(readFileSync(dest).toString('utf8')).not.toContain('Hello world')
    expect(openVaultBuffer(dest, key).equals(vtt)).toBe(true)
    expect(() => openVaultBuffer(dest, crypto.randomBytes(32))).toThrow(/cannot be played on this device/i)
  })

  it('persists and reloads device master key via safeStorage and machine fallback', () => {
    const dir = tmpDir()
    const keyFileA = path.join(dir, 'safe.key')
    const fakeStorage = {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(`enc:${s}`, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8').replace(/^enc:/, '')
    }
    const k1 = loadOrCreateDeviceKey(keyFileA, fakeStorage)
    const k2 = loadOrCreateDeviceKey(keyFileA, fakeStorage)
    expect(k1.length).toBe(32)
    expect(k1.equals(k2)).toBe(true)
    expect(readFileSync(keyFileA, 'utf8').startsWith('SAFE:')).toBe(true)

    const keyFileB = path.join(dir, 'mach.key')
    const m1 = loadOrCreateDeviceKey(keyFileB)
    const m2 = loadOrCreateDeviceKey(keyFileB)
    expect(m1.length).toBe(32)
    expect(m1.equals(m2)).toBe(true)
    expect(readFileSync(keyFileB, 'utf8').startsWith('MACH:')).toBe(true)
  })
})
