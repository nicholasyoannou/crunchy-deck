import { spawn, type ChildProcess } from 'node:child_process'
import { Readable } from 'node:stream'

// Persistent stdin/stdout client for `media-cache-helper vault-agent`.
// Keeps CDV2 vault key binding (`CD_APP_KEY_SALT`) strictly inside the native Rust helper so
// `app.asar` never carries the vault binding secret.

const STREAM_SLICE_BYTES = 1024 * 1024 // 1 MiB per range-read RPC chunk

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

function cleanVaultChildEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env }
  delete env.LD_PRELOAD
  delete env.LD_AUDIT
  delete env.DYLD_INSERT_LIBRARIES
  return env
}

export class NativeVaultClient {
  private child: ChildProcess | null = null
  private carry: Buffer = Buffer.alloc(0)
  private waitingHeader: VaultAgentRespHeader | null = null
  private inflight: PendingReq | null = null
  private queue: Promise<void> = Promise.resolve()
  private closed = false

  constructor(private readonly toolPath: string) {}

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
    this.carry = Buffer.alloc(0)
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
        this.carry = Buffer.alloc(0)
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
    this.carry = this.carry.length > 0 ? Buffer.concat([this.carry, chunk]) : chunk
    while (this.inflight) {
      if (!this.waitingHeader) {
        const nl = this.carry.indexOf(0x0a)
        if (nl < 0) return
        const line = this.carry.subarray(0, nl).toString('utf8').trim()
        this.carry = this.carry.subarray(nl + 1)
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
      if (this.carry.length < need) return
      const body = Buffer.from(this.carry.subarray(0, need))
      this.carry = this.carry.length === need ? Buffer.alloc(0) : this.carry.subarray(need)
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

  private request(req: Record<string, unknown>, payload?: Buffer): Promise<{ header: VaultAgentRespHeader; body: Buffer }> {
    const run = this.queue.then(async () => {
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
    const { header } = await this.request({ op: 'stat', path: filePath, keyHex })
    if (typeof header.size !== 'number' || !Number.isSafeInteger(header.size) || header.size < 0) {
      throw new Error('Invalid vault size response')
    }
    return header.size
  }

  async readRange(filePath: string, keyHex: string, start: number, end: number): Promise<{ size: number; data: Buffer }> {
    const { header, body } = await this.request({ op: 'read', path: filePath, keyHex, start, end })
    return { size: header.size ?? 0, data: body }
  }

  async openBuffer(filePath: string, keyHex: string): Promise<Buffer> {
    const { body } = await this.request({ op: 'open_buf', path: filePath, keyHex })
    return body
  }

  async sealBuffer(plain: Buffer, destPath: string, keyHex: string): Promise<number> {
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

  /** Opens a lazy streaming decrypted reader over `[start, end]` backed by `vault-agent`. */
  async createReadStream(
    filePath: string,
    keyHex: string,
    range?: { start: number; end: number }
  ): Promise<{ stream: Readable; plaintextSize: number }> {
    const plaintextSize = await this.stat(filePath, keyHex)
    const start = range ? Math.max(0, range.start) : 0
    const end = range ? Math.min(plaintextSize - 1, range.end) : plaintextSize - 1

    if (plaintextSize === 0 || start > end) {
      return { stream: Readable.from([]), plaintextSize }
    }

    const client = this
    async function* pullSlices() {
      let pos = start
      while (pos <= end) {
        const sliceEnd = Math.min(end, pos + STREAM_SLICE_BYTES - 1)
        const { data } = await client.readRange(filePath, keyHex, pos, sliceEnd)
        if (data.length === 0) break
        yield data
        pos += data.length
      }
    }

    return { stream: Readable.from(pullSlices()), plaintextSize }
  }

  close(): void {
    this.closed = true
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
