import { describe, expect, it } from 'vitest'
import { TRAILER_EVENT_PREFIX, parseTrailerEvent, trailerUiScript } from './trailerUi'

describe('trailer overlay script', () => {
  it('is valid JavaScript and exposes Watch Together state, sync, and lock hooks', () => {
    const js = trailerUiScript('Frieren PV', 'Aniplex')
    expect(() => new Function(js)).not.toThrow()
    expect(js).toContain('window.__cdTrailerState = ')
    expect(js).toContain('window.__cdTrailerApply = ')
    expect(js).toContain('window.__cdTrailerLock = ')
    expect(js).toContain(TRAILER_EVENT_PREFIX)
  })

  it('parses valid trailer events and rejects malformed or unrelated console messages', () => {
    expect(parseTrailerEvent('hello world')).toBeNull()
    expect(parseTrailerEvent(`${TRAILER_EVENT_PREFIX}{broken`)).toBeNull()
    expect(parseTrailerEvent(`${TRAILER_EVENT_PREFIX}{"type":"unknown"}`)).toBeNull()

    expect(parseTrailerEvent(`${TRAILER_EVENT_PREFIX}{"type":"ready","t":1.5,"dur":95,"paused":false,"ended":false}`)).toEqual({
      type: 'ready',
      t: 1.5,
      dur: 95,
      paused: false,
      ended: false
    })
    expect(parseTrailerEvent(`${TRAILER_EVENT_PREFIX}{"type":"play","t":-5,"dur":95}`)).toEqual({
      type: 'play',
      t: 0,
      dur: 95
    })
    expect(parseTrailerEvent(`${TRAILER_EVENT_PREFIX}{"type":"pause","t":42,"dur":95}`)).toEqual({
      type: 'pause',
      t: 42,
      dur: 95
    })
    expect(parseTrailerEvent(`${TRAILER_EVENT_PREFIX}{"type":"seek","t":30,"dur":95,"paused":true}`)).toEqual({
      type: 'seek',
      t: 30,
      dur: 95,
      paused: true
    })
    expect(parseTrailerEvent(`${TRAILER_EVENT_PREFIX}{"type":"ended","t":95,"dur":95}`)).toEqual({
      type: 'ended',
      t: 95,
      dur: 95
    })
    expect(parseTrailerEvent(`${TRAILER_EVENT_PREFIX}{"type":"blocked"}`)).toEqual({ type: 'blocked' })
  })
})
