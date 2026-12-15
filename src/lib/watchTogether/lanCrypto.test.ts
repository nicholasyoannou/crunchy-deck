import crypto from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CdvsStreamEncrypter } from '../../../electron/liveStream'
import {
  computeEcdhCommitment as computeNodeCommit,
  computeLanVerifyCode as computeNodeSas
} from '../../../electron/proximityWifi'
import {
  computeEcdhCommitment,
  computeLanVerifyCode,
  decryptCdvsFrame,
  generateLanEcdhKeyPair,
  isCdvsHeader,
  openLanStreamGrant,
  sealLanStreamGrant
} from './lanCrypto'

describe('lanCrypto (P-256 ECDH grant + WebCrypto CDVS interop)', () => {
  it('seals/unseals LAN stream grants and decrypts Node CdvsStreamEncrypter frames bit-exact', async () => {
    const guestKp = await generateLanEcdhKeyPair()
    const otherGuestKp = await generateLanEcdhKeyPair()
    const rawStreamKey = crypto.randomBytes(32)
    const lanToken = crypto.randomBytes(24).toString('hex')

    const sealed = await sealLanStreamGrant(guestKp.publicKeyB64, {
      lanToken,
      streamKeyHex: rawStreamKey.toString('hex')
    })

    // Plaintext token and key must never appear in the sealed grant.
    const serialized = JSON.stringify(sealed)
    expect(serialized).not.toContain(lanToken)
    expect(serialized).not.toContain(rawStreamKey.toString('hex'))

    // Another peer's private key cannot open the grant.
    await expect(openLanStreamGrant(otherGuestKp.privateKey, sealed)).rejects.toThrow()

    // Intended peer opens grant and gets non-extractable AES-256-GCM key.
    const opened = await openLanStreamGrant(guestKp.privateKey, sealed)
    expect(opened.lanToken).toBe(lanToken)
    expect(opened.streamKey.extractable).toBe(false)

    // Host encrypts frames via Node CdvsStreamEncrypter; guest decrypts via WebCrypto decryptCdvsFrame.
    const enc = new CdvsStreamEncrypter(rawStreamKey)
    const hdr = enc.header()
    expect(isCdvsHeader(hdr)).toBe(true)
    const baseNonce = hdr.subarray(4, 16)

    const p0 = Buffer.from('ftypisom0000moov-test-init')
    const p1 = Buffer.from('moof0001mdat-video-audio-data')
    const f0 = enc.sealFrame(p0)
    const f1 = enc.sealFrame(p1)

    const d0 = await decryptCdvsFrame(opened.streamKey, baseNonce, 0n, f0.subarray(4))
    const d1 = await decryptCdvsFrame(opened.streamKey, baseNonce, 1n, f1.subarray(4))
    expect(Buffer.from(d0).equals(p0)).toBe(true)
    expect(Buffer.from(d1).equals(p1)).toBe(true)

    // Reordering frame 1 as frame 0 must fail GCM authentication.
    await expect(decryptCdvsFrame(opened.streamKey, baseNonce, 0n, f1.subarray(4))).rejects.toThrow()

    // Browser WebCrypto commitment & 6-digit SAS must match Node main-process bit-for-bit.
    const nonce = 'deadbeef0123456789abcdef01234567'
    expect(await computeEcdhCommitment(guestKp.publicKeyB64)).toBe(computeNodeCommit(guestKp.publicKeyB64))
    const browserSas = await computeLanVerifyCode(nonce, guestKp.publicKeyB64)
    expect(browserSas).toMatch(/^\d{3} \d{3}$/)
    expect(browserSas).toBe(computeNodeSas(nonce, guestKp.publicKeyB64))
    expect(browserSas).not.toBe(await computeLanVerifyCode(nonce, otherGuestKp.publicKeyB64))
  })
})
