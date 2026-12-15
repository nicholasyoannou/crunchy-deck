import http from 'node:http'
import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { on: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: () => {} }
}))

import { cpaceFinish, cpaceStart, NodeLanChannelCipher } from './lanPake'
import {
  computeEcdhCommitment,
  computeLanVerifyCode,
  computeRoomCodeSecretHex,
  computeRoomTag,
  deriveLanHandshakeKey,
  deriveProximityCredentials
} from './proximityWifi'
import { createLanHostServer, decodeWsFrames, encodeWsFrame, isPrivateLanAddress, type PendingLanPeer } from './watchTogetherLan'

interface PakeClientHandle {
  ws: WebSocket
  cipher: NodeLanChannelCipher
  nonce: string
  expectedAuthHost: string
  sendEnc(msg: Record<string, unknown>): void
  decodeWire(raw: string): any
}

/** Runs the commit-before-nonce CPace PAKE handshake as a test client and invokes `onMsg` on decoded frames. */
function connectPakeClient(
  port: number,
  handshakeKey: Buffer,
  hello: { name: string; ecdhPub: string },
  opts: {
    swapEcdhPub?: string
    swapPakePub?: string
    onChallenge?: (challenge: any) => void
    onRawWire?: (raw: string) => void
    onMsg: (msg: any, handle: PakeClientHandle) => void
    onError?: (err: Error) => void
  }
): WebSocket {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`)
  const ecdhHash = computeEcdhCommitment(hello.ecdhPub)
  const pake = cpaceStart(handshakeKey)
  let cipher: NodeLanChannelCipher | null = null
  let sessionNonce = ''
  let expectedAuthHost = ''

  const decodeWire = (rawStr: string): any => {
    const raw = JSON.parse(rawStr)
    if (raw?.t === 'enc' && cipher) {
      const pt = cipher.decryptEnvelope(raw)
      return pt ? JSON.parse(pt) : { t: '__decrypt_failed__' }
    }
    return raw
  }

  ws.onopen = () => {
    ws.send(JSON.stringify({ t: 'key-commit', ecdhHash, pakeHash: pake.pakeHash }))
  }

  ws.onmessage = (e) => {
    const rawStr = String(e.data)
    opts.onRawWire?.(rawStr)
    const msg = decodeWire(rawStr)
    if (msg.t === 'auth-challenge') {
      sessionNonce = msg.nonce
      opts.onChallenge?.(msg)
      const keys = cpaceFinish({
        role: 'guest',
        scalar: pake.scalar,
        ownPubHex: pake.pubHex,
        peerPubHex: msg.hostPakePub,
        nonce: msg.nonce,
        ecdhHash
      })
      cipher = new NodeLanChannelCipher('guest', keys.c2sKey, keys.s2cKey)
      expectedAuthHost = keys.authHost
      const encHello = JSON.parse(
        cipher.encrypt(
          JSON.stringify({
            t: 'hello',
            name: hello.name,
            ecdhPub: opts.swapEcdhPub ?? hello.ecdhPub
          })
        )
      )
      ws.send(
        JSON.stringify({
          t: 'hello-pake',
          pakePub: opts.swapPakePub ?? pake.pubHex,
          authGuest: keys.authGuest,
          enc: encHello
        })
      )
      return
    }
    const handle: PakeClientHandle = {
      ws,
      cipher: cipher!,
      nonce: sessionNonce,
      expectedAuthHost,
      sendEnc: (m) => ws.send(cipher!.encrypt(JSON.stringify(m))),
      decodeWire
    }
    opts.onMsg(msg, handle)
  }

  ws.onerror = () => opts.onError?.(new Error('ws error'))
  return ws
}

describe('watchTogetherLan helpers', () => {
  it('allows only loopback, link-local, and RFC1918/ULA LAN addresses', () => {
    expect(isPrivateLanAddress('127.0.0.1')).toBe(true)
    expect(isPrivateLanAddress('::ffff:10.172.143.73')).toBe(true)
    expect(isPrivateLanAddress('192.168.1.42')).toBe(true)
    expect(isPrivateLanAddress('172.16.0.5')).toBe(true)
    expect(isPrivateLanAddress('172.31.255.1')).toBe(true)
    expect(isPrivateLanAddress('fe80::1')).toBe(true)
    expect(isPrivateLanAddress('8.8.8.8')).toBe(false)
    expect(isPrivateLanAddress('172.32.0.1')).toBe(false)
    expect(isPrivateLanAddress('1.1.1.1')).toBe(false)
  })

  it('round-trips small and medium WebSocket frames', () => {
    const small = Buffer.from('{"t":"ping","id":1}')
    const medium = Buffer.from('x'.repeat(2048))
    const combined = Buffer.concat([encodeWsFrame(0x01, small), encodeWsFrame(0x01, medium)])
    const decoded = decodeWsFrames(combined)
    expect(decoded.error).toBeUndefined()
    expect(decoded.remaining.length).toBe(0)
    expect(decoded.frames).toHaveLength(2)
    expect(decoded.frames[0].payload.toString('utf8')).toBe(small.toString('utf8'))
    expect(decoded.frames[1].payload.toString('utf8')).toBe(medium.toString('utf8'))
  })

  it('accepts a local WebSocket client via CPace PAKE and encrypts all post-handshake JSON frames', async () => {
    const joined: Array<{ peerId: string; admittedVia: string }> = []
    const received: string[] = []
    const rawWires: string[] = []
    const left: string[] = []
    const openKey = deriveLanHandshakeKey('', '')

    const host = await createLanHostServer(
      {
        roomCode: 'K7M-2P9',
        hostId: 'host-1',
        hostName: 'TestHost',
        hostAvatar: '',
        title: 'Test Show',
        episodeLabel: 'S1 E1',
        videoShare: true,
        peers: 1
      },
      {
        onJoin: (peerId, _ip, admittedVia) => joined.push({ peerId, admittedVia }),
        onMessage: (peerId, text) => {
          received.push(text)
          host.send(peerId, JSON.stringify({ t: 'pong', secretEpisode: 'Frieren-E1' }))
        },
        onLeave: (peerId) => left.push(peerId)
      },
      { security: 'open', appSalt: '' }
    )

    try {
      let pakeOk: any = null
      let expectedAuthHost = ''
      const reply = await new Promise<any>((resolve, reject) => {
        connectPakeClient(
          host.port,
          openKey,
          { name: 'Guest', ecdhPub: 'guest-pub-1' },
          {
            onRawWire: (raw) => rawWires.push(raw),
            onMsg: (msg, h) => {
              if (msg.t === 'pake-ok') {
                pakeOk = msg
                expectedAuthHost = h.expectedAuthHost
                return
              }
              resolve(msg)
              h.ws.close()
            },
            onError: reject
          }
        )
      })
      expect(pakeOk?.authHost).toBe(expectedAuthHost)
      expect(joined).toHaveLength(1)
      expect(joined[0].admittedVia).toBe('open')
      expect(JSON.parse(received[0])).toMatchObject({ t: 'hello', name: 'Guest' })
      expect(reply).toMatchObject({ t: 'pong', secretEpisode: 'Frieren-E1' })
      // Verify the reply crossed the wire encrypted (`t: 'enc'`) with zero plaintext episode leak.
      expect(rawWires.some((w) => w.includes('"t":"enc"'))).toBe(true)
      expect(rawWires.some((w) => w.includes('Frieren-E1'))).toBe(false)
    } finally {
      host.close()
    }
  })

  it('enforces 6-digit PIN CPace PAKE, mutual authHost, commitment check, Host Accept + 6-digit SAS, and Lock Room', async () => {
    const appSalt = 'release-ci-secret-0123456789abcdef'
    const creds = deriveProximityCredentials('482917')
    const wrongCreds = deriveProximityCredentials('482918')
    const validKey = deriveLanHandshakeKey(appSalt, creds.authSecretHex)
    const wrongKey = deriveLanHandshakeKey(appSalt, wrongCreds.authSecretHex)
    const guestPub = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEtestGuestPublicKeyBase64=='
    const pending: PendingLanPeer[] = []
    const joined: string[] = []
    const received: string[] = []

    const host = await createLanHostServer(
      {
        roomCode: '482-917',
        hostId: 'host-prox',
        hostName: 'DeckHost',
        hostAvatar: '',
        title: 'Frieren',
        episodeLabel: 'E6',
        videoShare: true,
        peers: 1,
        proximity: true,
        requireApproval: true
      },
      {
        onJoin: (peerId) => joined.push(peerId),
        onMessage: (peerId, text) => {
          received.push(text)
          const msg = JSON.parse(text)
          if (msg.t === 'ping') host.send(peerId, JSON.stringify({ t: 'pong', id: msg.id }))
        },
        onLeave: () => {},
        onPendingJoin: (req) => pending.push(req)
      },
      {
        requireApproval: true,
        authSecretHex: creds.authSecretHex,
        appSalt,
        approvalTimeoutMs: 10_000
      }
    )

    try {
      // 1) Wrong PIN fails CPace key confirmation before ever reaching Host approval.
      const wrongEnd = await new Promise<any>((resolve, reject) => {
        connectPakeClient(
          host.port,
          wrongKey,
          { name: 'Intruder', ecdhPub: guestPub },
          {
            onMsg: (msg, h) => {
              if (msg.t === 'end') {
                resolve(msg)
                h.ws.close()
              }
            },
            onError: reject
          }
        )
      })
      expect(wrongEnd.reason).toMatch(/wrong 6-digit pin/i)
      expect(pending).toHaveLength(0)
      expect(joined).toHaveLength(0)

      // 2) Active MITM swapping ecdhPub after commit fails commitment check immediately (no SAS grinding).
      const mitmEnd = await new Promise<any>((resolve, reject) => {
        connectPakeClient(
          host.port,
          validKey,
          { name: 'Mitm', ecdhPub: guestPub },
          {
            swapEcdhPub: 'MITM_SUBSTITUTED_PUB',
            onMsg: (msg, h) => {
              if (msg.t === 'end') {
                resolve(msg)
                h.ws.close()
              }
            },
            onError: reject
          }
        )
      })
      expect(mitmEnd.reason).toMatch(/key commitment mismatch/i)
      expect(pending).toHaveLength(0)

      // 3) Correct PIN + committed PAKE yields mutual `pake-ok` (`authHost`) then enters pending queue with matching 6-digit SAS; NOT admitted until Host accepts.
      let clientHandle: PakeClientHandle | null = null
      let pakeOkMsg: any = null
      let awaitingMsg: any = null
      await new Promise<void>((resolve, reject) => {
        connectPakeClient(
          host.port,
          validKey,
          { name: 'FriendDeck', ecdhPub: guestPub },
          {
            onMsg: (msg, h) => {
              if (msg.t === 'pake-ok') {
                pakeOkMsg = msg
              }
              if (msg.t === 'awaiting-approval') {
                clientHandle = h
                awaitingMsg = msg
                resolve()
              }
            },
            onError: reject
          }
        )
      })

      expect(pakeOkMsg?.authHost).toBe(clientHandle!.expectedAuthHost)
      expect(pending).toHaveLength(1)
      expect(pending[0].name).toBe('FriendDeck')
      expect(pending[0].verifyCode).toBe(computeLanVerifyCode(clientHandle!.nonce, guestPub))
      expect(awaitingMsg.verifyCode).toBe(pending[0].verifyCode)
      expect(joined).toHaveLength(0)
      expect(received).toHaveLength(0)
      expect(host.hasActivePeerIp('127.0.0.1')).toBe(false)

      // 4) Host accepts -> peer admitted and encrypted ping/pong works over the PAKE-derived channel cipher.
      const pongPromise = new Promise<any>((resolve) => {
        const ws = clientHandle!.ws
        ws.onmessage = (e) => {
          const msg = clientHandle!.decodeWire(String(e.data))
          if (msg.t === 'pong') resolve(msg)
        }
      })
      expect(host.approvePeer(pending[0].peerId, true)).toBe(true)
      expect(joined).toHaveLength(1)
      expect(host.hasActivePeerIp('127.0.0.1')).toBe(true)

      clientHandle!.sendEnc({ t: 'ping', id: 7 })
      const pong = await pongPromise
      expect(pong).toEqual({ t: 'pong', id: 7 })

      // 5) Locking the room rejects new incoming connections immediately.
      host.setLocked(true)
      expect(host.isLocked()).toBe(true)
      const lockedEnd = await new Promise<any>((resolve, reject) => {
        const ws2 = new WebSocket(`ws://127.0.0.1:${host.port}`)
        ws2.onmessage = (e) => {
          const msg = JSON.parse(String(e.data))
          if (msg.t === 'end') {
            resolve(msg)
            ws2.close()
          }
        }
        ws2.onerror = () => reject(new Error('ws2 error'))
      })
      expect(lockedEnd.reason).toMatch(/locked/i)

      clientHandle!.ws.close()
    } finally {
      host.close()
    }
  })

  it('enforces appSalt PAKE on open rooms, switches to Code Required dynamically, and revokes access on kickAll', async () => {
    const appSalt = 'ci-secret-abc123'
    const roomCode = 'K7M-2P9'
    expect(computeRoomTag(roomCode, 'beacon-salt-1')).toMatch(/^[0-9a-f]{8}$/)
    expect(computeRoomTag(roomCode)).toBe('')
    const openKey = deriveLanHandshakeKey(appSalt, '')
    const badSaltKey = deriveLanHandshakeKey('wrong-app-salt', '')
    const codeKey = deriveLanHandshakeKey(appSalt, computeRoomCodeSecretHex(roomCode))
    const guestPub = 'guest-ecdh-pub-42'

    const left: string[] = []
    const host = await createLanHostServer(
      {
        roomCode,
        hostId: 'host-wifi',
        hostName: 'Host',
        hostAvatar: '',
        title: 'Show',
        episodeLabel: 'E1',
        videoShare: true,
        peers: 1
      },
      {
        onJoin: () => {},
        onMessage: (peerId, text) => {
          const m = JSON.parse(text)
          if (m.t === 'hello') host.send(peerId, JSON.stringify({ t: 'hello', isHost: true, name: 'Host' }))
        },
        onLeave: (peerId) => left.push(peerId)
      },
      { appSalt, security: 'open' }
    )

    try {
      // 1) External client without matching appSalt fails PAKE even in Open mode.
      const unauthEnd = await new Promise<any>((resolve) => {
        connectPakeClient(
          host.port,
          badSaltKey,
          { name: 'Script', ecdhPub: guestPub },
          {
            onMsg: (m, h) => {
              if (m.t === 'end') {
                resolve(m)
                h.ws.close()
              }
            }
          }
        )
      })
      expect(unauthEnd.reason).toMatch(/authentication failed/i)

      // 2) Switch room security to 'code' -> openKey now rejected, codeKey admitted.
      host.setSecurity('code')
      const noCodeEnd = await new Promise<any>((resolve) => {
        connectPakeClient(
          host.port,
          openKey,
          { name: 'NoCode', ecdhPub: guestPub },
          {
            onChallenge: (m) => expect(m.codeRequired).toBe(true),
            onMsg: (m, h) => {
              if (m.t === 'end') {
                resolve(m)
                h.ws.close()
              }
            }
          }
        )
      })
      expect(noCodeEnd.reason).toMatch(/wrong room code/i)

      // 3) Valid room code admitted, then kickAll disconnects (with encrypted end) and revokes hasActivePeerIp immediately.
      const kicked = await new Promise<any>((resolve) => {
        connectPakeClient(
          host.port,
          codeKey,
          { name: 'Friend', ecdhPub: guestPub },
          {
            onMsg: (m, h) => {
              if (m.t === 'hello' && m.isHost) {
                expect(host.hasActivePeers()).toBe(true)
                expect(host.hasActivePeerIp('127.0.0.1')).toBe(true)
                expect(host.kickAll('Removed by host')).toBe(1)
                expect(host.hasActivePeers()).toBe(false)
                expect(host.hasActivePeerIp('127.0.0.1')).toBe(false)
              } else if (m.t === 'end') {
                resolve(m)
                h.ws.close()
              }
            }
          }
        )
      })
      expect(kicked.reason).toMatch(/removed by host/i)
      expect(left).toHaveLength(1)

      // 4) Untrusted browser Origin header is rejected at WebSocket upgrade (CSWSH defense).
      const status = await new Promise<number>((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port: host.port,
          headers: {
            Connection: 'Upgrade',
            Upgrade: 'websocket',
            'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
            'Sec-WebSocket-Version': '13',
            Origin: 'https://evil.example'
          }
        })
        req.on('response', (res) => resolve(res.statusCode ?? 0))
        req.on('error', reject)
        req.end()
      })
      expect(status).toBe(403)
    } finally {
      host.close()
    }
  })

  it('defaults normal rooms to approval and enforces both room code and approval in code-approval mode', async () => {
    const appSalt = 'ci-secret-cafe'
    const roomCode = 'K7M-2P9'
    const openKey = deriveLanHandshakeKey(appSalt, '')
    const codeKey = deriveLanHandshakeKey(appSalt, computeRoomCodeSecretHex(roomCode))
    const guestPub = 'guest-cafe-pub'
    const pending: PendingLanPeer[] = []
    const joined: string[] = []

    const host = await createLanHostServer(
      {
        roomCode,
        hostId: 'host-cafe',
        hostName: 'CafeHost',
        hostAvatar: '',
        title: 'Show',
        episodeLabel: 'E1',
        videoShare: true,
        peers: 1
      },
      {
        onJoin: (pid) => joined.push(pid),
        onMessage: () => {},
        onLeave: () => {},
        onPendingJoin: (req) => pending.push(req)
      },
      { appSalt }
    )

    try {
      // Default security is 'approval' (never 'open').
      expect(host.getSecurity()).toBe('approval')

      // Switch to public Wi-Fi mode ('code-approval'): wrong/missing code rejected before approval.
      host.setSecurity('code-approval')
      const badEnd = await new Promise<any>((resolve) => {
        connectPakeClient(
          host.port,
          openKey,
          { name: 'Stranger', ecdhPub: guestPub },
          {
            onMsg: (m, h) => {
              if (m.t === 'end') {
                resolve(m)
                h.ws.close()
              }
            }
          }
        )
      })
      expect(badEnd.reason).toMatch(/wrong room code/i)
      expect(pending).toHaveLength(0)

      // Valid code enters pending queue with matching 6-digit SAS verifyCode; NOT admitted until host approves.
      let goodHandle: PakeClientHandle | null = null
      const awaitingMsg = await new Promise<any>((resolve) => {
        connectPakeClient(
          host.port,
          codeKey,
          { name: 'Friend', ecdhPub: guestPub },
          {
            onMsg: (m, h) => {
              if (m.t === 'awaiting-approval') {
                goodHandle = h
                resolve(m)
              }
            }
          }
        )
      })
      const expectedSas = computeLanVerifyCode(goodHandle!.nonce, guestPub)
      expect(awaitingMsg.verifyCode).toBe(expectedSas)
      expect(pending).toHaveLength(1)
      expect(pending[0].verifyCode).toBe(expectedSas)
      expect(joined).toHaveLength(0)

      expect(host.approvePeer(pending[0].peerId, true)).toBe(true)
      expect(joined).toHaveLength(1)
      goodHandle!.ws.close()
    } finally {
      host.close()
    }
  })

  it('auto-reverts temporary Open rooms back to Ask to join after the window expires', async () => {
    const changes: Array<{ sec: string; openUntil: number | null }> = []
    const host = await createLanHostServer(
      {
        roomCode: 'K7M-2P9',
        hostId: 'host-temp-open',
        hostName: 'TempOpen',
        hostAvatar: '',
        title: 'Show',
        episodeLabel: 'E1',
        videoShare: true,
        peers: 1
      },
      {
        onJoin: () => {},
        onMessage: () => {},
        onLeave: () => {},
        onSecurityChange: (sec, openUntil) => changes.push({ sec, openUntil })
      },
      { openWindowMs: 80 }
    )

    try {
      expect(host.getSecurity()).toBe('approval')
      expect(host.getOpenUntil()).toBeNull()

      host.setSecurity('open')
      expect(host.getSecurity()).toBe('open')
      expect(host.getOpenUntil()).not.toBeNull()

      await new Promise((r) => setTimeout(r, 150))
      expect(host.getSecurity()).toBe('approval')
      expect(host.getOpenUntil()).toBeNull()
      expect(changes).toEqual([{ sec: 'approval', openUntil: null }])
    } finally {
      host.close()
    }
  })

  it('rate-limits abandoned key-commit reconnects (anti-SAS re-roll) per IP and globally', async () => {
    const host = await createLanHostServer(
      {
        roomCode: 'K7M-2P9',
        hostId: 'host-ratelimit',
        hostName: 'RateHost',
        hostAvatar: '',
        title: 'Show',
        episodeLabel: 'E1',
        videoShare: true,
        peers: 1
      },
      { onJoin: () => {}, onMessage: () => {}, onLeave: () => {} },
      { maxCommitsPerMinute: 3 }
    )

    try {
      const dummyKey = deriveLanHandshakeKey('', '')
      const commitAndDrop = () =>
        new Promise<any>((resolve) => {
          const ws = new WebSocket(`ws://127.0.0.1:${host.port}`)
          const p = cpaceStart(dummyKey)
          ws.onopen = () =>
            ws.send(JSON.stringify({ t: 'key-commit', ecdhHash: computeEcdhCommitment('probe-pub'), pakeHash: p.pakeHash }))
          ws.onmessage = (e) => {
            const m = JSON.parse(String(e.data))
            resolve(m)
            ws.close()
          }
        })

      // First 3 attempts get a challenge nonce and then drop unfinished.
      for (let i = 0; i < 3; i++) {
        const m = await commitAndDrop()
        expect(m.t).toBe('auth-challenge')
      }
      // 4th attempt hits the global per-minute commit cap immediately.
      const blocked = await commitAndDrop()
      expect(blocked.t).toBe('end')
      expect(blocked.reason).toMatch(/too many join attempts/i)
    } finally {
      host.close()
    }
  })
})
