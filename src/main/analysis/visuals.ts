/**
 * Timeline clip visuals — the audio half of the original's `MediaVisualCache`:
 * a dense peak envelope (`WaveformExtractor.peakEnvelope`: ~200 samples/s,
 * normalized 0 = loud … 1 = silence over a 50 dB floor) plus the whole-file
 * dead-air runs the waveform washes red (`SilenceRemovalPlanner` on the energy
 * VAD quiet mask, at `SILENCE_DEFAULTS`). One stereo decode feeds three envelopes:
 * the mono mix for drawing/the quiet mask, and per-channel peaks for the audio
 * meter (`AudioMeterView.tsx`).
 *
 * Computed on demand and cached in memory keyed by path|size|mtime — the README's
 * "no disk caches" story stands: the original's `.waveform2` files are never
 * written here. Dead-air runs cross IPC in whole-file source-seconds (cell
 * aligned); the renderer windows them per clip the way
 * `visibleRemovableRanges(from:visibleSourceRange:…)` does, so a trim drag never
 * round-trips. Extraction is capped at two concurrent decodes, mirroring the
 * original's `waveformGate`.
 */
import fs from 'fs'
import type { WaveformData } from '../../shared/api'
import { CELL_SECONDS, SILENCE_DEFAULTS, decode16kStereoS16, quietMaskFromPcm, removableMask } from './silence'

export type { WaveformData }

/** `WaveformExtractor.samplesPerSecond`. */
const SAMPLES_PER_SECOND = 200
/** `WaveformExtractor.noiseFloorDb`. */
const NOISE_FLOOR_DB = -50
/** `WaveformExtractor.maxSamples` — longer files drop to a lower rate. */
const MAX_SAMPLES = 240_000
const PCM_RATE = 16_000

const cache = new Map<string, Promise<WaveformData>>()
const MAX_CACHE = 32

/** `AsyncSemaphore(value: 2)` over ffmpeg decodes so a busy timeline can't starve playback. */
let gateCount = 0
const gateQueue: Array<() => void> = []

async function acquireGate(): Promise<void> {
  if (gateCount < 2) {
    gateCount += 1
    return
  }
  await new Promise<void>((resolve) => gateQueue.push(resolve))
  gateCount += 1
}

function releaseGate(): void {
  gateCount -= 1
  const next = gateQueue.shift()
  if (next) next()
}

function fileKey(file: string): string {
  try {
    const st = fs.statSync(file)
    return `${file}|${st.size}|${st.mtimeMs}`
  } catch {
    return `${file}|missing`
  }
}

/** `normalized(peak)` — dB over the −50…0 window, 0 = loud, 1 = silence. */
function normalizePeak(peak: number): number {
  if (!(peak > 0)) return 1
  const db = 20 * Math.log10(peak)
  const clamped = Math.min(0, Math.max(NOISE_FLOOR_DB, db))
  return -clamped / 50
}

/** Contiguous true runs of `mask`, as `[startSec, endSec]` at cell boundaries. */
function removableRuns(mask: boolean[], durationSec: number): Array<[number, number]> {
  const runs: Array<[number, number]> = []
  let i = 0
  while (i < mask.length) {
    if (!mask[i]) {
      i += 1
      continue
    }
    let j = i + 1
    while (j < mask.length && mask[j]) j += 1
    const lo = Math.min(durationSec, i * CELL_SECONDS)
    const hi = Math.min(durationSec, j * CELL_SECONDS)
    if (hi > lo) runs.push([lo, hi])
    i = j
  }
  return runs
}

async function build(file: string): Promise<WaveformData> {
  await acquireGate()
  let stereo: Int16Array
  try {
    stereo = await decode16kStereoS16(file)
  } finally {
    releaseGate()
  }
  // One stereo decode serves everything: the mono downmix feeds the drawing envelope
  // and the quiet mask exactly as `decode16kMonoS16` did (ffmpeg's stereo→mono mix is
  // the same 0.5·(L+R)), while the channels keep their own peaks for the audio meter.
  const pcm = new Int16Array(stereo.length >> 1)
  for (let i = 0, j = 0; i < pcm.length; i++, j += 2) {
    pcm[i] = (stereo[j] + stereo[j + 1]) / 2
  }
  const durationSec = pcm.length / PCM_RATE

  // `rate = min(200, maxSamples / span)` → hop size on the 16 kHz decode.
  const rate = durationSec > 0 ? Math.min(SAMPLES_PER_SECOND, MAX_SAMPLES / durationSec) : SAMPLES_PER_SECOND
  const hop = Math.max(1, Math.round(PCM_RATE / rate))
  const samples: number[] = []
  const samplesL: number[] = []
  const samplesR: number[] = []
  for (let i = 0; i < pcm.length; i += hop) {
    let peak = 0
    let peakL = 0
    let peakR = 0
    const end = Math.min(pcm.length, i + hop)
    for (let j = i; j < end; j++) {
      const v = Math.abs(pcm[j])
      if (v > peak) peak = v
      const jl = j * 2
      const vl = Math.abs(stereo[jl])
      if (vl > peakL) peakL = vl
      const vr = Math.abs(stereo[jl + 1])
      if (vr > peakR) peakR = vr
    }
    samples.push(Math.round(normalizePeak(peak / 32768) * 1000) / 1000)
    samplesL.push(Math.round(normalizePeak(peakL / 32768) * 1000) / 1000)
    samplesR.push(Math.round(normalizePeak(peakR / 32768) * 1000) / 1000)
  }

  const quiet = quietMaskFromPcm(pcm, PCM_RATE)
  const removable = removableMask(quiet, SILENCE_DEFAULTS)
  const deadAir = removableRuns(removable, durationSec)
  // `cellCount(speechPaddingSeconds, CELL_SECONDS)` — the renderer's edge snap,
  // so `expandingToVisibleEdges` reproduces the original's cell math exactly.
  const edgePadSec = Math.ceil(SILENCE_DEFAULTS.speechPaddingSeconds / CELL_SECONDS) * CELL_SECONDS

  return { samples, samplesL, samplesR, durationSec, deadAir, edgePadSec }
}

/** Cached envelope + dead-air runs for a file; rejects only when ffmpeg can't decode audio. */
export function waveformDataFor(file: string): Promise<WaveformData> {
  const key = fileKey(file)
  const hit = cache.get(key)
  if (hit) return hit
  const run = build(file).catch((e) => {
    cache.delete(key)
    throw e
  })
  if (cache.size >= MAX_CACHE) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
  cache.set(key, run)
  return run
}
