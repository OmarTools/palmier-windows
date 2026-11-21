/**
 * Beat detection tests — synthetic click tracks with known BPM exercise the
 * full DSP chain (envelope → peaks → tempo → grid → downbeats) without FFmpeg.
 */
import { describe, expect, it } from 'vitest'
import { analyzeSamples, medianInterval, pickPeaks, spectralFluxEnvelope } from './beats'

const RATE = 22050

/** Short decaying 4 kHz burst every 60/bpm seconds, starting at `start`. */
function clickTrack(seconds: number, bpm: number, start = 0.5): Int16Array {
  const n = Math.round(seconds * RATE)
  const out = new Int16Array(n)
  const interval = 60 / bpm
  for (let t = start; t < seconds - 0.05; t += interval) {
    const i = Math.round(t * RATE)
    for (let k = 0; k < 600 && i + k < n; k++) {
      const decay = Math.exp(-k / 120)
      out[i + k] = Math.round(20000 * decay * Math.sin((2 * Math.PI * 4000 * k) / RATE))
    }
  }
  return out
}

describe('analyzeSamples', () => {
  it('finds 120 BPM clicks as beats at the click times', () => {
    const a = analyzeSamples(clickTrack(10, 120), RATE)

    expect(a.beats.length).toBeGreaterThanOrEqual(18)
    expect(a.bpm).toBeGreaterThan(117)
    expect(a.bpm).toBeLessThan(123)

    // Every beat sits on a 0.5 s grid position (within hop resolution).
    for (const b of a.beats) {
      const nearest = 0.5 + Math.round((b - 0.5) / 0.5) * 0.5
      expect(Math.abs(b - nearest)).toBeLessThan(0.06)
    }

    expect(a.downbeats.length).toBeGreaterThanOrEqual(4)
    // Downbeats are a subset of beats, every 4th one.
    for (const d of a.downbeats) expect(a.beats).toContain(d)
  })

  it('detects a slower 84 BPM track', () => {
    const a = analyzeSamples(clickTrack(12, 84), RATE)
    expect(a.bpm).toBeGreaterThan(81)
    expect(a.bpm).toBeLessThan(87)
    expect(a.beats.length).toBeGreaterThanOrEqual(15)
  })

  it('returns no beats for silence', () => {
    const a = analyzeSamples(new Int16Array(RATE * 5), RATE)
    expect(a.beats).toEqual([])
    expect(a.downbeats).toEqual([])
    expect(a.bpm).toBe(0)
  })
})

describe('helpers', () => {
  it('pickPeaks quantizes to hop positions', () => {
    const samples = clickTrack(4, 120)
    const { env, hopSec } = spectralFluxEnvelope(samples, RATE)
    const peaks = pickPeaks(env, hopSec)
    expect(peaks.length).toBeGreaterThanOrEqual(7)
    for (const p of peaks) {
      const nearest = 0.5 + Math.round((p - 0.5) / 0.5) * 0.5
      expect(Math.abs(p - nearest)).toBeLessThan(0.06)
    }
  })

  it('medianInterval is the 60/median of gaps', () => {
    expect(medianInterval([0, 0.5, 1.0, 1.5])).toBeCloseTo(0.5, 6)
    expect(medianInterval([0, 1])).toBeNull()
    expect(medianInterval([])).toBeNull()
  })
})
