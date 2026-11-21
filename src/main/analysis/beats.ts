/**
 * Beat detection — the portable replacement for the original's on-device
 * BeatThis CoreML model (`models/beat_this/BeatThis.mlmodelc`, macOS-only).
 *
 * Pipeline: FFmpeg decodes the asset to mono PCM → spectral-flux onset
 * envelope (windowed FFT, rectified against a local mean) → onset peak
 * picking → tempo via envelope autocorrelation (folded into 65–190 BPM) →
 * a beat grid anchored at the best-scoring phase, each grid point snapped to
 * the nearest onset attack → downbeats = every 4th beat whose phase has the
 * strongest average onset energy (a heavy downbeat kick pattern typically
 * decides it).
 *
 * Results mirror the original's contract: source seconds, ~ms-precision beat
 * times, `downbeats` only when found, and BPM as 60/median interval.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { randomBytes } from 'crypto'
import { probe, runFfmpeg } from '../ffmpeg'

export interface BeatAnalysis {
  beats: number[]
  downbeats: number[]
  /** 60 / median beat interval; 0 when no beats were found. */
  bpm: number
}

// ---------------------------------------------------------------------------
// FFT (iterative radix-2, in place)
// ---------------------------------------------------------------------------

function fft(re: Float32Array, im: Float32Array): void {
  const n = re.length
  // bit reversal
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1
    for (; j & bit; bit >>= 1) j ^= bit
    j ^= bit
    if (i < j) {
      const tr = re[i]; re[i] = re[j]; re[j] = tr
      const ti = im[i]; im[i] = im[j]; im[j] = ti
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len
    const wr = Math.cos(ang)
    const wi = Math.sin(ang)
    for (let i = 0; i < n; i += len) {
      let cr = 1
      let ci = 0
      for (let k = 0; k < len / 2; k++) {
        const ur = re[i + k]
        const ui = im[i + k]
        const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci
        const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr
        re[i + k] = ur + vr
        im[i + k] = ui + vi
        re[i + k + len / 2] = ur - vr
        im[i + k + len / 2] = ui - vi
        const ncr = cr * wr - ci * wi
        ci = cr * wi + ci * wr
        cr = ncr
      }
    }
  }
}

// ---------------------------------------------------------------------------
// onset envelope
// ---------------------------------------------------------------------------

export interface Envelope {
  /** Rectified spectral flux minus a ~1 s local mean, hop-quantized. */
  env: Float32Array
  hopSec: number
}

/** Magnitude-spectrum half-wave-rectified flux, baseline-removed. */
export function spectralFluxEnvelope(samples: Int16Array, sampleRate: number): Envelope {
  const win = 1024
  const hop = win / 2
  const hopSec = hop / sampleRate
  const frames = Math.max(0, Math.floor((samples.length - win) / hop) + 1)
  const raw = new Float32Array(Math.max(1, frames))

  const re = new Float32Array(win)
  const im = new Float32Array(win)
  const hann = new Float32Array(win)
  for (let i = 0; i < win; i++) hann[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (win - 1))

  const bins = win / 2
  const prevMag = new Float32Array(bins)
  for (let f = 0; f < frames; f++) {
    const off = f * hop
    for (let i = 0; i < win; i++) {
      re[i] = (samples[off + i] / 32768) * hann[i]
      im[i] = 0
    }
    fft(re, im)
    let flux = 0
    for (let b = 1; b < bins; b++) {
      const mag = Math.hypot(re[b], im[b])
      const d = mag - prevMag[b]
      if (d > 0) flux += d
      prevMag[b] = mag
    }
    raw[f] = flux
  }

  // Remove the ~1 s running mean (drums/room tone) and rectify.
  const smoothWin = Math.max(1, Math.round(1 / hopSec))
  const prefix = new Float64Array(frames + 1)
  for (let i = 0; i < frames; i++) prefix[i + 1] = prefix[i] + raw[i]
  const env = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    const lo = Math.max(0, i - smoothWin)
    const hi = Math.min(frames, i + smoothWin + 1)
    const mean = (prefix[hi] - prefix[lo]) / (hi - lo)
    const v = raw[i] - mean
    env[i] = v > 0 ? v : 0
  }
  return { env, hopSec }
}

// ---------------------------------------------------------------------------
// onset peaks
// ---------------------------------------------------------------------------

/** Local maxima above an adaptive threshold, minimum 150 ms apart. */
export function pickPeaks(env: Float32Array, hopSec: number): number[] {
  if (!env.length) return []
  let max = 0
  let sum = 0
  for (let i = 0; i < env.length; i++) {
    if (env[i] > max) max = env[i]
    sum += env[i]
  }
  if (max <= 0) return []
  const mean = sum / env.length
  // Relative threshold: loud enough to skip baseline ripple, low enough that an
  // onset which straddles a hop boundary (weaker per-frame flux) still passes.
  const thr = Math.max(0.3 * max, 1.5 * mean)
  const w = Math.max(1, Math.round(0.06 / hopSec)) // ±60 ms prominence window
  const minGap = Math.max(1, Math.round(0.15 / hopSec))

  const peaks: number[] = []
  let lastIdx = -Infinity
  for (let i = 1; i < env.length - 1; i++) {
    const v = env[i]
    if (v < thr) continue
    if (v < env[i - 1] || v <= env[i + 1]) continue
    let localMax = 0
    const lo = Math.max(0, i - w)
    const hi = Math.min(env.length, i + w + 1)
    for (let k = lo; k < hi; k++) if (env[k] > localMax) localMax = env[k]
    if (v < 0.6 * localMax) continue
    if (i - lastIdx < minGap) {
      // Keep the stronger of two close peaks.
      const prev = peaks[peaks.length - 1]
      if (prev !== undefined && v > env[prev]) {
        peaks[peaks.length - 1] = i
        lastIdx = i
      }
      continue
    }
    peaks.push(i)
    lastIdx = i
  }
  return peaks.map((i) => i * hopSec)
}

// ---------------------------------------------------------------------------
// tempo
// ---------------------------------------------------------------------------

/** Autocorrelation tempo over 60–240 BPM, folded into [65, 190]. */
export function estimatePeriod(env: Float32Array, hopSec: number): number | null {
  const n = env.length
  if (n < 8) return null
  let mean = 0
  for (let i = 0; i < n; i++) mean += env[i]
  mean /= n

  const lagMin = Math.max(2, Math.round(60 / 240 / hopSec))
  const lagMax = Math.min(n - 2, Math.round(60 / 60 / hopSec))
  let bestLag = 0
  let bestScore = 0
  for (let lag = lagMin; lag <= lagMax; lag++) {
    let score = 0
    for (let i = 0; i + lag < n; i++) score += (env[i] - mean) * (env[i + lag] - mean)
    if (score > bestScore) {
      bestScore = score
      bestLag = lag
    }
  }
  if (!bestLag || bestScore <= 0) return null

  let period = bestLag * hopSec
  let bpm = 60 / period
  while (bpm < 65 && bpm > 0) {
    bpm *= 2
    period /= 2
  }
  while (bpm > 190 && bpm > 0) {
    bpm /= 2
    period *= 2
  }
  return period
}

export function medianInterval(times: number[]): number | null {
  if (times.length < 3) return null
  const gaps: number[] = []
  for (let i = 1; i < times.length; i++) gaps.push(times[i] - times[i - 1])
  gaps.sort((a, b) => a - b)
  const mid = gaps.length >> 1
  const med = gaps.length % 2 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2
  return med > 0 ? med : null
}

// ---------------------------------------------------------------------------
// grid + downbeats
// ---------------------------------------------------------------------------

function sampleAt(env: Float32Array, hopSec: number, t: number): number {
  const i = Math.round(t / hopSec)
  if (i < 0 || i >= env.length) return 0
  let best = env[i]
  if (i > 0 && env[i - 1] > best) best = env[i - 1]
  if (i + 1 < env.length && env[i + 1] > best) best = env[i + 1]
  return best
}

export function buildBeatGrid(
  env: Float32Array,
  hopSec: number,
  duration: number,
  peakTimes: number[],
  period: number
): { beats: number[]; downbeats: number[] } {
  if (!peakTimes.length || period <= 0) return { beats: [], downbeats: [] }

  // Phase: the grid offset (mod period) whose points carry the most onset energy.
  const candidates: number[] = []
  const stride = Math.max(1, Math.floor(peakTimes.length / 24))
  for (let i = 0; i < peakTimes.length; i += stride) {
    const p = peakTimes[i] % period
    if (!candidates.some((c) => Math.abs(c - p) < hopSec * 1.5)) candidates.push(p)
  }
  let phase = peakTimes[0] % period
  let bestScore = -1
  for (const p of candidates) {
    let score = 0
    for (let t = p; t <= duration; t += period) score += sampleAt(env, hopSec, t)
    if (score > bestScore) {
      bestScore = score
      phase = p
    }
  }

  // Grid points across the rhythmic span only — no phantom beats in leading or
  // trailing silence (±45% of a period around the first/last onset).
  const first = peakTimes[0]
  const last = peakTimes[peakTimes.length - 1]
  const snapWindow = 0.45 * period
  const tMin = first - snapWindow
  const tMax = Math.min(last + snapWindow, duration)
  const raw: number[] = []
  for (let t = phase; t <= tMax; t += period) {
    if (t >= tMin) raw.push(t)
  }
  if (!raw.length) return { beats: [], downbeats: [] }

  const used = new Set<number>()
  const beats = raw.map((g) => {
    let bestIdx = -1
    let bestDt = snapWindow
    for (let i = 0; i < peakTimes.length; i++) {
      if (used.has(i)) continue
      const dt = Math.abs(peakTimes[i] - g)
      if (dt < bestDt) {
        bestDt = dt
        bestIdx = i
      }
    }
    if (bestIdx >= 0) {
      used.add(bestIdx)
      return peakTimes[bestIdx]
    }
    return g
  })
  beats.sort((a, b) => a - b)

  // Downbeats: which beat index (mod 4) sits on the strongest average onset.
  let bestOffset = 0
  let bestOffsetScore = -1
  for (let off = 0; off < 4; off++) {
    let score = 0
    let count = 0
    for (let i = off; i < beats.length; i += 4) {
      score += sampleAt(env, hopSec, beats[i])
      count++
    }
    if (count && score / count > bestOffsetScore) {
      bestOffsetScore = score / count
      bestOffset = off
    }
  }
  const downbeats = beats.filter((_, i) => (i - bestOffset) % 4 === 0)
  return { beats, downbeats }
}

// ---------------------------------------------------------------------------
// full analysis
// ---------------------------------------------------------------------------

export function analyzeSamples(samples: Int16Array, sampleRate: number): BeatAnalysis {
  const duration = samples.length / sampleRate
  const { env, hopSec } = spectralFluxEnvelope(samples, sampleRate)
  const peaks = pickPeaks(env, hopSec)
  if (peaks.length < 2) return { beats: [], downbeats: [], bpm: 0 }

  let period = estimatePeriod(env, hopSec)
  const med = medianInterval(peaks)
  if (!period && med) period = med
  if (!period) return { beats: [], downbeats: [], bpm: 0 }

  const { beats, downbeats } = buildBeatGrid(env, hopSec, duration, peaks, period)
  if (beats.length < 2) return { beats: [], downbeats: [], bpm: 0 }

  // Span-based tempo: quantization errors (hop grid) cancel across the whole
  // run, where a median of a few gaps would not.
  const bpm = beats.length >= 3
    ? (60 * (beats.length - 1)) / (beats[beats.length - 1] - beats[0])
    : 60 / period
  return { beats, downbeats, bpm }
}

// ---------------------------------------------------------------------------
// decode + cache
// ---------------------------------------------------------------------------

const cache = new Map<string, BeatAnalysis>()
const MAX_CACHE = 32

function cacheKey(file: string): string {
  try {
    const st = fs.statSync(file)
    return `${file}|${st.size}|${st.mtimeMs}`
  } catch {
    return `${file}|missing`
  }
}

async function decodePcm(file: string): Promise<{ samples: Int16Array; sampleRate: number }> {
  const probeRate = await fileDuration(file)
  const rate = probeRate > 600 ? 11025 : 22050
  const tmp = path.join(os.tmpdir(), `palmier-beats-${randomBytes(6).toString('hex')}.pcm`)
  try {
    const res = await runFfmpeg(
      ['-y', '-i', file, '-vn', '-ac', '1', '-ar', String(rate), '-f', 's16le', tmp],
      { timeoutMs: 300_000 }
    )
    if (res.code !== 0) {
      throw new Error(`audio decode failed: ${res.stderr.slice(-400)}`)
    }
    const buf = fs.readFileSync(tmp)
    const even = buf.byteLength - (buf.byteLength % 2)
    const ab = buf.byteOffset % 2 === 0
      ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + even)
      : Uint8Array.from(buf.subarray(0, even)).buffer
    return { samples: new Int16Array(ab, 0, even / 2), sampleRate: rate }
  } finally {
    try {
      fs.unlinkSync(tmp)
    } catch { /* already gone */ }
  }
}

async function fileDuration(file: string): Promise<number> {
  try {
    const p = await probe(file)
    return p.duration ?? 0
  } catch {
    return 0
  }
}

export async function analyzeAudioFile(file: string): Promise<BeatAnalysis> {
  const key = cacheKey(file)
  const hit = cache.get(key)
  if (hit) return hit
  const { samples, sampleRate } = await decodePcm(file)
  const analysis = analyzeSamples(samples, sampleRate)
  if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, analysis)
  return analysis
}
