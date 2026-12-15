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
  it('seals/unseals helper-wrapped LAN stream grants and decrypts Node CdvsStreamEncrypter frames bit-exact', async () => {
    const guestKp = await generateLanEcdhKeyPair()
    const otherGuestKp = await generateLanEcdhKeyPair()
    const rawStreamKey = crypto.randomBytes(32)
    const lanToken = crypto.randomBytes(24).toString('hex')
    const fakeWrapped = Buffer.from('helper-wrapped-blob-1').toString('base64')
    const unwrapMock = async (wrapped: string) => {
      expect(wrapped).toBe(fakeWrapped)
      const buf = new Uint8Array(new ArrayBuffer(32))
      buf.set(rawStreamKey)
      return buf
    }

    const sealed = await sealLanStreamGrant(guestKp.publicKeyB64, {
      lanToken,
      wrappedStreamKey: fakeWrapped
    })

    // Plaintext token and key must never appear in the sealed grant.
    const serialized = JSON.stringify(sealed)
    expect(serialized).not.toContain(lanToken)
    expect(serialized).not.toContain(rawStreamKey.toString('hex'))

    // Another peer's private key cannot open the grant.
    await expect(openLanStreamGrant(otherGuestKp.privateKey, sealed, unwrapMock)).rejects.toThrow()

    // Without an attested helper unwrap callback, opening must fail closed.
    await expect(openLanStreamGrant(guestKp.privateKey, sealed)).rejects.toThrow(/attested/i)

    // Intended peer opens grant through helper unwrap and gets non-extractable AES-256-GCM key.
    const opened = await openLanStreamGrant(guestKp.privateKey, sealed, unwrapMock)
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

  it('refuses plaintext streamKeyHex grants without a helper-wrapped key', async () => {
    const guestKp = await generateLanEcdhKeyPair()
    const rawStreamKey = crypto.randomBytes(32)
    const lanToken = crypto.randomBytes(24).toString('hex')

    // Forge an ECDH-sealed payload carrying legacy raw streamKeyHex (no wrappedStreamKey).
    const hostKp = await generateLanEcdhKeyPair()
    const peerPub = await crypto.subtle.importKey(
      'spki',
      Buffer.from(guestKp.publicKeyB64, 'base64'),
      { name: 'ECDH', namedCurve: 'P-256' },
      false,
      []
    )
    const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: peerPub }, hostKp.privateKey, 256)
    const hkdfKey = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey'])
    const aesKey = await crypto.subtle.deriveKey(
      {
        name: 'HKDF',
        hash: 'SHA-256',
        salt: new Uint8Array(32),
        info: new TextEncoder().encode('crunchy-deck-wt-lan-grant-v1')
      },
      hkdfKey,
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt']
    )
    const iv = crypto.randomBytes(12)
    const pt = new TextEncoder().encode(JSON.stringify({ lanToken, streamKeyHex: rawStreamKey.toString('hex') }))
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, pt)
    const forgedGrant = {
      ecdhPub: hostKp.publicKeyB64,
      iv: iv.toString('base64'),
      ct: Buffer.from(ct).toString('base64')
    }

    await expect(
      openLanStreamGrant(guestKp.privateKey, forgedGrant, async () => new Uint8Array(new ArrayBuffer(32)))
    ).rejects.toThrow(/wrapped stream key is required/i)
  })
})
