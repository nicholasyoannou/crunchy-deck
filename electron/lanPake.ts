import crypto from 'node:crypto'
import { ristretto255, ristretto255_hasher } from '@noble/curves/ed25519.js'

// CPace PAKE over ristretto255 + directional AES-256-GCM WebSocket channel cipher.
//
// Security properties:
// - Password-Authenticated Key Exchange (PAKE): a passive sniffer capturing the entire handshake
//   gets ZERO offline brute-force oracle against the 6-digit PIN or 6-char room code (breaking it
//   requires solving Computational Diffie-Hellman on ristretto255).
// - Commit-before-nonce: guest commits SHA-256(pakePub) + SHA-256(ecdhPub) before the host
//   generates `nonce` or `hostPakePub`, preventing SAS grinding even on passwordless `approval` rooms.
// - Full channel confidentiality & integrity: every post-challenge WebSocket JSON message in both
//   directions (including `hello` names/avatars, episode IDs, playback controls, subtitles, and
//   stream grants) is encrypted with directional AES-256-GCM keys and monotonic sequence nonces.

const ORDER: bigint = ristretto255.Point.Fn.ORDER

export interface CpaceStartResult {
  scalar: bigint
  pubHex: string
  pakeHash: string
}

export interface CpaceSessionKeys {
  authGuest: string
  authHost: string
  c2sKey: Buffer
  s2cKey: Buffer
}

/** SHA-256 commitment to the guest's ephemeral CPace public point, sent before `nonce` is revealed. */
export function computePakeCommitment(pakePubHex: string): string {
  if (!pakePubHex || !/^[0-9a-f]{64}$/i.test(pakePubHex)) return ''
  return crypto.createHash('sha256').update(`cd-wt-pake-commit-v1|${pakePubHex.toLowerCase()}`, 'utf8').digest('hex')
}

function randomScalar(): bigint {
  // 64 random bytes mod (ORDER - 1) + 1 -> negligible bias (< 2^-256) and strictly in [1, ORDER - 1].
  const bytes = crypto.randomBytes(64)
  let n = 0n
  for (let i = 0; i < bytes.length; i++) {
    n = (n << 8n) | BigInt(bytes[i])
  }
  return (n % (ORDER - 1n)) + 1n
}

function toU8(buf: Buffer): Uint8Array {
  return Uint8Array.from(buf)
}

function cpaceGenerator(secretKey: Buffer) {
  const input = toU8(Buffer.concat([Buffer.from('cd-wt-cpace-gen-v1|', 'utf8'), secretKey]))
  const G = ristretto255_hasher.hashToCurve(input)
  if (G.is0()) throw new Error('Degenerate CPace generator')
  return G
}

/** Generates an ephemeral CPace scalar and public point $Y = x \cdot G(\text{secretKey})$. */
export function cpaceStart(secretKey: Buffer): CpaceStartResult {
  const G = cpaceGenerator(secretKey)
  const scalar = randomScalar()
  const pubHex = Buffer.from(G.multiply(scalar).toBytes()).toString('hex')
  return {
    scalar,
    pubHex,
    pakeHash: computePakeCommitment(pubHex)
  }
}

/** Completes CPace key agreement and derives key-confirmation tags + directional AES-256-GCM channel keys. */
export function cpaceFinish(opts: {
  role: 'host' | 'guest'
  scalar: bigint
  ownPubHex: string
  peerPubHex: string
  nonce: string
  ecdhHash: string
}): CpaceSessionKeys {
  const own = opts.ownPubHex.trim().toLowerCase()
  const peer = opts.peerPubHex.trim().toLowerCase()
  if (!/^[0-9a-f]{64}$/.test(own) || !/^[0-9a-f]{64}$/.test(peer)) {
    throw new Error('Invalid CPace public point encoding')
  }
  if (!opts.nonce || !/^[0-9a-f]{64}$/i.test(opts.ecdhHash)) {
    throw new Error('Invalid CPace transcript parameters')
  }

  let peerPoint: ReturnType<typeof ristretto255.Point.fromBytes>
  try {
    peerPoint = ristretto255.Point.fromBytes(toU8(Buffer.from(peer, 'hex')))
  } catch {
    throw new Error('Invalid ristretto255 peer point')
  }
  if (peerPoint.is0()) throw new Error('Identity ristretto255 peer point rejected')

  const sharedPoint = peerPoint.multiply(opts.scalar)
  if (sharedPoint.is0()) throw new Error('Identity CPace shared secret rejected')
  const sharedBytes = Buffer.from(sharedPoint.toBytes())

  const hostPub = opts.role === 'host' ? own : peer
  const guestPub = opts.role === 'guest' ? own : peer
  const info = Buffer.from(`cd-wt-cpace-session-v1|${hostPub}|${guestPub}|${opts.ecdhHash.toLowerCase()}`, 'utf8')
  const salt = Buffer.from(opts.nonce, 'utf8')

  const okm = Buffer.from(crypto.hkdfSync('sha256', sharedBytes, salt, info, 128))
  sharedBytes.fill(0)

  return {
    authGuest: okm.subarray(0, 32).toString('hex'),
    authHost: okm.subarray(32, 64).toString('hex'),
    c2sKey: Buffer.from(okm.subarray(64, 96)),
    s2cKey: Buffer.from(okm.subarray(96, 128))
  }
}

export function timingSafeHex64Equal(a: string, b: string): boolean {
  if (!/^[0-9a-f]{64}$/i.test(a) || !/^[0-9a-f]{64}$/i.test(b)) return false
  try {
    const ba = Buffer.from(a, 'hex')
    const bb = Buffer.from(b, 'hex')
    return ba.length === bb.length && crypto.timingSafeEqual(ba, bb)
  } catch {
    return false
  }
}

function buildChannelNonce(dirByte: number, seq: number): Buffer {
  const nonce = Buffer.alloc(12)
  nonce[0] = 0x43 // 'C'
  nonce[1] = 0x44 // 'D'
  nonce[2] = 0x57 // 'W'
  nonce[3] = dirByte
  nonce.writeBigUInt64BE(BigInt(seq), 4)
  return nonce
}

function buildChannelAad(dirByte: number, seq: number): Buffer {
  return Buffer.from(`cd-wt-ws-v1|${dirByte}|${seq}`, 'utf8')
}

/** Directional AES-256-GCM WebSocket message cipher with strict monotonic sequence nonces
 *  (zero replay, zero reordering, wire-compatible with `BrowserLanChannelCipher` in `lanCrypto.ts`). */
export class NodeLanChannelCipher {
  private readonly txKey: Buffer
  private readonly rxKey: Buffer
  private readonly txDir: number
  private readonly rxDir: number
  private txSeq = 0
  private rxSeq = 0

  constructor(role: 'host' | 'guest', c2sKey: Buffer, s2cKey: Buffer) {
    if (c2sKey.length !== 32 || s2cKey.length !== 32) {
      throw new Error('Channel keys must be 32 bytes')
    }
    this.txKey = Buffer.from(role === 'host' ? s2cKey : c2sKey)
    this.rxKey = Buffer.from(role === 'host' ? c2sKey : s2cKey)
    // Direction byte: 1 = guest->host (c2s), 2 = host->guest (s2c)
    this.txDir = role === 'host' ? 2 : 1
    this.rxDir = role === 'host' ? 1 : 2
  }

  encrypt(plaintext: string): string {
    const seq = this.txSeq++
    const nonce = buildChannelNonce(this.txDir, seq)
    const aad = buildChannelAad(this.txDir, seq)
    const cipher = crypto.createCipheriv('aes-256-gcm', this.txKey, nonce)
    cipher.setAAD(aad)
    const ct = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final(), cipher.getAuthTag()])
    return JSON.stringify({ t: 'enc', seq, ct: ct.toString('base64') })
  }

  decrypt(envelopeJson: string): string | null {
    let parsed: any
    try {
      parsed = JSON.parse(envelopeJson)
    } catch {
      return null
    }
    return this.decryptEnvelope(parsed)
  }

  decryptEnvelope(parsed: any): string | null {
    if (!parsed || parsed.t !== 'enc' || typeof parsed.seq !== 'number' || typeof parsed.ct !== 'string') {
      return null
    }
    if (parsed.seq !== this.rxSeq) return null
    try {
      const raw = Buffer.from(parsed.ct, 'base64')
      if (raw.length < 16) return null
      const ct = raw.subarray(0, raw.length - 16)
      const tag = raw.subarray(raw.length - 16)
      const nonce = buildChannelNonce(this.rxDir, parsed.seq)
      const aad = buildChannelAad(this.rxDir, parsed.seq)
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.rxKey, nonce)
      decipher.setAAD(aad)
      decipher.setAuthTag(tag)
      const pt = Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8')
      this.rxSeq++
      return pt
    } catch {
      return null
    }
  }

  zeroize(): void {
    this.txKey.fill(0)
    this.rxKey.fill(0)
  }
}
