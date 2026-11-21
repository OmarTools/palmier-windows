/**
 * Silence (dead-air) detection — the portable replacement for the original's
 * Silero VAD `VoiceActivity` stack (CoreML, macOS-only).
 *
 * Deviation (documented in README): quiet/non-speech cells come from an energy
 * VAD instead of Silero — per 32 ms cell RMS, a cell is quiet when it sits
 * more than 20 dB below the recording's own 90th-percentile (speech) level, so
 * music beds and loud ambience above that line are never cut. Everything
 * DOWNSTREAM of the quiet mask is a faithful port:
 *
 *  - `SilenceRemovalPlanner.removableMask` / `visibleRemovableRanges` /
 *    `cellCount` from `Audio/Analysis/SilenceRemovalSettings.swift`
 *  - the multicam mic-mask union + member sync shift from
 *    `EditorViewModel+DeadAir.swift` (`DeadAirMaskResolver`)
 *  - `timelineRange` source-frames → project-frames mapping
 *
 * Masks are per media file (settings live one layer up), cached in memory the
 * same way `MediaVisualCache` cached them in the original.
 */
import fs from 'fs'
import os from 'os'
import path from 'path'
import { createHash } from 'crypto'
import { runFfmpeg } from '../ffmpeg'
import { FrameRange } from './frame-range'

/** `VoiceActivity.chunkDuration` — 512 samples at 16 kHz. */
export const CELL_SECONDS = 512 / 16000

export interface SilenceSettings {
  minimumPauseSeconds: number
  speechPaddingSeconds: number
}

export const SILENCE_DEFAULTS: SilenceSettings = {
  minimumPauseSeconds: 0.5,
  speechPaddingSeconds: 0.15
}

export const MINIMUM_PAUSE_RANGE: [number, number] = [0.25, 3.0]
export const SPEECH_PADDING_RANGE: [number, number] = [0.0, 0.5]

// ---------------------------------------------------------------------------
// energy VAD (deviation) — quiet non-speech mask per file
// ---------------------------------------------------------------------------

const quietCache = new Map<string, boolean[]>()
const quietInflight = new Map<string, Promise<boolean[]>>()
const MAX_CACHE = 32

/** Cached mask for a file whose state was already prefetched (sync path inside undo). */
export function peekQuietMask(file: string): boolean[] | undefined {
  return quietCache.get(cacheKey(file))
}

/** Decode all masks up front so mutation passes can stay synchronous. */
export async function prefetchQuietMasks(files: string[]): Promise<void> {
  await Promise.allSettled(files.map((f) => quietMaskForFile(f)))
}

/** Below this 90th-percentile level (≈ −60 dBFS) the file has no speech at
 *  all — every cell is quiet, exactly as Silero marks pure silence. */
const NO_SPEECH_FLOOR = 1e-3

/** Quiet = more than 20 dB under the recording's own speech level. */
const SPEECH_RELATIVE_DB = 0.1

export function quietMaskFromPcm(samples: Int16Array, sampleRate: number): boolean[] {
  const cellSize = Math.max(1, Math.round(CELL_SECONDS * sampleRate))
  const cells = Math.ceil(samples.length / cellSize)
  if (cells <= 0) return []
  const rms = new Float64Array(cells)
  for (let c = 0; c < cells; c++) {
    const from = c * cellSize
    const to = Math.min(samples.length, from + cellSize)
    let sum = 0
    for (let i = from; i < to; i++) sum += (samples[i] / 32768) * (samples[i] / 32768)
    rms[c] = Math.sqrt(sum / Math.max(1, to - from))
  }

  // 90th percentile of cell energy ≈ the recording's speech level.
  const sorted = Float64Array.from(rms)
  sorted.sort()
  const speechLevel = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.9))]
  if (!(speechLevel > NO_SPEECH_FLOOR)) return new Array(cells).fill(true)
  const threshold = speechLevel * SPEECH_RELATIVE_DB
  const mask = new Array<boolean>(cells)
  for (let c = 0; c < cells; c++) mask[c] = rms[c] < threshold
  return mask
}

function cacheKey(file: string): string {
  try {
    const st = fs.statSync(file)
    return `${file}|${st.size}|${st.mtimeMs}`
  } catch {
    return `${file}|missing`
  }
}

/** Exported for `media/visuals`: one decode serves the waveform envelope and this
 *  file's quiet mask, so the two never spawn ffmpeg twice for the same media. */
export async function decode16kMonoS16(file: string): Promise<Int16Array> {
  const tmp = path.join(
    os.tmpdir(),
    `palmier-vad-${createHash('sha1').update(file + Date.now()).digest('hex').slice(0, 12)}.pcm`
  )
  try {
    const res = await runFfmpeg(
      ['-y', '-i', file, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', tmp],
      { timeoutMs: 600_000 }
    )
    if (res.code !== 0) throw new Error(`audio decode failed: ${res.stderr.slice(-400)}`)
    const buf = fs.readFileSync(tmp)
    const even = buf.byteLength - (buf.byteLength % 2)
    const ab = buf.byteOffset % 2 === 0
      ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + even)
      : Uint8Array.from(buf.subarray(0, even)).buffer
    return new Int16Array(ab, 0, even / 2)
  } finally {
    try { fs.unlinkSync(tmp) } catch { /* already gone */ }
  }
}

/** Stereo variant for `analysis/visuals`: the audio meter needs per-channel peaks,
 *  so one `-ac 2` decode serves the L/R metering envelopes and (via downmix) the
 *  mono waveform path. A mono source comes back with both channels identical. */
export async function decode16kStereoS16(file: string): Promise<Int16Array> {
  const tmp = path.join(
    os.tmpdir(),
    `palmier-vad-${createHash('sha1').update(file + Date.now()).digest('hex').slice(0, 12)}.pcm`
  )
  try {
    const res = await runFfmpeg(
      ['-y', '-i', file, '-vn', '-ac', '2', '-ar', '16000', '-f', 's16le', tmp],
      { timeoutMs: 600_000 }
    )
    if (res.code !== 0) throw new Error(`audio decode failed: ${res.stderr.slice(-400)}`)
    const buf = fs.readFileSync(tmp)
    const even = buf.byteLength - (buf.byteLength % 2)
    const ab = buf.byteOffset % 2 === 0
      ? buf.buffer.slice(buf.byteOffset, buf.byteOffset + even)
      : Uint8Array.from(buf.subarray(0, even)).buffer
    return new Int16Array(ab, 0, even / 2)
  } finally {
    try { fs.unlinkSync(tmp) } catch { /* already gone */ }
  }
}

/** Quiet non-speech mask (32 ms cells) for a media file — cached per file state. */
export async function quietMaskForFile(file: string): Promise<boolean[]> {
  const key = cacheKey(file)
  const hit = quietCache.get(key)
  if (hit) return hit
  const pending = quietInflight.get(key)
  if (pending) return pending
  const run = (async () => {
    const samples = await decode16kMonoS16(file)
    const mask = quietMaskFromPcm(samples, 16000)
    if (quietCache.size >= MAX_CACHE) {
      const oldest = quietCache.keys().next().value
      if (oldest !== undefined) quietCache.delete(oldest)
    }
    quietCache.set(key, mask)
    return mask
  })()
  quietInflight.set(key, run)
  try {
    return await run
  } finally {
    quietInflight.delete(key)
  }
}

// ---------------------------------------------------------------------------
// SilenceRemovalPlanner — exact port
// ---------------------------------------------------------------------------

function cellCount(seconds: number, cellDuration: number, maximum: number): number {
  const count = Math.ceil(seconds / cellDuration)
  if (!Number.isFinite(count) || count >= maximum) return maximum
  return Math.max(0, Math.trunc(count))
}

/** Mark quiet runs ≥ minimumPause as removable, keeping speech padding at both
 *  ends (no padding is kept against the file's own edges). */
export function removableMask(
  quietNonSpeechMask: boolean[],
  settings: SilenceSettings,
  cellDuration: number = CELL_SECONDS
): boolean[] {
  if (!quietNonSpeechMask.length || !Number.isFinite(cellDuration) || cellDuration <= 0) return []
  const minimumCells = cellCount(settings.minimumPauseSeconds, cellDuration, quietNonSpeechMask.length + 1)
  const paddingCells = cellCount(settings.speechPaddingSeconds, cellDuration, quietNonSpeechMask.length)
  const removable = new Array<boolean>(quietNonSpeechMask.length).fill(false)
  let i = 0
  while (i < quietNonSpeechMask.length) {
    if (!quietNonSpeechMask[i]) {
      i += 1
      continue
    }
    let j = i + 1
    while (j < quietNonSpeechMask.length && quietNonSpeechMask[j]) j += 1
    if (j - i >= minimumCells) {
      const start = i + (i > 0 ? paddingCells : 0)
      const end = j - (j < quietNonSpeechMask.length ? paddingCells : 0)
      if (start < end) {
        for (let cell = start; cell < end; cell++) removable[cell] = true
      }
    }
    i = j
  }
  return removable
}

function expandingToVisibleEdges(
  rangeLo: number,
  rangeHi: number,
  visLo: number,
  visHi: number,
  edgePadding: number
): { lo: number; hi: number } {
  if (edgePadding < 0) return { lo: rangeLo, hi: rangeHi }
  const lo = rangeHi > visLo && rangeLo <= visLo + edgePadding ? visLo : rangeLo
  const hi = rangeLo < visHi && rangeHi >= visHi - edgePadding ? visHi : rangeHi
  return { lo, hi }
}

function visibleRemovableCellRanges(
  removableMaskCells: boolean[],
  visLo: number,
  visHi: number,
  settings: SilenceSettings,
  cellDuration: number
): Array<{ lo: number; hi: number }> {
  if (!removableMaskCells.length || !(visHi > visLo) ||
      !Number.isFinite(visLo) || !Number.isFinite(visHi) ||
      !Number.isFinite(cellDuration) || cellDuration <= 0) return []
  const edgePadding = cellCount(settings.speechPaddingSeconds, cellDuration, removableMaskCells.length)
  const scanStart = Math.max(0, Math.min(removableMaskCells.length, Math.floor(visLo - edgePadding)))
  const scanEnd = Math.max(scanStart, Math.min(removableMaskCells.length, Math.ceil(visHi + edgePadding)))
  const ranges: Array<{ lo: number; hi: number }> = []
  let i = scanStart
  while (i < scanEnd) {
    if (!removableMaskCells[i]) {
      i += 1
      continue
    }
    let j = i + 1
    while (j < scanEnd && removableMaskCells[j]) j += 1
    const expanded = expandingToVisibleEdges(i, j, visLo, visHi, edgePadding)
    if (expanded.lo < visHi && expanded.hi > visLo) {
      const lo = Math.max(expanded.lo, visLo)
      const hi = Math.min(expanded.hi, visHi)
      if (lo < hi) ranges.push({ lo, hi })
    }
    i = j
  }
  return ranges
}

/** Clip-visible removable ranges in SOURCE-FRAME coordinates (exact port of
 *  `SilenceRemovalPlanner.visibleRemovableRanges`). */
export function visibleRemovableRanges(
  removableMaskCells: boolean[],
  visibleStartFrame: number,
  visibleEndFrame: number,
  framesPerSecond: number,
  settings: SilenceSettings,
  cellDuration: number = CELL_SECONDS
): FrameRange[] {
  const cellFrames = cellDuration * Math.max(1, framesPerSecond)
  if (!Number.isFinite(cellFrames) || cellFrames <= 0 ||
      !Number.isFinite(visibleStartFrame) || !Number.isFinite(visibleEndFrame)) return []
  const visLo = visibleStartFrame / cellFrames
  const visHi = visibleEndFrame / cellFrames
  return visibleRemovableCellRanges(removableMaskCells, visLo, visHi, settings, cellDuration)
    .map((r) => ({ start: r.lo * cellFrames, end: r.hi * cellFrames }))
}

// ---------------------------------------------------------------------------
// multicam mic masks — port of DeadAirMaskResolver
// ---------------------------------------------------------------------------

export interface MicMask {
  values: boolean[]
  offsetCells: number
}

/** Quiet = every mic whose shifted cell is in range agrees the cell is quiet. */
export function combineMicQuiet(masks: MicMask[]): boolean[] {
  const count = masks.reduce((n, m) => Math.max(n, m.values.length + m.offsetCells), 0)
  const group = new Array<boolean>(count).fill(true)
  for (let i = 0; i < count; i++) {
    for (const mask of masks) {
      const sourceIndex = i - mask.offsetCells
      if (sourceIndex >= 0 && sourceIndex < mask.values.length && !mask.values[sourceIndex]) {
        group[i] = false
        break
      }
    }
  }
  return group
}

/** Shift the group mask into a member's own timeline (sync offset). */
export function shiftMaskForMember(groupMask: boolean[], memberOffsetCells: number): boolean[] {
  if (memberOffsetCells > 0) return groupMask.slice(memberOffsetCells)
  if (memberOffsetCells < 0) {
    return [...new Array<boolean>(-memberOffsetCells).fill(false), ...groupMask]
  }
  return groupMask
}

// ---------------------------------------------------------------------------
// source frames → project frames — port of `timelineRange(clip:sourceStart:sourceEnd:)`
// ---------------------------------------------------------------------------

export interface SourceClipShape {
  startFrame: number
  trimStartFrame: number
  durationFrames: number
  speed: number
}

export function sourceFramesConsumed(clip: SourceClipShape): number {
  return Math.round(clip.durationFrames * clip.speed)
}

/** Map a source-frame range onto the timeline through trim + speed; null when
 *  the range falls outside the clip's visible span. */
export function timelineRange(
  clip: SourceClipShape,
  sourceStart: number,
  sourceEnd: number
): FrameRange | null {
  const s0 = Math.max(sourceStart, clip.trimStartFrame)
  const s1 = Math.min(sourceEnd, clip.trimStartFrame + sourceFramesConsumed(clip))
  if (!(s1 > s0) || !(clip.speed > 0)) return null
  const t0 = clip.startFrame + (s0 - clip.trimStartFrame) / clip.speed
  const t1 = clip.startFrame + (s1 - clip.trimStartFrame) / clip.speed
  const range = { start: Math.round(t0), end: Math.round(t1) }
  return range.end > range.start ? range : null
}
