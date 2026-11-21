/**
 * Scrub-audio grain math — the pure half of `scrubAudio.ts`, split out so it can be
 * unit-tested in a plain Node environment (the engine half imports the store, which
 * touches `window` at module level).
 *
 * The constants and formulas are `Preview/ScrubAudioEngine.swift`'s:
 * `grainFrameCount = 2_400`, `fadeFrameCount = 144`, `cacheFrameCount = 96_000`,
 * `prefetchMarginFrameCount = 24_000`, `windowStart(around:direction:)`,
 * `canServe(sample:from:)`, `edgeGain(at:frameCount:)` and `makeGrain(request:from:)`.
 * See `scrubAudio.ts` for how the timeline's clips are mapped onto them.
 */

/** `ScrubAudioEngine.sampleRate` — grains and windows speak 48 kHz. */
export const SCRUB_SAMPLE_RATE = 48_000
/** `grainFrameCount` — 50 ms of audio per scrub step. */
export const GRAIN_FRAMES = 2_400
/** `fadeFrameCount` — 3 ms linear fade at both grain edges (no clicks). */
export const FADE_FRAMES = 144
/** `cacheFrameCount` — one cached PCM window spans two seconds. */
export const WINDOW_FRAMES = 96_000
/** `cacheFrameCount / 8` — the forward window sits 0.25 s behind the playhead. */
export const WINDOW_BEHIND = WINDOW_FRAMES / 8
/** `prefetchMarginFrameCount` — prefetch the next window within 0.5 s of the edge. */
export const PREFETCH_MARGIN_FRAMES = 24_000
/** `maxCachedWindows` — the LRU cap across every media in the project. */
export const MAX_CACHED_WINDOWS = 256
/** `failedDecodeRetryDelay` — one second before a failed window decode is retried. */
export const FAILED_RETRY_MS = 1_000

export type ScrubDirection = 'forward' | 'reverse'

/**
 * `ScrubAudioEngine.windowStart(around:direction:)` — bias the decode window in the
 * scrub direction (forward: 0.25 s of behind-context; reverse: 1.75 s behind so the
 * playhead lands near the window's end), clamped so the whole grain it must serve fits
 * inside (`start ≤ lo` and `start + WINDOW > hi`), floored at the file start.
 */
export function windowStartAround(
  centerSample: number,
  loSample: number,
  hiSample: number,
  direction: ScrubDirection
): number {
  const biased = direction === 'forward'
    ? centerSample - WINDOW_BEHIND
    : centerSample - (WINDOW_FRAMES - WINDOW_BEHIND)
  return Math.max(0, Math.max(hiSample + 1 - WINDOW_FRAMES, Math.min(biased, loSample)))
}

/**
 * `canServe(sample:from:)` — one window covers the whole grain: it contains every
 * sample from `loSample` through `effHiSample`, with the left-context requirement
 * waived only when the window starts at the file's beginning.
 */
export function canServe(
  loSample: number,
  effHiSample: number,
  winStart: number,
  winFrames: number
): boolean {
  const leftOk = winStart === 0 || loSample >= winStart
  return leftOk && effHiSample < winStart + winFrames
}

/** `edgeGain(at:frameCount:)` — linear fade in/out over `FADE_FRAMES`, take the min. */
export function edgeGain(index: number, frameCount = GRAIN_FRAMES): number {
  const fadeIn = Math.min(1, (index + 1) / FADE_FRAMES)
  const fadeOut = Math.min(1, (frameCount - index) / FADE_FRAMES)
  return Math.min(fadeIn, fadeOut)
}

/** One clip's contribution to a grain — everything `buildGrain` needs, injected. */
export interface GrainSourceClip {
  /** Source seconds at the grain's center (`sourceSeconds` at the playhead). */
  srcC: number
  /** `clip.speed` — source seconds per timeline second. */
  speed: number
  /** Clip span in timeline seconds; grain samples outside it read silence. */
  tlStart: number
  tlEnd: number
  /** Clip gain at a timeline second (`volumeAt` at that frame), ≥ 0. */
  gainAt: (tlSec: number) => number
  /** A window covering the clip's whole grain span. */
  window: { start: number; samples: Int16Array }
  /**
   * The baked denoise twin (`insertDenoisedTwin`): the grain mixes `(1 − amount)` of
   * `window` with `amount` of the wet window — the preview's dry/wet blend, so a
   * scrub sounds like playback. Absent (or not covering) = dry at full gain, which
   * is what plays while the wet window is still landing.
   */
  wet?: { window: { start: number; samples: Int16Array }; amount: number }
}

export interface GrainResult {
  /** Freshly allocated (ArrayBuffer-backed — `AudioBuffer.copyToChannel`'s shape). */
  left: Float32Array<ArrayBuffer>
  right: Float32Array<ArrayBuffer>
  /** Peak |sample| before the final clamp — probe/stats feedback. */
  peak: number
  /** Clips that mixed into the grain. */
  sources: number
}

/**
 * `ScrubAudioEngine.makeGrain` — read `GRAIN_FRAMES` of source audio around the center,
 * offset per direction (forward `i − half`, reverse `half − 1 − i`), apply the clip's
 * per-frame gain and the edge fade, and sum the clips like a mixer (this build's
 * multi-clip equivalent of the original's pre-mixed asset). Reads past the window (the
 * file's end) are silence; the sum clamps to ±1.
 */
export function buildGrain(
  centerSec: number,
  direction: ScrubDirection,
  clips: GrainSourceClip[]
): GrainResult | null {
  if (!clips.length) return null
  const half = GRAIN_FRAMES / 2
  const left = new Float32Array(GRAIN_FRAMES)
  const right = new Float32Array(GRAIN_FRAMES)
  for (const clip of clips) {
    const frames = clip.window.samples.length >> 1
    const wet = clip.wet && clip.wet.amount > 0 ? clip.wet : null
    const wetFrames = wet ? wet.window.samples.length >> 1 : 0
    const amount = wet ? Math.min(1, Math.max(0, wet.amount)) : 0
    for (let i = 0; i < GRAIN_FRAMES; i++) {
      const offSamples = direction === 'forward' ? i - half : half - 1 - i
      const tlSec = centerSec + offSamples / SCRUB_SAMPLE_RATE
      if (tlSec < clip.tlStart || tlSec >= clip.tlEnd) continue
      const srcSec = clip.srcC + (tlSec - centerSec) * clip.speed
      const s = Math.round(srcSec * SCRUB_SAMPLE_RATE)
      const idx = s - clip.window.start
      if (idx < 0 || idx >= frames) continue
      const gain = clip.gainAt(tlSec)
      if (!(gain > 0)) continue
      let sampleL = clip.window.samples[idx * 2] / 32767
      let sampleR = clip.window.samples[idx * 2 + 1] / 32767
      if (wet && amount > 0) {
        const wIdx = s - wet.window.start
        if (wIdx >= 0 && wIdx < wetFrames) {
          // `insertDenoisedTwin`'s mix: wet at `amount`, dry at `1 − amount`.
          sampleL = sampleL * (1 - amount) + (wet.window.samples[wIdx * 2] / 32767) * amount
          sampleR = sampleR * (1 - amount) + (wet.window.samples[wIdx * 2 + 1] / 32767) * amount
        }
      }
      const g = gain * edgeGain(i)
      left[i] += sampleL * g
      right[i] += sampleR * g
    }
  }
  let peak = 0
  for (let i = 0; i < GRAIN_FRAMES; i++) {
    const l = left[i]
    const r = right[i]
    const a = Math.max(Math.abs(l), Math.abs(r))
    if (a > peak) peak = a
    left[i] = l < -1 ? -1 : l > 1 ? 1 : l
    right[i] = r < -1 ? -1 : r > 1 ? 1 : r
  }
  return { left, right, peak, sources: clips.length }
}
