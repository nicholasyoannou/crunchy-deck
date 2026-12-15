// Watch Together UI chimes, synthesized on the fly so there are no audio files to ship.
// [frequency Hz, start s, length s, wave, peak gain, pitch bend multiplier at the end, extras]
// `noise`: play band-passed noise sweeping between two frequencies (a whoosh) instead of a tone.
type Extras = { detune?: number; echo?: boolean; attack?: number; noise?: [number, number] }
type Note = [number, number, number, OscillatorType?, number?, number?, Extras?]

// One "Polished" voice: a sine with a soft, slightly detuned triangle and a quiet octave on top, into the echo.
const voice = (f: number, at: number, len: number, peak: number): Note[] => [
  [f, at, len, 'sine', peak, 1, { echo: true, attack: 0.006 }],
  [f, at, len * 0.8, 'triangle', peak * 0.35, 1, { echo: true, attack: 0.006, detune: 6 }],
  [f * 2, at, len * 0.4, 'sine', peak * 0.12, 1, { echo: true, attack: 0.006, detune: -4 }]
]

const SOUNDS = {
  // You got in: bright rising arpeggio with a sparkle on top.
  join: [
    [784, 0, 0.16],
    [988, 0.08, 0.16],
    [1175, 0.16, 0.18],
    [1568, 0.24, 0.5, 'sine', 0.2],
    [2349, 0.3, 0.4, 'sine', 0.06]
  ],
  // Couldn't join: two soft notes that droop down.
  fail: [
    [415, 0, 0.18, 'triangle', 0.22, 0.97],
    [311, 0.19, 0.45, 'triangle', 0.22, 0.88]
  ],
  // Someone joined your room: quick two-note pop.
  peer: [
    [880, 0, 0.1],
    [1319, 0.07, 0.18]
  ],
  // Pressing a button: a round little "bubble" pop that slides up.
  press: [[520, 0, 0.075, 'sine', 0.2, 1100 / 520]],
  // Tapping the host's crown: the bubble pop, then three tiny twinkles as the manga glyphs fly out.
  glyphs: [
    [520, 0, 0.075, 'sine', 0.2, 1100 / 520],
    ...[3136, 3951, 4699].map((f, i): Note => [f, 0.05 + i * 0.06, 0.12, 'sine', 0.05, 1, { echo: true, attack: 0.006 }])
  ],
  // A ping passing through the globe: a bright glint.
  ting: [
    [2637, 0, 0.5, 'sine', 0.07, 1, { echo: true, attack: 0.006 }],
    [3951, 0, 0.3, 'sine', 0.03, 1, { echo: true, attack: 0.006 }]
  ],
  // The globe spinning up with a comet orbiting it: a whoosh, then rising twinkles.
  orbit: [
    [0, 0, 0.3, 'sine', 0.05, 1, { noise: [600, 5000] }],
    ...[2093, 2637, 3136, 3951].map((f, i): Note => [f, 0.3 + i * 0.13, 0.16, 'sine', 0.05, 1, { echo: true, attack: 0.006 }])
  ],
  // All set ("Polished" sparkle): C-E-G run up to a ringing high C, with a faint shimmer and a soft echo.
  success: [
    ...[1047, 1319, 1568].flatMap((f, i) => voice(f, i * 0.07, 0.22, 0.11)),
    ...voice(2093, 0.21, 0.7, 0.1),
    [3136, 0.26, 0.45, 'sine', 0.025, 1, { echo: true, attack: 0.006 }]
  ]
} satisfies Record<string, Note[]>

let ctx: AudioContext | null = null
let echoIn: GainNode | null = null

/** Open the audio output ahead of time: on Linux the first sound otherwise waits for the device to start. */
export function warmSounds(): void {
  try {
    ctx ??= new AudioContext()
  } catch {
    /* no audio device */
  }
}

// A soft 120ms echo with feedback, darkened a little on each repeat.
function echo(c: AudioContext): GainNode {
  if (echoIn) return echoIn
  echoIn = c.createGain()
  echoIn.gain.value = 0.32
  const delay = c.createDelay(1)
  delay.delayTime.value = 0.12
  const feedback = c.createGain()
  feedback.gain.value = 0.3
  const tone = c.createBiquadFilter()
  tone.type = 'lowpass'
  tone.frequency.value = 4500
  echoIn.connect(delay)
  delay.connect(tone)
  tone.connect(feedback)
  feedback.connect(delay)
  tone.connect(c.destination)
  return echoIn
}

function whoosh(c: AudioContext, start: number, len: number, peak: number, [from, to]: [number, number]) {
  const n = Math.ceil(c.sampleRate * len)
  const buf = c.createBuffer(1, n, c.sampleRate)
  const data = buf.getChannelData(0)
  for (let i = 0; i < n; i++) data[i] = Math.random() * 2 - 1
  const src = c.createBufferSource()
  const band = c.createBiquadFilter()
  const gain = c.createGain()
  src.buffer = buf
  band.type = 'bandpass'
  band.Q.value = 2.5
  band.frequency.setValueAtTime(from, start)
  band.frequency.exponentialRampToValueAtTime(to, start + len)
  gain.gain.setValueAtTime(0, start)
  gain.gain.linearRampToValueAtTime(peak, start + len * 0.7)
  gain.gain.exponentialRampToValueAtTime(0.0001, start + len)
  src.connect(band).connect(gain).connect(c.destination)
  src.start(start)
  src.stop(start + len)
}

export function playSound(name: keyof typeof SOUNDS, delay = 0): void {
  try {
    ctx ??= new AudioContext()
    void ctx.resume()
    const t0 = ctx.currentTime + 0.02 + delay
    for (const [freq, at, len, wave = 'triangle', peak = 0.16, bend = 1, x = {}] of SOUNDS[name] as Note[]) {
      if (x.noise) {
        whoosh(ctx, t0 + at, len, peak, x.noise)
        continue
      }
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      const start = t0 + at
      osc.type = wave
      osc.frequency.setValueAtTime(freq, start)
      if (x.detune) osc.detune.value = x.detune
      if (bend !== 1) osc.frequency.exponentialRampToValueAtTime(freq * bend, start + len)
      gain.gain.setValueAtTime(0, start)
      gain.gain.linearRampToValueAtTime(peak, start + (len < 0.1 ? 0.003 : (x.attack ?? 0.012))) // short blips need a near-instant attack
      gain.gain.exponentialRampToValueAtTime(0.0001, start + len)
      osc.connect(gain).connect(ctx.destination)
      if (x.echo) gain.connect(echo(ctx))
      osc.start(start)
      osc.stop(start + len + 0.02)
    }
  } catch {
    /* no audio device: the chimes are decoration only */
  }
}
