import { spawn, type ChildProcess } from 'node:child_process'
import { statSync } from 'node:fs'
import { Readable } from 'node:stream'

// Persistent stdin/stdout client for `media-cache-helper vault-agent`.
// Keeps CDV2 vault key binding (`CD_APP_KEY_SALT`) strictly inside the native Rust helper so
// `app.asar` never carries the vault binding secret.

const INITIAL_OPEN_SLICE_BYTES = 128 * 1024 // fast probe on open-ended <video> ranges
const RAMP_SLICE_BYTES = 512 * 1024
const STREAM_SLICE_BYTES = 1024 * 1024 // 1 MiB per sustained range-read RPC chunk
const STAT_CACHE_CAP = 32

interface VaultAgentRespHeader {
  ok: boolean
  size?: number
  len?: number
  data?: string
  error?: string
}

interface PendingReq {
  resolve: (val: { header: VaultAgentRespHeader; body: Buffer }) => void
  reject: (err: Error) => void
}

interface StatEntry {
  diskSize: number
  mtimeMs: number
  plaintextSize: number
}

function cleanVaultChildEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.LD_PRELOAD
  delete env.LD_AUDIT
  delete env.DYLD_INSERT_LIBRARIES
  return env
}

function makeAbortError(): Error {
  const err = new Error('Native vault read aborted')
  err.name = 'AbortError'
  return err
}

export class NativeVaultClient {
  private child: ChildProcess | null = null
  // O(N) chunked stdout buffer (avoids O(N^2) Buffer.concat across 64 KiB pipe reads).
  private carryChunks: Buffer[] = []
  private carryOffset = 0
  private carryLen = 0
  private waitingHeader: VaultAgentRespHeader | null = null
  private inflight: PendingReq | null = null
  private queue: Promise<void> = Promise.resolve()
  private statCache = new Map<string, StatEntry>()
  private closed = false

  constructor(private readonly toolPath: string) {}

  /** Pre-spawns `vault-agent` in the background so host attestation completes before first play. */
  warm(): void {
    if (this.closed) return
    try {
      this.ensureWorker()
    } catch {
      /* ignore; real operations surface errors */
    }
  }

  private resetCarry(): void {
    this.carryChunks = []
    this.carryOffset = 0
    this.carryLen = 0
  }

  private indexOfByte(byte: number): number {
    let seen = 0
    for (let i = 0; i < this.carryChunks.length; i++) {
      const buf = this.carryChunks[i]
      const start = i === 0 ? this.carryOffset : 0
      const hit = buf.indexOf(byte, start)
      if (hit >= 0) return seen + (hit - start)
      seen += buf.length - start
    }
    return -1
  }

  private consumeBytes(n: number): Buffer {
    if (n <= 0) return Buffer.alloc(0)
    const first = this.carryChunks[0]
    const firstAvail = first.length - this.carryOffset
    if (firstAvail >= n) {
      const out = Buffer.from(first.subarray(this.carryOffset, this.carryOffset + n))
      this.carryOffset += n
      this.carryLen -= n
      if (this.carryOffset >= first.length) {
        this.carryChunks.shift()
        this.carryOffset = 0
      }
      return out
    }
    const out = Buffer.allocUnsafe(n)
    let written = 0
    while (written < n && this.carryChunks.length > 0) {
      const cur = this.carryChunks[0]
      const avail = cur.length - this.carryOffset
      const take = Math.min(n - written, avail)
      cur.copy(out, written, this.carryOffset, this.carryOffset + take)
      written += take
      this.carryOffset += take
      this.carryLen -= take
      if (this.carryOffset >= cur.length) {
        this.carryChunks.shift()
        this.carryOffset = 0
      }
    }
    return out
  }

  private ensureWorker(): ChildProcess {
    if (this.closed) throw new Error('Native vault client is closed')
    if (this.child && this.child.exitCode === null && this.child.signalCode === null && !this.child.killed) {
      return this.child
    }
    const child = spawn(this.toolPath, ['vault-agent'], {
      windowsHide: true,
      env: cleanVaultChildEnv(),
      stdio: ['pipe', 'pipe', 'pipe']
    })
    this.child = child
    this.resetCarry()
    this.waitingHeader = null

    let lastStderr = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      lastStderr = (lastStderr + chunk).slice(-1000)
    })

    child.stdout?.on('data', (chunk: Buffer) => {
      this.onStdout(chunk)
    })

    const failInflight = (msg: string) => {
      if (this.child === child) {
        this.child = null
        this.resetCarry()
        this.waitingHeader = null
      }
      const cur = this.inflight
      this.inflight = null
      if (cur) cur.reject(new Error(msg))
    }

    child.on('error', (err) => failInflight(`vault-agent failed to start: ${err.message}`))
    child.on('close', (code) => {
      const detail = lastStderr.trim() || `exit ${code ?? 'signal'}`
      failInflight(`vault-agent exited (${detail})`)
    })

    return child
  }

  private onStdout(chunk: Buffer): void {
    if (chunk.length > 0) {
      this.carryChunks.push(chunk)
      this.carryLen += chunk.length
    }
    while (this.inflight) {
      if (!this.waitingHeader) {
        const nl = this.indexOfByte(0x0a)
        if (nl < 0) return
        const lineBuf = this.consumeBytes(nl + 1)
        const line = lineBuf.subarray(0, nl).toString('utf8').trim()
        if (!line) continue
        let parsed: VaultAgentRespHeader
        try {
          parsed = JSON.parse(line) as VaultAgentRespHeader
        } catch (err) {
          const cur = this.inflight
          this.inflight = null
          cur.reject(new Error(`Malformed vault-agent response: ${String(err)}`))
          return
        }
        const bodyLen = parsed.ok && typeof parsed.len === 'number' && parsed.len > 0 ? parsed.len : 0
        if (bodyLen === 0) {
          const cur = this.inflight
          this.inflight = null
          cur.resolve({ header: parsed, body: Buffer.alloc(0) })
          continue
        }
        this.waitingHeader = parsed
      }

      const need = this.waitingHeader.len ?? 0
      if (this.carryLen < need) return
      const body = this.consumeBytes(need)
      const header = this.waitingHeader
      this.waitingHeader = null
      const cur = this.inflight
      this.inflight = null
      cur.resolve({ header, body })
    }
  }

  private sendOnce(req: Record<string, unknown>, payload?: Buffer): Promise<{ header: VaultAgentRespHeader; body: Buffer }> {
    return new Promise((resolve, reject) => {
      let child: ChildProcess
      try {
        child = this.ensureWorker()
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)))
        return
      }
      if (!child.stdin || child.stdin.destroyed) {
        reject(new Error('vault-agent stdin is closed'))
        return
      }
      this.inflight = { resolve, reject }
      const line = JSON.stringify(req) + '\n'
      try {
        child.stdin.write(line)
        if (payload && payload.length > 0) {
          child.stdin.write(payload)
        }
      } catch (err) {
        this.inflight = null
        reject(err instanceof Error ? err : new Error(String(err)))
      }
    })
  }

  private request(
    req: Record<string, unknown>,
    payload?: Buffer,
    signal?: AbortSignal
  ): Promise<{ header: VaultAgentRespHeader; body: Buffer }> {
    if (signal?.aborted) return Promise.reject(makeAbortError())
    const run = this.queue.then(async () => {
      if (signal?.aborted) throw makeAbortError()
      const res = await this.sendOnce(req, payload)
      if (!res.header.ok) {
        throw new Error(res.header.error || 'Native vault operation failed')
      }
      return res
    })
    this.queue = run.then(
      () => {},
      () => {}
    )
    return run
  }

  async stat(filePath: string, keyHex: string): Promise<number> {
    const cacheKey = `${filePath}\0${keyHex}`
    let diskMeta: { size: number; mtimeMs: number } | null = null
    try {
      const st = statSync(filePath)
      diskMeta = { size: st.size, mtimeMs: st.mtimeMs }
      const hit = this.statCache.get(cacheKey)
      if (hit && hit.diskSize === st.size && hit.mtimeMs === st.mtimeMs) {
        return hit.plaintextSize
      }
    } catch {
      /* fall through to helper error */
    }
    const { header } = await this.request({ op: 'stat', path: filePath, keyHex })
    if (typeof header.size !== 'number' || !Number.isSafeInteger(header.size) || header.size < 0) {
      throw new Error('Invalid vault size response')
    }
    if (diskMeta) {
      this.statCache.delete(cacheKey)
      this.statCache.set(cacheKey, { diskSize: diskMeta.size, mtimeMs: diskMeta.mtimeMs, plaintextSize: header.size })
      while (this.statCache.size > STAT_CACHE_CAP) {
        const oldest = this.statCache.keys().next().value
        if (oldest !== undefined) this.statCache.delete(oldest)
        else break
      }
    }
    return header.size
  }

  async readRange(
    filePath: string,
    keyHex: string,
    start: number,
    end: number,
    signal?: AbortSignal
  ): Promise<{ size: number; data: Buffer }> {
    const { header, body } = await this.request({ op: 'read', path: filePath, keyHex, start, end }, undefined, signal)
    return { size: header.size ?? 0, data: body }
  }

  async openBuffer(filePath: string, keyHex: string): Promise<Buffer> {
    const { body } = await this.request({ op: 'open_buf', path: filePath, keyHex })
    return body
  }

  async sealBuffer(plain: Buffer, destPath: string, keyHex: string): Promise<number> {
    for (const k of this.statCache.keys()) {
      if (k.startsWith(`${destPath}\0`)) this.statCache.delete(k)
    }
    const { header } = await this.request(
      { op: 'seal_buf', path: destPath, keyHex, dataLen: plain.length },
      plain
    )
    return header.size ?? plain.length
  }

  /** Seals an ephemeral 32-byte LAN stream key inside the attested native helper so only another
   *  genuine helper with matching build secret and verified `app.asar.sig` can unwrap it. */
  async wrapStreamKey(keyHex: string, context: string): Promise<string> {
    const { header } = await this.request({ op: 'wrap_stream_key', keyHex, context })
    if (typeof header.data !== 'string' || !header.data) {
      throw new Error('Invalid wrapped stream key response')
    }
    return header.data
  }

  /** Unwraps a 32-byte LAN stream key via the attested native helper. */
  async unwrapStreamKey(wrapped: string, context: string): Promise<Buffer> {
    const { body } = await this.request({ op: 'unwrap_stream_key', wrapped, context })
    if (body.length !== 32) {
      throw new Error('Invalid unwrapped stream key length')
    }
    return body
  }

  /** Opens an on-demand Web ReadableStream over `[start, end]` with zero eager read-ahead and
   *  immediate queue cancellation when the HTTP consumer aborts a Range request. */
  async createWebReadStream(
    filePath: string,
    keyHex: string,
    range?: { start: number; end: number },
    knownSize?: number
  ): Promise<{ stream: ReadableStream<Uint8Array>; plaintextSize: number }> {
    const plaintextSize = knownSize ?? (await this.stat(filePath, keyHex))
    const start = range ? Math.max(0, range.start) : 0
    const end = range ? Math.min(plaintextSize - 1, range.end) : plaintextSize - 1

    if (plaintextSize === 0 || start > end) {
      return {
        stream: new ReadableStream<Uint8Array>({
          start(c) {
            c.close()
          }
        }),
        plaintextSize
      }
    }

    const client = this
    const ac = new AbortController()
    const totalRequested = end - start + 1
    let pos = start
    let pullCount = 0

    const stream = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          if (ac.signal.aborted || pos > end) {
            if (!ac.signal.aborted) controller.close()
            return
          }
          // Bounded small ranges (<= 1 MiB) read in a single RPC; open-ended ranges ramp up from
          // 128 KiB -> 512 KiB -> 1 MiB so header/seek probes never waste I/O.
          const sliceSize =
            totalRequested <= STREAM_SLICE_BYTES
              ? totalRequested
              : pullCount === 0
                ? INITIAL_OPEN_SLICE_BYTES
                : pullCount === 1
                  ? RAMP_SLICE_BYTES
                  : STREAM_SLICE_BYTES
          pullCount++
          const sliceEnd = Math.min(end, pos + sliceSize - 1)
          try {
            const { data } = await client.readRange(filePath, keyHex, pos, sliceEnd, ac.signal)
            if (ac.signal.aborted) return
            if (data.length === 0) {
              controller.close()
              return
            }
            pos += data.length
            controller.enqueue(data)
            if (pos > end) controller.close()
          } catch (err) {
            if (ac.signal.aborted) return
            controller.error(err)
          }
        },
        cancel() {
          ac.abort()
        }
      },
      { highWaterMark: 1 }
    )

    return { stream, plaintextSize }
  }

  /** Opens a lazy Node Readable decrypted reader over `[start, end]` backed by `vault-agent`. */
  async createReadStream(
    filePath: string,
    keyHex: string,
    range?: { start: number; end: number },
    knownSize?: number
  ): Promise<{ stream: Readable; plaintextSize: number }> {
    const plaintextSize = knownSize ?? (await this.stat(filePath, keyHex))
    const start = range ? Math.max(0, range.start) : 0
    const end = range ? Math.min(plaintextSize - 1, range.end) : plaintextSize - 1

    if (plaintextSize === 0 || start > end) {
      return { stream: Readable.from([]), plaintextSize }
    }

    const client = this
    const ac = new AbortController()
    async function* pullSlices() {
      let pos = start
      while (pos <= end && !ac.signal.aborted) {
        const sliceEnd = Math.min(end, pos + STREAM_SLICE_BYTES - 1)
        const { data } = await client.readRange(filePath, keyHex, pos, sliceEnd, ac.signal)
        if (data.length === 0 || ac.signal.aborted) break
        yield data
        pos += data.length
      }
    }

    const stream = Readable.from(pullSlices(), { highWaterMark: 2 })
    stream.once('close', () => ac.abort())
    return { stream, plaintextSize }
  }

  close(): void {
    this.closed = true
    this.statCache.clear()
    const cur = this.child
    this.child = null
    if (!cur) return
    try {
      cur.stdin?.write('{"op":"quit"}\n')
      cur.stdin?.end()
    } catch {
      /* ignore */
    }
    const timer = setTimeout(() => {
      try {
        if (cur.exitCode === null && cur.signalCode === null) cur.kill('SIGTERM')
      } catch {
        /* ignore */
      }
    }, 800)
    timer.unref?.()
  }
}
