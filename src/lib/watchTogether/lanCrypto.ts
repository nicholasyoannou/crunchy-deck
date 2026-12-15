// Pure WebCrypto (zero external dependencies) P-256 ECDH key agreement + CDVS AES-256-GCM
// stream decryption for LAN Watch Together so tokens, keys, and media bytes are never sent
// in plaintext over Wi-Fi.

const GRANT_HKDF_INFO = new TextEncoder().encode('crunchy-deck-wt-lan-grant-v1')
const GRANT_HKDF_SALT = new Uint8Array(32)
const CDVS_MAGIC = new Uint8Array([0x43, 0x44, 0x56, 0x53]) // "CDVS"

export interface SealedLanGrant {
  ecdhPub: string
  iv: string
  ct: string
}

export interface LanEcdhKeyPair {
  privateKey: CryptoKey
  publicKeyB64: string
}

function bytesToB64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i])
  return btoa(bin)
}

function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64)
  const out = new Uint8Array(new ArrayBuffer(bin.length))
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

function hexToBytes(hex: string): Uint8Array<ArrayBuffer> {
  const clean = hex.trim()
  if (clean.length % 2 !== 0) throw new Error('Invalid hex length')
  const out = new Uint8Array(new ArrayBuffer(clean.length / 2))
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16)
  }
  return out
}

async function deriveGrantKey(privateKey: CryptoKey, peerSpkiB64: string): Promise<CryptoKey> {
  const peerPub = await crypto.subtle.importKey(
    'spki',
    b64ToBytes(peerSpkiB64),
    { name: 'ECDH', namedCurve: 'P-256' },
    false,
    []
  )
  const bits = await crypto.subtle.deriveBits({ name: 'ECDH', public: peerPub }, privateKey, 256)
  const hkdfKey = await crypto.subtle.importKey('raw', bits, 'HKDF', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: GRANT_HKDF_SALT, info: GRANT_HKDF_INFO },
    hkdfKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  )
}

/** Generates an ephemeral, non-extractable P-256 ECDH keypair for a LAN Watch Together session. */
export async function generateLanEcdhKeyPair(): Promise<LanEcdhKeyPair> {
  const kp = await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, false, ['deriveBits'])
  const spki = await crypto.subtle.exportKey('spki', kp.publicKey)
  return {
    privateKey: kp.privateKey,
    publicKeyB64: bytesToB64(new Uint8Array(spki))
  }
}

/** SHA-256 commitment to the guest's P-256 ECDH public key, sent before the host reveals `nonce`. */
export async function computeEcdhCommitment(ecdhPub: string): Promise<string> {
  if (!ecdhPub) return ''
  const bytes = new TextEncoder().encode(`cd-wt-ecdh-commit-v1|${ecdhPub}`)
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** 6-digit Short Authentication String (SAS, formatted `482 917`) matching `computeLanVerifyCode`
 *  in the main process. Bound to the committed `guestEcdhPub` + host's post-commit `nonce`. */
export async function computeLanVerifyCode(nonce: string, guestEcdhPub: string): Promise<string> {
  if (!nonce || !guestEcdhPub) return ''
  const bytes = new TextEncoder().encode(`cd-wt-sas-v2|${nonce}|${guestEcdhPub}`)
  const hash = await crypto.subtle.digest('SHA-256', bytes)
  const view = new DataView(hash)
  const raw = String(view.getUint32(0, false) % 1_000_000).padStart(6, '0')
  return `${raw.slice(0, 3)} ${raw.slice(3)}`
}

function buildWsNonce(dirByte: number, seq: number): Uint8Array<ArrayBuffer> {
  const buf = new ArrayBuffer(12)
  const u8 = new Uint8Array(buf)
  const view = new DataView(buf)
  u8[0] = 0x43 // 'C'
  u8[1] = 0x44 // 'D'
  u8[2] = 0x57 // 'W'
  u8[3] = dirByte
  view.setBigUint64(4, BigInt(seq), false)
  return u8
}

function buildWsAad(dirByte: number, seq: number): Uint8Array<ArrayBuffer> {
  const encoded = new TextEncoder().encode(`cd-wt-ws-v1|${dirByte}|${seq}`)
  const copy = new Uint8Array(new ArrayBuffer(encoded.byteLength))
  copy.set(encoded)
  return copy
}

/** Browser WebCrypto counterpart to `NodeLanChannelCipher` (`electron/lanPake.ts`): encrypts and
 *  authenticates every post-handshake LAN WebSocket JSON message with directional AES-256-GCM keys. */
export class BrowserLanChannelCipher {
  private txSeq = 0
  private rxSeq = 0

  private constructor(
    private readonly txKey: CryptoKey,
    private readonly rxKey: CryptoKey,
    private readonly txDir: number,
    private readonly rxDir: number
  ) {}

  static async create(role: 'host' | 'guest', c2sKeyHex: string, s2cKeyHex: string): Promise<BrowserLanChannelCipher> {
    const c2s = await crypto.subtle.importKey('raw', hexToBytes(c2sKeyHex), { name: 'AES-GCM' }, false, [
      role === 'guest' ? 'encrypt' : 'decrypt'
    ])
    const s2c = await crypto.subtle.importKey('raw', hexToBytes(s2cKeyHex), { name: 'AES-GCM' }, false, [
      role === 'host' ? 'encrypt' : 'decrypt'
    ])
    return new BrowserLanChannelCipher(
      role === 'host' ? s2c : c2s,
      role === 'host' ? c2s : s2c,
      role === 'host' ? 2 : 1,
      role === 'host' ? 1 : 2
    )
  }

  async encrypt(plaintext: string): Promise<string> {
    const seq = this.txSeq++
    const iv = buildWsNonce(this.txDir, seq)
    const additionalData = buildWsAad(this.txDir, seq)
    const pt = new TextEncoder().encode(plaintext)
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, this.txKey, pt))
    return JSON.stringify({ t: 'enc', seq, ct: bytesToB64(ct) })
  }

  async decryptEnvelope(parsed: any): Promise<string | null> {
    if (!parsed || parsed.t !== 'enc' || typeof parsed.seq !== 'number' || typeof parsed.ct !== 'string') {
      return null
    }
    if (parsed.seq !== this.rxSeq) return null
    try {
      const iv = buildWsNonce(this.rxDir, parsed.seq)
      const additionalData = buildWsAad(this.rxDir, parsed.seq)
      const pt = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv, additionalData },
        this.rxKey,
        b64ToBytes(parsed.ct)
      )
      this.rxSeq++
      return new TextDecoder().decode(pt)
    } catch {
      return null
    }
  }
}

/** Encrypts `{ lanToken, wrappedStreamKey }` strictly for one LAN peer's ephemeral
 *  P-256 public key with forward secrecy (fresh ephemeral host keypair per grant). */
export async function sealLanStreamGrant(
  peerPubSpkiB64: string,
  payload: { lanToken: string; wrappedStreamKey: string }
): Promise<SealedLanGrant> {
  if (!payload?.lanToken || !payload?.wrappedStreamKey) {
    throw new Error('LAN stream grant requires a helper-wrapped stream key')
  }
  const hostKp = await generateLanEcdhKeyPair()
  const aesKey = await deriveGrantKey(hostKp.privateKey, peerPubSpkiB64)
  const iv = crypto.getRandomValues(new Uint8Array(new ArrayBuffer(12)))
  const pt = new TextEncoder().encode(JSON.stringify(payload))
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aesKey, pt)
  return {
    ecdhPub: hostKp.publicKeyB64,
    iv: bytesToB64(iv),
    ct: bytesToB64(new Uint8Array(ct))
  }
}

/** Decrypts a host's sealed grant using the guest's non-extractable ECDH private key, unwraps
 *  the helper-sealed stream key through the guest's attested helper, and imports the session
 *  stream key as a non-extractable AES-256-GCM CryptoKey. Plaintext key grants are refused. */
export async function openLanStreamGrant(
  ownPrivateKey: CryptoKey,
  grant: SealedLanGrant,
  unwrapKey?: (wrapped: string) => Promise<Uint8Array<ArrayBuffer>>
): Promise<{ lanToken: string; streamKey: CryptoKey }> {
  const aesKey = await deriveGrantKey(ownPrivateKey, grant.ecdhPub)
  const plainBuf = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64ToBytes(grant.iv) },
    aesKey,
    b64ToBytes(grant.ct)
  )
  const parsed = JSON.parse(new TextDecoder().decode(plainBuf)) as {
    lanToken?: string
    wrappedStreamKey?: string
  }
  if (!parsed?.lanToken || typeof parsed?.wrappedStreamKey !== 'string' || !parsed.wrappedStreamKey) {
    throw new Error('Malformed LAN stream grant: wrapped stream key is required')
  }
  if (!unwrapKey) {
    throw new Error('Attested local helper is required to open this LAN stream')
  }
  const keyBytes = await unwrapKey(parsed.wrappedStreamKey)
  if (keyBytes.byteLength !== 32) {
    keyBytes.fill(0)
    throw new Error('Invalid LAN stream key length')
  }
  const streamKey = await crypto.subtle.importKey('raw', keyBytes, 'AES-GCM', false, ['decrypt'])
  keyBytes.fill(0)
  return { lanToken: parsed.lanToken, streamKey }
}

/** Verifies and decrypts one `CDVS` AES-256-GCM frame in memory using hardware WebCrypto. */
export async function decryptCdvsFrame(
  streamKey: CryptoKey,
  baseNonce: Uint8Array,
  frameIndex: bigint,
  ciphertextWithTag: Uint8Array
): Promise<Uint8Array> {
  const nonce = new Uint8Array(new ArrayBuffer(12))
  nonce.set(baseNonce)
  const idxView = new DataView(new ArrayBuffer(8))
  idxView.setBigUint64(0, frameIndex, false)
  const idxBytes = new Uint8Array(idxView.buffer)
  for (let i = 0; i < 8; i++) nonce[4 + i] ^= idxBytes[i]

  const aad = new Uint8Array(new ArrayBuffer(24))
  aad.set(CDVS_MAGIC, 0)
  aad.set(baseNonce, 4)
  aad.set(idxBytes, 16)

  const ctCopy = new Uint8Array(new ArrayBuffer(ciphertextWithTag.byteLength))
  ctCopy.set(ciphertextWithTag)

  const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: nonce, additionalData: aad }, streamKey, ctCopy)
  return new Uint8Array(plain)
}

export function isCdvsHeader(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 16 &&
    bytes[0] === CDVS_MAGIC[0] &&
    bytes[1] === CDVS_MAGIC[1] &&
    bytes[2] === CDVS_MAGIC[2] &&
    bytes[3] === CDVS_MAGIC[3]
  )
}
