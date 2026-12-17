import { describe, expect, it, vi } from 'vitest'
import crypto from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'

// The queue is Electron-free; only the wiring at the bottom of the module needs it.
vi.mock('electron', () => ({
  app: {},
  BrowserWindow: {},
  dialog: {},
  ipcMain: {},
  protocol: { handle: () => {}, registerSchemesAsPrivileged: () => {} },
  safeStorage: {},
  screen: { getPrimaryDisplay: () => ({ size: { width: 1280, height: 800 } }) },
  shell: {}
}))

import {
  OFFLINE_PROTOCOL,
  createOfflineProtocolHandler,
  createQueue,
  defaultMaxHeightForScreen,
  findFmp4SeekPoint,
  inspectFmp4Init,
  loadSealedJson,
  parseLinuxMounts,
  saveSealedJson,
  verifyToolIntegrity,
  type DownloadItem,
  type QueueDeps,
  type ToolStatus
} from './downloads'
import { isVaultFile, sealBufferToVault } from './cr/offlineVault'
import type { StreamForJob } from './cr/downloadJob'

/** One run of the program: answers `status`, `module stage` and `module accept` from its settings,
 *  and hands a download to whatever the test scripts. */
class FakeProgram {
  status: ToolStatus = {
    engines: ['device', 'pool', 'module'],
    module: { supported: true, browserCopy: '4.10.2710.0', installed: null, consented: false },
    ffmpeg: 'ffmpeg version 1'
  }
  staged = { version: '4.10.2710.0', license: 'The licence text.' }
  runs: string[][] = []
  jobs: any[] = []
  downloads: FakeChild[] = []
  script: (child: FakeChild) => void = (child) => child.close(0)

  spawn = (cmd: string, args: string[]) => {
    const child = new FakeChild()
    this.runs.push(args)
    // A download is answered once the job has arrived on its input; the other commands read nothing.
    if (args.includes('download')) child.stdin.on('finish', () => this.respond(child, args))
    else queueMicrotask(() => this.respond(child, args))
    return child
  }

  private respond(child: FakeChild, args: string[]) {
    if (args.includes('status')) {
      child.stdout.write(JSON.stringify(this.status))
      child.close(0)
    } else if (args.includes('stage')) {
      child.stdout.write(JSON.stringify(this.staged))
      child.close(0)
    } else if (args.includes('accept')) {
      this.status = { ...this.status, module: { ...this.status.module, consented: true, installed: this.staged.version } }
      child.close(0)
    } else if (args.includes('download')) {
      this.jobs.push(child.job)
      this.downloads.push(child)
      this.script(child)
    } else child.close(2)
  }
}

class FakeChild extends EventEmitter {
  stdin = new PassThrough()
  stdout = new PassThrough()
  stderr = new PassThrough()
  killed = false
  private text = ''
  constructor() {
    super()
    this.stdin.on('data', (d) => (this.text += d))
  }
  get job(): any {
    return JSON.parse(this.text)
  }
  event(e: unknown) {
    this.stdout.write(JSON.stringify(e) + '\n')
  }
  close(code: number | null) {
    queueMicrotask(() => this.emit('close', code))
  }
  kill() {
    this.killed = true
    this.close(null) // a kill shows as a close without an exit code
    return true
  }
}

const stream = (id: string): StreamForJob => ({
  accessToken: 'token-abc',
  contentId: id,
  manifestUrl: `https://play.example/v1/${id}/manifest.mpd`,
  licenseUrl: 'https://licence.example/widevine',
  videoToken: `video-${id}`,
  meta: { title: `Title ${id}`, seriesTitle: 'A Made-Up Show', seasonNumber: 1, episodeNumber: 2 }
})

async function until(what: () => boolean, message: string, ms = 2000) {
  const end = Date.now() + ms
  while (!what()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${message}`)
    await new Promise((r) => setTimeout(r, 5))
  }
}

function harness(program: FakeProgram | null, over: Partial<QueueDeps> = {}) {
  const released: string[][] = []
  const resolved: string[] = []
  const removed: string[] = []
  const logs: string[] = []
  const deps: QueueDeps = {
    tool: program ? 'fake-downloader' : null,
    ffmpeg: null,
    dataDir: '/data',
    resolve: async (id) => {
      resolved.push(id)
      return stream(id)
    },
    release: async (...pair) => {
      released.push(pair)
    },
    spawn: (program?.spawn ?? (() => { throw new Error('no program') })) as any,
    exists: () => false,
    mkdir: () => {},
    removeWorking: (p) => removed.push(p),
    log: (...a) => logs.push(a.map(String).join(' ')),
    ...over
  }
  const queue = createQueue(deps, () => ({ dir: path.join('out', 'downloads'), maxHeight: 720 }))
  const changes: number[] = []
  queue.onChange(() => changes.push(changes.length + 1))
  return { queue, released, resolved, removed, logs, changes }
}

const last = (items: DownloadItem[]) => items[items.length - 1]
const finished = (items: DownloadItem[]) => ['done', 'failed', 'cancelled'].includes(last(items).state)

describe('the download queue', () => {
  it('saves an episode, with the job on the program input, and gives the stream token back', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    const h = harness(program)
    h.queue.start('ep-1', { title: 'Title ep-1', seriesTitle: 'A Made-Up Show', seasonNumber: 1, episodeNumber: 2 })
    await until(() => finished(h.queue.snapshotSync().items), 'the download to finish')
    const [item] = h.queue.snapshotSync().items
    expect(item.state).toBe('done')
    expect(item.file).toBe(path.join('out', 'downloads', 'A Made-Up Show - S1E2 - Title ep-1.mp4'))
    expect(h.resolved).toEqual(['ep-1'])
    expect(h.released).toEqual([['ep-1', 'video-ep-1']])
    expect(program.jobs).toHaveLength(1)
    expect(program.jobs[0].manifest).toBe(stream('ep-1').manifestUrl)
    expect(program.jobs[0].licence.headers['X-Cr-Video-Token']).toBe('video-ep-1')
    expect(program.jobs[0].video).toEqual({ maxHeight: 720 })
    expect(program.runs[0]).toContain('--data-dir')
    expect(h.changes.length).toBeGreaterThan(2)
    expect(h.logs.join('\n')).not.toContain('token-abc') // never a token in the log
  })

  it('follows the progress the program reports', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    program.script = (child) => {
      child.event({ event: 'track', track: { kind: 'video', height: 720 } })
      child.event({ event: 'progress', received: 1048576, total: 4194304, bytesPerSecond: 2097152 })
      child.close(0)
    }
    const h = harness(program)
    h.queue.start('ep-1')
    await until(() => finished(h.queue.snapshotSync().items), 'the download to finish')
    const [item] = h.queue.snapshotSync().items
    expect(item).toMatchObject({ state: 'done', received: 1048576, total: 4194304, bytesPerSecond: 2097152, height: 720, title: 'Title ep-1' })
  })

  it('reports a failure by its code, and still gives the stream token back', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    program.script = (child) => {
      child.event({ event: 'failed', code: 'licence-refused', message: 'the server said no' })
      child.stderr.write('media-cache-helper: failed: the server said no\n')
      child.close(1)
    }
    const h = harness(program)
    h.queue.start('ep-1')
    await until(() => finished(h.queue.snapshotSync().items), 'the download to finish')
    const [item] = h.queue.snapshotSync().items
    expect(item.state).toBe('failed')
    expect(item.error).toMatch(/licence/)
    expect(item.file).toBeNull()
    expect(h.released).toEqual([['ep-1', 'video-ep-1']])
  })

  it('asks for consent before staging the module, then downloads and accepts it once agreed', async () => {
    const program = new FakeProgram()
    const h = harness(program)
    h.queue.start('ep-1')
    await until(() => !!h.queue.snapshotSync().consent, 'the consent prompt to be offered')
    expect(h.queue.snapshotSync().consent).toEqual({
      version: '4.10.2710.0',
      browserCopy: '4.10.2710.0',
      needsWidevine: true,
      needsFfmpeg: false,
      ffmpegSizeMb: null
    })
    expect(program.runs.some((a) => a.includes('stage'))).toBe(false) // never downloads Widevine before consent
    expect(h.queue.snapshotSync().items[0].state).toBe('queued')
    expect(program.jobs).toHaveLength(0) // nothing is downloaded before the answer
    expect(h.resolved).toEqual([])

    await h.queue.accept()
    await until(() => finished(h.queue.snapshotSync().items), 'the download to finish')
    expect(h.queue.snapshotSync().consent).toBeNull()
    expect(h.queue.snapshotSync().items[0].state).toBe('done')
    expect(program.runs.some((a) => a.includes('stage'))).toBe(true)
    expect(program.runs.map((a) => a.includes('accept'))).toContain(true)
    expect(program.runs.find((a) => a.includes('accept'))).toContain('--module-version')
    expect(h.released).toEqual([['ep-1', 'video-ep-1']])
  })

  it('fails what was queued when the licence is declined, without asking the service', async () => {
    const program = new FakeProgram()
    const h = harness(program)
    h.queue.start('ep-1')
    await until(() => !!h.queue.snapshotSync().consent, 'the licence to be offered')
    h.queue.decline()
    await until(() => finished(h.queue.snapshotSync().items), 'the item to fail')
    expect(h.queue.snapshotSync().items[0]).toMatchObject({ state: 'failed' })
    expect(h.queue.snapshotSync().items[0].error).toMatch(/licence/)
    expect(program.jobs).toHaveLength(0)
    expect(h.resolved).toEqual([])
  })

  it('cancelling a download in progress stops the program and removes its working files', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    program.script = () => {} // it would run until stopped
    const h = harness(program)
    const id = h.queue.start('ep-1')
    await until(() => program.downloads.length === 1, 'the download to start')
    h.queue.cancel(id)
    await until(() => finished(h.queue.snapshotSync().items), 'the download to stop')
    expect(program.downloads[0].killed).toBe(true)
    expect(h.queue.snapshotSync().items[0].state).toBe('cancelled')
    expect(h.removed).toEqual([path.join('out', 'downloads', 'A Made-Up Show - S1E2 - Title ep-1.mp4')])
    expect(h.released).toEqual([['ep-1', 'video-ep-1']])
  })

  it('cancelling while in line never starts the download', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    program.script = () => {}
    const h = harness(program)
    h.queue.start('ep-1')
    const second = h.queue.start('ep-2')
    await until(() => program.downloads.length === 1, 'the first download to start')
    expect(h.queue.snapshotSync().items[1].state).toBe('queued')
    h.queue.cancel(second)
    await new Promise((r) => setTimeout(r, 30))
    expect(h.queue.snapshotSync().items[1].state).toBe('cancelled')
    program.downloads[0].close(0) // the first finishes; the line is now empty
    await until(() => h.queue.snapshotSync().items[0].state === 'done', 'the first to finish')
    await new Promise((r) => setTimeout(r, 30))
    expect(program.downloads).toHaveLength(1)
    expect(h.resolved).toEqual(['ep-1'])
    expect(h.released).toEqual([['ep-1', 'video-ep-1']])
  })

  it('runs one download at a time, in the order they were asked for', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    program.script = () => {}
    const h = harness(program)
    h.queue.start('ep-1')
    h.queue.start('ep-2')
    await until(() => program.downloads.length === 1, 'the first download to start')
    await new Promise((r) => setTimeout(r, 30))
    expect(program.downloads).toHaveLength(1)
    expect(h.released).toEqual([]) // the first token is held until its download ends
    program.downloads[0].close(0)
    await until(() => program.downloads.length === 2, 'the second download to start')
    expect(h.released).toEqual([['ep-1', 'video-ep-1']])
    program.downloads[1].close(0)
    await until(() => h.queue.snapshotSync().items.every((i) => i.state === 'done'), 'both to finish')
    expect(h.released).toEqual([['ep-1', 'video-ep-1'], ['ep-2', 'video-ep-2']])
  })

  it('stops everything on the way out, and leaves no working files', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    program.script = () => {}
    const h = harness(program)
    h.queue.start('ep-1')
    h.queue.start('ep-2')
    await until(() => program.downloads.length === 1, 'the download to start')
    h.queue.stopAll()
    await until(() => h.queue.snapshotSync().items.every((i) => i.state === 'cancelled'), 'both to be cancelled')
    expect(program.downloads[0].killed).toBe(true)
    expect([...new Set(h.removed)]).toEqual([path.join('out', 'downloads', 'A Made-Up Show - S1E2 - Title ep-1.mp4')])
  })

  it('fails before anything is asked of the service when ffmpeg is nowhere', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, ffmpeg: null, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    const h = harness(program)
    h.queue.start('ep-1')
    await until(() => finished(h.queue.snapshotSync().items), 'the item to fail')
    expect(h.queue.snapshotSync().items[0].error).toMatch(/ffmpeg/)
    expect(h.resolved).toEqual([])
    expect(program.jobs).toHaveLength(0)
  })

  it('uses the ffmpeg shipped beside the program when the machine has none', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, ffmpeg: null, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    const h = harness(program, { ffmpeg: '/sidecar/ffmpeg' })
    h.queue.start('ep-1')
    await until(() => finished(h.queue.snapshotSync().items), 'the item to finish')
    expect(h.queue.snapshotSync().items[0].state).toBe('done')
    expect(program.runs[0]).toContain('/sidecar/ffmpeg')
  })

  it('offers to download private FFmpeg alongside Widevine when system ffmpeg is missing, and skips it when present', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, ffmpeg: null }
    let installedPath: string | null = null
    const installFfmpeg = vi.fn(async (onProgress) => {
      onProgress({ received: 1024, total: 2048 })
      installedPath = '/userData/bin/ffmpeg'
      program.status = { ...program.status, ffmpeg: 'ffmpeg version N-btbn' }
      return installedPath
    })
    const h = harness(program, {
      ffmpeg: () => installedPath,
      ffmpegSizeMb: 62,
      installFfmpeg
    })

    h.queue.start('ep-1')
    await until(() => !!h.queue.snapshotSync().consent, 'the combined consent prompt')
    expect(h.queue.snapshotSync().consent).toEqual({
      version: '4.10.2710.0',
      browserCopy: '4.10.2710.0',
      needsWidevine: true,
      needsFfmpeg: true,
      ffmpegSizeMb: 62
    })
    expect(installFfmpeg).not.toHaveBeenCalled()

    await h.queue.accept()
    await until(() => finished(h.queue.snapshotSync().items), 'the download to finish')
    expect(installFfmpeg).toHaveBeenCalledTimes(1)
    expect(h.queue.snapshotSync().items[0].state).toBe('done')
    expect(program.runs.some((r) => r.includes('download') && r.includes('/userData/bin/ffmpeg'))).toBe(true)
  })

  it('installs only private FFmpeg when Widevine is already accepted and system ffmpeg is missing', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, ffmpeg: null, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    let installedPath: string | null = null
    const installFfmpeg = vi.fn(async () => {
      installedPath = '/userData/bin/ffmpeg'
      program.status = { ...program.status, ffmpeg: 'ffmpeg version N-btbn' }
      return installedPath
    })
    const h = harness(program, { ffmpeg: () => installedPath, ffmpegSizeMb: 62, installFfmpeg })

    h.queue.start('ep-1')
    await until(() => !!h.queue.snapshotSync().consent, 'ffmpeg-only consent')
    expect(h.queue.snapshotSync().consent).toEqual({
      version: '',
      browserCopy: null,
      needsWidevine: false,
      needsFfmpeg: true,
      ffmpegSizeMb: 62
    })

    await h.queue.accept()
    await until(() => finished(h.queue.snapshotSync().items), 'the download to finish')
    expect(installFfmpeg).toHaveBeenCalledTimes(1)
    expect(program.runs.some((r) => r.includes('stage'))).toBe(false)
    expect(program.runs.some((r) => r.includes('accept'))).toBe(false)
    expect(h.queue.snapshotSync().items[0].state).toBe('done')
  })

  it('never calls installFfmpeg when system ffmpeg is already present', async () => {
    const program = new FakeProgram()
    const installFfmpeg = vi.fn(async () => '/userData/bin/ffmpeg')
    const h = harness(program, { ffmpegSizeMb: 62, installFfmpeg })

    h.queue.start('ep-1')
    await until(() => !!h.queue.snapshotSync().consent, 'widevine-only consent')
    expect(h.queue.snapshotSync().consent?.needsFfmpeg).toBe(false)

    await h.queue.accept()
    await until(() => finished(h.queue.snapshotSync().items), 'the download to finish')
    expect(installFfmpeg).not.toHaveBeenCalled()
    expect(h.queue.snapshotSync().items[0].state).toBe('done')
  })

  it('keeps Widevine accepted if FFmpeg install fails so retrying only downloads FFmpeg', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, ffmpeg: null }
    let attempts = 0
    const installFfmpeg = vi.fn(async () => {
      attempts++
      if (attempts === 1) throw new Error('network dropped')
      program.status = { ...program.status, ffmpeg: 'ffmpeg version N-btbn' }
      return '/userData/bin/ffmpeg'
    })
    const h = harness(program, { ffmpegSizeMb: 62, installFfmpeg })

    h.queue.start('ep-1')
    await until(() => !!h.queue.snapshotSync().consent, 'consent prompt')
    await expect(h.queue.accept()).rejects.toThrow('network dropped')
    expect(h.queue.snapshotSync().consent).toMatchObject({ needsWidevine: false, needsFfmpeg: true })

    await h.queue.accept()
    await until(() => finished(h.queue.snapshotSync().items), 'download after retry')
    expect(installFfmpeg).toHaveBeenCalledTimes(2)
    expect(program.runs.filter((r) => r.includes('stage'))).toHaveLength(1)
    expect(h.queue.snapshotSync().items[0].state).toBe('done')
  })

  it('says so when the build has no downloader', async () => {
    const h = harness(null)
    h.queue.start('ep-1')
    await until(() => finished(h.queue.snapshotSync().items), 'the item to fail')
    expect(h.queue.snapshotSync()).toMatchObject({ available: false })
    expect(h.queue.snapshotSync().items[0].error).toMatch(/downloader/)
  })

  it('keeps the service own words out of the failure when the stream cannot be opened', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    const h = harness(program, {
      resolve: async () => {
        throw Object.assign(new Error('{"code":"private_detail","error":"boom"}'), { status: 403 })
      }
    })
    h.queue.start('ep-1')
    await until(() => finished(h.queue.snapshotSync().items), 'the item to fail')
    const [item] = h.queue.snapshotSync().items
    expect(item.state).toBe('failed')
    expect(item.error).toBe('The stream for this episode could not be opened.')
    expect(item.authExpired).toBe(false)
    expect(h.logs.join('\n')).toContain('403')
    expect(program.jobs).toHaveLength(0)
    expect(h.released).toEqual([]) // no token was ever issued
  })

  it('marks a signed-out account so the app can send the user to log in', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    const h = harness(program, {
      resolve: async () => {
        throw new Error('not_authenticated')
      }
    })
    h.queue.start('ep-1')
    await until(() => finished(h.queue.snapshotSync().items), 'the item to fail')
    expect(h.queue.snapshotSync().items[0].authExpired).toBe(true)
    expect(h.removed).toEqual([]) // never scans CWD when outPath was not created yet
  })

  it('releases the stream token as soon as the download stage begins and passes auto encoder', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    program.script = (child) => {
      child.event({ event: 'stage', stage: 'keys' })
      child.event({ event: 'stage', stage: 'download' })
    }
    const h = harness(program)
    h.queue.start('ep-1')
    await until(() => h.released.length === 1, 'the token to be released after keys stage')
    expect(h.released).toEqual([['ep-1', 'video-ep-1']])
    expect(program.runs.find((r) => r.includes('download'))).toContain('--encoder')
    expect(program.runs.find((r) => r.includes('download'))).toContain('auto')
    program.downloads[0].close(0)
    await until(() => finished(h.queue.snapshotSync().items), 'the download to finish')
    expect(h.released).toHaveLength(1) // released once, not twice
  })

  it('does not block accept() on a long-running download and deduplicates active episodes', async () => {
    const program = new FakeProgram()
    program.script = () => {} // stays running
    const h = harness(program)
    const id1 = h.queue.start('ep-1')
    const id2 = h.queue.start('ep-1')
    expect(id2).toBe(id1)
    await until(() => !!h.queue.snapshotSync().consent, 'the licence to be offered')
    await h.queue.accept() // must return immediately without awaiting the running download
    await until(() => program.downloads.length === 1, 'the download to start')
    expect(h.queue.snapshotSync().items[0].state).toBe('downloading')
    program.downloads[0].close(0)
    await until(() => finished(h.queue.snapshotSync().items), 'the download to finish')
  })

  it('persists finished downloads, deletes files when asked, and tracks offline playhead', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    let saved: DownloadItem[] = []
    const deleted: string[] = []
    const h = harness(program, {
      fileSize: () => 123_456_789,
      saveLibrary: (list) => {
        saved = list.map((i) => ({ ...i }))
      },
      deleteFile: (p) => deleted.push(p)
    })
    const id = h.queue.start('ep-1')
    await until(() => finished(h.queue.snapshotSync().items), 'the download to finish')
    expect(h.queue.snapshotSync().items[0].fileSize).toBe(123_456_789)
    expect(saved).toHaveLength(1)

    h.queue.setPlayhead(id, 420.7)
    expect(h.queue.snapshotSync().items[0].playhead).toBe(420)
    expect(saved[0].playhead).toBe(420)

    h.queue.remove(id, true)
    expect(deleted).toEqual([path.join('out', 'downloads', 'A Made-Up Show - S1E2 - Title ep-1.mp4')])
    expect(saved).toEqual([])
  })

  it('saves seek-preview BIF thumbnails alongside downloads, migrates them, and deletes them on removal or failure', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    const deleted: string[] = []
    const moved: [string, string][] = []
    const h = harness(program, {
      vaultKeyHex: 'cd'.repeat(32),
      saveSeekThumbnails: async (outPath) => outPath.replace(/\.cdv$/i, '.bif.cdv-bif'),
      deleteFile: (p) => deleted.push(p),
      moveFile: async (src, dest) => {
        moved.push([src, dest])
      }
    })
    const id = h.queue.start('ep-1')
    await until(() => finished(h.queue.snapshotSync().items), 'the download with BIF to finish')
    const item = h.queue.snapshotSync().items[0]
    expect(item.bifFile).toBe(path.join('out', 'downloads', '.crunchy-cache', `${id}.bif.cdv-bif`))
    expect(h.queue.bifFileFor(id)).toBe(item.bifFile)

    await h.queue.migrateDir(path.join('sd', 'CrunchyDeck'))
    const movedBif = path.join('sd', 'CrunchyDeck', '.crunchy-cache', `${id}.bif.cdv-bif`)
    expect(moved).toContainEqual([item.bifFile, movedBif])
    expect(h.queue.bifFileFor(id)).toBe(movedBif)

    h.queue.remove(id, true)
    expect(deleted).toContain(movedBif)

    // Failed download cleans up any BIF file that already finished saving in parallel
    program.script = (child) => {
      child.event({ event: 'failed', code: 'network', message: 'boom' })
      child.close(1)
    }
    const id2 = h.queue.start('ep-2')
    await until(() => finished(h.queue.snapshotSync().items), 'the failing download to finish')
    expect(deleted).toContain(path.join('out', 'downloads', '.crunchy-cache', `${id2}.bif.cdv-bif`))
  })

  it('rounds default download quality up from display height (800p Steam Deck -> 1080p)', () => {
    expect(defaultMaxHeightForScreen(360)).toBe(360)
    expect(defaultMaxHeightForScreen(480)).toBe(480)
    expect(defaultMaxHeightForScreen(720)).toBe(720)
    expect(defaultMaxHeightForScreen(800)).toBe(1080)
    expect(defaultMaxHeightForScreen(900)).toBe(1080)
    expect(defaultMaxHeightForScreen(1080)).toBe(1080)
    expect(defaultMaxHeightForScreen(1440)).toBeNull()
    expect(defaultMaxHeightForScreen(2160)).toBeNull()
  })

  it('passes the device wrap key straight to the sidecar to write opaque .crunchy-cache/<id>.cdv vault files directly', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    const keyHex = 'ab'.repeat(32)
    const h = harness(program, {
      vaultKeyHex: keyHex,
      fileSize: () => 987_654
    })
    const id = h.queue.start('ep-1')
    await until(() => finished(h.queue.snapshotSync().items), 'the vaulted download to finish')
    const item = h.queue.snapshotSync().items[0]
    const expectedPath = path.join('out', 'downloads', '.crunchy-cache', `${id}.cdv`)
    expect(item.state).toBe('done')
    expect(item.file).toBe(expectedPath)
    expect(item.fileSize).toBe(987_654)
    expect(program.jobs[0].output).toEqual({
      kind: 'sealed',
      path: expectedPath,
      key: keyHex
    })
  })

  it('reports used=false until the first download is triggered and notifies onUsed once', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    let usedCalls = 0
    const h = harness(program, {
      onUsed: () => {
        usedCalls++
      }
    })
    expect(h.queue.snapshotSync().used).toBe(false)
    h.queue.start('ep-1')
    expect(h.queue.snapshotSync().used).toBe(true)
    expect(usedCalls).toBe(1)
    await until(() => finished(h.queue.snapshotSync().items), 'the first download to finish')
    h.queue.start('ep-2')
    expect(usedCalls).toBe(1)
    await until(() => finished(h.queue.snapshotSync().items), 'the second download to finish')
  })

  it('tracks cacheBytes, clears completed cache items, and migrates cached files to a new storage folder', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    const moved: { src: string; dest: string }[] = []
    const deleted: string[] = []
    const savedHistory: DownloadItem[][] = []
    const h = harness(program, {
      vaultKeyHex: 'ab'.repeat(32),
      fileSize: () => 50_000_000,
      saveSubtitles: async (outPath) => [{ locale: 'en-US', file: outPath.replace(/\.cdv$/, '.en-US.cdv-sub') }],
      saveThumbnail: async (outPath) => outPath.replace(/\.cdv$/, '.thumb.jpg.cdv-img'),
      resolve: async (id) => ({
        ...stream(id),
        subtitles: { 'en-US': { url: 'https://cdn.example/en.vtt' } },
        meta: { ...stream(id).meta, thumbnail: 'https://cdn.example/thumb.jpg' }
      }),
      moveFile: async (src, dest) => {
        moved.push({ src, dest })
      },
      deleteFile: (p) => deleted.push(p),
      saveLibrary: (list) => savedHistory.push(list.map((i) => ({ ...i })))
    })

    const id1 = h.queue.start('ep-1')
    await until(() => h.queue.snapshotSync().items[0]?.state === 'done', 'ep-1 done')
    const id2 = h.queue.start('ep-2')
    await until(() => h.queue.snapshotSync().items[1]?.state === 'done', 'ep-2 done')

    expect(h.queue.snapshotSync().cacheBytes).toBe(100_000_000)

    const nextDir = path.join('sd-card', 'offline')
    const mig = await h.queue.migrateDir(nextDir)
    expect(mig).toEqual({ moved: 2, failed: 0 })
    expect(moved).toHaveLength(6) // 2 videos + 2 subs + 2 thumbs
    expect(h.queue.fileFor(id1)).toBe(path.join(nextDir, '.crunchy-cache', `${id1}.cdv`))
    expect(h.queue.subtitleFileFor(id1, 'en-US')).toBe(path.join(nextDir, '.crunchy-cache', `${id1}.en-US.cdv-sub`))
    expect(h.queue.thumbnailFileFor(id2)).toBe(path.join(nextDir, '.crunchy-cache', `${id2}.thumb.jpg.cdv-img`))

    const cleared = h.queue.clearAll()
    expect(cleared).toBe(2)
    expect(h.queue.snapshotSync().items).toEqual([])
    expect(h.queue.snapshotSync().cacheBytes).toBe(0)
    expect(deleted).toHaveLength(6)
    expect(savedHistory[savedHistory.length - 1]).toEqual([])
  })

  it('saves skip markers (intro/credits/recap/preview) alongside completed downloads and persists them', async () => {
    const program = new FakeProgram()
    program.status = { ...program.status, module: { ...program.status.module, consented: true, installed: '4.10.2710.0' } }
    const savedHistory: DownloadItem[][] = []
    const markers = {
      intro: { start: 85, end: 175, type: 'intro' },
      credits: { start: 1310, end: 1400, type: 'credits' },
      recap: { start: 0, end: 45, type: 'recap' },
      preview: { start: 1400, end: 1420, type: 'preview' }
    }
    const calls: Array<[string, string | undefined]> = []
    const h = harness(program, {
      loadMarkers: async (contentId, fallbackId) => {
        calls.push([contentId, fallbackId])
        return markers
      },
      saveLibrary: (list) => savedHistory.push(list.map((i) => ({ ...i })))
    })

    h.queue.start('ep-markers')
    await until(() => finished(h.queue.snapshotSync().items), 'download with markers to finish')
    const item = h.queue.snapshotSync().items[0]
    expect(item.state).toBe('done')
    expect(item.markers).toEqual(markers)
    expect(calls).toEqual([['ep-markers', 'ep-markers']])
    expect(savedHistory[savedHistory.length - 1]?.[0]?.markers).toEqual(markers)
  })
})

describe('in-process crunchy-offline protocol handler', () => {
  it('streams sealed CDV2 media ranges, subtitles, and thumbnails while rejecting wrong tokens and unencrypted files', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'cdv2-proto-'))
    try {
      const masterKey = crypto.randomBytes(32)
      const token = 'tok123456'
      const mediaBuf = crypto.randomBytes(140_000)
      const subBuf = Buffer.from('WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n', 'utf8')
      const thumbBuf = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4])

      const cdvPath = path.join(tmp, 'ep1.cdv')
      const subPath = path.join(tmp, 'ep1.en-US.cdv-sub')
      const thumbPath = path.join(tmp, 'ep1.thumb.jpg.cdv-img')
      const clearPath = path.join(tmp, 'plain.mp4')

      sealBufferToVault(mediaBuf, cdvPath, masterKey)
      sealBufferToVault(subBuf, subPath, masterKey)
      sealBufferToVault(thumbBuf, thumbPath, masterKey)
      writeFileSync(clearPath, Buffer.from('clear mp4 bytes'))

      const handler = createOfflineProtocolHandler(
        (id) => (id === 'ep1' ? cdvPath : id === 'plain' ? clearPath : null),
        (id, loc) => (id === 'ep1' && loc === 'en-US' ? subPath : null),
        (id) => (id === 'ep1' ? thumbPath : null),
        masterKey,
        token
      )

      const base = `${OFFLINE_PROTOCOL}://vault/${token}`

      // Wrong token rejected
      expect(handler(new Request(`${OFFLINE_PROTOCOL}://vault/wrong/media/ep1`)).status).toBe(403)
      // Unencrypted plain file strictly rejected
      expect(handler(new Request(`${base}/media/plain`)).status).toBe(403)
      // Missing item returns 404
      expect(handler(new Request(`${base}/media/missing`)).status).toBe(404)

      // Mid-file Range across chunk boundary (chunk size = 65536)
      const rangeRes = handler(new Request(`${base}/media/ep1`, { headers: { range: 'bytes=60000-70000' } }))
      expect(rangeRes.status).toBe(206)
      expect(rangeRes.headers.get('content-range')).toBe(`bytes 60000-70000/${mediaBuf.length}`)
      expect(rangeRes.headers.get('access-control-allow-origin')).toBe('*')
      const rangeData = Buffer.from(await rangeRes.arrayBuffer())
      expect(rangeData.equals(mediaBuf.subarray(60000, 70001))).toBe(true)

      // Suffix range
      const suffixRes = handler(new Request(`${base}/media/ep1`, { headers: { range: 'bytes=-500' } }))
      expect(suffixRes.status).toBe(206)
      expect(Buffer.from(await suffixRes.arrayBuffer()).equals(mediaBuf.subarray(mediaBuf.length - 500))).toBe(true)

      // Out-of-bounds range
      expect(handler(new Request(`${base}/media/ep1`, { headers: { range: `bytes=${mediaBuf.length + 10}-` } })).status).toBe(416)

      // Sealed WebVTT subtitle
      const subRes = handler(new Request(`${base}/sub/ep1/en-US`))
      expect(subRes.status).toBe(200)
      expect(subRes.headers.get('content-type')).toContain('text/vtt')
      expect(await subRes.text()).toBe(subBuf.toString('utf8'))

      // Sealed thumbnail
      const thumbRes = handler(new Request(`${base}/thumb/ep1`, { headers: { 'sec-fetch-dest': 'image' } }))
      expect(thumbRes.status).toBe(200)
      expect(thumbRes.headers.get('content-type')).toBe('image/jpeg')
      expect(Buffer.from(await thumbRes.arrayBuffer()).equals(thumbBuf)).toBe(true)

      // Sec-Fetch-Dest blocks fetch()/XHR ('empty') and document navigation on all endpoints
      expect(handler(new Request(`${base}/media/ep1`, { headers: { 'sec-fetch-dest': 'empty' } })).status).toBe(403)
      expect(handler(new Request(`${base}/media/ep1`, { headers: { 'sec-fetch-dest': 'document' } })).status).toBe(403)
      expect(handler(new Request(`${base}/sub/ep1/en-US`, { headers: { 'sec-fetch-dest': 'empty' } })).status).toBe(403)
      expect(handler(new Request(`${base}/thumb/ep1`, { headers: { 'sec-fetch-dest': 'empty' } })).status).toBe(403)
      // Matching HTML element destinations pass
      expect(handler(new Request(`${base}/media/ep1`, { headers: { 'sec-fetch-dest': 'video', range: 'bytes=0-15' } })).status).toBe(206)
      expect(handler(new Request(`${base}/sub/ep1/en-US`, { headers: { 'sec-fetch-dest': 'track' } })).status).toBe(200)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('scopes playback tokens to a single episode and separates thumbnail tokens from media access', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'cdv2-scope-'))
    try {
      const masterKey = crypto.randomBytes(32)
      const ep1Path = path.join(tmp, 'ep1.cdv')
      const ep2Path = path.join(tmp, 'ep2.cdv')
      const thumbPath = path.join(tmp, 'ep1.thumb.jpg.cdv-img')
      sealBufferToVault(Buffer.from('episode-one'), ep1Path, masterKey)
      sealBufferToVault(Buffer.from('episode-two'), ep2Path, masterKey)
      sealBufferToVault(Buffer.from([0xff, 0xd8, 0xff]), thumbPath, masterKey)

      const thumbTok = 'thumb-tok'
      let active = { token: 'play-tok-1', id: 'ep1' }
      const handler = createOfflineProtocolHandler(
        (id) => (id === 'ep1' ? ep1Path : id === 'ep2' ? ep2Path : null),
        () => null,
        (id) => (id === 'ep1' ? thumbPath : null),
        masterKey,
        (kind, tok, id) => (kind === 'thumb' ? tok === thumbTok : active.token === tok && active.id === id)
      )

      // Thumbnail token works for thumbs, never for media
      expect(handler(new Request(`${OFFLINE_PROTOCOL}://vault/${thumbTok}/thumb/ep1`)).status).toBe(200)
      expect(handler(new Request(`${OFFLINE_PROTOCOL}://vault/${thumbTok}/media/ep1`)).status).toBe(403)

      // Playback token works ONLY for ep1, not ep2
      expect(handler(new Request(`${OFFLINE_PROTOCOL}://vault/play-tok-1/media/ep1`)).status).toBe(200)
      expect(handler(new Request(`${OFFLINE_PROTOCOL}://vault/play-tok-1/media/ep2`)).status).toBe(403)

      // Switching playback mints a new token and immediately revokes the old one
      active = { token: 'play-tok-2', id: 'ep2' }
      expect(handler(new Request(`${OFFLINE_PROTOCOL}://vault/play-tok-1/media/ep1`)).status).toBe(403)
      expect(handler(new Request(`${OFFLINE_PROTOCOL}://vault/play-tok-2/media/ep2`)).status).toBe(200)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('seals library catalog JSON into CDV2 and migrates legacy plaintext files once', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'cdv2-json-'))
    try {
      const masterKey = crypto.randomBytes(32)
      const vaultFile = path.join(tmp, 'downloads-library.cdv')
      const legacyFile = path.join(tmp, 'downloads-library.json')
      const sample = [{ id: 'd1', title: 'Secret Title', file: '/cache/d1.cdv' }]

      writeFileSync(legacyFile, JSON.stringify(sample))
      const migrated = loadSealedJson(vaultFile, legacyFile, masterKey, [])
      expect(migrated).toEqual(sample)
      expect(existsSync(legacyFile)).toBe(false)
      expect(existsSync(vaultFile)).toBe(true)
      expect(isVaultFile(vaultFile)).toBe(true)
      // Raw bytes on disk must not contain the plaintext title
      expect(readFileSync(vaultFile).toString('utf8')).not.toContain('Secret Title')

      // Subsequent reads open from the sealed vault; wrong key falls back safely
      saveSealedJson(vaultFile, [...sample, { id: 'd2', title: 'Second', file: '/cache/d2.cdv' }], masterKey)
      expect(loadSealedJson(vaultFile, legacyFile, masterKey, [])).toHaveLength(2)
      expect(loadSealedJson(vaultFile, legacyFile, crypto.randomBytes(32), [])).toEqual([])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('verifies helper binary SHA-256 before spawning and rejects tampered binaries', () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'cdv2-hash-'))
    try {
      const bin = path.join(tmp, 'media-cache-helper')
      const bytes = Buffer.from('fake-elf-helper-binary-contents')
      writeFileSync(bin, bytes)
      const sha = crypto.createHash('sha256').update(bytes).digest('hex')
      expect(verifyToolIntegrity(bin, sha)).toBe(true)
      expect(verifyToolIntegrity(bin, sha.toUpperCase())).toBe(true)
      expect(verifyToolIntegrity(bin, '0'.repeat(64))).toBe(false)
      writeFileSync(bin, Buffer.from('tampered-elf-helper-binary-contents'))
      expect(verifyToolIntegrity(bin, sha)).toBe(false)
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('parses SteamOS /proc/mounts for writable microSD and USB drives while skipping virtual and read-only mounts', () => {
    const sample = [
      '/dev/nvme0n1p8 /home ext4 rw,relatime 0 0',
      '/dev/mmcblk0p1 /run/media/deck/Stora ext4 rw,nosuid,nodev,noatime 0 0',
      '/dev/sda1 /run/media/deck/My\\040USB exfat rw,nosuid 0 0',
      '/dev/sdb1 /run/media/deck/ReadOnly ext4 ro,nosuid 0 0',
      'tmpfs /run/media/deck/tmp tmpfs rw 0 0'
    ].join('\n')
    expect(parseLinuxMounts(sample)).toEqual([
      { device: '/dev/mmcblk0p1', mountPoint: '/run/media/deck/Stora', kind: 'sd', name: 'Stora' },
      { device: '/dev/sda1', mountPoint: '/run/media/deck/My USB', kind: 'external', name: 'My USB' }
    ])
  })

  it('reads the fMP4 init layout and seeks to the last tfra keyframe at or before the target time', () => {
    const box = (type: string, body: Buffer) => {
      const hdr = Buffer.alloc(8)
      hdr.writeUInt32BE(8 + body.length, 0)
      hdr.write(type, 4, 4, 'ascii')
      return Buffer.concat([hdr, body])
    }
    const tkhd = Buffer.alloc(24)
    tkhd.writeUInt32BE(1, 12) // trackId = 1 (after 4-byte version/flags + 8-byte times)
    const mdhd = Buffer.alloc(24)
    mdhd.writeUInt32BE(90_000, 12) // timescale = 90000
    const hdlr = Buffer.alloc(20)
    hdlr.write('vide', 8, 4, 'ascii')
    const trak = box('trak', Buffer.concat([box('tkhd', tkhd), box('mdia', Buffer.concat([box('mdhd', mdhd), box('hdlr', hdlr)]))]))
    const moov = box('moov', Buffer.concat([trak, box('mvex', Buffer.alloc(8))]))
    const ftyp = box('ftyp', Buffer.from('isom0000', 'ascii'))
    const head = Buffer.concat([ftyp, moov, box('moof', Buffer.alloc(16))])

    const layout = inspectFmp4Init(head)
    expect(layout).toEqual({ initEnd: ftyp.length + moov.length, videoTrackId: 1, videoTimescale: 90_000 })

    // Build a version-1 tfra box with 3 entries at 0s, 4s, 8s
    const tfraBody = Buffer.alloc(16 + 3 * 19)
    tfraBody[0] = 1 // version 1 (64-bit time & moof_offset)
    tfraBody.writeUInt32BE(1, 4) // trackId = 1
    tfraBody.writeUInt32BE(0, 8) // 1-byte traf/trun/sample numbers
    tfraBody.writeUInt32BE(3, 12) // 3 entries
    const entries = [
      { t: 0n, off: 500n },
      { t: 360_000n, off: 50_000n },
      { t: 720_000n, off: 120_000n }
    ]
    entries.forEach((e, i) => {
      const base = 16 + i * 19
      tfraBody.writeBigUInt64BE(e.t, base)
      tfraBody.writeBigUInt64BE(e.off, base + 8)
      tfraBody[base + 16] = 1
      tfraBody[base + 17] = 1
      tfraBody[base + 18] = 1
    })
    const mfra = box('mfra', box('tfra', tfraBody))
    expect(findFmp4SeekPoint(mfra, 1, 90_000, 6.5)).toEqual({ moofOffset: 50_000, baseSecs: 4 })
    expect(findFmp4SeekPoint(mfra, 1, 90_000, 8.0)).toEqual({ moofOffset: 120_000, baseSecs: 8 })
  })
})
