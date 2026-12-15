import { describe, expect, it } from 'vitest'
import { computePakeCommitment, cpaceFinish, cpaceStart, NodeLanChannelCipher } from './lanPake'
import { computeEcdhCommitment } from './proximityWifi'
import { BrowserLanChannelCipher } from '../src/lib/watchTogether/lanCrypto'

describe('lanPake (CPace ristretto255 + directional AES-256-GCM WS channel)', () => {
  it('derives identical session keys for matching secrets and rejects mismatched secrets or invalid points', () => {
    const secret = Buffer.from('0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef', 'hex')
    const wrongSecret = Buffer.from('fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210', 'hex')
    const nonce = 'a1b2c3d4e5f60718293a4b5c6d7e8f90'
    const ecdhHash = computeEcdhCommitment('guest-ecdh-pub-key-1')

    const guestInit = cpaceStart(secret)
    const hostInit = cpaceStart(secret)
    expect(guestInit.pakeHash).toBe(computePakeCommitment(guestInit.pubHex))

    const guestKeys = cpaceFinish({
      role: 'guest',
      scalar: guestInit.scalar,
      ownPubHex: guestInit.pubHex,
      peerPubHex: hostInit.pubHex,
      nonce,
      ecdhHash
    })
    const hostKeys = cpaceFinish({
      role: 'host',
      scalar: hostInit.scalar,
      ownPubHex: hostInit.pubHex,
      peerPubHex: guestInit.pubHex,
      nonce,
      ecdhHash
    })

    expect(guestKeys.authGuest).toBe(hostKeys.authGuest)
    expect(guestKeys.authHost).toBe(hostKeys.authHost)
    expect(guestKeys.c2sKey.equals(hostKeys.c2sKey)).toBe(true)
    expect(guestKeys.s2cKey.equals(hostKeys.s2cKey)).toBe(true)
    // Directional keys must be distinct.
    expect(guestKeys.c2sKey.equals(guestKeys.s2cKey)).toBe(false)

    // Mismatched PIN/room-code secret yields completely unrelated confirmation tags & keys.
    const wrongGuest = cpaceStart(wrongSecret)
    const wrongKeys = cpaceFinish({
      role: 'guest',
      scalar: wrongGuest.scalar,
      ownPubHex: wrongGuest.pubHex,
      peerPubHex: hostInit.pubHex,
      nonce,
      ecdhHash
    })
    const hostVsWrong = cpaceFinish({
      role: 'host',
      scalar: hostInit.scalar,
      ownPubHex: hostInit.pubHex,
      peerPubHex: wrongGuest.pubHex,
      nonce,
      ecdhHash
    })
    expect(wrongKeys.authGuest).not.toBe(hostVsWrong.authGuest)
    expect(wrongKeys.c2sKey.equals(hostVsWrong.c2sKey)).toBe(false)

    // Identity point (all-zeros) must be rejected.
    expect(() =>
      cpaceFinish({
        role: 'host',
        scalar: hostInit.scalar,
        ownPubHex: hostInit.pubHex,
        peerPubHex: '00'.repeat(32),
        nonce,
        ecdhHash
      })
    ).toThrow(/identity/i)
  })

  it('encrypts and decrypts bidirectionally between NodeLanChannelCipher and BrowserLanChannelCipher while blocking replay/tamper', async () => {
    const secret = Buffer.from('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'hex')
    const nonce = '00112233445566778899aabbccddeeff'
    const ecdhHash = computeEcdhCommitment('guest-pub-interop')

    const g = cpaceStart(secret)
    const h = cpaceStart(secret)
    const hk = cpaceFinish({ role: 'host', scalar: h.scalar, ownPubHex: h.pubHex, peerPubHex: g.pubHex, nonce, ecdhHash })
    const gk = cpaceFinish({ role: 'guest', scalar: g.scalar, ownPubHex: g.pubHex, peerPubHex: h.pubHex, nonce, ecdhHash })

    const hostCipher = new NodeLanChannelCipher('host', hk.c2sKey, hk.s2cKey)
    const guestCipher = await BrowserLanChannelCipher.create('guest', gk.c2sKey.toString('hex'), gk.s2cKey.toString('hex'))

    // Guest -> Host
    const msg1 = JSON.stringify({ t: 'hello', name: 'Nicholas', ecdhPub: 'guest-pub-interop' })
    const enc1 = await guestCipher.encrypt(msg1)
    expect(enc1).not.toContain('Nicholas')
    expect(hostCipher.decrypt(enc1)).toBe(msg1)
    // Replaying seq 0 must fail!
    expect(hostCipher.decrypt(enc1)).toBeNull()

    // Host -> Guest
    const msg2 = JSON.stringify({ t: 'state', title: 'Frieren', episodeId: 'GY8VEQ95Y', position: 42.5 })
    const enc2 = hostCipher.encrypt(msg2)
    expect(enc2).not.toContain('Frieren')
    expect(await guestCipher.decryptEnvelope(JSON.parse(enc2))).toBe(msg2)
    // Replaying seq 0 must fail!
    expect(await guestCipher.decryptEnvelope(JSON.parse(enc2))).toBeNull()
    // Tampering with ciphertext must fail!
    const parsed2 = JSON.parse(enc2)
    const flipped = Buffer.from(parsed2.ct, 'base64')
    flipped[0] ^= 0xff
    parsed2.ct = flipped.toString('base64')
    expect(await guestCipher.decryptEnvelope(parsed2)).toBeNull()
  })
})
