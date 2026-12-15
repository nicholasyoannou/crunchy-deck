import crypto from 'node:crypto'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { NativeVaultClient } from './nativeVaultClient'

async function collectStream(stream: NodeJS.ReadableStream): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const c of stream) {
    chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
  }
  return Buffer.concat(chunks)
}

describe('NativeVaultClient', () => {
  it('seals, stats, range-reads, and streams CDV2 containers through the native vault-agent', async () => {
    const exe = process.platform === 'win32' ? 'media-cache-helper.exe' : 'media-cache-helper'
    const helper = path.resolve(__dirname, '..', '..', 'resources', 'sidecar', `${process.platform}-${process.arch}`, exe)
    if (!existsSync(helper)) {
      return
    }

    const dir = mkdtempSync(path.join(os.tmpdir(), 'cd-native-vault-'))
    const cdvPath = path.join(dir, 'sample.cdv')
    const keyHex = crypto.randomBytes(32).toString('hex')
    const wrongKeyHex = crypto.randomBytes(32).toString('hex')
    const payload = crypto.randomBytes(150_000)

    const client = new NativeVaultClient(helper)
    try {
      const sealedSize = await client.sealBuffer(payload, cdvPath, keyHex)
      expect(sealedSize).toBe(payload.length)

      const statSize = await client.stat(cdvPath, keyHex)
      expect(statSize).toBe(payload.length)
      await expect(client.stat(cdvPath, wrongKeyHex)).rejects.toThrow()

      const opened = await client.openBuffer(cdvPath, keyHex)
      expect(opened.equals(payload)).toBe(true)

      const { stream, plaintextSize } = await client.createReadStream(cdvPath, keyHex, { start: 60_000, end: 75_000 })
      expect(plaintextSize).toBe(payload.length)
      const slice = await collectStream(stream)
      expect(slice.equals(payload.subarray(60_000, 75_001))).toBe(true)

      const streamKey = crypto.randomBytes(32)
      const wrapped = await client.wrapStreamKey(streamKey.toString('hex'), 'live-test|EP1')
      const unwrapped = await client.unwrapStreamKey(wrapped, 'live-test|EP1')
      expect(unwrapped.equals(streamKey)).toBe(true)
      await expect(client.unwrapStreamKey(wrapped, 'live-test|WRONG')).rejects.toThrow()
    } finally {
      client.close()
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
