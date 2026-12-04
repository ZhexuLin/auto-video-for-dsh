/**
 * Deterministic music synthesis: a small composer that turns a mood and a
 * duration into a 48 kHz stereo WAV bed. No samples, no network, no ffmpeg.
 */

const SAMPLE_RATE = 48_000

/** Tempo and instrument palette per mood. */
const MOODS = {
  calm: { bpm: 72, pad: 0.20, arp: 0.11, bass: 0.16, kick: 0, hat: 0, root: 0, scale: 'minor', swing: 0 },
  warm: { bpm: 84, pad: 0.19, arp: 0.13, bass: 0.18, kick: 0.10, hat: 0.03, root: 0, scale: 'major', swing: 0.06 },
  upbeat: { bpm: 118, pad: 0.13, arp: 0.15, bass: 0.20, kick: 0.26, hat: 0.06, root: 0, scale: 'major', swing: 0.02 },
  epic: { bpm: 92, pad: 0.24, arp: 0.10, bass: 0.22, kick: 0.18, hat: 0.02, root: -2, scale: 'minor', swing: 0 },
  chill: { bpm: 96, pad: 0.18, arp: 0.12, bass: 0.17, kick: 0.14, hat: 0.05, root: 0, scale: 'dorian', swing: 0.12 },
}

/** Semitone offsets of each supported scale. */
const SCALES = {
  minor: [0, 2, 3, 5, 7, 8, 10],
  major: [0, 2, 4, 5, 7, 9, 11],
  dorian: [0, 2, 3, 5, 7, 9, 10],
}

/** Chord progressions as scale-degree triads. */
const PROGRESSIONS = {
  calm: [[0, 2, 4], [3, 5, 0], [5, 0, 2], [4, 6, 1]],
  warm: [[0, 2, 4], [4, 6, 1], [5, 0, 2], [3, 5, 0]],
  upbeat: [[0, 2, 4], [5, 0, 2], [3, 5, 0], [4, 6, 1]],
  epic: [[0, 2, 4], [5, 0, 2], [3, 5, 0], [6, 1, 3]],
  chill: [[0, 2, 4], [2, 4, 6], [5, 0, 2], [3, 5, 0]],
}

/**
 * Mulberry32 — a small deterministic PRNG so a seed reproduces a track.
 * @param {number} seed
 */
function rng(seed) {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296
  }
}

/**
 * Equal-tempered frequency for a MIDI note.
 * @param {number} midi
 */
function freq(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12)
}

/**
 * Add one enveloped oscillator into the stereo buffer.
 * @param {Float32Array} left
 * @param {Float32Array} right
 * @param {{
 *   start: number, duration: number, midi: number, gain: number,
 *   wave?: 'sine' | 'saw' | 'tri', attack?: number, release?: number,
 *   detune?: number, pan?: number,
 * }} note
 */
function addNote(left, right, note) {
  const startSample = Math.floor(note.start * SAMPLE_RATE)
  const length = Math.floor(note.duration * SAMPLE_RATE)
  if (length <= 0 || startSample >= left.length) return
  const attack = Math.max(0.005, note.attack ?? 0.02)
  const release = Math.max(0.02, note.release ?? 0.25)
  const attackSamples = attack * SAMPLE_RATE
  const releaseSamples = release * SAMPLE_RATE
  const base = freq(note.midi)
  const pan = note.pan ?? 0
  const leftGain = note.gain * Math.min(1, 1 - pan)
  const rightGain = note.gain * Math.min(1, 1 + pan)
  const detune = note.detune ?? 0
  const count = Math.min(length, left.length - startSample)
  for (let i = 0; i < count; i += 1) {
    const t = i / SAMPLE_RATE
    let envelope
    if (i < attackSamples) envelope = i / attackSamples
    else if (i > count - releaseSamples) envelope = Math.max(0, (count - i) / releaseSamples)
    else envelope = 1
    // A gentle decay keeps sustained pads from sounding flat.
    envelope *= 1 - 0.35 * (i / count)
    const phase = 2 * Math.PI * base * t
    const phase2 = 2 * Math.PI * base * (1 + detune) * t
    let sample
    if (note.wave === 'saw') {
      sample = 0.55 * (2 * ((base * t) % 1) - 1) + 0.45 * Math.sin(phase2)
    } else if (note.wave === 'tri') {
      sample = 0.7 * Math.asin(Math.sin(phase)) * (2 / Math.PI) + 0.3 * Math.sin(phase2)
    } else {
      sample = Math.sin(phase) + (detune ? 0.4 * Math.sin(phase2) : 0)
    }
    const value = sample * envelope
    const index = startSample + i
    left[index] += value * leftGain
    right[index] += value * rightGain
  }
}

/**
 * Add a short percussive hit (kick or hat) built from filtered noise / a pitch drop.
 * @param {Float32Array} left
 * @param {Float32Array} right
 * @param {{ start: number, kind: 'kick' | 'hat', gain: number, random: () => number }} hit
 */
function addPercussion(left, right, hit) {
  const startSample = Math.floor(hit.start * SAMPLE_RATE)
  if (startSample >= left.length) return
  const length = Math.floor((hit.kind === 'kick' ? 0.18 : 0.05) * SAMPLE_RATE)
  const count = Math.min(length, left.length - startSample)
  let previous = 0
  for (let i = 0; i < count; i += 1) {
    const t = i / SAMPLE_RATE
    const progress = i / count
    let value
    if (hit.kind === 'kick') {
      const pitch = 110 * Math.exp(-t * 28) + 42
      value = Math.sin(2 * Math.PI * pitch * t) * Math.exp(-progress * 5)
    } else {
      const noise = hit.random() * 2 - 1
      // One-pole high pass so the hat sits above the pads.
      const filtered = noise - previous * 0.6
      previous = noise
      value = filtered * Math.exp(-progress * 9) * 0.6
    }
    const index = startSample + i
    left[index] += value * hit.gain
    right[index] += value * hit.gain * 0.94
  }
}

/**
 * Compose a track and return interleaved 16-bit PCM.
 * @param {{ duration: number, mood?: string, seed?: number, tempo?: number }} options
 * @returns {{ pcm: Buffer, sampleRate: number, duration: number, mood: string, bpm: number }}
 */
export function compose(options) {
  const duration = Math.max(1, Math.min(600, options.duration))
  const mood = MOODS[options.mood] ? options.mood : 'warm'
  const palette = MOODS[mood]
  const bpm = options.tempo ?? palette.bpm
  const seed = options.seed ?? 1
  const random = rng(seed)
  const scale = SCALES[palette.scale]
  const progression = PROGRESSIONS[mood]
  const totalSamples = Math.ceil(duration * SAMPLE_RATE)
  const left = new Float32Array(totalSamples)
  const right = new Float32Array(totalSamples)

  const beat = 60 / bpm
  const bar = beat * 4
  const bars = Math.ceil(duration / bar) + 1

  for (let barIndex = 0; barIndex < bars; barIndex += 1) {
    const barStart = barIndex * bar
    if (barStart >= duration) break
    const chord = progression[barIndex % progression.length]
    const degrees = chord.map((degree) => palette.root + 48 + scale[degree % scale.length] + Math.floor(degree / scale.length) * 12)

    // Pad: one sustained triad per bar, slightly detuned for width.
    for (const [voiceIndex, midi] of degrees.entries()) {
      addNote(left, right, {
        start: barStart,
        duration: Math.min(bar * 1.05, duration - barStart),
        midi,
        gain: palette.pad,
        wave: 'sine',
        attack: 0.35,
        release: 0.9,
        detune: 0.0022,
        pan: voiceIndex === 0 ? -0.25 : voiceIndex === 2 ? 0.25 : 0,
      })
    }

    // Bass: root on beat 1 and 3, an octave below the pad.
    const bassMidi = degrees[0] - 24
    addNote(left, right, { start: barStart, duration: beat * 1.6, midi: bassMidi, gain: palette.bass, wave: 'tri', attack: 0.01, release: 0.3 })
    if (barStart + beat * 2 < duration) {
      addNote(left, right, { start: barStart + beat * 2, duration: beat * 1.5, midi: bassMidi, gain: palette.bass * 0.85, wave: 'tri', attack: 0.01, release: 0.3 })
    }

    // Arpeggio: eighth notes over the upper triad.
    if (palette.arp > 0) {
      for (let step = 0; step < 8; step += 1) {
        const at = barStart + step * (beat / 2)
        if (at >= duration) break
        const degree = degrees[step % degrees.length] + 12
        addNote(left, right, {
          start: at,
          duration: beat * 0.45,
          midi: degree,
          gain: palette.arp * (step % 2 === 0 ? 1 : 0.72),
          wave: 'sine',
          attack: 0.008,
          release: 0.22,
          pan: step % 2 === 0 ? -0.35 : 0.35,
        })
      }
    }

    // Percussion.
    for (let beatIndex = 0; beatIndex < 4; beatIndex += 1) {
      const at = barStart + beatIndex * beat
      if (at >= duration) break
      if (palette.kick > 0 && (beatIndex === 0 || beatIndex === 2)) {
        addPercussion(left, right, { start: at, kind: 'kick', gain: palette.kick, random })
      }
      if (palette.hat > 0) {
        const hatAt = at + beat / 2
        if (hatAt < duration) addPercussion(left, right, { start: hatAt, kind: 'hat', gain: palette.hat, random })
      }
    }
  }

  // Soft limiter, then a global fade so the bed never starts or ends abruptly.
  const fadeSamples = Math.min(Math.floor(1.2 * SAMPLE_RATE), Math.floor(totalSamples / 4))
  const pcm = Buffer.alloc(totalSamples * 4)
  for (let i = 0; i < totalSamples; i += 1) {
    let fade = 1
    if (i < fadeSamples) fade = i / fadeSamples
    else if (i > totalSamples - fadeSamples) fade = (totalSamples - i) / fadeSamples
    const l = Math.tanh(left[i] * 1.15) * 0.82 * fade
    const r = Math.tanh(right[i] * 1.15) * 0.82 * fade
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(l * 32767))), i * 4)
    pcm.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(r * 32767))), i * 4 + 2)
  }
  return { pcm, sampleRate: SAMPLE_RATE, duration: totalSamples / SAMPLE_RATE, mood, bpm }
}

/**
 * Wrap interleaved 16-bit stereo PCM in a RIFF/WAVE container.
 * @param {{ pcm: Buffer, sampleRate: number }} track
 * @returns {Buffer}
 */
export function toWav(track) {
  const dataSize = track.pcm.length
  const header = Buffer.alloc(44)
  header.write('RIFF', 0, 'ascii')
  header.writeUInt32LE(36 + dataSize, 4)
  header.write('WAVE', 8, 'ascii')
  header.write('fmt ', 12, 'ascii')
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(2, 22)
  header.writeUInt32LE(track.sampleRate, 24)
  header.writeUInt32LE(track.sampleRate * 4, 28)
  header.writeUInt16LE(4, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36, 'ascii')
  header.writeUInt32LE(dataSize, 40)
  return Buffer.concat([header, track.pcm])
}

/**
 * Moods this composer can produce.
 * @returns {readonly string[]}
 */
export function moodNames() {
  return Object.keys(MOODS)
}
