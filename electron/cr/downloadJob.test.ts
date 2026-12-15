import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { CR, WIDEVINE_CERT } from './client'
import { buildJob, buildLiveJob, describeFailure, fileNameFor, removeWorkingFiles, tvHeaders, uniquePath } from './downloadJob'

const meta = { title: 'The Long? Way: Home', seriesTitle: 'A Made*Up Show', seasonNumber: 1, episodeNumber: 2 }
const stream = () => ({
  accessToken: 'token-abc',
  contentId: 'ep-1',
  manifestUrl: `${CR.PLAY}/v1/ep-1/manifest.mpd`,
  licenseUrl: CR.LICENSE,
  videoToken: 'video-xyz',
  meta
})

describe('the job the downloader takes', () => {
  it('sends the account token with the manifest and the licence, and never with the media', () => {
    const keyHex = 'a'.repeat(64)
    const job = buildJob(stream(), 720, 'out/episode.cdv', null, keyHex)
    expect(job.manifest).toBe(stream().manifestUrl)
    expect(job.headers.Authorization).toBe('Bearer token-abc')
    expect(job.mediaHeaders.Authorization).toBeUndefined()
    expect(job.mediaHeaders.Origin).toBe('https://www.crunchyroll.com')
    expect(job.licence.url).toBe(CR.LICENSE)
    expect(job.licence.headers).toMatchObject({
      Authorization: 'Bearer token-abc',
      'X-Cr-Content-Id': 'ep-1',
      'X-Cr-Video-Token': 'video-xyz',
      Origin: CR.STATIC,
      Referer: `${CR.STATIC}/`,
      'User-Agent': CR.UA
    })
    expect(job.licence.serverCertificate).toBe(WIDEVINE_CERT)
    expect(job.licence.reply).toBe('json')
    expect(job.keys).toEqual({ engine: 'module' })
    expect(job.output).toEqual({ kind: 'sealed', path: 'out/episode.cdv', key: keyHex })
    expect(job.overwrite).toBe(false)
  })

  it('never asks for an encoding the downloader cannot read back', () => {
    const job = buildJob(stream(), null, 'out/episode.mp4')
    for (const headers of [job.headers, job.mediaHeaders, job.licence.headers, tvHeaders()]) {
      expect(['absent', 'identity']).toContain(headers['Accept-Encoding'] ?? 'absent')
    }
  })

  it('asks a media CDN for the manifest the way it asks it for the media', () => {
    const job = buildJob({ ...stream(), manifestUrl: 'https://vod.crunchyrollcdn.com/a/manifest.mpd' }, null, 'out/x.mp4')
    expect(job.headers.Authorization).toBeUndefined()
    expect(job.headers).toEqual(job.mediaHeaders)
  })

  it('caps the height only when one is set', () => {
    expect(buildJob(stream(), 720, 'out/x.mp4').video).toEqual({ maxHeight: 720 })
    expect(buildJob(stream(), null, 'out/x.mp4').video).toBeUndefined()
  })

  it('uses the burned-in subtitle manifest when a matching hardSub locale is requested', () => {
    const withSubs = {
      ...stream(),
      hardSubs: { 'en-US': { url: 'https://vod.crunchyrollcdn.com/sub-en/manifest.mpd' } }
    }
    const job = buildJob(withSubs, 720, 'out/x.mp4', 'en-US')
    expect(job.manifest).toBe('https://vod.crunchyrollcdn.com/sub-en/manifest.mpd')
    expect(job.headers.Authorization).toBeUndefined()
    expect(buildJob(withSubs, 720, 'out/x.mp4', 'off').manifest).toBe(withSubs.manifestUrl)
  })
})

describe('the file an episode is saved as', () => {
  it('names the series, the episode and the title, and a film by its title alone', () => {
    expect(fileNameFor(meta)).toBe('A Made Up Show - S1E2 - The Long Way Home.mp4')
    expect(fileNameFor({ ...meta, seriesTitle: '', seasonNumber: null, episodeNumber: null })).toBe('The Long Way Home.mp4')
  })

  it('never makes a name a file system refuses', () => {
    expect(fileNameFor({ ...meta, title: '  Part\r\n\tOne: "The End"?  ' })).toBe('A Made Up Show - S1E2 - Part One The End.mp4')
    const long = 'x'.repeat(400)
    const name = fileNameFor({ ...meta, seriesTitle: '', seasonNumber: null, episodeNumber: null, title: long })
    expect(name.length).toBeLessThan(120)
    expect(name.endsWith('.mp4')).toBe(true)
    expect(fileNameFor({ title: '???', seriesTitle: '', seasonNumber: null, episodeNumber: null })).toBe('Episode.mp4')
  })

  it('does not land on a download that is already there', () => {
    const taken = new Set(['out/A - S1E2 - B.mp4', 'out/A - S1E2 - B (2).mp4'])
    const exists = (p: string) => taken.has(p.split(path.sep).join('/'))
    expect(uniquePath('out', 'A - S1E2 - B.mp4', exists).replace(/\\/g, '/')).toBe('out/A - S1E2 - B (3).mp4')
    expect(uniquePath('out', 'A - S1E2 - C.mp4', exists).replace(/\\/g, '/')).toBe('out/A - S1E2 - C.mp4')
  })
})

describe('what a failure is called', () => {
  it('says what to do about the codes that have a fix', () => {
    expect(describeFailure('ffmpeg', 'ffmpeg not found')).toMatch(/ffmpeg/)
    expect(describeFailure('module-missing', '')).toMatch(/licence/)
    expect(describeFailure('io', 'disk full')).toMatch(/free space/)
  })

  it('shows the program own words for anything else, and something when there are none', () => {
    expect(describeFailure('internal', 'a box does not fit')).toBe('a box does not fit')
    expect(describeFailure('internal', null)).toBe('The download failed.')
    expect(describeFailure(null, null)).toBe('The download failed.')
  })
})

describe('working files left by a killed download', () => {
  it('removes the output own working names and nothing else', () => {
    const entries = ['Show - S1E2.mp4.video.wdv-tmp', 'Show - S1E2.mp4.wdv-tmp', 'Show - S1E2 (2).mp4.wdv-tmp', 'Other.mp4.wdv-tmp', 'Show - S1E2.mp4']
    const removed: string[] = []
    removeWorkingFiles(path.join('out', 'Show - S1E2.mp4'), () => entries, (p) => removed.push(p.split(path.sep).join('/')))
    expect(removed.sort()).toEqual(['out/Show - S1E2.mp4.video.wdv-tmp', 'out/Show - S1E2.mp4.wdv-tmp'].sort())
  })

  it('has nothing to do when the folder is not there', () => {
    const removed: string[] = []
    removeWorkingFiles('out/x.mp4', () => { throw new Error('ENOENT') }, (p) => removed.push(p))
    expect(removed).toEqual([])
  })
})

describe('the service certificate', () => {
  it('is the one the player sets when it configures the decoder', () => {
    const page = readFileSync(path.join(__dirname, '../../src/routes/watch/[id]/+page.svelte'), 'utf8')
    const inThePlayer = /const CERT =\s*\n\s*'([^']+)'/.exec(page)?.[1]
    expect(WIDEVINE_CERT).toBe(inThePlayer)
  })
})

describe('buildLiveJob', () => {
  it('builds a live ephemeral job with optional startMs, stream key, and subtitle manifest', () => {
    const withSub = {
      ...stream(),
      hardSubs: { 'en-US': { url: 'https://vod.crunchyrollcdn.com/sub-en/manifest.mpd' } }
    }
    const streamKey = 'ab'.repeat(32)
    const job = buildLiveJob(withSub, 1080, 125_400, 'en-US', streamKey)
    expect(job.output).toEqual({ kind: 'live', startMs: 125400, key: streamKey })
    expect(job.manifest).toBe('https://vod.crunchyrollcdn.com/sub-en/manifest.mpd')
    expect(job.video).toEqual({ maxHeight: 1080 })
    expect(job.keys).toEqual({ engine: 'module' })

    const fromStart = buildLiveJob(stream(), null, 0, 'off')
    expect(fromStart.output).toEqual({ kind: 'live', key: '' })
    expect(fromStart.manifest).toBe(stream().manifestUrl)
  })
})
