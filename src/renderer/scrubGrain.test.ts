import { describe, expect, it } from 'vitest'
import {
  FADE_FRAMES,
  GRAIN_FRAMES,
  SCRUB_SAMPLE_RATE,
  WINDOW_BEHIND,
  WINDOW_FRAMES,
  buildGrain,
  canServe,
  edgeGain,
  windowStartAround,
  type GrainSourceClip
} from './scrubGrain'

/** A ramp window: frame `n` holds `n % 32767` on the left, its negation on the right. */
function rampWindow(start: number, frames: number): { start: number; samples: Int16Array } {
  const samples = new Int16Array(frames * 2)
  for (let n = 0; n < frames; n++) {
    const v = n % 32767
    samples[n * 2] = v
    samples[n * 2 + 1] = -v
  }
  return { start, samples }
}

function clip(over: Partial<GrainSourceClip> = {}): GrainSourceClip {
  return {
    srcC: 1,
    speed: 1,
    tlStart: 0,
    tlEnd: 10,
    gainAt: () => 1,
    window: rampWindow(40_000, 16_000),
    ...over
  }
}

describe('scrub window math (ScrubAudioEngine.windowStart / canServe)', () => {
  it('matches the original constants', () => {
    expect(GRAIN_FRAMES).toBe(2_400)
    expect(FADE_FRAMES).toBe(144)
    expect(WINDOW_FRAMES).toBe(96_000)
    expect(WINDOW_BEHIND).toBe(12_000)
    expect(SCRUB_SAMPLE_RATE).toBe(48_000)
  })

  it('biases the window behind the playhead when scrubbing forward', () => {
    // forward: start = center − 12 000 (0.25 s of behind-context, 1.75 s ahead)
    expect(windowStartAround(48_000, 46_800, 49_199, 'forward')).toBe(36_000)
  })

  it('biases the window so the playhead lands near the end when scrubbing in reverse', () => {
    // reverse: start = center − 84 000, floored at the file start for early media
    expect(windowStartAround(48_000, 46_800, 49_199, 'reverse')).toBe(0)
    expect(windowStartAround(200_000, 198_800, 201_199, 'reverse')).toBe(116_000)
  })

  it('clamps so the whole grain fits inside one window', () => {
    // A wide span (extreme speed) pushes `hi` past a naive biased start + WINDOW.
    const start = windowStartAround(100_000, 99_000, 190_000, 'forward')
    expect(start).toBe(94_001) // hi + 1 − WINDOW, the lower bound of the clamp
    expect(start).toBeLessThanOrEqual(99_000) // still starts at/before the grain
    expect(start + WINDOW_FRAMES).toBeGreaterThan(190_000) // covers the grain's tail
  })

  it('serves only when one window contains the whole grain', () => {
    expect(canServe(10_000, 90_000, 0, 96_000)).toBe(true)
    expect(canServe(10_000, 90_000, 10_000, 86_000)).toBe(true)
    // left context missing (the file's start is the only waiver)
    expect(canServe(8_000, 90_000, 10_000, 96_000)).toBe(false)
    // right edge is strict: the last readable index must be < end
    expect(canServe(10_000, 96_000, 0, 96_000)).toBe(false)
    expect(canServe(10_000, 95_999, 0, 96_000)).toBe(true)
    // an EOF-clipped tail (effHi) is servable where the raw hi would not be
    expect(canServe(90_000, 95_999, 90_000, 6_000)).toBe(true)
  })
})

describe('edgeGain (ScrubAudioEngine.edgeGain)', () => {
  it('fades linearly over 144 frames at both edges', () => {
    expect(edgeGain(0)).toBeCloseTo(1 / 144, 10)
    expect(edgeGain(1)).toBeCloseTo(2 / 144, 10)
    expect(edgeGain(143)).toBe(1)
    expect(edgeGain(1_200)).toBe(1)
    expect(edgeGain(2_256)).toBe(1)
    expect(edgeGain(2_257)).toBeCloseTo(143 / 144, 10)
    expect(edgeGain(GRAIN_FRAMES - 1)).toBeCloseTo(1 / 144, 10)
  })
})

describe('buildGrain (ScrubAudioEngine.makeGrain)', () => {
  it('reads forward around the center with the window offset applied', () => {
    // center 1.0 s = sample 48 000; window starts at 40 000, so forward sample
    // `48 000 + i − 1 200` lands at index `6 800 + i`.
    const grain = buildGrain(1, 'forward', [clip()])
    expect(grain).not.toBeNull()
    expect(grain!.left.length).toBe(GRAIN_FRAMES)
    const i = 1_200 // full edge gain, center sample 48 000 → window index 8 000
    expect(grain!.left[i]).toBeCloseTo(8_000 / 32_767, 6)
    expect(grain!.right[i]).toBeCloseTo(-8_000 / 32_767, 6)
    // the first sample carries the fade: center − 1 200 → window index 6 800
    expect(grain!.left[0]).toBeCloseTo((6_800 / 32_767) * (1 / 144), 6)
    expect(grain!.sources).toBe(1)
    expect(grain!.peak).toBeGreaterThan(0)
  })

  it('reads backwards when the scrub direction is reverse', () => {
    // reverse: output i reads sample `center + 1 199 − i` → window index `9 199 − i`.
    const grain = buildGrain(1, 'reverse', [clip()])
    const i = 1_200
    expect(grain!.left[i]).toBeCloseTo(7_999 / 32_767, 6)
    expect(grain!.left[0]).toBeCloseTo((9_199 / 32_767) * (1 / 144), 6)
  })

  it('applies the clip gain and honors zero gain', () => {
    const half = buildGrain(1, 'forward', [clip({ gainAt: () => 0.5 })])
    expect(half!.left[1_200]).toBeCloseTo(0.5 * (8_000 / 32_767), 6)
    const mute = buildGrain(1, 'forward', [clip({ gainAt: () => 0 })])
    expect(mute!.left[1_200]).toBe(0)
    expect(mute!.peak).toBe(0)
  })

  it('reads silence outside the clip span', () => {
    // The clip starts 1 ms after the center: forward samples with tl < tlStart are
    // skipped (i − 1 200 < 4.8 → i ≤ 1 204), so the grain begins at i = 1 205.
    const grain = buildGrain(1, 'forward', [clip({ tlStart: 1 + 0.0001 })])
    for (let i = 0; i <= 1_204; i++) expect(grain!.left[i]).toBe(0)
    expect(grain!.left[1_205]).not.toBe(0)
    const tail = buildGrain(1, 'forward', [clip({ tlEnd: 1 + 100 / SCRUB_SAMPLE_RATE })])
    expect(tail!.left[1_300]).toBe(0) // past tlEnd (1 200 + 100)
    expect(tail!.left[1_100]).not.toBe(0)
  })

  it('scales the source read by clip speed', () => {
    // speed 2: sample `48 000 + 2(i − 1 200)` → window index `8 000 + 2(i − 1 200)`.
    const grain = buildGrain(1, 'forward', [clip({ speed: 2 })])
    expect(grain!.left[1_201]).toBeCloseTo((8_002 / 32_767) * edgeGain(1_201), 6)
  })

  it('sums overlapping clips like a mixer and clamps to full scale', () => {
    const sum = buildGrain(1, 'forward', [clip(), clip({ gainAt: () => 0.5 })])
    expect(sum!.left[1_200]).toBeCloseTo(1.5 * (8_000 / 32_767), 6)
    // Two full-scale clips would read 2.0 — the output clamps, the stat does not.
    const hot = clip({ window: { start: 40_000, samples: new Int16Array(16_000 * 2).fill(32_767) } })
    const clipHot = buildGrain(1, 'forward', [hot, { ...hot }])
    expect(clipHot!.peak).toBeCloseTo(2, 5)
    expect(Math.max(...clipHot!.left)).toBe(1)
    expect(clipHot!.sources).toBe(2)
  })

  it('treats reads past the decoded window as silence', () => {
    // A short window (the file ends at 7 000 frames from its start): forward index
    // `6 800 + i` runs off the end at i = 200.
    const grain = buildGrain(1, 'forward', [clip({ window: rampWindow(40_000, 7_000) })])
    expect(grain!.left[100]).not.toBe(0)
    expect(grain!.left[300]).toBe(0)
  })

  it('returns null when no clip contributes', () => {
    expect(buildGrain(1, 'forward', [])).toBeNull()
  })
})

describe('buildGrain — the denoise twin (insertDenoisedTwin\'s dry/wet mix)', () => {
  /** A fully wet window: every sample full scale. */
  function wetWindow(start = 40_000, frames = 16_000): { start: number; samples: Int16Array } {
    return { start, samples: new Int16Array(frames * 2).fill(32_767) }
  }

  it('mixes the source at (1 − amount) with the wet twin at amount', () => {
    // center index 8 000 (dry ramp 8 000/−8 000), wet full scale →
    // at amount 0.6: (0.4·dry + 0.6·wet) under the same edge fade.
    const grain = buildGrain(1, 'forward', [{ ...clip(), wet: { window: wetWindow(), amount: 0.6 } }])
    const g = edgeGain(1_200)
    expect(grain!.left[1_200]).toBeCloseTo(((0.4 * 8_000 + 0.6 * 32_767) / 32_767) * g, 6)
    expect(grain!.right[1_200]).toBeCloseTo(((0.4 * -8_000 + 0.6 * 32_767) / 32_767) * g, 6)
  })

  it('amount 1 is fully wet; amount 0 stays dry-full', () => {
    const g = edgeGain(1_200)
    const full = buildGrain(1, 'forward', [{ ...clip(), wet: { window: wetWindow(), amount: 1 } }])
    expect(full!.left[1_200]).toBeCloseTo(g, 6)
    const dry = buildGrain(1, 'forward', [{ ...clip(), wet: { window: wetWindow(), amount: 0 } }])
    expect(dry!.left[1_200]).toBeCloseTo((8_000 / 32_767) * g, 6)
  })

  it('falls back to dry-full where the twin window does not reach', () => {
    // The wet window starts at 60 000; the grain's source samples span
    // [46 800, 49 199] — every read misses the twin, so the mix never engages.
    const grain = buildGrain(1, 'forward', [
      { ...clip(), wet: { window: wetWindow(60_000, 4_000), amount: 1 } }
    ])
    expect(grain!.left[1_200]).toBeCloseTo((8_000 / 32_767) * edgeGain(1_200), 6)
  })

  it('blend output still honors clip gain and clamps to full scale', () => {
    const loud = buildGrain(1, 'forward', [
      { ...clip(), gainAt: () => 2, wet: { window: wetWindow(), amount: 1 } }
    ])
    // wet full scale × gain 2 → the per-sample mix is 1, ×2 clamps at the end
    expect(Math.max(...loud!.left)).toBe(1)
    expect(loud!.peak).toBeCloseTo(2, 5)
  })
})
